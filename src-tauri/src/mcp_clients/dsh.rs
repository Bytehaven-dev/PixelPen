//! DeepSeek Harness profile patches. Never evaluate YAML tags or replace the
//! manager's servers map: a profile supplies a full replacement for that map.
use super::{Entry, classify};
use saphyr_parser::{Event, Parser, ScalarStyle, Span, StrInput};
use std::{
    collections::{BTreeMap, BTreeSet},
    ops::Range,
};

const MANAGER: &str = "@deepseek-ai/dsh-mcp-manager";
const SERVER: &str = "@deepseek-ai/dsh-mcp-manager/server";
const ROW: &str = "mcp-server-pixelpen";

type Fields = BTreeMap<String, Node>;
type Tokens<'a> = Parser<'a, StrInput<'a>>;

enum Node {
    Map(Fields),
    List(Vec<Node>),
    Scalar(String, ScalarStyle, usize),
}

impl Node {
    fn map(&self) -> Result<&Fields, Entry> {
        match self {
            Self::Map(m) => Ok(m),
            _ => Err(Entry::Invalid),
        }
    }

    fn text(&self) -> Result<&str, Entry> {
        match self {
            Self::Scalar(s, ..) => Ok(s),
            _ => Err(Entry::Invalid),
        }
    }
}

fn next<'a>(p: &mut Tokens<'a>) -> Result<(Event<'a>, Span), Entry> {
    p.next().ok_or(Entry::Invalid)?.map_err(|_| Entry::Invalid)
}

// A small single-document subset. Reject aliases, anchors, tags, merges,
// duplicate decoded keys and block scalars, even in an otherwise unrelated row.
fn read(p: &mut Tokens<'_>, depth: usize) -> Result<Node, Entry> {
    if depth > 48 {
        return Err(Entry::Unsupported);
    }
    match next(p)? {
        (Event::SequenceStart(0, None), _) => {
            let mut list = Vec::new();
            while !matches!(p.peek(), Some(Ok((Event::SequenceEnd, _)))) {
                list.push(read(p, depth + 1)?);
            }
            next(p)?;
            Ok(Node::List(list))
        }
        (Event::MappingStart(0, None), _) => {
            let mut map = Fields::new();
            while !matches!(p.peek(), Some(Ok((Event::MappingEnd, _)))) {
                let key = read(p, depth + 1)?;
                let key = key.text()?;
                if key == "<<" {
                    return Err(Entry::Unsupported);
                }
                if key.is_empty() || map.contains_key(key) {
                    return Err(Entry::Invalid);
                }
                map.insert(key.to_owned(), read(p, depth + 1)?);
            }
            next(p)?;
            Ok(Node::Map(map))
        }
        (Event::Scalar(s, style, 0, None), span)
            if !matches!(style, ScalarStyle::Literal | ScalarStyle::Folded) =>
        {
            Ok(Node::Scalar(s.into_owned(), style, span.start.index()))
        }
        _ => Err(Entry::Unsupported),
    }
}

fn field<'a>(m: &'a Fields, key: &str) -> Result<&'a str, Entry> {
    m.get(key).map_or(Ok(""), Node::text)
}

fn check_enabled(m: &Fields) -> Result<(), Entry> {
    for (key, off) in [("disabled", true), ("enabled", false)] {
        if m.keys().any(|k| k != key && k.trim().eq_ignore_ascii_case(key)) {
            return Err(Entry::Unsupported);
        }
        let Some(node) = m.get(key) else { continue };
        let Node::Scalar(s, ScalarStyle::Plain, _) = node else {
            return Err(Entry::Invalid);
        };
        let value = match s.as_str() {
            "true" | "True" | "TRUE" => true,
            "false" | "False" | "FALSE" => false,
            _ => return Err(Entry::Invalid),
        };
        if value == off {
            return Err(Entry::Disabled);
        }
    }
    Ok(())
}

fn reserved(name: &str) -> bool {
    matches!(
        name.trim()
            .replace(['-', '_', '.', ' '], "")
            .to_ascii_lowercase()
            .as_str(),
        "pixelpen" | "mcpserverpixelpen" | "mcpclientpixelpen" | "mcppixelpen"
    )
}

fn alias(m: &Fields, exe: &str) -> bool {
    let refers = |s: &str| {
        let file = s
            .trim()
            .trim_matches(['"', '\''])
            .rsplit(['/', '\\'])
            .next()
            .unwrap_or("");
        s == exe || file.eq_ignore_ascii_case("pixelpen") || file.eq_ignore_ascii_case("pixelpen.exe")
    };
    m.iter().any(|(key, value)| match value {
        Node::Scalar(s, ..) if key.trim().eq_ignore_ascii_case("command") => refers(s),
        Node::List(args) if key.trim().eq_ignore_ascii_case("args") => {
            args.iter().any(|v| v.text().is_ok_and(refers))
        }
        _ => false,
    })
}

// Collect exactly one unambiguous target across all patches before classifying
// the command. A matching server in a later patch must not be silently ignored.
fn find_command<'a>(patches: &'a [Node], exe: &str) -> Result<Option<&'a Node>, Entry> {
    let mut rows = Vec::new();
    for patch in patches {
        let patch = patch.map()?;
        match patch.get("insert") {
            Some(Node::List(entries)) if !patch.contains_key("id") => {
                for entry in entries {
                    rows.push(entry.map()?);
                }
            }
            Some(_) => return Err(Entry::Unsupported),
            None => rows.push(patch),
        }
    }
    let mut ids = BTreeSet::new();
    let mut target = None;
    for row in rows {
        let id = field(row, "id")?;
        let name = field(row, "name")?;
        if id.is_empty() && name.is_empty() {
            return Err(Entry::Invalid);
        }
        let manager = name == MANAGER || (name.is_empty() && matches!(id, "mcp" | "mcp-manager"));
        if manager || reserved(id) {
            check_enabled(row)?;
        }
        if row.contains_key("insert") || (!id.is_empty() && !ids.insert(id)) {
            return Err(Entry::Conflict);
        }
        let Some(Node::Map(config)) = row.get("config") else {
            if reserved(id) {
                return Err(Entry::Conflict);
            }
            if (manager && row.contains_key("config")) || name == SERVER {
                return Err(Entry::Invalid);
            }
            continue;
        };
        if let Some(Node::Map(servers)) = config.get("servers") {
            for (key, server) in servers {
                if !manager && !reserved(key) {
                    continue;
                }
                let m = server.map()?;
                if key == "pixelpen" && manager && !m.contains_key("serverName") {
                    if target.replace(m).is_some() {
                        return Err(Entry::Conflict);
                    }
                } else if reserved(key) || alias(m, exe) {
                    return Err(Entry::Conflict);
                }
            }
        } else if manager && config.contains_key("servers") {
            return Err(Entry::Invalid);
        }
        let key = field(config, "serverName")?;
        if name == SERVER && (key.is_empty() || id.is_empty()) {
            return Err(Entry::Invalid);
        }
        if reserved(key) {
            check_enabled(row)?;
            check_enabled(config)?;
        }
        if key == "pixelpen" && name == SERVER {
            if target.replace(config).is_some() || config.contains_key("enabled") {
                return Err(Entry::Conflict);
            }
        } else if reserved(id) || reserved(key) || alias(config, exe) {
            // Includes an old dsh-mcp-client or another plugin owning the name.
            return Err(Entry::Conflict);
        }
    }
    let Some(server) = target else {
        return Ok(None);
    };
    check_enabled(server)?;
    if server.keys().any(|key| {
        ["command", "args", "transport", "type", "serverName"]
            .iter()
            .any(|&k| k != key && key.trim().eq_ignore_ascii_case(k))
    }) {
        return Err(Entry::Unsupported);
    }
    if field(server, "transport")? != "stdio"
        || server.get("type").is_some_and(|v| v.text() != Ok("stdio"))
        || server.keys().any(|key| super::alternate_launch_field(key))
        || !matches!(server.get("args"), Some(Node::List(a)) if a.len() == 1 && a[0].text() == Ok("--mcp"))
    {
        return Err(Entry::Conflict);
    }
    Ok(Some(server.get("command").ok_or(Entry::Conflict)?))
}

fn quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

// Marks count Unicode scalar values, not bytes. A quoted scalar's end mark may
// include a trailing comment. Locate just the token from its exact start.
fn command_range(text: &str, index: usize, style: ScalarStyle, old: &str) -> Option<Range<usize>> {
    let start = text.char_indices().nth(index)?.0;
    let raw = &text[start..];
    let len = match style {
        ScalarStyle::Plain if raw.starts_with(old) => old.len(),
        ScalarStyle::SingleQuoted => {
            let token = quote(old);
            raw.strip_prefix(&token)?;
            token.len()
        }
        ScalarStyle::DoubleQuoted => {
            let mut chars = raw.strip_prefix('"')?.char_indices();
            loop {
                match chars.next()? {
                    (i, '"') => break i + 2,
                    (_, '\\') => {
                        if matches!(chars.next()?.1, '\n' | '\r') {
                            return None;
                        }
                    }
                    (_, '\n' | '\r') => return None,
                    _ => {}
                }
            }
        }
        _ => return None,
    };
    Some(start..start + len)
}

enum Edit {
    Append(usize),
    Flow { at: usize, empty: bool },
    Replace(Range<usize>, String),
}

fn plan(text: &str, exe: &str) -> Result<Edit, Entry> {
    if text.contains('\0') {
        return Err(Entry::Invalid);
    }
    let mut p = Parser::new_from_str(text);
    next(&mut p)?;
    let (start, span) = next(&mut p)?;
    match start {
        Event::StreamEnd => return Ok(Edit::Append(0)),
        Event::DocumentStart(false) => {}
        _ => return Err(Entry::Unsupported),
    }
    let Node::List(patches) = read(&mut p, 0)? else {
        return Err(Entry::Invalid);
    };
    let (end, last) = next(&mut p)?;
    if end != Event::DocumentEnd || last.start != last.end || next(&mut p)?.0 != Event::StreamEnd {
        return Err(Entry::Unsupported);
    }
    if let Some(node) = find_command(&patches, exe)? {
        let Node::Scalar(old, style, index) = node else {
            return Err(Entry::Invalid);
        };
        if old.contains("${") {
            return Err(Entry::Conflict);
        }
        match classify(old, exe) {
            Entry::Outdated => {
                let range = command_range(text, *index, *style, old).ok_or(Entry::Unsupported)?;
                return Ok(Edit::Replace(range, old.clone()));
            }
            other => return Err(other),
        }
    }
    match text.char_indices().nth(span.start.index()) {
        Some((at, '[')) => Ok(Edit::Flow {
            at: at + 1,
            empty: patches.is_empty(),
        }),
        Some((_, '-')) => Ok(Edit::Append(span.start.col())),
        _ => Err(Entry::Unsupported),
    }
}

pub(super) fn inspect(text: &str, exe: &str) -> Entry {
    match plan(text, exe) {
        Ok(Edit::Replace(..)) => Entry::Outdated,
        Ok(_) => Entry::Missing,
        Err(entry) => entry,
    }
}

pub(super) fn previous_command(text: &str, exe: &str) -> Option<String> {
    match plan(text, exe).ok()? {
        Edit::Replace(_, old) => Some(old),
        _ => None,
    }
}

pub(super) fn set(text: &str, exe: &str) -> Option<String> {
    if exe.is_empty() || exe.chars().any(char::is_control) {
        return None;
    }
    let edit = plan(text, exe).ok()?;
    let mut out = text.to_owned();
    let command = quote(exe);
    match edit {
        Edit::Replace(range, _) => out.replace_range(range, &command),
        Edit::Flow { at, empty } => {
            // Insert after '[' so an existing trailing comma or comment stays in place.
            let sep = if empty { "" } else { ", " };
            let row = format!(
                "{{insert: [{{id: {ROW}, name: '{SERVER}', config: {{serverName: pixelpen, transport: stdio, command: {command}, args: ['--mcp']}}}}]}}{sep}"
            );
            out.insert_str(at, &row);
        }
        Edit::Append(indent) => {
            let nl = if text.split_once('\n').is_some_and(|(l, _)| l.ends_with('\r')) {
                "\r\n"
            } else {
                "\n"
            };
            let row = format!(
                "- insert:\n    - id: {ROW}\n      name: '{SERVER}'\n      config:\n        serverName: pixelpen\n        transport: stdio\n        command: {command}\n        args: ['--mcp']"
            );
            if !out.is_empty() && !out.ends_with('\n') {
                out.push_str(nl);
            }
            let prefix = " ".repeat(indent);
            for line in row.lines() {
                out.push_str(&prefix);
                out.push_str(line);
                out.push_str(nl);
            }
        }
    }
    (inspect(&out, exe) == Entry::Ready).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const EXE: &str = if cfg!(windows) {
        "C:/新 画室/猫's/PixelPen.exe"
    } else {
        "/新 画室/猫's/PixelPen"
    };
    const OLD: &str = if cfg!(windows) {
        "D:/旧 版/PixelPen.exe"
    } else {
        "/旧 版/PixelPen"
    };

    fn untouched(text: &str, state: Entry) {
        assert_eq!(inspect(text, EXE), state, "{text}");
        assert_eq!(previous_command(text, EXE), None);
        assert_eq!(set(text, EXE), None);
    }

    fn fresh(text: &str) -> String {
        assert_eq!(inspect(text, EXE), Entry::Missing, "{text}");
        assert_eq!(previous_command(text, EXE), None);
        let out = set(text, EXE).unwrap();
        assert!(out.contains(SERVER) && out.contains(ROW));
        untouched(&out, Entry::Ready);
        out
    }

    #[test]
    fn empty_and_comment_only_profiles() {
        for text in ["", "  ", "\n", "# 开始🙂", "  # 标题\r\n # 备注\r\n"] {
            assert!(fresh(text).starts_with(text));
        }
        for text in [
            "[]",
            "# 中文\r\n[ ] # 备注",
            "[ # 注释\n  ]\n",
            "[{id: other, config: {servers: [one]}}, # 保留\n]",
        ] {
            let updated = fresh(text);
            let (prefix, suffix) = text.split_once('[').unwrap();
            assert!(updated.starts_with(prefix) && updated.ends_with(suffix));
        }
    }

    #[test]
    fn desktop_keeps_other_managed_servers_and_crlf() {
        let text = "# 桌面\r\n- id: mcp-manager\r\n  config:\r\n    servers:\r\n      other: {transport: stdio, command: 'demo', args: [], enabled: false}\r\n- id: editor\r\n  config: {color: '黑 # 白'}";
        let out = fresh(text);
        assert!(out.starts_with(&format!("{text}\r\n- insert:\r\n")));
        assert!(!out.replace("\r\n", "").contains('\n'));
        assert_eq!(out.matches("servers:").count(), 1);
    }

    #[test]
    fn web_keeps_other_rows_and_indentation() {
        let text = format!(
            "  - insert:\n      - id: mcp-server-other\n        name: '{SERVER}'\n        config: {{serverName: other, transport: streamable-http, url: 'https://example.org'}}\n  - id: theme\n    config: {{dark: true}}\n"
        );
        assert!(fresh(&text).starts_with(&format!("{text}  - insert:\n")));
    }

    #[test]
    fn upgrades_only_the_launch_token_in_both_shapes() {
        for template in [
            "# @ 旧\n- id: mcp\n  config:\n    servers:\n      pixelpen:\n        enabled: true\n        transport: stdio\n        command: @ # '@' 保留\n        args:\n          - --mcp\n        env: {NOTE: '@'}\n",
            "- id: mcp-manager\r\n  config: {servers: {pixelpen: {transport: stdio, args: ['--mcp'], command: @}}} # 末尾\r\n",
            "# 样例🌸\n- insert:\n    - id: mcp-server-pixelpen\n      name: '@deepseek-ai/dsh-mcp-manager/server'\n      config:\n        transport: stdio\n        serverName: pixelpen\n        command: @  # '路径' \"stay\"\n        args: [\"--mcp\"]\n",
        ] {
            for old in [OLD.to_owned(), quote(OLD), format!("\"{OLD}\"")] {
                let text = template.replace("command: @", &format!("command: {old}"));
                assert_eq!(inspect(&text, EXE), Entry::Outdated, "{text}");
                assert_eq!(previous_command(&text, EXE).as_deref(), Some(OLD));
                let out = set(&text, EXE).unwrap();
                assert_eq!(
                    out,
                    template.replace("command: @", &format!("command: {}", quote(EXE)))
                );
                untouched(&out, Entry::Ready);
            }
        }
        let flow = set("[] # 保留", OLD).unwrap();
        assert_eq!(previous_command(&flow, EXE).as_deref(), Some(OLD));
        assert_eq!(set(&flow, EXE), set("[] # 保留", EXE));
    }

    #[test]
    fn refuses_aliases_legacy_clients_and_ambiguous_ownership() {
        let row = set("", OLD).unwrap();
        for text in [
            row.replace(SERVER, "@deepseek-ai/dsh-mcp-client"),
            row.replace("serverName: pixelpen", "serverName: Pixel-Pen"),
            row.replace(ROW, "another")
                .replace("serverName: pixelpen", "serverName: alias"),
            row.replace("stdio", "streamable-http"),
            row.replace("['--mcp']", "['--mcp', '--extra']"),
            row.replace(&quote(OLD), "custom"),
            format!("{row}- id: mcp\n  config: {{servers: {{pixelpen: {{url: test}}}}}}\n"),
            format!("{row}{row}"),
            "- id: mcp-server-pixelpen\n  name: custom\n".to_owned(),
        ] {
            untouched(&text, Entry::Conflict);
        }
    }

    #[test]
    fn respects_disabled_servers_rows_and_managers() {
        let row = set("", OLD).unwrap();
        untouched(&format!("{row}- id: {ROW}\n  disabled: true\n"), Entry::Disabled);
        untouched(
            &row.replace("      name:", "      disabled: true\n      name:"),
            Entry::Disabled,
        );
        untouched(
            &row.replace("        args:", "        enabled: false\n        args:"),
            Entry::Disabled,
        );
        untouched("- id: mcp-manager\n  disabled: true", Entry::Disabled);
        untouched(
            "- id: mcp\n  config: {servers: {pixelpen: {enabled: false}}}",
            Entry::Disabled,
        );
        untouched(
            "- id: mcp\n  config: {servers: {pixelpen: {enabled: 'false'}}}",
            Entry::Invalid,
        );
    }

    #[test]
    fn malformed_or_complex_input_is_never_rewritten() {
        for text in [
            "{}",
            "- id: a\n  id: b",
            "- id: a\n  config: {key: 1, 'key': 2}",
            "- id: mcp\n  config: {servers: []}",
            "- insert: [",
            "- id: x\0tail",
        ] {
            untouched(text, Entry::Invalid);
        }
        for text in [
            "- id: a\n  config: &a {x: 3}\n- id: b\n  config: *a",
            "- id: a\n  config: {<<: {x: 3}}",
            "- id: x\n  config: !!js 'placeholder'",
            "- id: x\n  config: |\n    value",
            "[]\n---\n[]",
            "[]\n...\n",
        ] {
            untouched(text, Entry::Unsupported);
        }
    }
}
