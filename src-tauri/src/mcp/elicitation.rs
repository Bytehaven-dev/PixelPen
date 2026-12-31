//! A form is a preflight for live_create. Only a matching, accepted retry
//! proceeds to the normal write lane, desktop tab checks and GUI approval.
use super::{local, runtime, tool_err, wire};
use crate::schema::{MAX_FRAMES, MAX_SIDE};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::hash::{BuildHasher, RandomState};
use std::time::{Duration, Instant};
use uuid::Uuid;

const CREATE: &str = "pixelpen_live_create";
const FIELDS: [&str; 4] = ["kind", "width", "height", "frames"];
const MAX_PENDING: usize = 32;
const MAX_INPUT: usize = 16 * 1024;
const LIFETIME: Duration = Duration::from_secs(300);
const INVALID: &str = "INVALID_ARGS: Invalid canvas form response. No project was created.";
const UNSUPPORTED: &str = "INVALID_ARGS: This client does not support MCP 2026-07-28 form elicitation. Ask the user directly for the project kind, width, height and animation frame count, then remove askUser before calling again.";

// Only the stdio session that issued a random handle can redeem it. Client
// metadata helps match retries within that session, it is not authentication.
#[derive(Default)]
pub(super) struct Pending {
    keys: [RandomState; 2],
    entries: HashMap<String, Entry>,
}

struct Entry {
    expires: Instant,
    binding: [u64; 2],
    first_id: u64,
}

impl Pending {
    pub(super) fn prepare(
        &mut self,
        name: &str,
        params: &Value,
        args: &mut Value,
        modern: bool,
        id: &Value,
    ) -> Option<Value> {
        let retry = params.get("requestState").is_some() || params.get("inputResponses").is_some();
        if !retry {
            if name != CREATE {
                return None;
            }
            if args.get("inputResponses").is_some() || args.get("requestState").is_some() {
                return Some(tool_err(INVALID));
            }
            match args.get("askUser")? {
                Value::Bool(false) => {
                    args.as_object_mut()?.remove("askUser");
                    return None;
                }
                Value::Bool(true) => {}
                _ => return Some(tool_err("INVALID_ARGS: askUser must be a boolean.")),
            }
        }

        // Consume even malformed replies, including a retry stripped of
        // askUser or routed to another tool. Never turn a reply into a new call.
        let now = Instant::now();
        self.expire(now);
        let previous = params["requestState"]
            .as_str()
            .filter(|s| s.len() == 36)
            .and_then(|s| self.entries.remove(s));
        if retry && previous.is_none() {
            return Some(tool_err(
                "EXPIRED: Missing, invalid, expired or already used canvas requestState. Do not replay this call.",
            ));
        }
        let meta = &params["_meta"];
        // An empty elicitation object is the protocol's implicit form mode.
        if !modern
            || !meta[wire::CAPS]["elicitation"]
                .as_object()
                .is_some_and(|m| m.is_empty() || m.get("form").is_some_and(Value::is_object))
        {
            return Some(tool_err(UNSUPPORTED));
        }
        // Limit work before hashing. Value hashes ignore object key order,
        // but preserve array order and types. No raw arguments or clientInfo
        // are retained in the table or carried in the opaque state.
        if runtime::resident(args) + runtime::resident(&meta[wire::CLIENT]) > MAX_INPUT {
            return Some(tool_err(
                "PAYLOAD_TOO_LARGE: Canvas form inputs exceed 16 KiB.",
            ));
        }
        let original = (&*args, meta.get(wire::CLIENT));
        let binding = self.keys.each_ref().map(|key| key.hash_one(original));
        // A retry is an independent JSON-RPC request. Keep type distinctions
        // (1 vs "1") without keeping client-provided request strings.
        let request_id = self.keys[0].hash_one(id);
        if let Some(entry) = previous {
            if name != CREATE || entry.binding != binding {
                return Some(tool_err(INVALID));
            }
            if request_id == entry.first_id {
                return Some(tool_err(
                    "INVALID_ARGS: A form reply requires a new JSON-RPC request ID. The form has expired.",
                ));
            }
            return accept(args, &params["inputResponses"]).err().map(tool_err);
        }
        if self.entries.len() >= MAX_PENDING {
            return Some(tool_err(
                "BUSY: Too many unanswered canvas forms. No project was created.",
            ));
        }
        if args.get("operationId").is_some_and(|v| {
            !v.as_str()
                .is_some_and(|id| local::valid_id(id) && !id.starts_with(local::PREFIX))
        }) {
            return Some(tool_err(
                "INVALID_ARGS: Supply a valid live operationId or omit it.",
            ));
        }
        let english = meta["openai/locale"]
            .as_str()
            .and_then(|locale| locale.get(..2))
            .is_some_and(|s| s.eq_ignore_ascii_case("en"));
        let Some(form) = form(args, english) else {
            return Some(tool_err(
                "INVALID_ARGS: Check the creation intent, expected tabs and canvas defaults before asking the user.",
            ));
        };
        let state = Uuid::new_v4().to_string();
        self.entries.insert(
            state.clone(),
            Entry {
                expires: now + LIFETIME,
                binding,
                first_id: request_id,
            },
        );
        Some(json!({
            "resultType":"input_required", "requestState":state,
            "inputRequests":{"canvas":{"method":"elicitation/create","params":form}}
        }))
    }

    pub(super) fn expire(&mut self, now: Instant) {
        self.entries.retain(|_, entry| entry.expires > now);
    }
}

fn kinds(args: &Value) -> &'static [&'static str] {
    match (args.get("fps"), args.get("tileSize")) {
        (None, None) => &["sprite", "animation", "material3d"],
        (Some(_), None) => &["sprite", "animation"],
        (None, Some(_)) => &["material3d"],
        (Some(_), Some(_)) => &[],
    }
}

fn valid_field(key: &str, value: &Value, choices: &[&str]) -> bool {
    match key {
        "kind" => value.as_str().is_some_and(|s| choices.contains(&s)),
        "width" | "height" => value
            .as_u64()
            .is_some_and(|n| (1..=MAX_SIDE as u64).contains(&n)),
        "frames" => value
            .as_u64()
            .is_some_and(|n| (1..=MAX_FRAMES as u64).contains(&n)),
        _ => false,
    }
}

fn form(args: &Value, english: bool) -> Option<Value> {
    if [
        "path",
        "outputPath",
        "tabId",
        "expectedRevision",
        "streamId",
    ]
    .iter()
    .any(|&key| args.get(key).is_some())
    {
        return None;
    }
    let first = match args["intent"].as_str()? {
        "firstDrawing" => true,
        "newProject" => false,
        _ => return None,
    };
    if let Some(tabs) = args.get("expectedTabIds") {
        let ids = tabs.as_array()?;
        if (first && !ids.is_empty()) || ids.iter().any(|id| !id.is_string()) {
            return None;
        }
    }
    let choices = kinds(args);
    if choices.is_empty() {
        return None;
    }
    let label = |zh: &'static str, en: &'static str| if english { en } else { zh };
    let mut properties = json!({
        "kind":{"type":"string","title":label("创作类型","Project type"),"enum":choices,
            "description":label("sprite 为静态图，animation 为动画，material3d 为 3D 材质。",
                "Choose sprite for a still image, animation for multiple frames or material3d for a 3D material.")},
        "width":{"type":"integer","title":label("宽度（像素）","Width (pixels)"),"minimum":1,"maximum":MAX_SIDE},
        "height":{"type":"integer","title":label("高度（像素）","Height (pixels)"),"minimum":1,"maximum":MAX_SIDE},
        "frames":{"type":"integer","title":label("帧数","Frame count"),"minimum":1,"maximum":MAX_FRAMES,
            "description":label("动画必填。静态图和 3D 材质请留空。",
                "Required for animation. Leave blank for a still image or 3D material.")}
    });
    for key in FIELDS {
        if let Some(value) = args.get(key) {
            if !valid_field(key, value, choices) {
                return None;
            }
            properties[key]["default"] = value.clone();
        }
    }
    Some(json!({
        "mode":"form",
        "message":label("请确认 PixelPen 新画布的设置。提交后仍需通过桌面端的检查和确认。",
            "Review the new PixelPen canvas settings. Desktop checks and approval still apply."),
        "requestedSchema":{"type":"object","properties":properties,"required":["kind","width","height"]}
    }))
}

fn accept(args: &mut Value, responses: &Value) -> Result<(), &'static str> {
    if responses.as_object().is_none_or(|map| map.len() != 1) {
        return Err(INVALID);
    }
    let reply = &responses["canvas"];
    match reply["action"].as_str() {
        Some("cancel" | "decline") => {
            return Err(
                "CANCELLED: The user cancelled or declined the canvas form. Stop without creating a project.",
            );
        }
        Some("accept") if reply.as_object().is_some_and(|map| map.len() == 2) => {}
        _ => return Err(INVALID),
    }
    let values = reply["content"].as_object().ok_or(INVALID)?;
    let choices = kinds(args);
    if !["kind", "width", "height"]
        .iter()
        .all(|&k| values.contains_key(k))
        || !values.iter().all(|(k, v)| valid_field(k, v, choices))
        || (values["kind"] == "animation") != values.contains_key("frames")
    {
        return Err(INVALID);
    }
    // A switch away from animation must also clear its prior frame count.
    let fields = args.as_object_mut().ok_or(INVALID)?;
    fields.remove("askUser");
    fields.remove("frames");
    fields.extend(values.clone());
    Ok(())
}
