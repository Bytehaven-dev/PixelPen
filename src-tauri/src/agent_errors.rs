//! Stable error codes shared by MCP, the live bridge and the editor. Keep old entries
//! in order and append new ones with a description. Regenerate the TypeScript contract
//! and docs/error-codes.md with `node scripts/error-codes.mjs --write`.
use serde_json::{json, Value};

pub const ERROR_CODES: &[&str] = &[
    "REVISION_CONFLICT", // 目标版本已变化。重新检查同一标签的版本和内容。
    "OUT_OF_ORDER", // 流步骤序号不匹配。核对已确认的 nextSeq。
    "CANCELLED", // 操作已取消。停止发送后续步骤。
    "DRAFT_SAVE_FAILED", // 草稿保存失败。检查草稿状态和存储空间。
    "DRAFT_CLEAR_FAILED", // 草稿清理失败。确认恢复副本的状态。
    "READ_ONLY", // 当前目标只读。
    "WRITE_SCOPE", // 请求超出已授权的写入范围。
    "BUSY", // 编辑器或工作队列正忙。先确认请求是否被接收。
    "EXPIRED", // 请求、授权或流已过期。重新确认目标状态。
    "TARGET_MISMATCH", // 请求的目标与实际目标不一致。
    "TAB_NOT_FOUND", // 指定标签已关闭或不存在。
    "EDIT_REJECTED", // 编辑器拒绝应用该操作。
    "NO_BASELINE", // 缺少用于对比的基准版本。
    "NOT_FOUND", // 请求的资源、工具或端点不存在。
    "PAYLOAD_TOO_LARGE", // 请求或响应超过传输大小限制。
    "DESKTOP_UNAVAILABLE", // 无法连接桌面端。检查应用和会话状态。
    "INVALID_ARGS", // 请求参数缺失、类型错误或组合无效。
    "TIMEOUT", // 等待超时。先检查操作状态。
    "ERROR", // 兼容兜底。未注册的旧式前缀保存在 details.rawCode。
    "UNKNOWN", // 操作结果尚无法确定。请勿自动重放写入。
    "PENDING", // 操作尚未完成。使用原 operationId 查询状态。
    "OPERATION_CONFLICT", // 同一 operationId 已用于另一请求。
    "HISTORY_FULL", // 本地操作记录已满，无法接收新操作。
    "UNAUTHORIZED", // 请求缺少有效的会话凭据。
    "FORBIDDEN", // 请求来源或访问策略不允许该操作。
    "STREAM_CACHE_MISS", // 增量所需的流缓存不可用。桌面桥接可回退到完整数据包。
    "INVALID_RESPONSE", // 返回数据不符合协议。
    "INTERNAL", // 内部执行失败。保留当前工作并检查诊断信息。
    "IO", // 文件或设备读写失败。
    "PERMISSION_DENIED", // 操作系统拒绝访问。
    "LOCKED", // 目标已被锁定。
    "CONFLICT", // 请求与现有文件或状态冲突。
    "FILE_CHANGED", // 文件在磁盘上已被修改。比较版本后再保存。
    "FILE_MISSING", // 预期存在的文件已找不到。
    "RECOVERY_CHANGED", // 恢复副本已变化。刷新列表后重新选择。
    "RECOVERY_IN_USE", // 恢复副本正在使用中。
    "INPUT_CORRUPT", // 输入文件内容损坏或不完整。
    "UNSUPPORTED_FORMAT", // 不支持该文件或数据格式。
    "CORRUPT_PROJECT", // 工程数据不完整或不一致。请检查原件和恢复副本。
    "LIMIT_EXCEEDED", // 输入尺寸、数量或资源需求超过上限。
    "INVALID_INPUT", // 输入内容未通过校验。
    "EXPORT_FAILED", // 导出失败，旧版报告未提供更具体的原因。查看失败预设的错误文本。
    "BATCH_FAILED", // 批处理中至少一项失败，旧版报告未提供更具体的原因。检查分项结果。
    "MCP_VERSION_MISMATCH", // 桌面端与 MCP 版本不同。检查启动路径，重连并刷新工具列表。出现在 connectionNotice 中时仅为提示，状态查询已成功。
];

pub fn is_known(code: &str) -> bool {
    ERROR_CODES.contains(&code)
}

/// Recognize the legacy wire syntax without treating arbitrary tokens as codes.
fn prefix(message: &str) -> Option<(&str, &str)> {
    let (head, rest) = message.split_once(':')?;
    let head = head.trim();
    ((2..=40).contains(&head.len())
        && head.bytes().all(|b| b.is_ascii_uppercase() || b == b'_' || b.is_ascii_digit())
        && head.bytes().any(|b| b.is_ascii_uppercase()))
        .then(|| (head, rest.trim_start()))
}

/// Split legacy messages. Unknown uppercase tokens map to ERROR, and ordinary
/// text (including Windows drive paths) is left intact with no inferred code.
pub fn split_code(message: &str) -> (Option<&str>, &str) {
    match prefix(message) {
        Some((head, rest)) => (Some(if is_known(head) { head } else { "ERROR" }), rest),
        None => (None, message),
    }
}

/// Keep the legacy token at the front until the final envelope can validate it
/// and preserve an unrecognized spelling in details.rawCode.
pub(crate) fn with_context(message: &str, context: std::fmt::Arguments<'_>) -> String {
    match prefix(message) {
        Some((head, rest)) => format!("{head}: {context}{rest}"),
        None => format!("{context}{message}"),
    }
}

/// Older file and macro paths can still send a whole sentinel as a message.
fn legacy_code(message: &str) -> Option<&str> {
    match message {
        "PIXELPEN_FILE_CHANGED" => Some("FILE_CHANGED"),
        "PIXELPEN_FILE_MISSING" => Some("FILE_MISSING"),
        "PIXELPEN_RECOVERY_CHANGED" => Some("RECOVERY_CHANGED"),
        "PIXELPEN_RECOVERY_IN_USE" => Some("RECOVERY_IN_USE"),
        _ => prefix(message).map(|(head, _)| head),
    }
}

/// Validate a structured failure in place. Prefer its explicit code to any
/// prefix in the display text. Also accepts individual rows of batch reports.
pub(crate) fn normalize_code(payload: &mut Value, fallback: &str) {
    let explicit = payload["code"].as_str().filter(|code| !code.is_empty());
    let code = explicit.or_else(|| legacy_code(payload["error"].as_str()?)).unwrap_or(fallback);
    if is_known(code) {
        if explicit.is_none() {
            payload["code"] = json!(code);
        }
        return;
    }
    let raw = json!(code);
    payload["code"] = json!("ERROR");
    let details = &mut payload["details"];
    if !details.is_object() && !details.is_null() {
        *details = json!({"value": details.take()});
    }
    details["rawCode"] = raw;
}

/// `{"ok":false,"code":"...","error":"<original message>"}`.
/// The original message stays intact so agents that match its text keep working.
pub fn envelope(message: &str, fallback: &str) -> Value {
    let mut payload = json!({ "ok": false, "error": message });
    normalize_code(&mut payload, fallback);
    payload
}

/// Same envelope for an error string that already includes its code prefix.
pub fn coded(message: &str) -> Value {
    envelope(message, "ERROR")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn known_prefixes_become_codes_without_losing_the_message() {
        assert_eq!(split_code("CANCELLED: stop"), (Some("CANCELLED"), "stop"));
        assert_eq!(split_code("REVISION_CONFLICT: got 2"), (Some("REVISION_CONFLICT"), "got 2"));
        assert_eq!(split_code("普通错误: 不是代码"), (None, "普通错误: 不是代码"));
        assert_eq!(split_code("http://example"), (None, "http://example"));
        assert_eq!(split_code("no colon"), (None, "no colon"));
        assert_eq!(split_code("A: too short"), (None, "A: too short"));
        assert_eq!(
            coded("OUT_OF_ORDER: Expected seq 2."),
            json!({"ok": false, "code": "OUT_OF_ORDER", "error": "OUT_OF_ORDER: Expected seq 2."})
        );
        assert_eq!(
            envelope("未找到工程。", "NOT_FOUND"),
            json!({"ok": false, "code": "NOT_FOUND", "error": "未找到工程。"})
        );
    }

    #[test]
    fn only_registered_codes_can_cross_the_wire() {
        for (i, code) in ERROR_CODES.iter().copied().enumerate() {
            assert!(!ERROR_CODES[..i].contains(&code), "duplicate code {code}");
            assert!(is_known(code));
            let message = format!("{code}: 任意文本: detail");
            assert_eq!(split_code(&message), (Some(code), "任意文本: detail"));
            assert_eq!(coded(&message), json!({"ok":false,"code":code,"error":message}));
        }
        assert!(!is_known("FOO"));
        assert_eq!(split_code("FOO: bar"), (Some("ERROR"), "bar"));
        for message in ["FOO: bar", " FOO :  bar", "FOO: EXPIRED: later"] {
            let expected = json!({
                "ok":false, "code":"ERROR", "error":message, "details":{"rawCode":"FOO"}
            });
            assert_eq!(coded(message), expected);
            assert_eq!(envelope(message, "INVALID_ARGS"), expected);
        }
        assert_eq!(envelope("plain", "FOO")["code"], "ERROR");
        assert_eq!(coded("PIXELPEN_FILE_CHANGED")["code"], "FILE_CHANGED");
        assert_eq!(coded("old PIXELPEN_FILE_CHANGED")["code"], "ERROR");
        for plain in ["C:\\image.png", "123: test", "bad: error", "A: error", "无效: BUSY: later"] {
            assert_eq!(split_code(plain), (None, plain));
            assert_eq!(envelope(plain, "INVALID_ARGS"), json!({
                "ok":false, "code":"INVALID_ARGS", "error":plain
            }));
        }
        let wrapped = with_context("FOO: bar", format_args!("Op #2 执行失败："));
        assert_eq!(coded(&wrapped)["details"]["rawCode"], "FOO");
    }
}
