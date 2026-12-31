//! The stdio transport can host both generations. Only a legacy initialize
//! may set connection defaults. Modern capabilities belong to one request.
use super::*;

pub(super) const VERSION: &str = "io.modelcontextprotocol/protocolVersion";
pub(super) const CLIENT: &str = "io.modelcontextprotocol/clientInfo";
pub(super) const CAPS: &str = "io.modelcontextprotocol/clientCapabilities";
const SERVER: &str = "io.modelcontextprotocol/serverInfo";

pub(super) fn identity() -> Value {
    json!({"name": "pixelpen", "version": env!("CARGO_PKG_VERSION")})
}

// Ship a local icon once at discovery, never on each stroke or poll.
fn icons() -> Value {
    use base64::{Engine, engine::general_purpose::STANDARD};
    let png = STANDARD.encode(include_bytes!("../../icons/32x32.png"));
    json!([{"src":format!("data:image/png;base64,{png}"), "mimeType":"image/png", "sizes":["32x32"]}])
}

pub(super) fn description() -> Value {
    let mut info = identity();
    info["title"] = json!("PixelPen");
    info["description"] = json!("Local pixel art, animation and materials with live draft review.");
    info["icons"] = icons();
    info
}

// Keep legacy catalog schemas as-is. Only clients using per-request
// capabilities can explicitly ask the user for missing canvas parameters.
pub(super) fn tools(result: &mut Value, modern: bool) {
    let Some(tools) = result.get_mut("tools").and_then(Value::as_array_mut) else {
        return;
    };
    for tool in tools {
        if tool["name"] == "pixelpen_live_stream" {
            tool["icons"] = icons();
        } else if modern && tool["name"] == "pixelpen_live_create" {
            let schema = &mut tool["inputSchema"];
            // Geometry and conditional frame requirements apply only after
            // the form has been answered. Preserve the original direct schema.
            let required = schema["required"].take();
            let all = schema
                .as_object_mut()
                .and_then(|s| s.remove("allOf"))
                .unwrap_or_else(|| json!([]));
            schema["required"] = json!(["intent"]);
            schema["properties"]["askUser"] = json!({
                "type":"boolean",
                "description":"Only if the user asked to draw or create and canvas settings are unclear. With form elicitation, ask for kind, size and frames before creation. Never bypass desktop review."
            });
            schema["if"] = json!({"required":["askUser"],"properties":{"askUser":{"const":true}}});
            schema["then"] = json!({
                "if":{"properties":{"intent":{"const":"firstDrawing"}}},
                "then":{"properties":{"expectedTabIds":{"maxItems":0}}}
            });
            schema["else"] = json!({"required":required, "allOf":all});
        }
    }
}

pub(super) fn discovery() -> Value {
    json!({
        "supportedVersions": [MODERN_PROTOCOL_VERSION],
        "capabilities":{"tools":{}, "resources":{}, "extensions":{(tasks::EXTENSION):{}}},
        "instructions":INSTRUCTIONS,
    })
}

pub(super) fn modern(method: &str, params: &Value, id: &Value) -> Result<bool, Value> {
    let meta = &params["_meta"];
    let invalid = |reason: &str| jsonrpc_error(id.clone(), -32602, reason.into());
    let Some(v) = meta.get(VERSION) else {
        if method == "server/discover"
            || method.starts_with("tasks/")
            || meta.get(CAPS).is_some()
            || meta.get(CLIENT).is_some()
        {
            return Err(invalid(
                "Include io.modelcontextprotocol/protocolVersion in params._meta.",
            ));
        }
        return Ok(false);
    };
    let Some(version) = v.as_str().filter(|s| !s.is_empty() && s.len() <= 64) else {
        return Err(invalid(
            "Expected a protocol version string in params._meta.",
        ));
    };
    if version != MODERN_PROTOCOL_VERSION {
        let mut err = jsonrpc_error(id.clone(), -32022, "Unsupported protocol version".into());
        err["error"]["data"] = json!({"supported":[MODERN_PROTOCOL_VERSION], "requested":version});
        return Err(err);
    }
    if matches!(method, "initialize" | "ping" | "logging/setLevel") {
        return Err(jsonrpc_error(
            id.clone(),
            -32601,
            format!("Method not found: {method}"),
        ));
    }
    if !meta[CAPS].is_object() {
        return Err(invalid(
            "Include io.modelcontextprotocol/clientCapabilities in params._meta.",
        ));
    }
    if meta
        .get(CLIENT)
        .is_some_and(|c| !c["name"].is_string() || !c["version"].is_string())
    {
        return Err(invalid("Expected clientInfo.name and clientInfo.version."));
    }
    Ok(true)
}

pub(super) fn tool_name(params: &Value, strict: bool) -> Result<&str, &'static str> {
    let name = tool_call_name(params)?;
    if strict
        && !TOOLS_CATALOG
            .as_array()
            .is_some_and(|list| list.iter().any(|tool| tool["name"] == name))
    {
        return Err("Unknown tool. Use tools/list to check supported names.");
    }
    Ok(name)
}

pub(super) fn complete(result: &mut Value) {
    if result.get("resultType").is_none() {
        result["resultType"] = json!("complete");
    }
    result["_meta"][SERVER] = identity();
}
