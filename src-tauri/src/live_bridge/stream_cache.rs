//! Confirmed per-stream projects let raster-only append steps omit a full PXP1
//! snapshot. A missing or evicted entry is reported before the pending request
//! is touched, so the editor can safely retry with the full packet.
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::Value;

use crate::project_io::FileResult;
use crate::schema::Project;

pub(super) const COMPACT_FORMAT: &str = "pixelpen-stream-base-v1";
const STREAM_CACHE_TTL: Duration = Duration::from_secs(30 * 60);
const MAX_CACHED_STREAMS: usize = 8;
// Bound total retained pixel and tile storage as well as the number of
// manifests. A larger document still works through a full IPC snapshot.
const MAX_CACHED_BYTES: usize = 128 * 1024 * 1024;

pub(super) type StreamProject = Project<Arc<[u8]>>;

/// Materialize the IPC bytes once. Structural setup can also convert an
/// owned result here before the first raster append.
pub(super) fn share<P: Into<Arc<[u8]>>>(project: Project<P>) -> StreamProject {
    StreamProject {
        manifest: project.manifest,
        cel_store: project.cel_store.into_iter().map(|(k, v)| (k, v.into())).collect(),
        tilemap_store: project.tilemap_store,
        tile_pixel_store: project.tile_pixel_store.into_iter().map(|(k, v)| (k, v.into())).collect(),
    }
}

pub(super) enum Input {
    Full(Box<Project>),
    Raster(Arc<StreamProject>),
}

impl Input {
    pub fn owned(self) -> FileResult<Project> {
        match self {
            Self::Full(project) => Ok(*project),
            Self::Raster(_) => Err("INVALID_ARGS: A raster base cannot run a non-stream command.".into()),
        }
    }
}

/// Header-only replacement for a full stream request body. The pending HTTP
/// action and operation list stay on the Rust side; only the previous document
/// is referenced by stream identity.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct StreamBaseRequest {
    pub format: String,
    pub request_id: String,
    pub tab_id: String,
    pub path: Option<String>,
    pub revision: u64,
    pub animate: bool,
    pub stream_delta: bool,
    pub stream_id: String,
    pub seq: Option<u32>,
    pub write_scope: Option<crate::agent_ops::WriteScope>,
    pub brush_plan: Option<Vec<crate::agent_ops::BrushSpec>>,
}

/// PXP1 starts with its own binary magic. Only a raw JSON object can be a
/// compact base request; gzip-wrapped PXP1 and malformed snapshots still take
/// the existing full decode path.
pub(super) fn parse_stream_base_request(bytes: &[u8]) -> FileResult<Option<StreamBaseRequest>> {
    if !bytes.starts_with(b"{") {
        return Ok(None);
    }
    let request: StreamBaseRequest = serde_json::from_slice(bytes)?;
    if request.format != COMPACT_FORMAT {
        return Err("INVALID_ARGS: Unknown Agent stream request format.".into());
    }
    if request.tab_id.trim().is_empty() || request.stream_id.trim().is_empty() {
        return Err("INVALID_ARGS: Compact stream requests require tabId and streamId.".into());
    }
    if !request.stream_delta {
        return Err("INVALID_ARGS: Compact stream requests require streamDelta=true.".into());
    }
    Ok(Some(request))
}

pub(super) struct DraftCandidate {
    pub project: Arc<StreamProject>,
    pub tip: Option<String>,
    pub may_fetch_full: bool,
}

impl DraftCandidate {
    pub fn new(project: StreamProject, tip: Option<String>) -> Self {
        Self { project: Arc::new(project), tip, may_fetch_full: true }
    }
}

struct CachedStream {
    tab_id: String,
    stream_id: String,
    project: Arc<StreamProject>,
    last_used: Instant,
    revision: u64,
    next_seq: Option<u32>,
    bytes: usize,
}

/// At most one active stream per tab (capped at `MAX_CACHED_STREAMS = 8`).
/// A flat `Vec` avoids allocating owned `(String, String)` keys on lookups and
/// removals while handing out immutable `Arc` handles under the lock.
#[derive(Default)]
pub(super) struct StreamCache {
    entries: Vec<CachedStream>,
}

impl StreamCache {
    pub fn lookup(&mut self, request: &StreamBaseRequest) -> Option<Arc<StreamProject>> {
        self.prune_expired();
        let entry = self
            .entries
            .iter_mut()
            .find(|e| e.tab_id == request.tab_id && e.stream_id == request.stream_id)?;
        if entry.revision != request.revision || entry.next_seq != request.seq {
            return None;
        }
        entry.last_used = Instant::now();
        Some(Arc::clone(&entry.project))
    }

    fn store_step(&mut self, tab_id: &str, stream_id: &str, project: Arc<StreamProject>,
        revision: u64, next_seq: Option<u32>, budget: usize) {
        self.prune_expired();
        // A tab owns one live stream at a time. A new begin replaces stale
        // entries for that tab even if an earlier stream was never confirmed.
        self.entries.retain(|entry| entry.tab_id != tab_id);
        let bytes = project.cel_store.values().chain(project.tile_pixel_store.values())
            .map(|pixels| pixels.len()).sum::<usize>()
            + project.tilemap_store.values().map(|grid| grid.len() * 4).sum::<usize>();
        if bytes > budget { return; }
        self.entries.push(CachedStream {
            tab_id: tab_id.to_owned(),
            stream_id: stream_id.to_owned(),
            project,
            last_used: Instant::now(),
            revision,
            next_seq,
            bytes,
        });
        while self.entries.len() > MAX_CACHED_STREAMS
            || self.entries.iter().map(|entry| entry.bytes).sum::<usize>() > budget {
            let Some((oldest, _)) = self
                .entries
                .iter()
                .enumerate()
                .min_by_key(|(_, entry)| entry.last_used)
            else {
                break;
            };
            self.entries.swap_remove(oldest);
        }
    }

    pub fn remove(&mut self, tab_id: &str, stream_id: &str) {
        self.entries
            .retain(|entry| entry.tab_id != tab_id || entry.stream_id != stream_id);
    }

    fn prune_expired(&mut self) {
        self.entries
            .retain(|entry| entry.last_used.elapsed() < STREAM_CACHE_TTL);
    }

    #[cfg(test)]
    pub fn get(&mut self, tab_id: &str, stream_id: &str) -> Option<Arc<StreamProject>> {
        self.prune_expired();
        self.entries
            .iter()
            .find(|e| e.tab_id == tab_id && e.stream_id == stream_id)
            .map(|entry| Arc::clone(&entry.project))
    }

    #[cfg(test)]
    pub fn store(&mut self, tab_id: &str, stream_id: &str, project: Arc<StreamProject>) {
        self.store_step(tab_id, stream_id, project, 0, None, MAX_CACHED_BYTES);
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    pub fn age_entry(&mut self, tab_id: &str, stream_id: &str, age: Duration) {
        if let Some(entry) = self
            .entries
            .iter_mut()
            .find(|e| e.tab_id == tab_id && e.stream_id == stream_id)
        {
            entry.last_used = Instant::now() - age;
        }
    }
}

/// Advances or clears the confirmed-base cache from the editor's confirmation
/// reply. Only begin/append promote the candidate the Rust command held for
/// this request; finish/cancel/interrupt discard the stream. Heartbeats, live
/// opens and unrelated confirmations leave the cache untouched.
pub(super) fn apply_confirmation(
    cache: &mut StreamCache,
    reply: &Value,
    fallback_tab: Option<&str>,
    candidate: Option<Arc<StreamProject>>,
) {
    let action = reply.get("action").and_then(Value::as_str);
    let stream_id = reply.get("streamId").and_then(Value::as_str);
    let tab_id = reply
        .get("tabId")
        .and_then(Value::as_str)
        .or(fallback_tab);
    match (action, stream_id, tab_id) {
        (Some("begin" | "append"), Some(stream), Some(tab)) => {
            let revision = match reply.get("revision") {
                None => Some(0),
                Some(v) => v.as_u64(),
            };
            if let (Some(project), Some(revision)) = (candidate, revision) {
                let next_seq = reply["nextSeq"].as_u64().and_then(|n| u32::try_from(n).ok());
                cache.store_step(tab, stream, project, revision, next_seq, MAX_CACHED_BYTES);
            } else {
                // Without the computed candidate or a valid revision, force the
                // next append to send a full snapshot.
                cache.remove(tab, stream);
            }
        }
        (Some("finish" | "cancel" | "interrupt"), Some(stream), Some(tab)) => {
            cache.remove(tab, stream);
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn project(name: &str) -> Arc<StreamProject> {
        share(crate::agent_ops::create_project(crate::agent_ops::CreateProjectSpec {
            name: name.into(),
            width: 1,
            height: 1,
            fps: 8,
            frames: 1,
            palette: None,
            layers: None,
            export_profiles: Vec::new(),
        })
        .unwrap()).into()
    }

    #[test]
    fn compact_requests_are_detected_without_accepting_full_packets() {
        assert!(
            parse_stream_base_request(b"PXP1\0\0\0\0")
                .unwrap()
                .is_none()
        );
        let raw = serde_json::to_vec(&json!({
            "format": COMPACT_FORMAT,
            "requestId": "r",
            "tabId": "t",
            "path": null,
            "revision": 3,
            "animate": false,
            "streamDelta": true,
            "streamId": "s"
        }))
        .unwrap();
        let parsed = parse_stream_base_request(&raw).unwrap().unwrap();
        assert_eq!(parsed.request_id, "r");
        assert_eq!(parsed.tab_id, "t");
        assert_eq!(parsed.stream_id, "s");
        assert!(!parsed.animate);
    }

    #[test]
    fn compact_requests_reject_wrong_formats_and_missing_identity() {
        let valid = json!({
            "format": COMPACT_FORMAT,
            "requestId": "r",
            "tabId": "t",
            "path": null,
            "revision": 0,
            "animate": false,
            "streamDelta": true,
            "streamId": "s"
        });
        let mut bad = valid.clone();
        bad["format"] = json!("other");
        assert!(parse_stream_base_request(&serde_json::to_vec(&bad).unwrap()).is_err());
        let mut bad = valid.clone();
        bad["streamId"] = json!("");
        assert!(parse_stream_base_request(&serde_json::to_vec(&bad).unwrap()).is_err());
        let mut bad = valid;
        bad["streamDelta"] = json!(false);
        assert!(parse_stream_base_request(&serde_json::to_vec(&bad).unwrap()).is_err());
    }

    #[test]
    fn cache_is_scoped_by_tab_and_stream_and_replaces_old_tab_entries() {
        let mut cache = StreamCache::default();
        cache.store("tab", "one", project("one"));
        cache.store("tab", "two", project("two"));
        assert_eq!(cache.len(), 1);
        assert!(cache.get("tab", "one").is_none());
        assert_eq!(cache.get("tab", "two").unwrap().manifest.name, "two");
        cache.store("other", "two", project("other"));
        assert_eq!(cache.get("other", "two").unwrap().manifest.name, "other");
        assert_eq!(cache.get("tab", "two").unwrap().manifest.name, "two");
        cache.remove("tab", "two");
        assert!(cache.get("tab", "two").is_none());
    }

    #[test]
    fn cache_is_bounded_and_expires_idle_streams() {
        let mut cache = StreamCache::default();
        for index in 0..MAX_CACHED_STREAMS {
            cache.store(&format!("tab-{index}"), "stream", project("x"));
        }
        cache.store("new-tab", "stream", project("new"));
        assert_eq!(cache.len(), MAX_CACHED_STREAMS);
        assert!(cache.get("new-tab", "stream").is_some());
        assert!(cache.get("tab-0", "stream").is_none());
        cache.age_entry("new-tab", "stream", STREAM_CACHE_TTL + Duration::from_secs(1));
        assert!(cache.get("new-tab", "stream").is_none());
    }

    #[test]
    fn cache_bounds_total_bytes_and_checks_acknowledged_seq_and_revision() {
        let mut cache = StreamCache::default();
        let retained = project("a");
        let size = retained.cel_store.values().map(|p| p.len()).sum();
        cache.store_step("a", "s", retained, 7, Some(3), size);
        cache.store_step("b", "s", project("b"), 7, Some(3), size);
        assert_eq!(cache.len(), 1);
        let mut request: StreamBaseRequest = serde_json::from_value(json!({
            "format": COMPACT_FORMAT, "requestId":"r", "tabId":"b", "path":null,
            "revision":7, "animate":false, "streamDelta":true, "streamId":"s", "seq":3,
        })).unwrap();
        assert_eq!(cache.lookup(&request).unwrap().manifest.name, "b");
        request.seq = Some(4);
        assert!(cache.lookup(&request).is_none());
        request.seq = Some(3);
        request.revision += 1;
        assert!(cache.lookup(&request).is_none());
        cache.store_step("b", "s", project("oversize"), 8, Some(4), size - 1);
        assert_eq!(cache.len(), 0);
    }

    #[test]
    fn shared_raster_steps_match_owned_planning_and_preserve_untouched_buffers() {
        use crate::agent_ops::{self, AgentOp, StrokeTrace};
        let mut project = agent_ops::create_project(serde_json::from_value(json!({
            "width":16,"height":12,"frames":4,"layers":["Base","Ink"]
        })).unwrap()).unwrap();
        let linked = project.manifest.frames[0].cels["layer-1"].clone();
        let old = project.manifest.frames[1].cels.insert("layer-1".into(), linked.clone()).unwrap();
        project.cel_store.remove(&old);
        let ops: Vec<AgentOp> = serde_json::from_value(json!([
            {"op":"drawLine","frame":1,"layer":"Base","x0":0,"y0":1,"x1":9,"y1":4,"color":"#66ccff"},
            {"op":"drawGrid","frame":1,"layer":"Base","x":0,"y":1,"rows":["rr"],"legend":{"r":"#ff0000"}},
            {"op":"drawRect","frame":1,"layer":"Base","x":2,"y":3,"w":3,"h":3,"color":"#112233"},
            {"op":"drawEllipse","frame":1,"layer":"Base","cx":6,"cy":6,"rx":2,"ry":3,"color":"#212223"},
            {"op":"clearRect","frame":1,"layer":"Base","x":0,"y":0,"w":1,"h":1},
            {"op":"floodFill","frame":2,"layer":"Ink","x":1,"y":1,"color":"#673340"},
            {"op":"setPixels","frame":2,"layer":"Ink","pixels":[{"x":3,"y":5,"color":"#1133ff"}]}
        ])).unwrap();
        let mut expected_trace = StrokeTrace::tip_only();
        let (expected, report) = agent_ops::plan_with_strokes(project.clone(), &ops, &mut expected_trace).unwrap();
        let base = share(project.clone());
        let mut trace = StrokeTrace::tip_only();
        let (next, actual) = agent_ops::plan_stream_strokes(base.clone(), &ops, &mut trace).unwrap();
        assert_eq!(next, share(expected));
        assert_eq!(actual.pixels_modified, report.pixels_modified);
        assert_eq!(trace.packet_metadata(), expected_trace.packet_metadata());
        assert_eq!(base, share(project));
        assert_ne!(next.manifest.frames[1].cels["layer-1"], linked);
        let changed = &base.manifest.frames[2].cels["layer-2"];
        for (id, pixels) in &base.cel_store {
            assert_eq!(Arc::ptr_eq(pixels, &next.cel_store[id]), id != changed);
        }
        let scoped = || StrokeTrace::tip_only().with_scope(Some(serde_json::from_value(json!({
            "width":16,"height":12,"layerId":"layer-2","frameIds":["frame-3"],
            "bounds":{"x":2,"y":5,"w":2,"h":1},"bits":"AQ=="
        })).unwrap()));
        assert!(agent_ops::plan_stream_strokes(base.clone(), &ops, &mut scoped()).is_err());
        let (unchanged, clipped) = agent_ops::plan_stream_strokes(base.clone(), &ops[6..], &mut scoped()).unwrap();
        assert_eq!(unchanged, base);
        assert_eq!(clipped.clipped_writes, Some(1));
    }

    #[test]
    fn confirmations_promote_accepted_steps_and_clear_closed_streams() {
        let mut cache = StreamCache::default();
        let begin = serde_json::json!({"tabId":"tab","streamId":"s1","action":"begin"});
        apply_confirmation(&mut cache, &begin, None, Some(project("begin")));
        assert_eq!(cache.get("tab", "s1").unwrap().manifest.name, "begin");

        let append = serde_json::json!({"tabId":"tab","streamId":"s1","action":"append"});
        apply_confirmation(&mut cache, &append, None, Some(project("append")));
        assert_eq!(cache.get("tab", "s1").unwrap().manifest.name, "append");

        // A rejected append never calls confirm, so confirming an older
        // heartbeat or open reply cannot overwrite the accepted base.
        let heartbeat = serde_json::json!({"tabId":"tab","streamId":"s1","action":"heartbeat"});
        apply_confirmation(&mut cache, &heartbeat, None, None);
        assert_eq!(cache.get("tab", "s1").unwrap().manifest.name, "append");
        apply_confirmation(&mut cache, &serde_json::json!({"tabId":"tab","created":true}), None, None);
        assert!(cache.get("tab", "s1").is_some());

        // Missing candidates or closing steps make the next append fall back.
        apply_confirmation(&mut cache, &append, None, None);
        assert!(cache.get("tab", "s1").is_none());
        apply_confirmation(&mut cache, &begin, None, Some(project("second")));
        let finish = serde_json::json!({"tabId":"tab","streamId":"s1","action":"finish"});
        apply_confirmation(&mut cache, &finish, None, None);
        assert!(cache.get("tab", "s1").is_none());
    }
}
