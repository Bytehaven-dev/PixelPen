use std::ffi::OsString;

// A release smoke test must use the same executable for every CLI and MCP request.
pub fn bin() -> OsString {
    std::env::var_os("PIXELPEN_QA_EXE")
        .unwrap_or_else(|| env!("CARGO_BIN_EXE_pixelpen").into())
}
