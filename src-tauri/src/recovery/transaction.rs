//! Reversible same-volume renames for a recovery rotation or a whole discard.
use std::{fs, io::ErrorKind, path::{Path, PathBuf}};

use super::{FileResult, Kind, RECOVERY_CHANGED};

pub(super) struct Moves {
    staging: tempfile::TempDir,
    moved: Vec<(PathBuf, PathBuf)>,
}

pub(super) fn rename_with_retry(src: &Path, dst: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    let mut delays_ms = [2u64, 5, 12, 25, 50].into_iter();
    loop {
        match fs::rename(src, dst) {
            Ok(()) => return Ok(()),
            #[cfg(windows)]
            Err(error) if matches!(error.raw_os_error(), Some(5 | 32)) => {
                let Some(ms) = delays_ms.next() else {
                    return Err(error);
                };
                std::thread::sleep(std::time::Duration::from_millis(ms));
            }
            Err(error) => return Err(error),
        }
    }
}

impl Moves {
    pub(super) fn run(staging: tempfile::TempDir, action: impl FnOnce(&mut Self) -> FileResult<()>) -> FileResult<()> {
        let mut txn = Self { staging, moved: Vec::new() };
        let Err(cause) = action(&mut txn) else { return Ok(()); };
        let mut failures = Vec::new();
        for (src, dst) in txn.moved.into_iter().rev() {
            // A new file created by an unrelated process must survive rollback.
            if !matches!(fs::symlink_metadata(&src), Err(e) if e.kind() == ErrorKind::NotFound)
                || fs::rename(&dst, &src).is_err()
            {
                failures.push(format!("{} → {}", dst.display(), src.display()));
            }
        }
        if failures.is_empty() {
            return Err(cause);
        }
        // Never drop the only copy if a second failure prevents rollback.
        let saved = txn.staging.keep();
        let message = format!("{cause} · 部分恢复版本无法回滚，已保留暂存目录 {} · {}",
            saved.display(), failures.join(" / "));
        Err(Kind::Io.caused_by(message, cause))
    }

    pub(super) fn rename(&mut self, src: &Path, dst: &Path) -> FileResult<()> {
        if !fs::symlink_metadata(src)?.is_file() || dst.try_exists()? {
            return Err(Kind::RecoveryChanged.error(RECOVERY_CHANGED));
        }
        rename_with_retry(src, dst).map_err(|source| {
            Kind::Io.caused_by(format!("{} · {source}", src.display()), source)
        })?;
        self.moved.push((src.to_owned(), dst.to_owned()));
        Ok(())
    }

    pub(super) fn park(&mut self, source: &Path) -> FileResult<PathBuf> {
        let saved = self.staging.path().join(self.moved.len().to_string());
        self.rename(source, &saved)?;
        Ok(saved)
    }
}
