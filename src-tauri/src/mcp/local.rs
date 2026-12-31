//! A process-local operation ID has a separate namespace from a desktop ID.
//! Never evict an ID and silently replay a write within the same process.
use super::*;
use std::collections::hash_map::{DefaultHasher, RandomState};
use std::hash::{BuildHasher, Hasher};

const MAX_RECORDS: usize = 512;
const MAX_SIGNATURE_BYTES: usize = 32 * 1024 * 1024;
pub(super) const PREFIX: &str = "local.";

pub(super) fn valid_id(id: &str) -> bool {
    (1..=96).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct SignatureDigest {
    len: u64,
    hash_a: u64,
    hash_b: u64,
}

struct DigestWriter<H1, H2> {
    len: u64,
    h1: H1,
    h2: H2,
}

impl<H1: Hasher, H2: Hasher> Write for DigestWriter<H1, H2> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.len = self.len.saturating_add(buf.len() as u64);
        self.h1.write(buf);
        self.h2.write(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[derive(Default)]
pub(super) struct Registry {
    key: RandomState,
    entries: HashMap<String, (SignatureDigest, Arc<Operation>)>,
    bytes: usize,
}

impl Registry {
    // The input loop is the only registry owner. Workers only see Operation.
    // Stream canonical JSON into a fixed-size 128-bit digest + byte length so
    // large ops never retain multi-megabyte request buffers in RAM.
    pub(super) fn reserve(
        &mut self,
        name: &str,
        args: &mut Value,
        op: &Arc<Operation>,
    ) -> Result<Option<String>, Value> {
        let Some(value) = args.as_object_mut().and_then(|m| m.remove("operationId")) else {
            return Ok(None);
        };
        let Some(id) = value
            .as_str()
            .filter(|s| valid_id(s) && s.starts_with(PREFIX) && s.len() > PREFIX.len())
        else {
            return Err(tool_err(
                "INVALID_ARGS: Use a local. operationId followed by a unique suffix (up to 96 ASCII characters in total).",
            ));
        };
        // serde_json may be built with preserve_order by a UI dependency.
        // Matching object keys out of order is safe, arrays stay positional.
        args.sort_all_objects();
        let mut writer = DigestWriter {
            len: 0,
            h1: self.key.build_hasher(),
            h2: DefaultHasher::new(),
        };
        if serde_json::to_writer(&mut writer, &(name, &*args)).is_err() {
            crate::diagnostics::record("mcp.local.signature.failed");
            return Err(tool_err(
                "INTERNAL: Could not reserve a local operation ID.",
            ));
        }
        let signature = SignatureDigest {
            len: writer.len,
            hash_a: writer.h1.finish(),
            hash_b: writer.h2.finish(),
        };
        if let Some((prior, existing)) = self.entries.get(id) {
            return Err(if prior == &signature {
                let mut receipt = existing.report(id);
                if matches!(
                    receipt["state"].as_str(),
                    Some("failed" | "partial" | "cancelled" | "unknown")
                ) {
                    receipt["ok"] = Value::Bool(false);
                    receipt["code"] = receipt["errorCode"]
                        .as_str()
                        .map_or_else(|| json!("UNKNOWN"), |code| json!(code));
                    receipt["error"] = json!(
                        "Previous operation did not complete successfully. Check committed units before proceeding."
                    );
                    structured_error(&receipt)
                } else {
                    tool_ok_owned(receipt)
                }
            } else {
                tool_err(
                    "OPERATION_CONFLICT: This local operationId already belongs to a different request.",
                )
            });
        }
        let entry_bytes = std::mem::size_of::<SignatureDigest>();
        if self.entries.len() == MAX_RECORDS || self.bytes + entry_bytes > MAX_SIGNATURE_BYTES {
            return Err(structured_error(&json!({
                "ok":false,"code":"HISTORY_FULL","admitted":false,"retrySafe":false,
                "error":"Local operation history is full. Check existing outcomes before starting a new MCP session."
            })));
        }
        self.bytes += entry_bytes;
        self.entries.insert(id.into(), (signature, op.clone()));
        Ok(Some(id.into()))
    }

    pub(super) fn unreserve(&mut self, id: &str) {
        if self.entries.remove(id).is_some() {
            self.bytes = self.bytes.saturating_sub(std::mem::size_of::<SignatureDigest>());
        }
    }

    pub(super) fn find(&self, id: &str) -> Option<&Arc<Operation>> {
        self.entries.get(id).map(|(_, op)| op)
    }

    pub(super) fn diagnostics(&self) -> Value {
        json!({"count":self.entries.len(),"bytes":self.bytes,
               "capacity":MAX_RECORDS,"maxBytes":MAX_SIGNATURE_BYTES})
    }
}
