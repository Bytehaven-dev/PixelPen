//! Read JSONC without serializing the user's document. Keep offsets into the
//! original UTF-8, including the position before a last member's end comment.
use super::{Entry, classify};
use std::{collections::BTreeMap, ops::Range};

#[derive(Default)]
struct Object {
    fields: BTreeMap<String, Value>,
    first_key: Option<usize>,
    close: usize,
    needs_comma_at: Option<usize>,
}

enum Value {
    Object(Object),
    Array(Vec<Value>),
    Text(String, Range<usize>),
    Bool(bool),
    Other,
}

impl Value {
    fn object(&self) -> Result<&Object, Entry> {
        match self {
            Self::Object(obj) => Ok(obj),
            _ => Err(Entry::Invalid),
        }
    }

    fn text(&self) -> Option<&str> {
        match self {
            Self::Text(s, _) => Some(s),
            _ => None,
        }
    }
}

struct Reader<'a> {
    src: &'a str,
    at: usize,
}

impl Reader<'_> {
    fn peek(&mut self) -> Result<Option<u8>, Entry> {
        loop {
            let s = &self.src[self.at..];
            self.at += if s.starts_with("//") {
                s.find(['\r', '\n']).unwrap_or(s.len())
            } else if let Some(rest) = s.strip_prefix("/*") {
                4 + rest.find("*/").ok_or(Entry::Invalid)?
            } else if matches!(s.as_bytes().first(), Some(b' ' | b'\t' | b'\n' | b'\r')) {
                1
            } else {
                return Ok(s.as_bytes().first().copied());
            };
        }
    }

    // Stream one quoted token, letting serde_json handle escapes and surrogate pairs.
    fn string(&mut self) -> Result<String, Entry> {
        if self.src.as_bytes().get(self.at) != Some(&b'"') {
            return Err(Entry::Invalid);
        }
        let mut stream = serde_json::Deserializer::from_str(&self.src[self.at..]).into_iter::<String>();
        let s = stream.next().ok_or(Entry::Invalid)?.map_err(|_| Entry::Invalid)?;
        self.at += stream.byte_offset();
        Ok(s)
    }

    fn value(&mut self, depth: usize) -> Result<Value, Entry> {
        if depth > 64 {
            return Err(Entry::Unsupported);
        }
        let token = self.peek()?.ok_or(Entry::Invalid)?;
        let start = self.at;
        if token == b'"' {
            return Ok(Value::Text(self.string()?, start..self.at));
        }
        if !matches!(token, b'{' | b'[') {
            let rest = &self.src[start..];
            self.at += rest
                .find([',', '}', ']', '/', ' ', '\t', '\r', '\n'])
                .unwrap_or(rest.len());
            return match serde_json::from_str(&self.src[start..self.at]) {
                Ok(serde_json::Value::Bool(b)) => Ok(Value::Bool(b)),
                Ok(serde_json::Value::Number(_) | serde_json::Value::Null) => Ok(Value::Other),
                _ => Err(Entry::Invalid),
            };
        }

        let mut obj = Object::default();
        let mut items = Vec::new();
        let close = if token == b'{' { b'}' } else { b']' };
        self.at += 1;
        while self.peek()? != Some(close) {
            if token == b'{' {
                obj.first_key.get_or_insert(self.at);
                let key = self.string()?;
                if self.peek()? != Some(b':') || obj.fields.contains_key(&key) {
                    return Err(Entry::Invalid);
                }
                self.at += 1;
                obj.fields.insert(key, self.value(depth + 1)?);
            } else {
                items.push(self.value(depth + 1)?);
            }
            let end = self.at;
            match self.peek()? {
                Some(b',') => self.at += 1,
                Some(c) if c == close => obj.needs_comma_at = Some(end),
                _ => return Err(Entry::Invalid),
            }
        }
        obj.close = self.at;
        self.at += 1;
        Ok(if token == b'{' {
            Value::Object(obj)
        } else {
            Value::Array(items)
        })
    }
}

fn alias(name: &str, server: &Object, exe: &str) -> bool {
    let refers = |s: &str| {
        let file = s
            .trim()
            .trim_matches(['"', '\''])
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("");
        s == exe || file.eq_ignore_ascii_case("pixelpen") || file.eq_ignore_ascii_case("pixelpen.exe")
    };
    name.trim()
        .replace(['-', '_', '.', ' '], "")
        .eq_ignore_ascii_case("pixelpen")
        || server.fields.iter().any(|(key, value)| match value {
            Value::Text(s, _) if key.eq_ignore_ascii_case("command") => refers(s),
            Value::Array(a) if key.eq_ignore_ascii_case("args") => {
                a.iter().filter_map(Value::text).any(refers)
            }
            _ => false,
        })
}

// Only a missing entry or an old, standard launcher yields an edit.
enum Edit {
    New,
    Add { object: Object, wrap: bool },
    Replace { range: Range<usize>, command: String },
}

fn plan(text: &str, exe: &str) -> Result<Edit, Entry> {
    if text.trim().is_empty() {
        return Ok(Edit::New);
    }
    let mut reader = Reader { src: text, at: 0 };
    let Value::Object(mut root) = reader.value(0)? else {
        return Err(Entry::Invalid);
    };
    if reader.peek()?.is_some() {
        return Err(Entry::Invalid);
    }
    if root.fields.keys().any(|k| {
        k != "mcpServers"
            && k.trim()
                .replace(['-', '_', '.', ' '], "")
                .eq_ignore_ascii_case("mcpServers")
    }) {
        return Err(Entry::Unsupported);
    }
    let Some(servers) = root.fields.remove("mcpServers") else {
        return Ok(Edit::Add {
            object: root,
            wrap: true,
        });
    };
    let Value::Object(servers) = servers else {
        return Err(Entry::Invalid);
    };
    for (name, value) in &servers.fields {
        let server = value.object()?;
        if name != "pixelpen" && alias(name, server, exe) {
            return Err(Entry::Conflict);
        }
    }
    let Some(server) = servers.fields.get("pixelpen") else {
        return Ok(Edit::Add {
            object: servers,
            wrap: false,
        });
    };
    let fields = &server.object()?.fields;
    // Don't guess which field wins if a client folds case during decoding.
    if fields.keys().any(|key| {
        [
            "command",
            "args",
            "disabled",
            "enabled",
            "transport",
            "type",
            "url",
            "serverUrl",
        ]
        .iter()
        .any(|&k| k != key && key.trim().eq_ignore_ascii_case(k))
    }) {
        return Err(Entry::Unsupported);
    }
    for (key, off) in [("disabled", true), ("enabled", false)] {
        if let Some(value) = fields.get(key) {
            match value {
                Value::Bool(b) if *b == off => return Err(Entry::Disabled),
                Value::Bool(_) => {}
                _ => return Err(Entry::Invalid),
            }
        }
    }
    if ["type", "transport"]
        .iter()
        .any(|k| fields.get(*k).is_some_and(|v| v.text() != Some("stdio")))
        || fields.keys().any(|key| super::alternate_launch_field(key))
    {
        return Err(Entry::Conflict);
    }
    let (Some(cmd), Some(args)) = (fields.get("command"), fields.get("args")) else {
        return Err(Entry::Conflict);
    };
    let (Value::Text(command, range), Value::Array(args)) = (cmd, args) else {
        return Err(Entry::Invalid);
    };
    if args.len() != 1 || args[0].text() != Some("--mcp") {
        return Err(Entry::Conflict);
    }
    match classify(command, exe) {
        Entry::Outdated => Ok(Edit::Replace {
            range: range.clone(),
            command: command.clone(),
        }),
        other => Err(other),
    }
}

pub(super) fn inspect(text: &str, exe: &str) -> Entry {
    match plan(text, exe) {
        Ok(Edit::Replace { .. }) => Entry::Outdated,
        Ok(_) => Entry::Missing,
        Err(entry) => entry,
    }
}

pub(super) fn previous_command(text: &str, exe: &str) -> Option<String> {
    match plan(text, exe).ok()? {
        Edit::Replace { command, .. } => Some(command),
        _ => None,
    }
}

pub(super) fn set(text: &str, exe: &str) -> Option<String> {
    let edit = plan(text, exe).ok()?;
    let mut out = text.to_owned();
    let nl = if text
        .split_once('\n')
        .is_some_and(|(line, _)| line.ends_with('\r'))
    {
        "\r\n"
    } else {
        "\n"
    };
    match edit {
        Edit::New => {
            let config = serde_json::json!({"mcpServers":{"pixelpen":{"command":exe,"args":["--mcp"]}}});
            out.push_str(&serde_json::to_string_pretty(&config).ok()?.replace('\n', nl));
            out.push_str(nl);
        }
        Edit::Replace { range, .. } => out.replace_range(range, &serde_json::to_string(exe).ok()?),
        Edit::Add { object: obj, wrap } => {
            let value = serde_json::json!({"command":exe,"args":["--mcp"]});
            let mut member = format!(r#""pixelpen": {value}"#);
            if wrap {
                member = format!(r#""mcpServers": {{{member}}}"#);
            }
            if !obj.fields.is_empty() && obj.needs_comma_at.is_none() {
                member.push(',');
            }
            let before = &text[..obj.close];
            if let Some((_, indent)) = before.rsplit_once('\n')
                && indent.trim().is_empty()
            {
                let step = obj
                    .first_key
                    .and_then(|at| text[..at].rsplit_once('\n'))
                    .and_then(|(_, line)| line.strip_prefix(indent))
                    .filter(|s| !s.is_empty() && s.trim().is_empty())
                    .unwrap_or(if indent.contains('\t') { "\t" } else { "  " });
                member = format!("{step}{member}{nl}{indent}");
            }
            out.insert_str(obj.close, &member);
            if let Some(at) = obj.needs_comma_at {
                out.insert(at, ',');
            }
        }
    }
    (inspect(&out, exe) == Entry::Ready).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    const EXE: &str = if cfg!(windows) {
        "C:/图 像/PixelPen.exe"
    } else {
        "/opt/图 像/PixelPen"
    };
    const OLD: &str = if cfg!(windows) {
        "D:/旧/PixelPen.exe"
    } else {
        "/old/PixelPen"
    };

    fn blocked(text: &str, expected: Entry) {
        assert_eq!(inspect(text, EXE), expected, "{text}");
        assert_eq!(previous_command(text, EXE), None, "{text}");
        assert_eq!(set(text, EXE), None, "{text}");
    }

    #[test]
    fn adds_only_to_the_root_server_map() {
        for original in [
            "",
            "   \r\n",
            "{}",
            r#"{"mcpServers":{}}"#,
            r#"{"other":{"mcpServers":{"pixelpen":{}}},"flags":[false,1e-9,[null,true]]}"#,
            r#"{"mcpServers":{"db":{"url":"https://example.org/a//b/*c*/"}}}"#,
        ] {
            assert_eq!(inspect(original, EXE), Entry::Missing);
            assert_eq!(previous_command(original, EXE), None);
            let updated = set(original, EXE).unwrap();
            let value: serde_json::Value = serde_json::from_str(&updated).unwrap();
            assert_eq!(
                value["mcpServers"]["pixelpen"],
                serde_json::json!({"command":EXE,"args":["--mcp"]})
            );
            blocked(&updated, Entry::Ready);
        }
    }

    #[test]
    fn keeps_comments_commas_and_crlf() {
        for (last, expected) in [("{}", "{}, // 末尾"), ("{},", "{}, // 末尾")] {
            let original = format!(
                "/*画*/ {{\r\n  \"mcpServers\": {{\r\n    \"db\": {last} // 末尾\r\n  }},\r\n}} // done"
            );
            let updated = set(&original, EXE).unwrap();
            assert!(updated.starts_with(&format!(
                "/*画*/ {{\r\n  \"mcpServers\": {{\r\n    \"db\": {expected}\r\n    \"pixelpen\": "
            )));
            assert!(updated.ends_with(if last.ends_with(',') {
                "},\r\n  },\r\n} // done"
            } else {
                "}\r\n  },\r\n} // done"
            }));
            assert!(!updated.replace("\r\n", "").contains('\n'));
            blocked(&updated, Entry::Ready);
        }
        for text in [
            r#"{/* } */}"#,
            r#"{"a":1/*a*/}"#,
            r#"{"mcpServers":{/*empty*/},}"#,
            r#"{"x":["}",{"key":"\"/*",},], /*x*/}"#,
            "{\n\t\"mcpServers\": {\n\t\t// 留下\n\t}\n}\n",
        ] {
            blocked(&set(text, EXE).unwrap(), Entry::Ready);
        }
    }

    #[test]
    fn changes_only_the_exact_command_span() {
        let template = r#"// @
{"mcp\u0053ervers":{"pixel\u0070en":{
 "args": [/*a*/"--\u006dcp",], "env":{"command":"@"},
 "comm\u0061nd" /*x*/: /*y*/ "@"/*z*/,
 "disabled":false,"enabledTools":["画\uD83C\uDF00"],"timeoutSeconds":3.20e1,
},},"note":"@"}"#;
        let original = template.replace('@', OLD);
        assert_eq!(inspect(&original, EXE), Entry::Outdated);
        assert_eq!(previous_command(&original, EXE).as_deref(), Some(OLD));
        let updated = set(&original, EXE).unwrap();
        assert_eq!(
            updated,
            template
                .replace("/*y*/ \"@\"", &format!("/*y*/ \"{EXE}\""))
                .replace('@', OLD)
        );
        blocked(&updated, Entry::Ready);
    }

    #[test]
    fn preview_is_only_the_decoded_command_and_preserves_jsonc() {
        let old = if cfg!(windows) {
            r"D:\图 像\PixelPen.exe"
        } else {
            "/old/图 像/PixelPen"
        };
        let quoted = serde_json::to_string(old).unwrap().replace("像", r"\u50cf");
        let text = format!(
            "{{\r\n\t\"mcpServers\":{{\"pixelpen\":{{\r\n\t\"command\":{quoted},// 保留\r\n\t\"args\":[\"--mcp\"],\"env\":{{\"command\":\"private\"}},\r\n}}}}}}"
        );
        assert_eq!(previous_command(&text, EXE).as_deref(), Some(old));
        let updated = set(&text, EXE).unwrap();
        assert_eq!(
            updated,
            text.replace(&quoted, &serde_json::to_string(EXE).unwrap())
        );
        blocked(&updated, Entry::Ready);
    }

    #[test]
    fn refuses_ambiguous_fields_transport_and_obsolete_flags() {
        for (extra, status) in [
            (r#""Command":"private""#, Entry::Unsupported),
            (r#""\u0041rgs":["--cli"]"#, Entry::Unsupported),
            (r#""Enabled":false"#, Entry::Unsupported),
            (r#""server_URL":"https://example.com""#, Entry::Conflict),
            (r#""httpHeaders":{"x":"private"}"#, Entry::Conflict),
            (r#""arguments":["--legacy"]"#, Entry::Conflict),
        ] {
            let text =
                format!(r#"{{"mcpServers":{{"pixelpen":{{"command":"{OLD}","args":["--mcp"],{extra}}}}}}}"#);
            blocked(&text, status);
        }
        for args in [r#"["--mcp --legacy"]"#, r#"["--cli"]"#, r#"["--mcp","--mcp"]"#] {
            let text = format!(r#"{{"mcpServers":{{"pixelpen":{{"command":"{OLD}","args":{args}}}}}}}"#);
            blocked(&text, Entry::Conflict);
        }
    }

    #[test]
    fn escapes_new_paths_and_round_trips_backslashes() {
        let exe = if cfg!(windows) {
            r"C:\图 像\PixelPen.exe"
        } else {
            "/opt/\"图\"/PixelPen"
        };
        let updated = set("{}", exe).unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&updated).unwrap()["mcpServers"]["pixelpen"]["command"],
            exe
        );
    }

    #[test]
    fn leaves_nonstandard_or_disabled_entries_untouched() {
        for (fields, state) in [
            (
                r#""command":"@","args":["--mcp"],"disabled":true"#,
                Entry::Disabled,
            ),
            (r#""enabled":false"#, Entry::Disabled),
            (r#""disabled":"true""#, Entry::Invalid),
            (
                r#""command":"@","args":["--mcp"],"Disabled":true"#,
                Entry::Unsupported,
            ),
            (r#""command":"@","args":"--mcp""#, Entry::Invalid),
            (r#""command":"@","args":["--mcp","--custom"]"#, Entry::Conflict),
            (
                r#""command":"@","args":["--mcp"],"serverUrl":"url""#,
                Entry::Conflict,
            ),
            (r#""command":"@","args":["--mcp"],"type":"sse""#, Entry::Conflict),
            (r#""command":"@""#, Entry::Conflict),
            (r#""command":"pixelpen","args":["--mcp"]"#, Entry::Conflict),
            (r#""command":"other","args":["--mcp"]"#, Entry::Conflict),
        ] {
            let text = format!(r#"{{"mcpServers":{{"pixelpen":{{{fields}}}}}}}"#).replace('@', OLD);
            blocked(&text, state);
        }
    }

    #[test]
    fn refuses_aliases_and_duplicate_decoded_keys() {
        for text in [
            r#"{"mcpServers":{"Pixel-Pen":{}}}"#,
            r#"{"mcpServers":{"custom":{"command":"@"}}}"#,
            r#"{"mcpServers":{"custom":{"args":["@"]},"pixelpen":{"command":"@","args":["--mcp"]}}}"#,
            r#"{"mcpServers":{"custom":{"Command":"@"},"pixelpen":{"command":"@","args":["--mcp"]}}}"#,
            r#"{"mcpServers":{"PIXELPEN":{},"pixelpen":{"command":"@","args":["--mcp"]}}}"#,
        ] {
            blocked(&text.replace('@', OLD), Entry::Conflict);
        }
        for text in [
            r#"{"mcpServers":{},"mcp\u0053ervers":{}}"#,
            r#"{"mcpServers":{"pixelpen":{},"pixelpen":{}}}"#,
            r#"{"mcpServers":{"pixelpen":{"args":[],"\u0061rgs":[]}}}"#,
            r#"{"其他":[{"🌀":0,"\ud83c\udf00":1}]}"#,
        ] {
            blocked(text, Entry::Invalid);
        }
    }

    #[test]
    fn rejects_bad_shapes_truncations_and_excessive_depth() {
        for text in [
            r#"{"mcpServers":null}"#,
            r#"{"mcpServers":{"pixelpen":[]}}"#,
            "[]",
            "null",
            "{} {}",
            "// only",
            "/*/",
            "{,}",
            "{\"a\": [1,,]}",
            r#"{"x":1/*"#,
            r#"{"x":"\uD800"}"#,
            r#"{"x":"\z"}"#,
            r#"{"x":0 1}"#,
            r#"{"x":01}"#,
            r#"{"x":true,,"y":2}"#,
        ] {
            blocked(text, Entry::Invalid);
        }
        let valid = r#"{"汉/*字*/":{"a":[12,{"url":"x://\""},null,true]}}"#;
        for (i, _) in valid.char_indices().skip(1) {
            blocked(&valid[..i], Entry::Invalid);
        }
        blocked(r#"{"mcp_servers":{}}"#, Entry::Unsupported);
        blocked(
            &format!(r#"{{"x":{}0{}}}"#, "[".repeat(128), "]".repeat(128)),
            Entry::Unsupported,
        );
    }
}
