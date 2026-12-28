//! File identity for source protection and safe rollback of multi-file exports.
use std::fs::{self, File};
use std::hash::{DefaultHasher, Hasher};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use tempfile::{NamedTempFile, TempPath};

#[derive(Clone, Debug, PartialEq, Eq)]
struct FileId(u64, u128);

#[cfg(unix)]
fn file_id(file: &File) -> io::Result<FileId> {
    use std::os::unix::fs::MetadataExt;
    let info = file.metadata()?;
    Ok(FileId(info.dev(), u128::from(info.ino())))
}

#[cfg(windows)]
fn file_id(file: &File) -> io::Result<FileId> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        BY_HANDLE_FILE_INFORMATION, FILE_ID_INFO, FileIdInfo,
        GetFileInformationByHandle, GetFileInformationByHandleEx,
    };
    let mut info = FILE_ID_INFO::default();
    // SAFETY: both calls borrow the live handle and a correctly sized output struct.
    if unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(), FileIdInfo, (&mut info as *mut FILE_ID_INFO).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    } != 0 {
        return Ok(FileId(info.VolumeSerialNumber, u128::from_le_bytes(info.FileId.Identifier)));
    }
    // Some volumes only support the older 64-bit file index.
    let mut basic = BY_HANDLE_FILE_INFORMATION::default();
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut basic) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(FileId(
        u64::from(basic.dwVolumeSerialNumber),
        (u128::from(basic.nFileIndexHigh) << 32) | u128::from(basic.nFileIndexLow),
    ))
}

#[derive(Clone)]
pub(crate) struct SourceFile {
    canonical: PathBuf,
    id: FileId,
}

impl SourceFile {
    pub(crate) fn open(path: &Path) -> io::Result<Self> {
        Ok(Self { canonical: fs::canonicalize(path)?, id: file_id(&File::open(path)?)? })
    }

    pub(crate) fn check_output(&self, output: &Path) -> Result<(), String> {
        let target = match Self::open(output) {
            Ok(target) => target,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(format!("无法检查输出 / Cannot check output {}: {err}", output.display())),
        };
        if self.canonical == target.canonical || self.id == target.id {
            return Err(format!("输出与源文件重合 / Output would overwrite the source: {}", output.display()));
        }
        Ok(())
    }
}

/// Capture the *staged* file before publication. A later lookup of the
/// destination could already see a different writer's file.
#[derive(Debug, PartialEq, Eq)]
pub(crate) struct PublishedVersion {
    id: FileId,
    modified: SystemTime,
    size: u64,
    content: u64,
}

impl PublishedVersion {
    pub(crate) fn read(path: &Path) -> io::Result<Self> {
        if !fs::symlink_metadata(path)?.is_file() {
            return Err(io::Error::other("Expected a regular file"));
        }
        let mut file = File::open(path)?;
        let info = file.metadata()?;
        // An in-place edit can preserve both length and modification time.
        let mut hash = DefaultHasher::new();
        let mut buffer = [0u8; 16384];
        loop {
            let n = file.read(&mut buffer)?;
            if n == 0 { break; }
            hash.write(&buffer[..n]);
        }
        Ok(Self {
            id: file_id(&file)?, modified: info.modified()?, size: info.len(), content: hash.finish(),
        })
    }

    fn matches(&self, path: &Path) -> bool {
        Self::read(path).is_ok_and(|v| v == *self)
    }

    pub(crate) fn rollback(&self, path: &Path, mut backup: Option<TempPath>) -> Result<(), String> {
        let result = (|| {
            if !self.matches(path) {
                return Err("输出已被外部更改 / Output changed externally".to_string());
            }
            // Move aside first, then recheck the exact file we took. Never
            // overwrite a new arrival in the gap between checking and restoring.
            let dir = path.parent().ok_or("Missing output directory")?;
            let taken = NamedTempFile::new_in(dir).map_err(|e| e.to_string())?.into_temp_path();
            fs::rename(path, &taken).map_err(|e| e.to_string())?;
            if !self.matches(&taken) {
                let mut reason = "回滚时输出已变化 / Output changed during rollback".to_string();
                if let Err(err) = taken.persist_noclobber(path) {
                    retain(err.path, &mut reason);
                }
                return Err(reason);
            }
            if let Some(previous) = backup.take() {
                if let Err(err) = previous.persist_noclobber(path) {
                    backup = Some(err.path);
                    return Err(err.error.to_string());
                }
            }
            Ok(())
        })();
        result.map_err(|mut reason| {
            if let Some(previous) = backup {
                retain(previous, &mut reason);
            }
            reason
        })
    }
}

fn retain(mut file: TempPath, reason: &mut String) {
    file.disable_cleanup(true);
    reason.push_str(&format!(" · 已保留文件 / File retained: {}", file.display()));
}
