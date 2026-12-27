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

fn write_package(path: &std::path::Path) -> crate::project_io::FileResult<()> {
    use std::io::Write;
    use zip::{write::SimpleFileOptions, ZipWriter};

    if !path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("zip")) {
        return Err("Skill 压缩包须以 .zip 结尾。".into());
    }
    crate::project_io::atomic_write(path, |output| {
        let mut archive = ZipWriter::new(output);
        let extras = [
            ("SKILL.md", SKILL),
            ("INSTALL.md", include_str!("../../plugins/agent-skill/INSTALL.md")),
            ("LICENSE.md", include_str!("../../plugins/agent-skill/LICENSE.md")),
            ("CC-BY-SA-4.0.txt", include_str!("../../LICENSES/CC-BY-SA-4.0.txt")),
        ];
        let topics = REFERENCES.iter().zip(&TOPICS[1..]).map(|(&file, &(_, text))| (file, text));
        for (file, text) in extras.into_iter().chain(topics) {
            archive.start_file(format!("pixelpen-studio/{file}"), SimpleFileOptions::default())?;
            archive.write_all(text.as_bytes())?;
        }
        archive.finish()?;
        Ok(())
    })
}

#[tauri::command]
pub(crate) async fn export_skill_archive(path: std::path::PathBuf) -> Result<(), String> {
    crate::project_io::run_file(move || write_package(&path)).await
}

#[test]
fn offline_package_includes_each_mcp_topic_and_terms() {
    use std::io::Read;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("技能.zip");
    assert!(write_package(&dir.path().join("draft.pxp")).is_err());
    write_package(&path).unwrap();
    let mut zip = zip::ZipArchive::new(std::fs::File::open(path).unwrap()).unwrap();
    assert_eq!(zip.len(), TOPICS.len() + 3);
    for (&file, &(_, text)) in std::iter::once(&"SKILL.md").chain(REFERENCES.iter()).zip(TOPICS) {
        let mut actual = String::new();
        zip.by_name(&format!("pixelpen-studio/{file}")).unwrap().read_to_string(&mut actual).unwrap();
        assert_eq!(text, actual);
    }
    for name in ["INSTALL.md", "LICENSE.md", "CC-BY-SA-4.0.txt"] {
        assert!(zip.by_name(&format!("pixelpen-studio/{name}")).unwrap().size() > 0);
    }
}

// Send a short reminder once, even to clients that skip MCP resources and instructions.
pub const DRAWING_CUE: &str = concat!(
    "用户指定的画风、色板和范围优先。整帧默认 32 色以内，共用明暗色。可保留连贯外描边和关键遮挡线，避免逐件圈边。",
    "人物查 character、style、light。按同屏参照选 2、3、3.5 或 3.5+ 头身，核对同向素体、锚点、承重脚、肩肘腕与髋膝踝。",
    "区分日式或中式画法与服装设定。先定款式，披风随肩、下摆随腰，鞋按踝、脚跟和前掌定形。检查眼睛大小与发束层次，先用姿态传情，按需画表情。",
    "道具先搭对称结构，再按光向分别画两侧。用剪影看姿势和服装、灰度看遮挡、原色原大看脸和手脚。",
    "收尾用 pixelpen_live_inspect 带 tabId、streamId 和 deep=true 核对目标帧的 project.frameDiagnostics[].uniqueColors。"
);
