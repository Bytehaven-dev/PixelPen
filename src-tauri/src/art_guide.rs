//! Artistic direction is shared by MCP, the connection hub and exported skills.
//! Keep protocol instructions in the host so the guide also works on its own.
use serde_json::{Value, json};
use std::sync::OnceLock;

pub const SKILL: &str = include_str!("../../plugins/agent-skill/SKILL.md");

// Keep the MCP catalog and the offline package in lockstep.
macro_rules! guides {
    ($($topic:literal => $file:literal),+ $(,)?) => {
        pub const TOPICS: &[(&str, &str)] = &[
            ("overview", SKILL),
            $(($topic, include_str!(concat!("../../plugins/agent-skill/references/", $file)))),+
        ];
        pub const EN_TOPICS: &[(&str, &str)] = &[
            ("overview", EN_SKILL),
            $(($topic, include_str!(concat!("../../plugins/agent-skill/en/references/", $file)))),+
        ];
        const REFERENCES: &[&str] = &[$(concat!("references/", $file)),+];
    };
}

guides! {
    "character" => "character-refinement.md",
    "style" => "style-costume.md",
    "light" => "form-light.md",
    "motion" => "motion.md",
    "materials" => "materials.md",
    "nature" => "nature.md",
    "projection" => "projection.md",
    "scenes" => "scenes.md",
}

/// Condensed English editions live under `plugins/agent-skill/en/` with the same topic keys.
pub const EN_SKILL: &str = include_str!("../../plugins/agent-skill/en/SKILL.md");

#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GuideLang {
    Zh,
    En,
}

impl GuideLang {
    pub(crate) fn from_tool_args(args: &Value) -> Result<Self, &'static str> {
        match args.get("lang") {
            None => Ok(Self::Zh),
            Some(Value::String(lang)) if lang == "zh" => Ok(Self::Zh),
            Some(Value::String(lang)) if lang == "en" => Ok(Self::En),
            _ => Err("INVALID_ARGS: Use zh or en for lang."),
        }
    }

    fn topics(self) -> &'static [(&'static str, &'static str)] {
        match self {
            Self::Zh => TOPICS,
            Self::En => EN_TOPICS,
        }
    }

    pub(crate) fn overview(self) -> &'static str {
        self.topics()[0].1
    }

    pub fn code(self) -> &'static str {
        match self {
            Self::Zh => "zh",
            Self::En => "en",
        }
    }
}

/// Look up a topic in the requested language. `None` topic means `overview`.
pub fn lookup(topic: Option<&str>, lang: GuideLang) -> Option<(&'static str, &'static str)> {
    let key = topic.unwrap_or("overview");
    lang.topics().iter().find(|(name, _)| *name == key).copied()
}

// FNV-1a over the embedded catalog. 0xff cannot appear in UTF-8, so even
// adjacent keys and bodies with the same concatenation remain distinct.
fn catalog_version(zh: &[(&str, &str)], en: &[(&str, &str)]) -> String {
    let mut hash = crate::exporters::FNV1A64_OFFSET;
    for (lang, topics) in [(GuideLang::Zh, zh), (GuideLang::En, en)] {
        for &(key, text) in topics {
            // Normalize only for versioning. Tools, resources and ZIPs share the original text.
            let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
            for field in [lang.code(), key, normalized.as_str()] {
                for byte in field.bytes().chain([0xff]) {
                    hash = crate::exporters::fnv1a64_step(hash, byte);
                }
            }
        }
    }
    format!("fnv1a64:{hash:016x}")
}

/// One cache version for both editions, independent of the running desktop or project.
pub fn guide_version() -> &'static str {
    static VERSION: OnceLock<String> = OnceLock::new();
    VERSION.get_or_init(|| catalog_version(TOPICS, EN_TOPICS))
}

const MAX_GUIDE_TEXT_BYTES: usize = 64 * 1024;

fn checked_response(body: Value) -> Result<Value, String> {
    // Match mcp::tool_ok_json's TextContent, including escaped Markdown and indentation.
    let text = serde_json::to_string_pretty(&body)
        .map_err(|err| format!("INTERNAL: Could not serialize art guidance: {err}"))?;
    if text.len() > MAX_GUIDE_TEXT_BYTES {
        return Err("PAYLOAD_TOO_LARGE: Art guidance exceeds 64 KiB. Request fewer topics.".into());
    }
    Ok(body)
}

// Topic keys come only from the fixed catalog. Distinguish a single topic
// from a one-element topics array, since they have different response shapes.
fn selection_key(
    version: &str, lang: GuideLang, name: &str, extras: &[(&str, &str)], include_overview: bool,
) -> String {
    let language = lang.code();
    if extras.is_empty() {
        return format!("{version}:{language}:topic:{name}");
    }
    let mode = if include_overview { "overview+topics" } else { "topics" };
    let keys = extras.iter().map(|&(key, _)| key).collect::<Vec<_>>().join(",");
    format!("{version}:{language}:{mode}:{keys}")
}

/// Validate the full selection before honoring a caller's knownCacheKey.
pub fn tool_response(args: &Value) -> Result<Value, String> {
    let fields = args.as_object().ok_or("INVALID_ARGS: Expected an art guide arguments object.")?;
    if fields.keys().any(|key| !matches!(
        key.as_str(), "topic" | "topics" | "lang" | "includeOverview" | "knownCacheKey"
    )) {
        return Err("INVALID_ARGS: Only topic, topics, lang, includeOverview and knownCacheKey are accepted.".into());
    }
    let string = |key: &str| {
        fields.get(key).map(|v| {
            v.as_str().ok_or_else(|| format!("INVALID_ARGS: {key} must be a string."))
        }).transpose()
    };
    let lang = GuideLang::from_tool_args(args)?;
    let known = string("knownCacheKey")?;
    if known.is_some_and(|v| v.is_empty() || v.chars().any(|c| c.is_whitespace() || c.is_control())) {
        return Err("INVALID_ARGS: Use a nonempty cacheKey without whitespace or control characters.".into());
    }

    let choices = |start: usize| {
        lang.topics()[start..].iter().map(|&(key, _)| key).collect::<Vec<_>>().join(", ")
    };
    let topic = string("topic")?;
    let (name, guide) = lookup(topic, lang)
        .ok_or_else(|| format!("INVALID_ARGS: Choose topic from {}.", choices(0)))?;
    let mut extras = Vec::new();
    if let Some(value) = fields.get("topics") {
        if topic.is_some() {
            return Err("INVALID_ARGS: Supply either topic or topics, never both.".into());
        }
        let requested = value.as_array().filter(|items| (1..=3).contains(&items.len()))
            .ok_or("INVALID_ARGS: topics must be an array of 1 to 3 topic keys.")?;
        for item in requested {
            let (key, text) = item.as_str().and_then(|key| lookup(Some(key), lang))
                .ok_or_else(|| format!("INVALID_ARGS: Choose 1 to 3 distinct topics from {}.", choices(1)))?;
            if key == "overview" || extras.iter().any(|&(previous, _)| previous == key) {
                return Err("INVALID_ARGS: Use distinct topics and omit the automatic overview.".into());
            }
            extras.push((key, text));
        }
    }
    let include_overview = match fields.get("includeOverview") {
        None => true,
        Some(Value::Bool(value)) if !extras.is_empty() => *value,
        _ => return Err("INVALID_ARGS: includeOverview must be a boolean supplied only with topics.".into()),
    };

    let version = guide_version();
    let key = selection_key(version, lang, name, &extras, include_overview);
    let cached = known == Some(key.as_str());
    let mut body = json!({"lang":lang.code(), "guideVersion":version, "cacheKey":key});
    if extras.is_empty() || include_overview {
        body["topic"] = Value::from(name);
        if !cached {
            body["guide"] = Value::from(guide);
        }
    }
    if cached {
        body["notModified"] = Value::Bool(true);
        if !extras.is_empty() {
            body["requestedTopics"] = args["topics"].clone();
        }
    } else if !extras.is_empty() {
        body["topics"] = Value::Array(extras.into_iter().map(|(key, text)| {
            json!({"topic":key, "guide":text})
        }).collect());
    }
    checked_response(body)
}

fn write_package(path: &std::path::Path, lang: GuideLang) -> crate::project_io::FileResult<()> {
    use std::io::Write;
    use zip::{write::SimpleFileOptions, ZipWriter};

    if !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("zip")) {
        return Err("Skill 压缩包须以 .zip 结尾。".into());
    }
    crate::project_io::atomic_write(path, |output| {
        let mut archive = ZipWriter::new(output);
        let extras = [
            ("SKILL.md", lang.overview()),
            ("INSTALL.md", include_str!("../../plugins/agent-skill/INSTALL.md")),
            ("LICENSE.md", include_str!("../../plugins/agent-skill/LICENSE.md")),
            ("CC-BY-SA-4.0.txt", include_str!("../../LICENSES/CC-BY-SA-4.0.txt")),
        ];
        let topics = REFERENCES.iter().zip(&lang.topics()[1..]).map(|(&file, &(_, text))| (file, text));
        for (file, text) in extras.into_iter().chain(topics) {
            archive.start_file(format!("pixelpen-studio/{file}"), SimpleFileOptions::default())?;
            archive.write_all(text.as_bytes())?;
        }
        archive.finish()?;
        Ok(())
    })
}

#[tauri::command]
pub(crate) async fn export_skill_archive(path: std::path::PathBuf, lang: Option<GuideLang>) -> Result<(), String> {
    crate::project_io::run_file(move || write_package(&path, lang.unwrap_or(GuideLang::Zh))).await
}

// Send a short reminder once, even to clients that skip MCP resources and instructions.
pub const DRAWING_CUE: &str = concat!(
    "用户指定的画风、色板和范围优先。按问题选读 pixelpen_art_guide。参考同屏资产，保留原稿特征，局部精修保护其他帧和图层。",
    "整帧默认 32 色以内，先共用色阶，保留必要外线和遮挡线。人物按需查 character、style、light，核对同向素体、锚点、承重脚、肩肘腕与髋膝踝。",
    "手势看掌向和接触，步态按镜头投出地面脚位，转动时重看装备的可见面。",
    "道具只对成对结构查对称，按光向分别受光。用剪影看大形，灰度看明暗，回原色原大和实际背景判断。动作按时长复看。",
    "收尾用 pixelpen_live_inspect 带 tabId、streamId 和 deep=true 核对目标帧的 project.frameDiagnostics[].uniqueColors。"
);

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_tracks_keys_and_both_editions_across_line_endings() {
        let zh = [("overview", "甲\n乙\n")];
        let en = [("overview", "A\nB")];
        let version = catalog_version(&zh, &en);
        assert_eq!(version, catalog_version(&[("overview", "甲\r\n乙\r\n")], &[("overview", "A\rB")]));
        assert_ne!(version, catalog_version(&[("overview", "甲\n乙")], &en));
        assert_ne!(version, catalog_version(&zh, &[("overview", "A\nC")]));
        assert_ne!(version, catalog_version(&[("other", "甲\n乙\n")], &en));
        assert_ne!(catalog_version(&[("a", "bc")], &en), catalog_version(&[("ab", "c")], &en));
        assert_eq!(guide_version(), catalog_version(TOPICS, EN_TOPICS));
    }

    #[test]
    fn single_topic_keeps_the_original_body_unless_explicitly_cached() {
        let version = guide_version();
        assert_eq!(tool_response(&json!({})), tool_response(&json!({"topic":"overview", "lang":"zh"})));
        let mut keys = std::collections::BTreeSet::new();
        for lang in [GuideLang::Zh, GuideLang::En] {
            for &(topic, text) in lang.topics() {
                let mut args = json!({"topic":topic, "lang":lang.code()});
                let full = tool_response(&args).unwrap();
                let key = full["cacheKey"].as_str().unwrap();
                assert!(!key.is_empty() && keys.insert(key.to_owned()));
                assert_eq!(full, json!({
                    "topic":topic, "lang":lang.code(), "guide":text, "guideVersion":version, "cacheKey":key
                }));
                args["knownCacheKey"] = json!(version);
                assert_eq!(tool_response(&args).unwrap(), full);
                args["knownCacheKey"] = json!(key);
                assert_eq!(tool_response(&args).unwrap(), json!({
                    "topic":topic, "lang":lang.code(), "guideVersion":version, "cacheKey":key, "notModified":true
                }));
            }
        }
    }

    #[test]
    fn references_without_overview_omit_both_primary_fields_on_hits_and_misses() {
        let mut args = json!({"lang":"en", "topics":["light", "character"], "includeOverview":false});
        let full = tool_response(&args).unwrap();
        let key = full["cacheKey"].as_str().unwrap();
        assert_eq!(full, json!({
            "lang":"en", "guideVersion":guide_version(), "cacheKey":key,
            "topics":[
                {"topic":"light", "guide":lookup(Some("light"), GuideLang::En).unwrap().1},
                {"topic":"character", "guide":lookup(Some("character"), GuideLang::En).unwrap().1}
            ]
        }));
        args["knownCacheKey"] = json!(key);
        assert_eq!(tool_response(&args).unwrap(), json!({
            "lang":"en", "guideVersion":guide_version(), "cacheKey":key, "notModified":true,
            "requestedTopics":["light", "character"]
        }));
    }

    #[test]
    fn cache_hits_require_the_same_version_language_order_and_overview_mode() {
        let initial = tool_response(&json!({"topics":["light","character"]})).unwrap();
        let key = &initial["cacheKey"];
        let hit = tool_response(&json!({
            "lang":"zh", "topics":["light","character"], "includeOverview":true, "knownCacheKey":key
        })).unwrap();
        assert_eq!(hit, json!({
            "topic":"overview", "lang":"zh", "guideVersion":guide_version(), "cacheKey":key,
            "notModified":true, "requestedTopics":["light","character"]
        }));
        for mut changed in [
            json!({"topics":["light","character"], "lang":"en"}),
            json!({"topics":["light","style"]}),
            json!({"topics":["character","light"]}),
            json!({"topics":["light","character"], "includeOverview":false}),
            json!({"topic":"overview"}),
        ] {
            let expected = tool_response(&changed).unwrap();
            assert_ne!(expected["cacheKey"], *key);
            changed["knownCacheKey"] = key.clone();
            assert_eq!(tool_response(&changed).unwrap(), expected);
        }
        let stale = selection_key("previous", GuideLang::Zh, "overview", &[("light",""), ("character","")], true);
        assert_eq!(tool_response(&json!({"topics":["light","character"], "knownCacheKey":stale})).unwrap(), initial);
        let single = tool_response(&json!({"topic":"light"})).unwrap();
        let array = tool_response(&json!({
            "topics":["light"], "includeOverview":false, "knownCacheKey":single["cacheKey"]
        })).unwrap();
        assert_ne!(single["cacheKey"], array["cacheKey"]);
        assert_eq!(array["topics"][0]["guide"], single["guide"]);
    }

    #[test]
    fn invalid_requests_never_fall_back_to_overview_or_a_cache_hit() {
        let cached = tool_response(&json!({})).unwrap();
        for mut args in [
            json!(null), json!([]), json!("overview"), json!({"unknown":true}),
            json!({"lang":null}), json!({"lang":false}), json!({"lang":"EN"}), json!({"lang":"fr"}),
            json!({"topic":null}), json!({"topic":["light"]}), json!({"topic":""}), json!({"topic":"unknown"}),
            json!({"topics":null}), json!({"topics":"light"}), json!({"topics":[]}),
            json!({"topics":["light", "style", "motion", "nature"]}),
            json!({"topics":["light", "light"]}), json!({"topics":["overview"]}),
            json!({"topics":["light", "unknown"]}), json!({"topics":[false]}), json!({"topics":[null]}),
            json!({"topic":"overview", "topics":["light"]}), json!({"topic":"light", "topics":["style"]}),
            json!({"includeOverview":true}), json!({"topic":"light", "includeOverview":false}),
            json!({"topics":["light"], "includeOverview":"false"}), json!({"topics":["light"], "includeOverview":null}),
            json!({"knownGuideVersion":guide_version()}), json!({"knownCacheKey":null}), json!({"knownCacheKey":123}),
            json!({"knownCacheKey":""}), json!({"knownCacheKey":" "}), json!({"knownCacheKey":"x\n"}),
        ] {
            assert!(tool_response(&args).unwrap_err().starts_with("INVALID_ARGS:"), "{args}");
            if args.is_object() && args.get("knownCacheKey").is_none() {
                args["knownCacheKey"] = cached["cacheKey"].clone();
                assert!(tool_response(&args).unwrap_err().starts_with("INVALID_ARGS:"), "{args}");
            }
        }
    }

    #[test]
    fn response_limit_counts_pretty_json_utf8_bytes_including_escapes() {
        let prefix = "中\n\"";
        let overhead = serde_json::to_string_pretty(&json!({"guide":prefix})).unwrap().len();
        let guide = format!("{prefix}{}", "x".repeat(64 * 1024 - overhead));
        let exact = json!({"guide":guide});
        assert_eq!(checked_response(exact.clone()).unwrap(), exact);
        let error = checked_response(json!({"guide":guide + "x"})).unwrap_err();
        assert!(error.starts_with("PAYLOAD_TOO_LARGE:") && error.contains("64 KiB"));
    }

    #[test]
    fn every_supported_topic_combination_fits_the_text_budget() {
        // Reordering a selection changes the text but not its byte count.
        let mut selections = std::collections::BTreeSet::new();
        for lang in [GuideLang::Zh, GuideLang::En] {
            let topics = &lang.topics()[1..];
            let mut largest = [(0, Vec::new()), (0, Vec::new())];
            for mask in 1..(1usize << topics.len()) {
                if mask.count_ones() > 3 {
                    continue;
                }
                let keys: Vec<_> = topics.iter().enumerate()
                    .filter(|(i, _)| mask & (1 << i) != 0)
                    .map(|(_, &(key, _))| key)
                    .collect();
                let mut args = json!({"lang":lang.code(), "topics":keys});
                for include in [true, false] {
                    if !include {
                        args["includeOverview"] = json!(false);
                    }
                    let body = tool_response(&args).unwrap_or_else(|err| panic!("{args}: {err}"));
                    assert_eq!(body.get("guide").and_then(Value::as_str), include.then(|| lang.overview()));
                    assert_eq!(body["topics"].as_array().unwrap().len(), keys.len());
                    assert!(selections.insert(body["cacheKey"].as_str().unwrap().to_owned()), "{args}");
                    let bytes = serde_json::to_string_pretty(&body).unwrap().len();
                    assert!(bytes <= 64 * 1024);
                    let maximum = &mut largest[usize::from(include)];
                    if bytes > maximum.0 {
                        *maximum = (bytes, keys.clone());
                    }
                }
            }
            for (include, (bytes, keys)) in [false, true].into_iter().zip(largest) {
                println!("{} {keys:?}, overview={include}: {bytes} UTF-8 bytes, {}", lang.code(), guide_version());
            }
        }
    }

    #[test]
    fn overview_links_match_catalog_and_packaged_references() {
        use std::collections::BTreeSet;
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins/agent-skill");
        let files: BTreeSet<_> = std::fs::read_dir(root.join("references")).unwrap()
            .map(|entry| entry.unwrap().path())
            .filter(|p| p.extension().is_some_and(|ext| ext == "md"))
            .collect();
        let catalog: BTreeSet<_> = REFERENCES.iter().map(|path| root.join(path)).collect();
        assert_eq!(catalog, files, "Desktop and web skill packages must cover the same topics");
        assert_eq!(catalog.len(), REFERENCES.len());
        let keys: BTreeSet<_> = TOPICS.iter().map(|(key, _)| key).collect();
        assert_eq!(keys.len(), TOPICS.len(), "Topic keys must be unique");
        for (&file, &(key, _)) in REFERENCES.iter().zip(&TOPICS[1..]) {
            let link = format!("]({file})");
            let name = format!("`{key}`");
            assert!(SKILL.lines().any(|line| line.contains(&link) && line.contains(&name)),
                "Missing offline link or MCP topic mapping for {key} in the overview");
        }
    }

    #[test]
    fn english_topics_cover_every_chinese_topic_key() {
        let zh: Vec<&str> = TOPICS.iter().map(|(key, _)| *key).collect();
        let en: Vec<&str> = EN_TOPICS.iter().map(|(key, _)| *key).collect();
        assert_eq!(zh, en);
        for ((key, text), (_, original)) in EN_TOPICS.iter().zip(TOPICS) {
            assert!(text.len() > 200, "English topic summaries must stay useful");
            assert_ne!(text, original, "Missing English translation for {key}");
        }
        assert_eq!(lookup(Some("light"), GuideLang::En).unwrap().0, "light");
        assert_eq!(lookup(None, GuideLang::Zh).unwrap().0, "overview");
        assert!(lookup(Some("missing"), GuideLang::En).is_none());
    }

    #[test]
    fn offline_package_includes_each_mcp_topic_and_terms() {
        for lang in [GuideLang::Zh, GuideLang::En] {
            check_package(lang);
        }
    }

    fn check_package(lang: GuideLang) {
        use std::io::Read;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("技能.zip");
        assert!(write_package(&dir.path().join("draft.pxp"), lang).is_err());
        write_package(&path, lang).unwrap();
        let mut zip = zip::ZipArchive::new(std::fs::File::open(path).unwrap()).unwrap();
        assert_eq!(zip.len(), lang.topics().len() + 3);
        for (&file, &(_, text)) in std::iter::once(&"SKILL.md").chain(REFERENCES.iter()).zip(lang.topics()) {
            if file != "SKILL.md" {
                assert!(lang.overview().contains(&format!("]({file})")));
            }
            let mut actual = String::new();
            zip.by_name(&format!("pixelpen-studio/{file}")).unwrap().read_to_string(&mut actual).unwrap();
            assert_eq!(text, actual);
        }
        for name in ["INSTALL.md", "LICENSE.md", "CC-BY-SA-4.0.txt"] {
            assert!(zip.by_name(&format!("pixelpen-studio/{name}")).unwrap().size() > 0);
        }
    }
}
