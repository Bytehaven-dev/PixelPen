//! Transport for a drawing whose future instructions do not exist yet.
//! The editor owns each draft. The CLI and built-in example are plain clients.
use std::io::{BufRead, BufReader, Read};

use serde::de::{Deserializer, SeqAccess, Visitor};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{AgentOp, FileResult, MAX_HTTP_BODY, SessionDiscovery, http_request};
use crate::agent_ops::{BrushBatch, BrushSpec, MAX_BRUSHES, valid_brush_id, validate_brushes};
use crate::project_io::Kind;

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(super) enum Action {
    Begin,
    Append,
    Finish,
    Cancel,
    Interrupt,
    Heartbeat,
    StopBrush,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct BatchInput {
    brush_id: String,
    name: Option<String>,
    ops: Vec<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Args {
    action: Action,
    pub label: Option<String>,
    seq: Option<u32>,
    #[serde(default)]
    pub ops: Vec<AgentOp>,
    brushes: Option<Vec<BrushSpec>>,
    #[serde(skip)]
    pub batches: Option<Vec<BrushBatch>>,
    brush_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Step {
    action: Action,
    seq: Option<u32>,
    count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    brushes: Option<Vec<BrushSpec>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    batches: Option<Vec<BrushBatch>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    brush_id: Option<String>,
}

impl Args {
    pub(super) fn review_point(&self) -> bool {
        matches!(self.action, Action::Begin | Action::Finish)
    }

    pub fn step(&self) -> Step {
        Step {
            action: self.action,
            seq: self.seq,
            count: self.ops.len(),
            brushes: self.brushes.clone(),
            batches: self.batches.clone(),
            brush_id: self.brush_id.clone(),
        }
    }

    pub(super) fn collaborative_begin(&self) -> bool {
        self.brushes.is_some()
    }

    /// Structure changes need the full project packet instead of the raster-only delta.
    pub(super) fn has_structure(&self) -> bool {
        self.ops.iter().any(|op| !op.is_stroke())
    }

    /// stopBrush changes ownership of a region, so it must go through the
    /// same serialized editor checks as a stroke, without consuming a seq.
    pub(super) fn is_write(&self) -> bool {
        matches!(self.action, Action::Begin | Action::Append | Action::Finish | Action::StopBrush)
    }
}

pub(super) fn parse(mut value: Value, has_id: bool) -> FileResult<Args> {
    let has_ops = value.get("ops").is_some();
    let has_seq = value.get("seq").is_some();
    let has_brushes = value.get("brushes").is_some();
    let has_brush_id = value.get("brushId").is_some();
    let batches = value.as_object_mut().and_then(|fields| fields.remove("batches"));
    // Some serde struct decoders also accept positional arrays. Public plans
    // and groups must use the named fields advertised by the tool schema.
    if has_brushes && !value["brushes"].as_array().is_some_and(|specs| {
        (2..=MAX_BRUSHES).contains(&specs.len()) && specs.iter().all(|spec| {
            spec.is_object() && spec.get("bounds").is_none_or(Value::is_object)
        })
    }) {
        return Err(Kind::InvalidArgs.error("Expected 2 to 8 brush objects with optional rectangular bounds."));
    }
    let mut args: Args = serde_json::from_value(value)?;
    let beginning = matches!(args.action, Action::Begin);
    if beginning == has_id {
        return Err("Only begin may omit streamId. Use tabId and streamId from begin.".into());
    }
    if args.label.is_some() && !beginning {
        return Err("Only begin accepts label.".into());
    }
    if has_brushes {
        if !beginning || has_ops || has_seq {
            return Err(Kind::InvalidArgs.error("brushes requires an empty begin without ops or seq."));
        }
        validate_brushes(args.brushes.as_deref().unwrap_or_default(), 2)?;
    }
    if args.action == Action::StopBrush {
        if !args.brush_id.as_deref().is_some_and(valid_brush_id) || has_seq || has_ops {
            return Err(Kind::InvalidArgs.error("stopBrush requires brushId without seq or ops."));
        }
    } else if has_brush_id {
        return Err(Kind::InvalidArgs.error("Only stopBrush accepts brushId."));
    }
    if let Some(raw) = batches {
        if args.action != Action::Append || has_ops {
            return Err(Kind::InvalidArgs.error("Use batches only on append and omit ops."));
        }
        if !raw.as_array().is_some_and(|groups| (1..=MAX_BRUSHES).contains(&groups.len())
            && groups.iter().all(|group| group.is_object() && !group.get("name").is_some_and(Value::is_null))) {
            return Err(Kind::InvalidArgs.error("Expected 1 to 8 brush batches."));
        }
        let groups: Vec<BatchInput> = serde_json::from_value(raw)?;
        let mut summary: Vec<BrushBatch> = Vec::with_capacity(groups.len());
        for group in groups {
            if group.name.as_ref().is_some_and(|name| !crate::agent_ops::valid_brush_name(name)) {
                return Err(Kind::InvalidArgs.error("Invalid brush display name."));
            }
            if !valid_brush_id(&group.brush_id) || summary.iter().any(|b| b.brush_id == group.brush_id) {
                return Err(Kind::InvalidArgs.error("A batch requires a valid, unique brushId."));
            }
            let count = group.ops.len();
            if count == 0 || count > 256 - args.ops.len() {
                return Err(Kind::InvalidArgs.error("Brush batches must be nonempty and total at most 256 operations."));
            }
            for op in group.ops {
                // Reject even explicit nulls before serde can collapse them
                // into an omitted target. Only the editor may supply the plan.
                if op.get("frame").is_some() || op.get("layer").is_some() {
                    return Err(Kind::InvalidArgs.error("Brush operations must omit frame and layer."));
                }
                let op: AgentOp = serde_json::from_value(op)?;
                if !op.is_stroke() {
                    return Err(Kind::InvalidArgs.error("Brush batches accept only raster strokes."));
                }
                args.ops.push(op);
            }
            summary.push(BrushBatch { brush_id: group.brush_id, name: group.name, count });
        }
        args.batches = Some(summary);
    }
    if matches!(args.action, Action::Append | Action::Finish) {
        if args.seq.unwrap_or(0) == 0 {
            return Err("append and finish require seq from the previous nextSeq.".into());
        }
    } else if args.seq.is_some() {
        return Err("Only append and finish accept seq.".into());
    }
    if matches!(args.action, Action::Append) && args.ops.is_empty() {
        return Err("append requires ops or brush batches.".into());
    }
    if matches!(args.action, Action::Cancel | Action::Finish | Action::Interrupt | Action::Heartbeat)
        && !args.ops.is_empty()
    {
        return Err("Use append before finish. Control requests cannot contain ops.".into());
    }
    if args.ops.len() > 256 {
        return Err("Each stream step accepts up to 256 operations.".into());
    }
    let mut drawing = false;
    for op in &args.ops {
        if op.is_stroke() {
            drawing = true;
        } else if beginning && op.is_stream_prepare() {
            if drawing {
                return Err(
                    "Place structural begin operations before drawing operations.".into(),
                );
            }
        } else {
            return Err(
                "Each stream step accepts drawing operations; begin may first addLayer, updateLayer, addFrame, updateFrame, setTags or setPalette. Use apply_ops for other structural changes."
                    .into(),
            );
        }
    }
    Ok(args)
}

pub(super) struct Client {
    /// The instance chosen by `begin`; every later step stays pinned to it.
    disc: SessionDiscovery,
    tab: String,
    id: String,
    seq: u32,
}

fn encode(request: &Value) -> FileResult<Vec<u8>> {
    let body = serde_json::to_vec(request)?;
    if body.len() > MAX_HTTP_BODY {
        return Err("PAYLOAD_TOO_LARGE: Stream step is too large.".into());
    }
    Ok(body)
}

fn send(disc: &SessionDiscovery, request: Value) -> FileResult<Value> {
    let body = encode(&request)?;
    http_request(disc, "POST", "/stream", Some(&body))
}

impl Client {
    fn from_reply(disc: SessionDiscovery, reply: Value) -> FileResult<Self> {
        Ok(Self {
            disc,
            tab: reply["tabId"].as_str().ok_or("Missing tabId")?.to_owned(),
            id: reply["streamId"]
                .as_str()
                .ok_or("Missing streamId")?
                .to_owned(),
            seq: 1,
        })
    }

    /// Starts a stream against the desktop's discovered live bridge.
    pub fn begin(disc: &SessionDiscovery, mut request: Value) -> FileResult<Self> {
        request["action"] = json!("begin");
        let reply = send(disc, request)?;
        Self::from_reply(disc.clone(), reply)
    }

    fn step(&self, mut request: Value) -> FileResult<Value> {
        request["tabId"] = json!(self.tab);
        request["streamId"] = json!(self.id);
        send(&self.disc, request)
    }

    pub fn append(&mut self, op: Value) -> FileResult<()> {
        let fields = op.as_object().ok_or("Expected a drawing operation or brush batches.")?;
        if fields.len() == 2 && op["action"] == "stopBrush" && fields.contains_key("brushId") {
            let reply = self.step(op)?;
            if reply["nextSeq"] != self.seq {
                return Err("Unexpected nextSeq after stopBrush.".into());
            }
            return Ok(());
        }
        let request = if fields.contains_key("batches")
            && (fields.len() == 1 || (fields.len() == 2 && op["action"] == "append")) {
            json!({"action":"append","seq":self.seq,"batches":op["batches"]})
        } else if op["op"].is_string() && !fields.contains_key("action") {
            json!({"action":"append","seq":self.seq,"ops":[op]})
        } else {
            return Err("Expected a drawing op, brush batches or stopBrush.".into());
        };
        let reply = self.step(request)?;
        self.seq = u32::try_from(reply["nextSeq"].as_u64().ok_or("Missing nextSeq")?)?;
        Ok(())
    }

    pub fn finish(&self) -> FileResult<Value> {
        self.step(json!({"action":"finish","seq":self.seq}))
    }

    pub fn cancel(&self) -> FileResult<Value> {
        self.step(json!({"action":"cancel"}))
    }

    pub(super) fn interrupt(&self) -> FileResult<Value> {
        self.step(json!({"action":"interrupt"}))
    }
}

struct Operations<'a, F>(&'a mut F);
impl<'de, F: FnMut(Value) -> FileResult<()>> Visitor<'de> for Operations<'_, F> {
    type Value = ();
    fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
        f.write_str("an array of drawing operations")
    }
    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<(), A::Error> {
        // Deliver the element before asking the reader for a comma or the next token.
        while let Some(op) = seq.next_element::<Value>()? {
            (self.0)(op).map_err(serde::de::Error::custom)?;
        }
        Ok(())
    }
}

/// A closing array bracket or an explicit finish object is the only commit signal.
/// Unexpected EOF leaves the last durable draft recoverable without committing it.
fn consume(reader: impl Read, mut emit: impl FnMut(Value) -> FileResult<()>) -> FileResult<bool> {
    let mut input = BufReader::new(reader.take(MAX_HTTP_BODY as u64));
    loop {
        match input.fill_buf()?.first() {
            Some(b'[') => {
                serde_json::Deserializer::from_reader(input)
                    .deserialize_seq(Operations(&mut emit))?;
                return Ok(true);
            }
            Some(b' ' | b'\t' | b'\r' | b'\n') => input.consume(1),
            _ => break,
        }
    }
    for item in serde_json::Deserializer::from_reader(input).into_iter::<Value>() {
        let value = item?;
        if value == json!({"action":"finish"}) {
            return Ok(true);
        }
        if value == json!({"action":"cancel"}) {
            return Ok(false);
        }
        emit(value)?;
    }
    Err("Stream interrupted or over 16 MiB. End the array or send {\"action\":\"finish\"}.".into())
}

pub(crate) fn run(request: Value, input: impl Read) -> FileResult<Value> {
    let disc =
        super::read_discovery().ok_or("DESKTOP_UNAVAILABLE: 未检测到运行中的 PixelPen 桌面窗口。")?;
    let mut client = Client::begin(&disc, request)?;
    match consume(input, |op| client.append(op)) {
        Ok(true) => client.finish(),
        Ok(false) => client.cancel(),
        Err(error) => {
            // Only explicit cancellation discards acknowledged strokes.
            let _ = client.interrupt();
            Err(error)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;

    #[test]
    fn dispatches_each_object_before_the_next_token_even_when_tokens_are_split() {
        struct Pieces<'a> {
            pieces: std::vec::IntoIter<(&'static str, usize)>,
            count: &'a Cell<usize>,
        }
        impl Read for Pieces<'_> {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let (s, required) = self.pieces.next().expect("must finish before EOF");
                assert_eq!(self.count.get(), required);
                buf[..s.len()].copy_from_slice(s.as_bytes());
                Ok(s.len())
            }
        }
        for array in [true, false] {
            let seen = Cell::new(0);
            let pieces = vec![
                (if array { " [" } else { " " }, 0),
                ("{\"op\":\"draw", 0),
                ("Line\"}", 0),
                (if array { "," } else { "\n" }, 1),
                ("{\"op\":\"clearRect\"}", 1),
                (
                    if array {
                        "]"
                    } else {
                        "{\"action\":\"finish\"}"
                    },
                    2,
                ),
            ]
            .into_iter();
            assert!(
                consume(
                    Pieces {
                        pieces,
                        count: &seen
                    },
                    |_| {
                        seen.set(seen.get() + 1);
                        Ok(())
                    }
                )
                .unwrap()
            );
        }
    }

    #[test]
    fn a_truncated_response_cannot_commit() {
        for text in ["", "[{}", "[{},", "{}", "{}\n{\"op\":", "[{},]"] {
            assert!(consume(text.as_bytes(), |_| Ok(())).is_err());
        }
        assert!(!consume(b"{\"action\":\"cancel\"}".as_slice(), |_| Ok(())).unwrap());
    }

    #[test]
    fn brush_protocol_serializes_only_the_relevant_step_fields() {
        let specs = json!([
            {"id":"A","name":"描线","frame":0,"layer":"ink","bounds":{"x":0,"y":0,"w":8,"h":8}},
            {"id":"B_2","frame":0,"layer":"ink","bounds":{"x":8,"y":0,"w":8,"h":8}}
        ]);
        let begin = parse(json!({"action":"begin","brushes":specs}), false).unwrap();
        assert_eq!(json!(begin.step()), json!({"action":"begin","count":0,"seq":null,"brushes":specs}));
        let op = json!({"op":"drawGrid","rows":["0"]});
        let append = parse(json!({"action":"append","seq":2,"batches":[
            {"brushId":"B_2","ops":[op,op]}, {"brushId":"A","name":"加高光","ops":[op]}
        ]}), true).unwrap();
        assert_eq!(json!(append.step()), json!({"action":"append","seq":2,"count":3,"batches":[
            {"brushId":"B_2","count":2},{"brushId":"A","name":"加高光","count":1}
        ]}));
        for name in [json!(null), json!("  "), json!("bad\nname"), json!("a".repeat(33)), json!(42)] {
            assert!(parse(json!({"action":"append","seq":2,"batches":[
                {"brushId":"A","name":name,"ops":[op]}
            ]}), true).is_err());
        }
        assert!(!append.has_structure());
        let stopped = parse(json!({"action":"stopBrush","brushId":"B_2"}), true).unwrap();
        assert!(stopped.is_write());
        assert_eq!(json!(stopped.step()), json!({"action":"stopBrush","brushId":"B_2","seq":null,"count":0}));
        let single = parse(json!({"action":"append","seq":1,"ops":[op]}), true).unwrap();
        assert_eq!(json!(single.step()), json!({"action":"append","seq":1,"count":1}));
    }

    #[test]
    fn brush_plan_and_batch_contract_rejects_ambiguous_or_oversized_requests() {
        let a = json!({"id":"A","frame":0,"layer":"x"});
        let b = json!({"id":"B","frame":1,"layer":"x"});
        let plans = |n| (0..n).map(|i| json!({"id":format!("p{i}"),"frame":i,"layer":"x"})).collect::<Vec<_>>();
        assert!(parse(json!({"action":"begin","brushes":plans(8)}), false).is_ok());
        for invalid in [
            json!([a]), json!(plans(9)), json!([a,a]), json!([a,{"id":"b","frame":0,"layer":"x"}]),
            json!([a,{"id":"x x","frame":1,"layer":"x"}]),json!([a,{"id":"b","frame":1,"layer":"x","name":"\n"}]),
            json!([a,{"id":"b","frame":1,"layer":"x","name":"青".repeat(33)}]),
            json!([a,{"id":"b","frame":1,"layer":"x","bounds":null}]),
            json!([a,{"id":"b","frame":1,"layer":"x","bounds":{"x":4294967295u32,"y":0,"w":1,"h":1}}]),
        ] {
            assert!(parse(json!({"action":"begin","brushes":invalid}), false).is_err(), "{invalid}");
        }
        assert!(parse(json!({"action":"begin","brushes":[a,b],"ops":[]}), false).is_err());
        let op = json!({"op":"drawGrid","rows":["0"]});
        let group = json!({"brushId":"A","ops":[op]});
        let batch = |groups| parse(json!({"action":"append","seq":1,"batches":groups}), true);
        assert!(batch(json!([{"brushId":"A","ops":vec![op.clone();256]}])).is_ok());
        for invalid in [
            json!([]), json!([group,group]), json!([{"brushId":"A","ops":[]}]),
            json!([group,{"brushId":"B","ops":vec![op.clone();256]}]),
            json!([{"brushId":"A","ops":[{"op":"addFrame"}]}]),
            json!([{"brushId":"A","ops":[{"op":"drawGrid","frame":null,"rows":["0"]}]}]),
            json!([{"brushId":"A","ops":[{"op":"drawGrid","layer":"x","rows":["0"]}]}]),
        ] {
            assert!(batch(invalid.clone()).is_err(), "{invalid}");
        }
        for invalid in [
            json!({"action":"append","seq":1,"ops":[],"batches":[group]}),
            json!({"action":"append","seq":1,"batches":[group],"brushPlan":[a]}),
            json!({"action":"stopBrush","brushId":"A","seq":1}),
            json!({"action":"stopBrush","brushId":"A","ops":[]}),
            json!({"action":"stopBrush"}), json!({"action":"finish","seq":1,"brushId":"A"}),
        ] {
            assert!(parse(invalid.clone(), true).is_err(), "{invalid}");
        }
    }

    #[test]
    fn steps_have_distinct_contracts() {
        let op = json!({"op":"setPixels","pixels":[{"x":0,"y":1,"color":"#aaaaaa"}]});
        let layer = json!({"op":"addLayer","name":"Ink"});
        assert!(parse(json!({"action":"begin","ops":[op]}), false).is_ok());
        assert!(parse(json!({"action":"begin"}), true).is_err());
        assert!(parse(json!({"action":"begin","ops":[layer.clone(), op.clone()]}), false).is_ok());
        assert!(parse(json!({"action":"begin","ops":[op.clone(), layer.clone()]}), false).is_err());
        assert!(parse(json!({"action":"begin","ops":[{"op":"removeFrame","frame":0}, layer.clone()]}), false).is_err());
        assert!(parse(json!({"action":"append","seq":1,"ops":[op.clone()]}), true).is_ok());
        assert!(parse(json!({"action":"append","seq":1,"ops":[layer.clone()]}), true).is_err());
        assert!(parse(json!({"action":"append","seq":1,"ops":[]}), true).is_err());
        assert!(parse(json!({"action":"append","ops":[op.clone()]}), true).is_err());
        assert!(
            parse(
                json!({"action":"append","seq":1,"ops":[{"op":"removeFrame","index":0}]}),
                true
            )
            .is_err()
        );
        assert!(parse(json!({"action":"finish","seq":2,"ops":[op.clone()]}), true).is_err());
        assert!(parse(json!({"action":"finish","seq":2}), false).is_err());
        assert!(parse(json!({"action":"cancel"}), true).is_ok());
        assert!(parse(json!({"action":"interrupt"}), true).is_ok());
        assert!(parse(json!({"action":"interrupt"}), false).is_err());
        assert!(parse(json!({"action":"interrupt","ops":[op.clone()]}), true).is_err());
        assert!(parse(json!({"action":"heartbeat"}), true).is_ok());
        assert!(parse(json!({"action":"heartbeat"}), false).is_err());
        assert!(parse(json!({"action":"heartbeat","ops":[op.clone()]}), true).is_err());
        assert!(parse(json!({"action":"heartbeat","seq":1}), true).is_err());
        assert!(parse(json!({"action":"begin","label":"x","ops":[]}), false).is_ok());
    }
}
