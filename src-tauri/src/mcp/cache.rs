//! Freshness hints for complete 2026-07-28 results. Never retain request data or
//! tool output here. The client owns the cache, keyed by method and parameters.
use serde_json::Value;

use crate::art_guide;

// The catalogs and embedded documents are fixed for this process. Keep the
// window short across stdio restarts, where a new build may use the same URIs.
const STATIC_TTL_MS: u64 = 5 * 60 * 1000;
const GUIDE_VERSION: &str = "com.pixel-pen.studio/guideVersion";

fn guide_uri(uri: &str) -> bool {
    match uri {
        "pixelpen://guide" | "pixelpen://guide-en" => true,
        _ => uri
            .strip_prefix("pixelpen://guide/")
            .or_else(|| uri.strip_prefix("pixelpen://guide-en/"))
            .is_some_and(|topic| art_guide::TOPICS.iter().any(|&(key, _)| key == topic)),
    }
}

fn sort_list(result: &mut Value, field: &str, key: &str) {
    if let Some(items) = result.get_mut(field).and_then(Value::as_array_mut) {
        items.sort_by(|a, b| a[key].as_str().cmp(&b[key].as_str()));
    }
}

/// Called after wire::complete, leaving legacy and interim results untouched.
pub(super) fn annotate(method: &str, params: &Value, result: &mut Value) {
    if result["resultType"] != "complete" {
        return;
    }
    let mut ttl = STATIC_TTL_MS;
    match method {
        "server/discover" => {}
        "tools/list" => sort_list(result, "tools", "name"),
        "prompts/list" => sort_list(result, "prompts", "name"),
        "resources/list" => sort_list(result, "resources", "uri"),
        "resources/templates/list" => sort_list(result, "resourceTemplates", "uriTemplate"),
        "resources/read" => match params["uri"].as_str() {
            Some("pixelpen://schema") => {}
            Some(uri) if guide_uri(uri) => {
                result["_meta"][GUIDE_VERSION] = art_guide::guide_version().into();
            }
            // Diagnostics and future dynamic resources must be re-read.
            _ => ttl = 0,
        },
        _ => return,
    }
    if matches!(
        method,
        "server/discover" | "resources/list" | "resources/templates/list"
    ) {
        result["_meta"][GUIDE_VERSION] = art_guide::guide_version().into();
    }
    // Retry inputs are outside the cache key. Complete results still need
    // both fields even when they must be immediately stale.
    if params.get("inputResponses").is_some() || params.get("requestState").is_some() {
        ttl = 0;
    }
    result["ttlMs"] = ttl.into();
    result["cacheScope"] = "private".into();
}
