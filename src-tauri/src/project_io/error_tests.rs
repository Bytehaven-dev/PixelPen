use super::*;
use std::io::{self, Cursor};
use std::sync::{Mutex, atomic::{AtomicU8, Ordering}};

#[test]
fn file_codes_depend_on_sources_and_context_not_display_text() {
    let bad_args = serde_json::from_str::<u32>("null").unwrap_err();
    let cases = [
        (AppError::from(io::Error::other("no space")), "IO"),
        (io::Error::from(io::ErrorKind::PermissionDenied).into(), "PERMISSION_DENIED"),
        (io::Error::from(io::ErrorKind::NotFound).into(), "FILE_MISSING"),
        (io::Error::from(io::ErrorKind::AlreadyExists).into(), "CONFLICT"),
        (ZipError::FileNotFound.into(), "CORRUPT_PROJECT"),
        (ZipError::CompressionMethodNotSupported(99).into(), "UNSUPPORTED_FORMAT"),
        (ZipError::DecompressedSizeLimitExceeded { size: 2, limit: 1 }.into(), "LIMIT_EXCEEDED"),
        (bad_args.into(), "INVALID_ARGS"),
        (parse_manifest::<u32>(b"null").unwrap_err(), "CORRUPT_PROJECT"),
        (Kind::CorruptInput.error("..."), "INPUT_CORRUPT"),
        (Kind::FileChanged.error(FILE_CHANGED), "FILE_CHANGED"),
        (Kind::RecoveryChanged.error("..."), "RECOVERY_CHANGED"),
        (Kind::RecoveryInUse.error("..."), "RECOVERY_IN_USE"),
    ];
    for (original, expected) in cases {
        let error = original.context("CANCELLED: arbitrary localized text".into());
        assert_eq!(error::classify(&error), Some(expected));
        let packet = serde_json::to_value(CommandError::from(error)).unwrap();
        assert_eq!(packet["code"], expected);
        assert_eq!(packet["ok"], false);
        assert_eq!(packet["message"], "CANCELLED: arbitrary localized text");
        assert_eq!(packet["error"], packet["message"]);
        assert_eq!(packet["messageKey"], format!("file.{expected}"));
        assert!(packet.get("source").is_none());
    }
    assert_eq!(error::classify(&AppError::from("IO: arbitrary")), None);
    let bad = parse_manifest::<u32>(b"\nnull").unwrap_err();
    let packet = serde_json::to_value(CommandError::from(bad)).unwrap();
    assert_eq!(packet["detail"], serde_json::json!({"line": 2, "column": 4}));
    let sys = AppError::from(io::Error::from_raw_os_error(5)).context("read failed".into());
    let packet = serde_json::to_value(CommandError::from(sys)).unwrap();
    assert_eq!(packet["detail"], serde_json::json!({"osError": 5}));
}

#[test]
fn corrupt_archive_and_publication_conflicts_keep_diagnostic_causes() {
    let error = read_project(Cursor::new(b"not a zip archive")).unwrap_err();
    assert_eq!(error.code(), "CORRUPT_PROJECT");
    assert!(error.source().unwrap().is::<ZipError>());
    assert!(error.to_string().contains("无法解析工程压缩包"));
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("missing.pxp");
    let error = open_versioned_file(&path).unwrap_err().at_path(&path);
    assert_eq!(error.code(), "FILE_CHANGED");
    assert_eq!(error.downcast_ref::<io::Error>().unwrap().kind(), io::ErrorKind::NotFound);
    assert_eq!(error.to_string(), format!("{}: {FILE_CHANGED}", path.display()));
    let error = open_file_packet(&path).unwrap_err();
    assert_eq!((error.code(), error.to_string().as_str()), ("FILE_MISSING", FILE_MISSING));
    let bad = decode_project_packet(b"not a project").unwrap_err();
    assert_eq!(bad.code(), "CORRUPT_PROJECT");
    let mut header = PACKET_MAGIC.to_vec();
    header.extend_from_slice(&u32::MAX.to_le_bytes());
    assert_eq!(decode_project_packet(&header).unwrap_err().code(), "LIMIT_EXCEEDED");
}

#[test]
fn worker_panics_join_failures_and_poisoned_locks_fail_closed() {
    static EVENTS: AtomicU8 = AtomicU8::new(0);
    error::set_diagnostic_sink(|context| {
        let bit = match context {
            "file.worker.panic" => 1,
            "file.worker.join" => 2,
            "file.test.lock" => 4,
            _ => 0,
        };
        EVENTS.fetch_or(bit, Ordering::Relaxed);
    });
    let lock = Mutex::new(0);
    let _ = std::panic::catch_unwind(|| {
        let mut state = lock.lock().unwrap();
        *state = 1;
        panic!("sensitive test state");
    });
    let error = error::checked_lock(lock.lock(), "file.test.lock", "lock unavailable").unwrap_err();
    assert_eq!(error.code(), "INTERNAL");
    assert!(lock.is_poisoned());
    tauri::async_runtime::block_on(async {
        let failed: Result<(), CommandError> = run_file(|| panic!("sensitive panic payload")).await;
        // Bypass the closure guard to exercise Tauri's real JoinError path.
        let result = tauri::async_runtime::spawn_blocking(|| -> FileResult<()> {
            panic!("sensitive join payload")
        }).await;
        for error in [failed.unwrap_err(), joined_file(result).unwrap_err()] {
            let packet = serde_json::to_value(error).unwrap();
            assert_eq!(packet["code"], "INTERNAL");
            assert_eq!(packet["retryable"], false);
            assert!(!packet.to_string().contains("sensitive"));
        }
        let next: Result<u32, CommandError> = run_file(|| Ok(17)).await;
        assert_eq!(next.unwrap(), 17);
        let missing: Result<(), CommandError> =
            run_file(|| Err(io::Error::from(io::ErrorKind::NotFound).into())).await;
        assert_eq!(missing.unwrap_err().code, "FILE_MISSING");
    });
    assert_eq!(EVENTS.load(Ordering::Relaxed), 7);
}
