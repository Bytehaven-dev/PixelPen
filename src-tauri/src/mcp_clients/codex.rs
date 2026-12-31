use super::{Entry, classify};
use serde::Deserialize;
use std::collections::BTreeMap;
use toml::{Spanned, Value};

type Server = BTreeMap<String, Spanned<Value>>;

#[derive(Deserialize)]
struct Config {
    mcp_servers: Option<Spanned<BTreeMap<String, Server>>>,
    #[serde(flatten)]
    other: BTreeMap<String, serde::de::IgnoredAny>,
}

fn refers_to_pixelpen(name: &str, server: &Server, exe: &str) -> bool {
    name.trim()
        .replace(['-', '_', '.', ' '], "")
        .eq_ignore_ascii_case("pixelpen")
        || server.iter().any(|(key, value)| match value.as_ref() {
            Value::String(s) if key.eq_ignore_ascii_case("command") => {
                super::refers_to_pixelpen_exe(s, exe)
            }
            Value::Array(args) if key.eq_ignore_ascii_case("args") => args
                .iter()
                .filter_map(Value::as_str)
                .any(|s| super::refers_to_pixelpen_exe(s, exe)),
            _ => false,
        })
}

impl Config {
    fn command(&self) -> Option<&Spanned<Value>> {
        self.mcp_servers
            .as_ref()?
            .as_ref()
            .get("pixelpen")?
            .get("command")
    }

    fn entry(&self, exe: &str) -> Entry {
        if self.other.keys().any(|key| {
            key.trim()
                .replace(['-', '_', '.', ' '], "")
                .eq_ignore_ascii_case("mcpservers")
        }) {
            return Entry::Unsupported;
        }
        let Some(servers) = self.mcp_servers.as_ref().map(Spanned::as_ref) else {
            return Entry::Missing;
        };
        if servers
            .iter()
            .any(|(name, server)| name != "pixelpen" && refers_to_pixelpen(name, server, exe))
        {
            return Entry::Conflict;
        }
        let Some(server) = servers.get("pixelpen") else {
            return Entry::Missing;
        };
        // A differently cased selector could hide a second command or a disabled entry.
        if server.keys().any(|key| {
            ["command", "args", "enabled", "disabled", "type", "transport"]
                .iter()
                .any(|&k| k != key && key.trim().eq_ignore_ascii_case(k))
        }) {
            return Entry::Unsupported;
        }
        let field = |key: &str| server.get(key).map(Spanned::as_ref);
        for (key, disabled) in [("enabled", false), ("disabled", true)] {
            if let Some(v) = field(key) {
                match v.as_bool() {
                    Some(b) if b == disabled => return Entry::Disabled,
                    Some(_) => {}
                    None => return Entry::Invalid,
                }
            }
        }
        if ["type", "transport"]
            .iter()
            .any(|k| field(k).is_some_and(|v| v.as_str() != Some("stdio")))
            || server.keys().any(|key| super::alternate_launch_field(key))
        {
            return Entry::Conflict;
        }
        let (Some(command), Some(args)) = (field("command"), field("args")) else {
            return Entry::Conflict;
        };
        let (Some(command), Some(args)) = (command.as_str(), args.as_array()) else {
            return Entry::Invalid;
        };
        if args.len() != 1 || args[0].as_str() != Some("--mcp") {
            return Entry::Conflict;
        }
        classify(command, exe)
    }
}

pub(super) fn inspect_with_previous(text: &str, exe: &str) -> (Entry, Option<String>) {
    let Ok(config) = toml::from_str::<Config>(text) else {
        return (Entry::Invalid, None);
    };
    let entry = config.entry(exe);
    let previous = if entry == Entry::Outdated {
        config
            .command()
            .and_then(|value| value.as_ref().as_str())
            .map(str::to_owned)
    } else {
        None
    };
    (entry, previous)
}

pub(super) fn inspect(text: &str, exe: &str) -> Entry {
    inspect_with_previous(text, exe).0
}

#[cfg(test)]
fn previous_command(text: &str, exe: &str) -> Option<String> {
    inspect_with_previous(text, exe).1
}

pub(super) fn set(text: &str, exe: &str) -> Option<String> {
    let config = toml::from_str::<Config>(text).ok()?;
    let quoted = Value::String(exe.to_owned()).to_string();
    let mut out = text.to_owned();
    match config.entry(exe) {
        Entry::Missing => {
            // Inline tables are sealed. Insert a sibling inside the existing braces.
            if let Some(servers) = &config.mcp_servers
                && text.get(servers.span())?.starts_with('{')
            {
                let comma = if servers.as_ref().is_empty() { "" } else { ", " };
                out.insert_str(
                    servers.span().start + 1,
                    &format!(r#"pixelpen = {{ command = {quoted}, args = ["--mcp"] }}{comma}"#),
                );
            } else {
                let nl = if text
                    .split_once('\n')
                    .is_some_and(|(line, _)| line.ends_with('\r'))
                {
                    "\r\n"
                } else {
                    "\n"
                };
                if !out.is_empty() && !out.ends_with('\n') {
                    out.push_str(nl);
                }
                out.push_str(&format!(
                    "[mcp_servers.pixelpen]{nl}command = {quoted}{nl}args = [\"--mcp\"]{nl}"
                ));
            }
        }
        Entry::Outdated => {
            let command = config.command()?;
            // Spans are byte offsets into the original TOML, including quote delimiters.
            let token = text.get(command.span())?;
            if token.starts_with('\'') && !exe.contains('\'') {
                out.replace_range(command.span(), &format!("'{exe}'"));
            } else {
                out.replace_range(command.span(), &quoted);
            }
        }
        _ => return None,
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
        "D:/old/PixelPen.exe"
    } else {
        "/old/PixelPen"
    };

    #[test]
    fn append_preserves_original_document_and_line_endings() {
        for text in [
            "",
            "  ",
            "# 注释\r\n[other]\r\nx = 1",
            "model='x'\n",
            "updated=2026-11-21T10:20:30Z\n[projects.'E:/work']\ntrust_level='trusted'",
            "[mcp_servers.other]\ncommand='other'",
        ] {
            assert_eq!(inspect(text, EXE), Entry::Missing);
            assert_eq!(previous_command(text, EXE), None);
            let out = set(text, EXE).unwrap();
            assert!(out.starts_with(text));
            if text.contains("\r\n") {
                assert!(!out.replace("\r\n", "").contains('\n'));
            }
            assert_eq!(inspect(&out, EXE), Entry::Ready);
            assert!(set(&out, EXE).is_none());
        }
    }

    #[test]
    fn inline_maps_remain_intact() {
        for text in [
            "mcp_servers = {}",
            "mcp_servers = { other = {command='other'} } # x",
        ] {
            let out = set(text, EXE).unwrap();
            assert!(out.ends_with(text.split_once('{').unwrap().1));
            assert_eq!(inspect(&out, EXE), Entry::Ready);
        }
    }

    #[test]
    fn repair_only_replaces_the_command_token() {
        for template in [
            "# 路径 @\r\n[mcp_servers.'pixelpen']\r\ncommand = '@' # keep\r\nargs=[\r\n'--mcp',\r\n]\r\nenabled=true\r\n[mcp_servers.pixelpen.env]\r\nX = '@'",
            "mcp_servers.pixelpen = { args=['--mcp'],command='@', disabled_tools=['tool'] }",
            "mcp_servers.pixelpen.args=['--mcp']\nmcp_servers.pixelpen.command='@'",
        ] {
            let text = template.replace('@', OLD);
            assert_eq!(inspect(&text, EXE), Entry::Outdated);
            assert_eq!(previous_command(&text, EXE).as_deref(), Some(OLD));
            let out = set(&text, EXE).unwrap();
            let expected = text.replacen(&format!("'{OLD}'"), &format!("'{EXE}'"), 1);
            assert_eq!(out, expected);
            assert_eq!(previous_command(&out, EXE), None);
            assert!(set(&out, EXE).is_none());
        }
    }

    #[test]
    fn preview_is_only_the_decoded_path_used_by_the_edit() {
        let old = if cfg!(windows) {
            r"D:\图 像\PixelPen.exe"
        } else {
            "/opt/图 像/PixelPen.old/PixelPen"
        };
        let quoted = serde_json::to_string(old).unwrap().replace("像", r"\u50cf");
        let text = format!(
            "# 目录\r\n[mcp_servers.pixelpen]\r\ncommand = {quoted} # path\r\nargs=[\"--mcp\"]\r\n[ mcp_servers.pixelpen.env ]\r\ncommand = 'private'\r\n"
        );
        assert_eq!(previous_command(&text, EXE).as_deref(), Some(old));
        let updated = set(&text, EXE).unwrap();
        assert_eq!(
            updated,
            text.replace(&quoted, &Value::String(EXE.to_owned()).to_string())
        );
        assert_eq!(previous_command(&updated, EXE), None);
    }

    #[test]
    fn refuses_ambiguous_selectors_aliases_and_old_flags() {
        let standard = format!("[mcp_servers.pixelpen]\ncommand='{OLD}'\nargs=['--mcp']");
        for text in [
            format!("{standard}\nCommand='other'"),
            format!("{standard}\nARGS=['--stdio']"),
            format!("{standard}\nEnabled=false"),
            format!("{standard}\nserver_URL='https://example.com'"),
            format!("{standard}\nhttpHeaders={{ x='private' }}"),
            format!("{standard}\ncommand_line='custom'"),
            format!("{standard}\n[mcp_servers.PIXELPEN]\ncommand='other'"),
            format!("{standard}\n[mcp_servers.alias]\nCommand='{OLD}'"),
            format!("{standard}\n[mcp_servers.alias]\nARGS=['{OLD}']"),
            format!("{standard}\n[mcpServers]"),
            format!("{standard}\n[mcp_servers.pixelpen]"),
            standard.replace("--mcp", "--cli"),
            standard.replace("--mcp", "--mcp --legacy"),
            standard.replace("--mcp", "--mcp','--mcp"),
        ] {
            assert!(!matches!(
                inspect(&text, EXE),
                Entry::Missing | Entry::Outdated | Entry::Ready
            ));
            assert!(previous_command(&text, EXE).is_none());
            assert!(set(&text, EXE).is_none());
        }
    }

    #[test]
    fn unsafe_overwrites_are_refused() {
        let original = format!("[mcp_servers.pixelpen]\ncommand='{OLD}'\nargs=['--mcp']");
        for (text, status) in [
            (format!("{original}\nenabled=false"), Entry::Disabled),
            (format!("{original}\ndisabled=true"), Entry::Disabled),
            (format!("{original}\nenabled='false'"), Entry::Invalid),
            (format!("{original}\nurl='https://example.org'"), Entry::Conflict),
            (format!("{original}\ntype='http'"), Entry::Conflict),
            (format!("{original}\n[other]\nvalue=\n"), Entry::Invalid),
            (format!("{original}\ncommand='other'"), Entry::Invalid),
            (
                format!("{original}\n[mcp_servers.alias]\ncommand='{EXE}'"),
                Entry::Conflict,
            ),
            (original.replace("pixelpen", "Pixel-Pen"), Entry::Conflict),
            (original.replace("pixelpen", "my_custom_name"), Entry::Conflict),
            (original.replace("--mcp", "--mcp','--extra"), Entry::Conflict),
            (original.replace(OLD, "wrapper"), Entry::Conflict),
            ("[mcpServers.pixelpen]".into(), Entry::Unsupported),
            ("[MCP_SERVERS]".into(), Entry::Unsupported),
            (
                format!("[mcp_servers.wrapper]\ncommand='wrapper'\nargs=['{OLD}','--mcp']"),
                Entry::Conflict,
            ),
            ("mcp_servers = 5".into(), Entry::Invalid),
            ("[mcp_servers.pixelpen".into(), Entry::Invalid),
        ] {
            assert_eq!(inspect(&text, EXE), status, "{text}");
            assert!(previous_command(&text, EXE).is_none());
            assert!(set(&text, EXE).is_none());
        }
    }
}
