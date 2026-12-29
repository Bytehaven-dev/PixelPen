//! Artistic direction is shared by MCP, the connection hub and exported skills.
//! Keep protocol instructions in the host so the guide also works on its own.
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
