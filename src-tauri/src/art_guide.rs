//! Artistic direction is shared by MCP, the connection hub and exported skills.
//! Keep protocol instructions in the host so the guide also works on its own.
pub const SKILL: &str = include_str!("../../plugins/agent-skill/SKILL.md");

pub const TOPICS: &[(&str, &str)] = &[
    ("overview", SKILL),
    (
        "character",
        include_str!("../../plugins/agent-skill/references/character-refinement.md"),
    ),
    (
        "style",
        include_str!("../../plugins/agent-skill/references/style-costume.md"),
    ),
    (
        "light",
        include_str!("../../plugins/agent-skill/references/form-light.md"),
    ),
    (
        "motion",
        include_str!("../../plugins/agent-skill/references/motion.md"),
    ),
    (
        "materials",
        include_str!("../../plugins/agent-skill/references/materials.md"),
    ),
    (
        "nature",
        include_str!("../../plugins/agent-skill/references/nature.md"),
    ),
    (
        "projection",
        include_str!("../../plugins/agent-skill/references/projection.md"),
    ),
    (
        "scenes",
        include_str!("../../plugins/agent-skill/references/scenes.md"),
    ),
];

// Send a short reminder once, even to clients that skip MCP resources and instructions.
pub const DRAWING_CUE: &str = concat!(
    "用户指定的画风、色板和范围优先。整帧默认 32 色以内，共用明暗色。可保留连贯外描边和关键遮挡线，避免逐件圈边。",
    "人物查 character、style、light。按同屏参照选 2、3、3.5 或 3.5+ 头身，核对同向素体、锚点、承重脚、肩肘腕与髋膝踝。",
    "区分日式或中式画法与服装设定。先定款式，披风随肩、下摆随腰，鞋按踝、脚跟和前掌定形。检查眼睛大小与发束层次，先用姿态传情，按需画表情。",
    "道具先搭对称结构，再按光向分别画两侧。用剪影看姿势和服装、灰度看遮挡、原色原大看脸和手脚。",
    "收尾用 pixelpen_live_inspect 带 tabId、streamId 和 deep=true 核对目标帧的 project.frameDiagnostics[].uniqueColors。"
);
