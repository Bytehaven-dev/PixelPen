//! A process-local operation ID has a separate namespace from a desktop ID.
//! Never evict an ID and silently replay a write within the same process.
use super::*;

const MAX_RECORDS: usize = 512;
const MAX_SIGNATURE_BYTES: usize = 32 * 1024 * 1024;
pub(super) const PREFIX: &str = "local.";

pub(super) fn valid_id(id: &str) -> bool {
    (1..=96).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

#[derive(Default)]
pub(super) struct Registry {
    entries: HashMap<String, (Vec<u8>, Arc<Operation>)>,
    bytes: usize,
}

impl Registry {
    // The input loop is the only registry owner. Workers only see Operation.
    // Compare canonical JSON bytes, excluding JSON-RPC transport metadata.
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
        let Ok(signature) = serde_json::to_vec(&(name, &*args)) else {
            crate::diagnostics::record("mcp.local.signature.failed");
            return Err(tool_err(
                "INTERNAL: Could not reserve a local operation ID.",
            ));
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
                    tool_ok_json(&receipt)
                }
            } else {
                tool_err(
                    "OPERATION_CONFLICT: This local operationId already belongs to a different request.",
                )
            });
        }
        if self.entries.len() == MAX_RECORDS || self.bytes + signature.len() > MAX_SIGNATURE_BYTES {
            return Err(structured_error(&json!({
                "ok":false,"code":"HISTORY_FULL","admitted":false,"retrySafe":false,
                "error":"Local operation history is full. Check existing outcomes before starting a new MCP session."
            })));
        }
        self.bytes += signature.len();
        self.entries.insert(id.into(), (signature, op.clone()));
        Ok(Some(id.into()))
    }

    pub(super) fn unreserve(&mut self, id: &str) {
        if let Some((signature, _)) = self.entries.remove(id) {
            self.bytes -= signature.len();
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
