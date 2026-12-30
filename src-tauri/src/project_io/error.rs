//! Keep the display text used by the CLI separate from the disposition of a
//! failure. Only the command boundary serializes an error, never its source.
use std::{error::Error, fmt, io, sync::{LockResult, OnceLock}};

use serde::Serialize;
use zip::result::ZipError;

use super::{ManifestValidationError, RejectedManifest};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Kind {
    Io,
    PermissionDenied,
    FileMissing,
    FileChanged,
    RecoveryChanged,
    RecoveryInUse,
    Conflict,
    Unsupported,
    CorruptInput,
    CorruptProject,
    Limit,
    InvalidInput,
    InvalidArgs,
    Internal,
    Cancelled,
    Busy,
    // Non-file producers still have their own envelope / prefix adapters.
    External,
}

impl Kind {
    pub(crate) fn code(self) -> &'static str {
        match self {
            Self::Io => "IO",
            Self::PermissionDenied => "PERMISSION_DENIED",
            Self::FileMissing => "FILE_MISSING",
            Self::FileChanged => "FILE_CHANGED",
            Self::RecoveryChanged => "RECOVERY_CHANGED",
            Self::RecoveryInUse => "RECOVERY_IN_USE",
            Self::Conflict => "CONFLICT",
            Self::Unsupported => "UNSUPPORTED_FORMAT",
            Self::CorruptInput => "INPUT_CORRUPT",
            Self::CorruptProject => "CORRUPT_PROJECT",
            Self::Limit => "LIMIT_EXCEEDED",
            Self::InvalidInput | Self::External => "INVALID_INPUT",
            Self::InvalidArgs => "INVALID_ARGS",
            Self::Internal => "INTERNAL",
            Self::Cancelled => "CANCELLED",
            Self::Busy => "BUSY",
        }
    }

    pub(crate) fn error(self, message: impl Into<String>) -> AppError {
        AppError { kind: self, message: message.into(), source: None }
    }

    pub(crate) fn caused_by(
        self, message: impl Into<String>, source: impl Error + Send + Sync + 'static,
    ) -> AppError {
        AppError { kind: self, message: message.into(), source: Some(Box::new(source)) }
    }
}

#[derive(Debug)]
pub struct AppError {
    pub(crate) kind: Kind,
    message: String,
    source: Option<Box<dyn Error + Send + Sync>>,
}

impl AppError {
    pub(crate) fn code(&self) -> &'static str {
        self.kind.code()
    }

    pub(crate) fn external(source: impl Error + Send + Sync + 'static) -> Self {
        Kind::External.caused_by(source.to_string(), source)
    }

    /// A short read during decoding is malformed input. Do not apply this
    /// rule to encoder writes or to opening a missing/inaccessible file.
    pub(crate) fn decoding(source: image::ImageError) -> Self {
        if let image::ImageError::IoError(e) = &source
            && matches!(e.kind(), io::ErrorKind::UnexpectedEof | io::ErrorKind::InvalidData)
        {
            return Kind::CorruptInput.caused_by(source.to_string(), source);
        }
        source.into()
    }

    /// Adding a path or a rollback explanation must not alter the original code.
    pub(crate) fn context(mut self, message: String) -> Self {
        self.message = message;
        self
    }

    pub(crate) fn at_path(self, path: &std::path::Path) -> Self {
        let message = format!("{}: {self}", path.display());
        self.context(message)
    }

    pub(crate) fn downcast_ref<E: Error + 'static>(&self) -> Option<&E> {
        self.source.as_deref()?.downcast_ref()
    }
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl Error for AppError {
    fn source(&self) -> Option<&(dyn Error + 'static)> {
        let source = self.source.as_deref()?;
        // The rejected snapshot is a sidecar for lint. The decoding error
        // remains the immediate cause, just as for an invalid version header.
        if let Some(rejected) = source.downcast_ref::<RejectedManifest>() {
            return rejected.source();
        }
        Some(source)
    }
}

impl AsRef<dyn Error + 'static> for AppError {
    fn as_ref(&self) -> &(dyn Error + 'static) {
        // Lint inspects the original rejected data instead of reopening a path.
        if let Some(source) = self.source.as_deref()
            && (source.is::<ManifestValidationError>() || source.is::<RejectedManifest>())
        {
            return source;
        }
        self
    }
}

pub(crate) fn io_kind(error: &io::Error) -> Kind {
    match error.kind() {
        io::ErrorKind::Other if super::operation::stopped() => Kind::Cancelled,
        io::ErrorKind::NotFound => Kind::FileMissing,
        io::ErrorKind::PermissionDenied => Kind::PermissionDenied,
        io::ErrorKind::AlreadyExists => Kind::Conflict,
        _ => Kind::Io,
    }
}

fn zip_kind(error: &ZipError) -> Kind {
    match error {
        ZipError::Io(e) if !matches!(e.kind(), io::ErrorKind::InvalidData | io::ErrorKind::UnexpectedEof) => io_kind(e),
        ZipError::UnsupportedArchive(_) | ZipError::CompressionMethodNotSupported(_) => Kind::Unsupported,
        ZipError::DecompressedSizeLimitExceeded { .. } => Kind::Limit,
        _ => Kind::CorruptProject,
    }
}

fn image_kind(error: &image::ImageError) -> Kind {
    match error {
        image::ImageError::IoError(e) => io_kind(e),
        image::ImageError::Unsupported(_) => Kind::Unsupported,
        image::ImageError::Limits(_) => Kind::Limit,
        image::ImageError::Decoding(_) => Kind::CorruptInput,
        image::ImageError::Encoding(_) => Kind::Io,
        _ => Kind::InvalidInput,
    }
}

/// MCP uses the untouched error before constructing its compatible text mirror.
/// An unknown external error belongs to its existing protocol adapter.
pub(crate) fn classify(mut error: &(dyn Error + 'static)) -> Option<&'static str> {
    loop {
        if let Some(app) = error.downcast_ref::<AppError>() {
            if app.kind != Kind::External {
                return Some(app.code());
            }
        } else if let Some(e) = error.downcast_ref::<io::Error>() {
            return Some(io_kind(e).code());
        } else if let Some(e) = error.downcast_ref::<ZipError>() {
            return Some(zip_kind(e).code());
        } else if let Some(e) = error.downcast_ref::<image::ImageError>() {
            return Some(image_kind(e).code());
        } else if error.is::<ManifestValidationError>() || error.is::<RejectedManifest>() {
            return Some(Kind::CorruptProject.code());
        } else if error.is::<serde_json::Error>() {
            return Some(Kind::InvalidArgs.code());
        }
        error = error.source()?;
    }
}

macro_rules! from_source {
    ($source:ty, $kind:expr) => {
        impl From<$source> for AppError {
            fn from(source: $source) -> Self {
                let kind: Kind = ($kind)(&source);
                kind.caused_by(source.to_string(), source)
            }
        }
    };
}

from_source!(io::Error, io_kind);
from_source!(ZipError, zip_kind);
from_source!(image::ImageError, image_kind);
from_source!(serde_json::Error, |_| Kind::InvalidArgs);
from_source!(tempfile::PersistError, |e: &tempfile::PersistError| io_kind(&e.error));
from_source!(std::time::SystemTimeError, |_| Kind::Io);
from_source!(std::path::StripPrefixError, |_| Kind::InvalidInput);
from_source!(std::array::TryFromSliceError, |_| Kind::CorruptInput);
from_source!(std::num::TryFromIntError, |_| Kind::Limit);
from_source!(std::str::Utf8Error, |_| Kind::CorruptInput);
from_source!(std::string::FromUtf8Error, |_| Kind::CorruptInput);
from_source!(ManifestValidationError, |_| Kind::CorruptProject);
from_source!(RejectedManifest, |_| Kind::CorruptProject);

// Transitional conversions for FileResult users outside project IO. Never
// classify a localized string as a specific file error.
impl From<String> for AppError {
    fn from(message: String) -> Self { Kind::External.error(message) }
}

impl From<&str> for AppError {
    fn from(message: &str) -> Self { Kind::External.error(message) }
}

impl From<AppError> for String {
    fn from(error: AppError) -> Self { error.message }
}

#[derive(Debug)]
pub(super) struct ArchiveUpgrade(pub Vec<&'static str>);

impl fmt::Display for ArchiveUpgrade {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("PXP v1 requires explicit approval to upgrade to v2")
    }
}

impl Error for ArchiveUpgrade {}

// Only expose numeric diagnostics and fixed schema identifiers. Raw causes
// can include paths and project contents and stay on this side of IPC.
#[derive(Debug, Serialize)]
#[serde(untagged)]
enum CommandDetail {
    Json { line: usize, column: usize },
    System { #[serde(rename = "osError")] os_error: i32 },
    Upgrade { #[serde(rename = "archiveUpgrade")] features: Vec<&'static str> },
}

fn command_detail(error: &AppError) -> Option<CommandDetail> {
    let mut cause = error.source()?;
    loop {
        if let Some(upgrade) = cause.downcast_ref::<ArchiveUpgrade>() {
            return Some(CommandDetail::Upgrade { features: upgrade.0.clone() });
        }
        if let Some(json) = cause.downcast_ref::<serde_json::Error>() {
            if json.line() > 0 {
                return Some(CommandDetail::Json { line: json.line(), column: json.column() });
            }
        } else if let Some(io) = cause.downcast_ref::<io::Error>() {
            return io.raw_os_error().map(|os_error| CommandDetail::System { os_error });
        }
        cause = cause.source()?;
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CommandError {
    ok: bool,
    pub(crate) code: &'static str,
    pub(crate) message: String,
    error: String,
    message_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    detail: Option<CommandDetail>,
    retryable: bool,
}

impl From<AppError> for CommandError {
    fn from(error: AppError) -> Self {
        Self {
            ok: false,
            code: error.code(),
            message_key: format!("file.{}", error.code()),
            detail: command_detail(&error),
            retryable: matches!(error.kind, Kind::Io | Kind::Busy),
            message: error.message.clone(),
            error: error.message,
        }
    }
}

impl From<&str> for CommandError {
    fn from(message: &str) -> Self { Kind::InvalidInput.error(message).into() }
}

impl From<String> for CommandError {
    fn from(message: String) -> Self { Kind::InvalidInput.error(message).into() }
}

impl From<CommandError> for String {
    fn from(error: CommandError) -> Self {
        if error.code == "INTERNAL" {
            format!("INTERNAL: {}", error.message)
        } else {
            error.message
        }
    }
}

// Integration tests also compile project_io.rs as a stand-alone module,
// without main.rs or the desktop logging service.
static DIAGNOSTICS: OnceLock<fn(&str)> = OnceLock::new();

pub(crate) fn set_diagnostic_sink(sink: fn(&str)) {
    let _ = DIAGNOSTICS.set(sink);
}

pub(crate) fn internal(context: &'static str, message: &'static str) -> AppError {
    if let Some(record) = DIAGNOSTICS.get() {
        record(context);
    }
    Kind::Internal.error(message)
}

pub(crate) fn checked_lock<G>(
    result: LockResult<G>, context: &'static str, message: &'static str,
) -> Result<G, AppError> {
    match result {
        Ok(guard) => Ok(guard),
        // PoisonError owns the protected guard and cannot be sent to callers.
        Err(poisoned) => {
            drop(poisoned);
            Err(internal(context, message))
        }
    }
}
