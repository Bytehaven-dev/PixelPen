//! A newer atlas can be a one-off export of a different skin or range, even
//! with identical dimensions and filenames. Compare with the saved preset,
//! including projects and exports that predate any tracking metadata.
use std::collections::HashMap;
use std::fs::{self, File};
use std::hash::{DefaultHasher, Hasher};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use super::batch::engine_companion;
use super::{prepare_batch, ExportMode, ExportOptions, ExportProfile, Project, RenderCache};

pub(crate) trait OutputWriter: Write + Seek {}
impl<W: Write + Seek> OutputWriter for W {}

// Stream encoded bytes, retaining only the prefix that animated WebP patches
// after encoding its last frame (RIFF size at 4 and VP8X flags at 20).
#[derive(Default)]
pub(super) struct DigestWriter {
    prefix: [u8; 24],
    hash: DefaultHasher,
    length: u64,
    position: u64,
}

impl Write for DigestWriter {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        let start = self.position.min(self.prefix.len() as u64) as usize;
        let n = bytes.len().min(self.prefix.len() - start);
        self.prefix[start..start + n].copy_from_slice(&bytes[..n]);
        if bytes.len() > n {
            if self.position + (n as u64) < self.length {
                return Err(io::ErrorKind::Unsupported.into());
            }
            self.hash.write(&bytes[n..]);
        }
        self.position += bytes.len() as u64;
        self.length = self.length.max(self.position);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> { Ok(()) }
}

impl Seek for DigestWriter {
    fn seek(&mut self, from: SeekFrom) -> io::Result<u64> {
        match from {
            SeekFrom::Current(0) => Ok(self.position),
            SeekFrom::Start(n) if n == self.length || n <= self.length.min(self.prefix.len() as u64) => {
                self.position = n;
                Ok(n)
            }
            _ => Err(io::ErrorKind::Unsupported.into()),
        }
    }
}

impl DigestWriter {
    pub(super) fn finish(mut self) -> (u64, u64) {
        self.hash.write(&self.prefix);
        (self.length, self.hash.finish())
    }
}

// Unity owns its importers. Generated scenes and materials already have
// CRLF-tolerant fingerprints in the descriptor, checked by engine_outputs_fresh.
pub(super) fn needs_digest(path: &Path) -> bool {
    path.extension().is_none_or(|ext| ext != "meta") && !engine_companion(path)
}

pub(super) type Signatures = HashMap<PathBuf, (u64, u64)>;
pub(crate) struct Expected(Vec<(u64, u64)>);

impl Expected {
    pub(super) fn render<P: AsRef<[u8]>>(
        project: &Project<P>, profile: &ExportProfile, path: &Path,
        files: &[PathBuf], cache: &RenderCache,
    ) -> Option<Self> {
        let batch = prepare_batch(project, profile, Some(path), &ExportOptions::default(),
            ExportMode::Verify(Signatures::new()), Some(cache)).ok()?;
        let ExportMode::Verify(mut signatures) = batch.mode else { return None };
        // The lightweight plan and render order can differ. Keep digests in
        // plan order, without retaining duplicate paths or any pixel buffers.
        let values: Vec<_> = files.iter().filter(|p| needs_digest(p))
            .map(|path| signatures.remove(path)).collect::<Option<_>>()?;
        (signatures.is_empty() && !values.is_empty()).then_some(Self(values))
    }

    pub(crate) fn matches(&self, files: &[PathBuf]) -> bool {
        let mut values = self.0.iter();
        files.iter().filter(|p| needs_digest(p)).all(|path| {
            let Some(&(length, hash)) = values.next() else { return false };
            if !fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() == length) {
                return false;
            }
            let Ok(file) = File::open(path) else { return false };
            let mut digest = DigestWriter::default();
            io::copy(&mut file.take(length + 1), &mut digest).is_ok() && digest.finish() == (length, hash)
        }) && values.next().is_none()
    }
}
