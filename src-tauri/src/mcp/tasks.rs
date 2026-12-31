//! A handle replaces the original reply, not the worker. Tasks share the
//! existing queues, shutdown signals and per-operation publication boundaries.
use super::*;
use std::{sync::OnceLock, time::Duration};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

pub(super) const EXTENSION: &str = "io.modelcontextprotocol/tasks";
const RETENTION: Duration = Duration::from_secs(300);
const MAX_TASKS: usize = 32;
const MAX_RESULT_BYTES: usize = 2 * 1024 * 1024;

pub(super) fn supported(params: &Value) -> bool {
    params["_meta"][wire::CAPS]["extensions"][EXTENSION].is_object()
}

pub(super) fn eligible(name: &str, params: &Value, args: &Value) -> bool {
    supported(params)
        && (matches!(name, "pixelpen_export" | "pixelpen_export_bmfont" | "pixelpen_batch_sync"
            | "pixelpen_run_macro" | "pixelpen_unify_assets")
            // Keep individual strokes synchronous. A final review can wait on
            // a person; require a durable desktop operation ID for reconciliation.
            || (name == "pixelpen_live_stream" && args["action"] == "finish"
                && args["operationId"].as_str().is_some_and(local::valid_id)))
}

fn timestamp() -> String {
    OffsetDateTime::now_utc()
        .format(&Rfc3339)
        .unwrap_or_else(|_| "1970-01-01T00:00:00Z".into())
}

struct Terminal {
    at: Instant,
    updated: String,
    // None means cancellation was confirmed, never a missing result.
    result: Option<Value>,
}

pub(super) struct Task {
    id: String,
    created: String,
    start: Instant,
    terminal: OnceLock<Terminal>,
}

impl Task {
    pub(super) fn new() -> Self {
        Self {
            id: uuid::Uuid::new_v4().to_string(),
            created: timestamp(),
            start: Instant::now(),
            terminal: OnceLock::new(),
        }
    }

    pub(super) fn finish(&self, call: &ToolCall, mut result: Value) {
        // Never hide partial publication or a lost Live receipt behind "cancelled".
        let cancelled = if call.live.is_some() {
            call.operation.stopped()
                && result["structuredContent"]["code"] == "CANCELLED"
                && result["structuredContent"]["retrySafe"] != false
        } else {
            call.operation.report("")["state"] == "cancelled"
        };
        if runtime::resident(&result) > MAX_RESULT_BYTES {
            let mut error = json!({"ok":false,"code":"PAYLOAD_TOO_LARGE","retrySafe":false,
                "error":"Task output exceeds the retention budget. Check the operation before retrying."});
            if let Some(id) = &call.local_id {
                error["operation"] = call.operation.report(id);
            }
            result = structured_error(&error);
        }
        wire::complete(&mut result);
        let _ = self.terminal.set(Terminal {
            at: Instant::now(),
            updated: timestamp(),
            result: (!cancelled).then_some(result),
        });
    }

    fn snapshot(&self, call: &ToolCall, include_result: bool) -> Value {
        let mut detail = json!({"taskId":self.id,"status":"working","createdAt":self.created,
            "lastUpdatedAt":self.created,"ttlMs":null,"pollIntervalMs":500});
        if let Some(done) = self.terminal.get() {
            detail["lastUpdatedAt"] = json!(done.updated);
            detail["ttlMs"] =
                json!((done.at.duration_since(self.start) + RETENTION).as_millis() as u64);
            if let Some(result) = &done.result {
                // An isError tool result is a completed RPC, not a protocol failure.
                detail["status"] = json!("completed");
                if include_result {
                    detail["result"] = result.clone();
                }
            } else {
                detail["status"] = json!("cancelled");
            }
        } else {
            let report = call.operation.report("");
            detail["statusMessage"] = match report["state"].as_str() {
                Some("queued" | "running" | "committing" | "cancelling") => report["state"].clone(),
                _ => json!("finalizing"),
            };
        }
        detail
    }
}

#[derive(Default)]
pub(super) struct Registry {
    entries: HashMap<String, Arc<ToolCall>>,
}

impl Registry {
    fn purge(&mut self) {
        self.entries.retain(|_, call| {
            call.task.as_ref().is_some_and(|task| {
                task.terminal
                    .get()
                    .is_none_or(|done| done.at.elapsed() < RETENTION)
            })
        });
    }

    pub(super) fn available(&mut self) -> bool {
        self.purge();
        self.entries.len() < MAX_TASKS
    }

    pub(super) fn diagnostics(&mut self) -> Value {
        self.purge();
        let active = self
            .entries
            .values()
            .filter(|call| {
                call.task
                    .as_ref()
                    .is_some_and(|task| task.terminal.get().is_none())
            })
            .count();
        json!({"active":active,"retained":self.entries.len()-active,"capacity":MAX_TASKS})
    }

    // The stdio reader is the only owner of the map. Publish the handle only
    // after admission, and insert it before acknowledging the original call.
    pub(super) fn publish(&mut self, call: &Arc<ToolCall>, task: &Task) -> Value {
        self.entries.insert(task.id.clone(), call.clone());
        let mut seed = task.snapshot(call, false);
        seed["resultType"] = json!("task");
        seed
    }

    pub(super) fn cancel_pending(&self, pools: &pool::Pools) {
        for call in self.entries.values() {
            if call
                .task
                .as_ref()
                .is_some_and(|task| task.terminal.get().is_none())
            {
                call.cancel();
                let _ = pools.withdraw(&call.operation);
            }
        }
    }

    pub(super) fn request(
        &mut self,
        method: &str,
        params: &Value,
        pools: &pool::Pools,
    ) -> Result<Value, (i32, &'static str)> {
        self.purge();
        let id = params["taskId"]
            .as_str()
            .ok_or((-32602, "Expected taskId."))?;
        let call = self
            .entries
            .get(id)
            .ok_or((-32602, "Unknown or expired taskId."))?;
        let task = call
            .task
            .as_ref()
            .ok_or((-32603, "Task state unavailable."))?;
        match method {
            "tasks/get" => Ok(task.snapshot(call, true)),
            "tasks/cancel" => {
                if task.terminal.get().is_none() {
                    call.cancel();
                    if let Some(pending) = pools
                        .withdraw(&call.operation)
                        .map_err(|_| (-32603, "Task withdrawal failed."))?
                    {
                        task.finish(&pending, tool_err("CANCELLED: Task withdrawn from queue."));
                    }
                }
                Ok(json!({}))
            }
            // All form exchanges currently finish *before* scheduling. Per
            // the extension, ignore responses for keys no longer outstanding.
            "tasks/update" if params["inputResponses"].is_object() => Ok(json!({})),
            "tasks/update" => Err((-32602, "Expected an inputResponses object.")),
            _ => Err((-32601, "Unknown task method.")),
        }
    }
}
