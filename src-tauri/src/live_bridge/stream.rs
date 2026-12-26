//! Transport for a drawing whose future instructions do not exist yet.
//! The editor owns each draft. The CLI and built-in example are plain clients.
use std::io::{BufRead, BufReader, Read};

use serde::de::{Deserializer, SeqAccess, Visitor};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::{AgentOp, FileResult, MAX_HTTP_BODY, SessionDiscovery, http_request};

#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Action {
    Begin,
    Append,
    Finish,
    Cancel,
    Interrupt,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Args {
    action: Action,
    pub label: Option<String>,
    seq: Option<u32>,
    #[serde(default)]
    pub ops: Vec<AgentOp>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Step {
    action: Action,
    seq: Option<u32>,
    count: usize,
}

impl Args {
    pub fn step(&self) -> Step {
        Step {
            action: self.action,
            seq: self.seq,
            count: self.ops.len(),
        }
    }
}

pub(super) fn parse(value: Value, has_id: bool) -> FileResult<Args> {
    let args: Args = serde_json::from_value(value)?;
    let beginning = matches!(args.action, Action::Begin);
    if beginning == has_id {
        return Err("Only begin may omit streamId. Use tabId and streamId from begin.".into());
    }
    if args.label.is_some() && !beginning {
        return Err("Only begin accepts label.".into());
    }
    if matches!(args.action, Action::Append | Action::Finish) {
        if args.seq.unwrap_or(0) == 0 {
            return Err("append and finish require seq from the previous nextSeq.".into());
        }
    } else if args.seq.is_some() {
        return Err("Only append and finish accept seq.".into());
    }
    if matches!(args.action, Action::Append) && args.ops.is_empty() {
        return Err("append requires ops.".into());
    }
    if matches!(args.action, Action::Cancel | Action::Finish | Action::Interrupt) && !args.ops.is_empty() {
        return Err("Use append before finish. Control requests cannot contain ops.".into());
    }
    if args.ops.len() > 256
        || args.ops.iter().any(|op| {
            !matches!(
                op,
                AgentOp::DrawGrid { .. }
                    | AgentOp::SetPixels { .. }
                    | AgentOp::DrawLine { .. }
                    | AgentOp::DrawRect { .. }
                    | AgentOp::DrawEllipse { .. }
                    | AgentOp::FloodFill { .. }
                    | AgentOp::ClearRect { .. }
            )
        })
    {
        return Err("Each stream step accepts up to 256 drawing operations. Use apply_ops for structural changes.".into());
    }
    Ok(args)
}

pub(super) struct Client<'a> {
    disc: &'a SessionDiscovery,
    tab: String,
    id: String,
    seq: u32,
}

fn send(disc: &SessionDiscovery, request: Value) -> FileResult<Value> {
    let body = serde_json::to_vec(&request)?;
    if body.len() > MAX_HTTP_BODY {
        return Err("Stream step is too large.".into());
    }
    http_request(disc, "POST", "/stream", Some(&body))
}

impl<'a> Client<'a> {
    pub fn begin(disc: &'a SessionDiscovery, mut request: Value) -> FileResult<Self> {
        request["action"] = json!("begin");
        let reply = send(disc, request)?;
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

    fn step(&self, mut request: Value) -> FileResult<Value> {
        request["tabId"] = json!(self.tab);
        request["streamId"] = json!(self.id);
        send(self.disc, request)
    }

    pub fn append(&mut self, op: Value) -> FileResult<()> {
        if !op["op"].is_string() || op.get("action").is_some() {
            return Err("Expected one drawing operation object with an op field.".into());
        }
        let reply = self.step(json!({"action":"append","seq":self.seq,"ops":[op]}))?;
        self.seq = u32::try_from(reply["nextSeq"].as_u64().ok_or("Missing nextSeq")?)?;
        Ok(())
    }

    pub fn finish(&self) -> FileResult<Value> {
        self.step(json!({"action":"finish","seq":self.seq}))
    }

    pub fn cancel(&self) -> FileResult<Value> {
        self.step(json!({"action":"cancel"}))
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
    let disc = super::read_discovery().ok_or("未检测到运行中的 PixelPen 桌面窗口。")?;
    let mut client = Client::begin(&disc, request)?;
    match consume(input, |op| client.append(op)) {
        Ok(true) => client.finish(),
        Ok(false) => client.cancel(),
        Err(error) => {
            // Only explicit cancellation discards acknowledged strokes.
            let _ = client.step(json!({"action":"interrupt"}));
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
    fn steps_have_distinct_contracts() {
        let op = json!({"op":"setPixels","pixels":[{"x":0,"y":1,"color":"#aaaaaa"}]});
        assert!(parse(json!({"action":"begin","ops":[op]}), false).is_ok());
        assert!(parse(json!({"action":"begin"}), true).is_err());
        assert!(parse(json!({"action":"append","seq":1,"ops":[op]}), true).is_ok());
        assert!(parse(json!({"action":"append","seq":1,"ops":[]}), true).is_err());
        assert!(parse(json!({"action":"append","ops":[op]}), true).is_err());
        assert!(
            parse(
                json!({"action":"append","seq":1,"ops":[{"op":"removeFrame","index":0}]}),
                true
            )
            .is_err()
        );
        assert!(parse(json!({"action":"finish","seq":2,"ops":[op]}), true).is_err());
        assert!(parse(json!({"action":"finish","seq":2}), false).is_err());
        assert!(parse(json!({"action":"cancel"}), true).is_ok());
        assert!(parse(json!({"action":"interrupt"}), true).is_ok());
        assert!(parse(json!({"action":"interrupt"}), false).is_err());
        assert!(parse(json!({"action":"interrupt","ops":[op]}), true).is_err());
    }
}
