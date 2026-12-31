//! File identity for source protection and safe rollback of multi-file exports.
use std::fs::{self, File};
use std::hash::{DefaultHasher, Hasher};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::time::SystemTime;

use tempfile::{NamedTempFile, TempPath};
use crate::project_io::{FileResult, Kind, error::io_kind};

// Windows compares UTF-16 code units with the NT upcase table. Unicode
// lowercasing merges distinct names (K and K), and can expand a single unit.
#[cfg(windows)]
pub(super) fn folded_name(name: &str) -> String {
    #[link(name = "ntdll")]
    unsafe extern "system" {
        fn RtlUpcaseUnicodeChar(ch: u16) -> u16;
    }
    if name.is_ascii() {
        return name.to_ascii_uppercase();
    }
    let units: Vec<_> = name.encode_utf16().map(|ch| {
        // SAFETY: the function accepts a single WCHAR by value.
        unsafe { RtlUpcaseUnicodeChar(ch) }
    }).collect();
    String::from_utf16_lossy(&units)
}

#[cfg(not(windows))]
pub(super) fn folded_name(name: &str) -> String {
    name.to_lowercase()
}

#[cfg(windows)]
pub(super) fn case_sensitive(directory: &Path) -> bool {
    use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_CASE_SENSITIVE_INFO, FILE_FLAG_BACKUP_SEMANTICS, FileCaseSensitiveInfo,
        GetFileInformationByHandleEx,
    };
    // New directories inherit the nearest existing parent's case mode.
    for parent in directory.ancestors() {
        let handle = match File::options().access_mode(0).custom_flags(FILE_FLAG_BACKUP_SEMANTICS).open(parent) {
            Ok(handle) => handle,
            Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
            Err(_) => return false,
        };
        let mut info = FILE_CASE_SENSITIVE_INFO::default();
        // SAFETY: handle remains live and the buffer matches the information class.
        let ok = unsafe {
            GetFileInformationByHandleEx(
                handle.as_raw_handle(), FileCaseSensitiveInfo, (&mut info as *mut FILE_CASE_SENSITIVE_INFO).cast(),
                size_of::<FILE_CASE_SENSITIVE_INFO>() as u32,
            )
        };
        const FILE_CS_FLAG_CASE_SENSITIVE_DIR: u32 = 1;
        return ok != 0 && info.Flags & FILE_CS_FLAG_CASE_SENSITIVE_DIR != 0;
    }
    false
}

#[cfg(not(windows))]
pub(super) fn case_sensitive(_: &Path) -> bool {
    !cfg!(target_os = "macos")
}

// A name continues to be reserved after a file is replaced. Keep a separate
// identity for existing aliases (hard links and Windows short names).
pub(crate) fn output_identity(path: &Path) -> Option<String> {
    #[cfg(windows)]
    let FileId(volume, index) = {
        use std::os::windows::fs::OpenOptionsExt;
        let file = File::options().access_mode(0).open(path).ok()?;
        file_id(&file).ok()?
    };
    #[cfg(unix)]
    let (volume, index) = {
        use std::os::unix::fs::MetadataExt;
        let info = fs::symlink_metadata(path).ok()?;
        if !info.is_file() { return None; }
        (info.dev(), info.ino())
    };
    (index != 0).then(|| format!("file:{volume:x}:{index:x}"))
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct FileId(u64, u128);

#[cfg(unix)]
fn file_id(file: &File) -> io::Result<FileId> {
    use std::os::unix::fs::MetadataExt;
    let info = file.metadata()?;
    Ok(FileId(info.dev(), u128::from(info.ino())))
}

#[cfg(windows)]
fn basic_file_info(file: &File) -> io::Result<windows_sys::Win32::Storage::FileSystem::BY_HANDLE_FILE_INFORMATION> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle};
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the handle is live and the output buffer matches the requested type.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(info)
}

pub(super) fn has_other_links(file: &File) -> bool {
    #[cfg(windows)]
    { basic_file_info(file).is_ok_and(|info| info.nNumberOfLinks > 1) }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        file.metadata().is_ok_and(|info| info.nlink() > 1)
    }
}

#[cfg(windows)]
fn file_id(file: &File) -> io::Result<FileId> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{
        FILE_ID_INFO, FileIdInfo, GetFileInformationByHandleEx,
    };
    let mut info = FILE_ID_INFO::default();
    // SAFETY: the call borrows the live handle and a correctly sized output struct.
    if unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(), FileIdInfo, (&mut info as *mut FILE_ID_INFO).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    } != 0 {
        return Ok(FileId(info.VolumeSerialNumber, u128::from_le_bytes(info.FileId.Identifier)));
    }
    // Some volumes only support the older 64-bit file index.
    let basic = basic_file_info(file)?;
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

    pub(crate) fn check_output(&self, output: &Path) -> FileResult<()> {
        let target = match Self::open(output) {
            Ok(target) => target,
            Err(err) if err.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(err) => return Err(io_kind(&err).caused_by(format!("无法检查输出 / Cannot check output {}: {err}", output.display()), err)),
        };
        if self.canonical == target.canonical || self.id == target.id {
            return Err(Kind::Conflict.error(format!("输出与源文件重合 / Output would overwrite the source: {}", output.display())));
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
        Self::read_with_hash(path, None)
    }

    pub(crate) fn read_with_hash(path: &Path, content: Option<u64>) -> io::Result<Self> {
        if !fs::symlink_metadata(path)?.is_file() {
            return Err(io::Error::other("Expected a regular file"));
        }
        let mut file = File::open(path)?;
        let info = file.metadata()?;
        // An in-place edit can preserve both length and modification time.
        let content = match content {
            Some(hash) => hash,
            None => {
                let mut hash = DefaultHasher::new();
                let mut buffer = [0u8; 16384];
                loop {
                    let n = file.read(&mut buffer)?;
                    if n == 0 {
                        break;
                    }
                    hash.write(&buffer[..n]);
                }
                hash.finish()
            }
        };
        Ok(Self {
            id: file_id(&file)?,
            modified: info.modified()?,
            size: info.len(),
            content,
        })
    }

    fn matches(&self, path: &Path) -> bool {
        Self::read(path).is_ok_and(|v| v == *self)
    }

    pub(crate) fn rollback(&self, path: &Path, mut backup: Option<TempPath>) -> FileResult<()> {
        let result = (|| {
            if !self.matches(path) {
                return Err(Kind::Conflict.error("输出已被外部更改 / Output changed externally"));
            }
            // Move aside first, then recheck the exact file we took. Never
            // overwrite a new arrival in the gap between checking and restoring.
            let dir = path.parent().ok_or_else(|| Kind::InvalidInput.error("Missing output directory"))?;
            let taken = NamedTempFile::new_in(dir)?.into_temp_path();
            fs::rename(path, &taken)?;
            if !self.matches(&taken) {
                let mut reason = "回滚时输出已变化 / Output changed during rollback".to_string();
                if let Err(err) = taken.persist_noclobber(path) {
                    retain(err.path, &mut reason);
                }
                return Err(Kind::Conflict.error(reason));
            }
            if let Some(previous) = backup.as_ref()
                && File::open(previous).is_ok_and(|file| has_other_links(&file))
            {
                // Reattach the original without resetting attributes on its
                // other names. Creating a link also fails on a new arrival.
                fs::hard_link(previous, path)?;
            } else if let Some(previous) = backup.take() {
                if let Err(err) = previous.persist_noclobber(path) {
                    backup = Some(err.path);
                    return Err(err.error.into());
                }
            }
            Ok(())
        })();
        result.map_err(|error| {
            if let Some(previous) = backup {
                let mut reason = error.to_string();
                retain(previous, &mut reason);
                return error.context(reason);
            }
            error
        })
    }
}

fn retain(mut file: TempPath, reason: &mut String) {
    file.disable_cleanup(true);
    reason.push_str(&format!(" · 已保留文件 / File retained: {}", file.display()));
}
