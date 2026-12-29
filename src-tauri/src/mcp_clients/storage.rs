//! Config I/O stays in the desktop process. Never return file contents or OS errors via IPC.
use super::Failure;
use std::{
    fs,
    io::{Read, Write},
    path::Path,
};
use tempfile::NamedTempFile;

const MAX_BYTES: usize = 2 * 1024 * 1024;

#[derive(Hash, Debug, PartialEq, Eq)]
pub(super) struct Snapshot {
    pub text: String,
    identity: (u64, u64),
    modified: std::time::SystemTime,
}

#[cfg(windows)]
fn identity(file: &fs::File) -> Result<(u64, u64), Failure> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::{BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle};
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // The handle is live for the call and the result buffer is writable.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(Failure::Access);
    }
    if info.nNumberOfLinks != 1 {
        return Err(Failure::UnsafeFile);
    }
    Ok((
        u64::from(info.dwVolumeSerialNumber),
        (u64::from(info.nFileIndexHigh) << 32) | u64::from(info.nFileIndexLow),
    ))
}

#[cfg(unix)]
fn identity(file: &fs::File) -> Result<(u64, u64), Failure> {
    use std::os::unix::fs::MetadataExt;
    let meta = file.metadata().map_err(|_| Failure::Access)?;
    if meta.nlink() != 1 {
        return Err(Failure::UnsafeFile);
    }
    Ok((meta.dev(), meta.ino()))
}

fn snapshot(file: &fs::File) -> Result<Snapshot, Failure> {
    let identity = identity(file)?;
    let modified = file
        .metadata()
        .and_then(|m| m.modified())
        .map_err(|_| Failure::Access)?;
    let mut bytes = Vec::new();
    file.take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| Failure::Access)?;
    if bytes.len() > MAX_BYTES || bytes.contains(&0) {
        return Err(Failure::UnsafeFile);
    }
    let text = String::from_utf8(bytes).map_err(|_| Failure::UnsafeFile)?;
    Ok(Snapshot {
        text,
        identity,
        modified,
    })
}

pub(super) fn read(path: &Path) -> Result<Option<Snapshot>, Failure> {
    let meta = match fs::symlink_metadata(path) {
        Ok(meta) => meta,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(_) => return Err(Failure::Access),
    };
    if !meta.is_file() || meta.len() > MAX_BYTES as u64 {
        return Err(Failure::UnsafeFile);
    }
    let file = fs::File::open(path).map_err(|_| Failure::Access)?;
    snapshot(&file).map(Some)
}

#[cfg(windows)]
fn replace(temp: NamedTempFile, path: &Path) -> Result<(), Failure> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::ReplaceFileW;
    let wide = |path: &Path| path.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    let (target, source) = (wide(path), wide(temp.path()));
    // Preserve the existing ACL. Fail rather than retry with an ordinary overwrite.
    let _cleanup = temp.into_temp_path();
    let ok = unsafe {
        ReplaceFileW(
            target.as_ptr(),
            source.as_ptr(),
            std::ptr::null(),
            0,
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    if ok == 0 { Err(Failure::Access) } else { Ok(()) }
}

#[cfg(not(windows))]
fn replace(temp: NamedTempFile, path: &Path) -> Result<(), Failure> {
    temp.persist(path).map(|_| ()).map_err(|_| Failure::Access)
}

/// Only remove on undo of a file created here. Recheck the complete input immediately
/// before publication and never replace an unexpected new file.
pub(super) fn publish(
    path: &Path,
    before: Option<&Snapshot>,
    after: Option<&str>,
) -> Result<Option<Snapshot>, Failure> {
    // Coordinate independent PixelPen processes without a sidecar lock file.
    // Also check the file id, so an equal-content replacement is not ours to undo.
    let guard = |expected: &Snapshot| {
        let meta = fs::symlink_metadata(path).map_err(|_| Failure::Changed)?;
        if !meta.is_file() {
            return Err(Failure::Changed);
        }
        if meta.permissions().readonly() {
            return Err(Failure::Access);
        }
        let file = fs::File::open(path).map_err(|_| Failure::Access)?;
        file.try_lock().map_err(|_| Failure::Access)?;
        if &snapshot(&file)? != expected {
            return Err(Failure::Changed);
        }
        Ok(file)
    };
    if let Some(data) = after {
        if data.len() > MAX_BYTES {
            return Err(Failure::UnsafeFile);
        }
        let dir = path.parent().ok_or(Failure::Access)?;
        if before.is_none() {
            fs::create_dir_all(dir).map_err(|_| Failure::Access)?;
        }
        let mut temp = NamedTempFile::new_in(dir).map_err(|_| Failure::Access)?;
        temp.write_all(data.as_bytes())
            .and_then(|_| temp.as_file().sync_all())
            .map_err(|_| Failure::Access)?;
        if let Some(expected) = before {
            let _guard = guard(expected)?;
            #[cfg(unix)]
            {
                let permissions = _guard.metadata().map_err(|_| Failure::Access)?.permissions();
                temp.as_file()
                    .set_permissions(permissions)
                    .map_err(|_| Failure::Access)?;
            }
            replace(temp, path)?;
        } else {
            temp.persist_noclobber(path).map_err(|e| {
                if e.error.kind() == std::io::ErrorKind::AlreadyExists {
                    Failure::Changed
                } else {
                    Failure::Access
                }
            })?;
        }
    } else {
        let _guard = guard(before.ok_or(Failure::Changed)?)?;
        fs::remove_file(path).map_err(|_| Failure::Access)?;
    }
    let result = read(path).map_err(|_| Failure::Unverified)?;
    if result.as_ref().map(|s| s.text.as_str()) != after {
        return Err(Failure::Unverified);
    }
    Ok(result)
}
