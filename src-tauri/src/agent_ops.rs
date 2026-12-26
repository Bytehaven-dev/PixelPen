use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::Path;

use base64::Engine;
use image::RgbaImage;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::atlas::parse_color;
use crate::importers::{self, aseprite, gif, smart_slice};
use crate::live_fx::apply_layer_live_fx;
use crate::macro_runner;
use crate::project_io::{import_png, FileResult};
use crate::schema::{
    AnimationDirection, AnimationTag, BlendMode, BoxKind, EngineOptions, ExportProfile,
    ExportTarget, Frame, FrameEvent, GameMetadata, Layer, LayerKind, LayerSplit, LiveLayerFx,
    MacroDef, MacroStep, MetadataBox, OutlineMode, PackingLayout, PackingOptions, Pivot, Project,
    ProjectManifest, Rect, Slice9, Socket, SocketKeyframe, MAX_FRAMES, MAX_LAYERS, MAX_SIDE,
    MAX_UNIQUE_CEL_PIXELS, PROJECT_FORMAT, PROJECT_VERSION,
};

const DEFAULT_PALETTE: [&str; 24] = [
    "#26232F", "#47404C", "#78646A", "#BBA89C", "#E6D8BB", "#FFF0D1", "#713D41", "#A74E3D",
    "#C7653D", "#E88A48", "#F6AA60", "#FFD382", "#343D42", "#48605B", "#69856A", "#93AA76",
    "#B7CB8A", "#D7DC9A", "#235057", "#337878", "#52A298", "#80C4AF", "#637D99", "#B0B6CC",
];

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateProjectSpec {
    #[serde(default = "default_project_name")]
    pub name: String,
    pub width: u32,
    pub height: u32,
    #[serde(default = "default_fps")]
    pub fps: u32,
    #[serde(default = "default_frame_count")]
    pub frames: usize,
    #[serde(default)]
    pub palette: Option<Vec<String>>,
    #[serde(default)]
    pub layers: Option<Vec<String>>,
    #[serde(default)]
    pub export_profiles: Vec<ExportProfileInput>,
}

fn default_project_name() -> String {
    "未命名精灵".into()
}

fn default_fps() -> u32 {
    8
}

fn default_frame_count() -> usize {
    1
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ImageImportMode {
    Auto,
    Single,
    Grid,
    SmartSlice,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ResizeAnchor {
    #[default]
    TopLeft,
    TopCenter,
    TopRight,
    CenterLeft,
    Center,
    CenterRight,
    BottomLeft,
    BottomCenter,
    BottomRight,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PropValue {
    Null,
    Bool(bool),
    Int(i64),
    Float(f64),
    Str(String),
    Array(Vec<PropValue>),
    Map(BTreeMap<String, PropValue>),
}

impl PropValue {
    fn into_json(self) -> Value {
        match self {
            Self::Null => Value::Null,
            Self::Bool(b) => Value::Bool(b),
            Self::Int(n) => json!(n),
            Self::Float(f) => json!(f),
            Self::Str(s) => Value::String(s),
            Self::Array(arr) => Value::Array(arr.into_iter().map(Self::into_json).collect()),
            Self::Map(map) => Value::Object(
                map.into_iter()
                    .map(|(k, v)| (k, v.into_json()))
                    .collect(),
            ),
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RectInput {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl RectInput {
    fn to_schema(self) -> FileResult<Rect> {
        if ![self.x, self.y, self.w, self.h].iter().all(|v| v.is_finite()) {
            return Err("矩形坐标必须为有限数字。".into());
        }
        Ok(Rect {
            x: self.x,
            y: self.y,
            w: self.w,
            h: self.h,
        })
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SocketKeyframeInput {
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub angle: f64,
}

impl SocketKeyframeInput {
    fn to_schema(self) -> FileResult<SocketKeyframe> {
        if ![self.x, self.y, self.angle].iter().all(|v| v.is_finite()) {
            return Err("Socket 关键帧坐标必须为有限数字。".into());
        }
        Ok(SocketKeyframe {
            x: self.x,
            y: self.y,
            angle: self.angle,
        })
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineOptionsInput {
    #[serde(default)]
    pub ppu: Option<f64>,
    #[serde(default)]
    pub res_prefix: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportProfileInput {
    pub id: String,
    pub name: String,
    pub target: ExportTarget,
    pub output_dir: String,
    #[serde(default)]
    pub base_name: String,
    #[serde(default = "default_packing_options")]
    pub packing_options: PackingOptions,
    #[serde(default)]
    pub engine_options: EngineOptionsInput,
    #[serde(default)]
    pub auto_sync_on_save: bool,
}

fn default_packing_options() -> PackingOptions {
    PackingOptions {
        layout: PackingLayout::Packed,
        pot: false,
        square: None,
        columns: None,
        trim: false,
        padding: 1,
        extrude: 0,
        dedup: false,
        layer_split: LayerSplit::Merged,
        scale: 1,
    }
}

impl ExportProfileInput {
    fn to_schema(&self) -> FileResult<ExportProfile> {
        if let Some(ppu) = self.engine_options.ppu {
            if !ppu.is_finite() || ppu <= 0.0 {
                return Err("engineOptions.ppu 必须为正有限数。".into());
            }
        }
        crate::atlas::validate_options(&self.packing_options)?;
        Ok(ExportProfile {
            id: self.id.clone(),
            name: self.name.clone(),
            target: self.target,
            output_dir: self.output_dir.clone(),
            base_name: self.base_name.clone(),
            packing_options: self.packing_options.clone(),
            engine_options: EngineOptions {
                ppu: self.engine_options.ppu,
                res_prefix: self.engine_options.res_prefix.clone(),
            },
            auto_sync_on_save: self.auto_sync_on_save,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PixelPoint {
    pub x: i32,
    pub y: i32,
    pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagSpec {
    #[serde(default)]
    pub id: Option<String>,
    pub name: String,
    pub from: usize,
    pub to: usize,
    #[serde(default = "default_direction")]
    pub direction: AnimationDirection,
    #[serde(rename = "loop", default = "default_true")]
    pub r#loop: bool,
    #[serde(default = "default_tag_color")]
    pub color: String,
}

fn default_direction() -> AnimationDirection {
    AnimationDirection::Forward
}

fn default_true() -> bool {
    true
}

fn default_tag_color() -> String {
    "#3ecf6e".into()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(
    tag = "op",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AgentOp {
    SetPalette {
        colors: Vec<String>,
        #[serde(default)]
        append: bool,
    },
    RemapPalette {
        mapping: BTreeMap<String, String>,
        #[serde(default)]
        frame: Option<usize>,
        #[serde(default)]
        layer: Option<String>,
    },
    QuantizeToPalette {
        #[serde(default)]
        frame: Option<usize>,
        #[serde(default)]
        layer: Option<String>,
        #[serde(default)]
        snap_alpha: bool,
    },
    ResizeCanvas {
        width: u32,
        height: u32,
        #[serde(default)]
        anchor: ResizeAnchor,
    },
    AddLayer {
        #[serde(default)]
        id: Option<String>,
        name: String,
        #[serde(default)]
        kind: LayerKind,
        #[serde(default)]
        parent_id: Option<String>,
        #[serde(default = "default_opacity")]
        opacity: u8,
        #[serde(default)]
        blend_mode: BlendMode,
        #[serde(default = "default_true")]
        visible: bool,
    },
    UpdateLayer {
        layer: String,
        #[serde(default)]
        name: Option<String>,
        #[serde(default)]
        visible: Option<bool>,
        #[serde(default)]
        opacity: Option<u8>,
        #[serde(default)]
        locked: Option<bool>,
        #[serde(default)]
        blend_mode: Option<BlendMode>,
        #[serde(default)]
        live_fx: Option<Vec<LiveLayerFx>>,
    },
    RemoveLayer {
        layer: String,
    },
    AddFrame {
        #[serde(default)]
        index: Option<usize>,
        #[serde(default)]
        duration_ms: Option<u32>,
        #[serde(default)]
        duplicate_from: Option<usize>,
        #[serde(default)]
        linked: bool,
    },
    UpdateFrame {
        frame: usize,
        #[serde(default)]
        duration_ms: Option<u32>,
        #[serde(default)]
        events: Option<Vec<FrameEvent>>,
    },
    RemoveFrame {
        frame: usize,
    },
    SetTags {
        tags: Vec<TagSpec>,
        #[serde(default)]
        replace: bool,
    },
    DrawGrid {
        #[serde(default)]
        frame: Option<usize>,
        #[serde(default)]
        layer: Option<String>,
        #[serde(default)]
        x: i32,
        #[serde(default)]
        y: i32,
        rows: Vec<String>,
        #[serde(default)]
        legend: BTreeMap<String, Option<String>>,
        #[serde(default)]
        clear_dot: bool,
    },
    SetPixels {
        #[serde(default)]
        frame: Option<usize>,
        #[serde(default)]
        layer: Option<String>,
        pixels: Vec<PixelPoint>,
    },
    DrawLine {
        #[serde(default)]
        frame: Option<usize>,
        #[serde(default)]
        layer: Option<String>,
        x0: i32,
        y0: i32,
        x1: i32,
        y1: i32,
        color: String,
        #[serde(default = "default_one")]
        thickness: u32,
    },
    DrawRect {
        #[serde(default)]
        frame: Option<usize>,
        #[serde(default)]
        layer: Option<String>,
        x: i32,
        y: i32,
        w: u32,
        h: u32,
        color: String,
        #[serde(default = "default_true")]
        fill: bool,
    },
    DrawEllipse {
        #[serde(default)]
        frame: Option<usize>,
        #[serde(default)]
        layer: Option<String>,
        cx: i32,
        cy: i32,
        rx: u32,
        ry: u32,
        color: String,
        #[serde(default = "default_true")]
        fill: bool,
    },
    FloodFill {
        #[serde(default)]
        frame: Option<usize>,
        #[serde(default)]
        layer: Option<String>,
        x: i32,
        y: i32,
        color: String,
    },
    ClearRect {
        #[serde(default)]
        frame: Option<usize>,
        #[serde(default)]
        layer: Option<String>,
        x: i32,
        y: i32,
        w: u32,
        h: u32,
    },
    ShiftCel {
        #[serde(default)]
        frame: Option<usize>,
        #[serde(default)]
        layer: Option<String>,
        dx: i32,
        dy: i32,
        #[serde(default)]
        wrap: bool,
    },
    FlipCel {
        #[serde(default)]
        frame: Option<usize>,
        #[serde(default)]
        layer: Option<String>,
        #[serde(default)]
        horizontal: bool,
        #[serde(default)]
        vertical: bool,
    },
    CopyCel {
        src_frame: usize,
        #[serde(default)]
        src_layer: Option<String>,
        dst_frame: usize,
        #[serde(default)]
        dst_layer: Option<String>,
        #[serde(default)]
        linked: bool,
    },
    Outline {
        #[serde(default)]
        frame: Option<usize>,
        #[serde(default)]
        layer: Option<String>,
        #[serde(default = "default_outline_mode")]
        mode: OutlineMode,
        #[serde(default = "default_connectivity")]
        connectivity: u8,
        #[serde(default)]
        inner: bool,
        #[serde(default = "default_u8_one")]
        thickness: u8,
        #[serde(default = "default_outline_color")]
        color: String,
    },
    DropShadow {
        #[serde(default)]
        frame: Option<usize>,
        #[serde(default)]
        layer: Option<String>,
        #[serde(default = "default_shadow_offset")]
        offset_x: i8,
        #[serde(default = "default_shadow_offset")]
        offset_y: i8,
        #[serde(default = "default_outline_color")]
        color: String,
        #[serde(default = "default_shadow_opacity")]
        opacity: u8,
    },
    Cleanup {
        #[serde(default = "default_one")]
        max_island_size: u32,
    },
    AutoTrim {
        #[serde(default)]
        margin: u32,
    },
    GenerateNormals {
        #[serde(default = "default_bevel")]
        bevel: u32,
    },
    SetPivot {
        x: f64,
        y: f64,
        #[serde(default)]
        normalized: bool,
        #[serde(default)]
        frame: Option<usize>,
    },
    SetSlice9 {
        slice9: Option<Slice9>,
    },
    UpsertBox {
        #[serde(default)]
        id: Option<String>,
        kind: BoxKind,
        name: String,
        from_frame: usize,
        to_frame: usize,
        rect: RectInput,
        #[serde(default)]
        props: BTreeMap<String, PropValue>,
    },
    RemoveBox {
        #[serde(default)]
        id: Option<String>,
        #[serde(default)]
        name: Option<String>,
    },
    UpsertSocket {
        #[serde(default)]
        id: Option<String>,
        name: String,
        keyframes: BTreeMap<String, SocketKeyframeInput>,
    },
    UpsertExportProfile {
        profile: ExportProfileInput,
    },
}

fn default_opacity() -> u8 {
    100
}

fn default_one() -> u32 {
    1
}

fn default_u8_one() -> u8 {
    1
}

fn default_outline_mode() -> OutlineMode {
    OutlineMode::Solid
}

fn default_connectivity() -> u8 {
    4
}

fn default_outline_color() -> String {
    "#000000".into()
}

fn default_shadow_offset() -> i8 {
    1
}

fn default_shadow_opacity() -> u8 {
    50
}

fn default_bevel() -> u32 {
    3
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyOpsReport {
    pub applied: usize,
    pub dry_run: bool,
    pub width: u32,
    pub height: u32,
    pub frame_count: usize,
    pub layer_count: usize,
    pub palette_size: usize,
    pub pixels_modified: usize,
    pub summary: Vec<String>,
}

/// Creates a clean, validated `.pxp` project ready for AI-assisted authoring or export.
pub fn create_project(spec: CreateProjectSpec) -> FileResult<Project> {
    if !(1..=MAX_SIDE).contains(&spec.width) || !(1..=MAX_SIDE).contains(&spec.height) {
        return Err(format!("画布宽高须在 1 到 {MAX_SIDE} 像素之间。").into());
    }
    if !(1..=120).contains(&spec.fps) {
        return Err("FPS 须在 1 到 120 之间。".into());
    }
    if !(1..=MAX_FRAMES).contains(&spec.frames) {
        return Err(format!("帧数须在 1 到 {MAX_FRAMES} 之间。").into());
    }
    let layer_names = spec
        .layers
        .filter(|list| !list.is_empty())
        .unwrap_or_else(|| vec!["图层 1".into()]);
    if layer_names.len() > MAX_LAYERS {
        return Err(format!("图层数不能超过 {MAX_LAYERS}。").into());
    }

    let palette = match spec.palette {
        Some(colors) => {
            let mut normalized = Vec::with_capacity(colors.len());
            for color in colors {
                let rgba = parse_hex_or_transparent(&color)?;
                normalized.push(format_rgba(rgba));
            }
            normalized
        }
        None => DEFAULT_PALETTE.iter().map(|c| (*c).to_string()).collect(),
    };

    let layers: Vec<Layer> = layer_names
        .into_iter()
        .enumerate()
        .map(|(i, name)| Layer {
            id: format!("layer-{}", i + 1),
            name: if name.trim().is_empty() {
                format!("图层 {}", i + 1)
            } else {
                name.trim().to_string()
            },
            kind: LayerKind::Raster,
            visible: true,
            opacity: 100,
            ..Layer::default()
        })
        .collect();

    let duration_ms = (1000 / spec.fps).max(1);
    let cel_bytes = (spec.width as usize) * (spec.height as usize) * 4;
    let mut cel_store = BTreeMap::new();
    let mut frames = Vec::with_capacity(spec.frames);
    for f in 0..spec.frames {
        let mut cels = BTreeMap::new();
        for layer in &layers {
            let cel_id = format!("cel-{}-{}", f + 1, layer.id);
            cel_store.insert(cel_id.clone(), vec![0u8; cel_bytes]);
            cels.insert(layer.id.clone(), cel_id);
        }
        frames.push(Frame {
            id: format!("frame-{}", f + 1),
            duration_ms,
            cels,
            events: Vec::new(),
            marker: None,
        });
    }

    let name = if spec.name.trim().is_empty() {
        default_project_name()
    } else {
        spec.name.trim().chars().take(128).collect()
    };

    let export_profiles = spec
        .export_profiles
        .iter()
        .map(ExportProfileInput::to_schema)
        .collect::<FileResult<Vec<_>>>()?;

    let project = Project::from_cels(
        ProjectManifest {
            format: PROJECT_FORMAT.into(),
            version: PROJECT_VERSION,
            name,
            width: spec.width,
            height: spec.height,
            fps: spec.fps,
            active_frame: 0,
            active_layer: 0,
            palette,
            palette_variants: Vec::new(),
            layers,
            frames,
            tags: Vec::new(),
            metadata: GameMetadata::default(),
            tile_config: Default::default(),
            normal_map: Default::default(),
            export_profiles,
            tilesets: Vec::new(),
            outfit_presets: Vec::new(),
            custom_brushes: Vec::new(),
            material_maps: Some(Default::default()),
            audio_track: None,
        },
        cel_store,
    );
    project.manifest.validated_buffers()?;
    Ok(project)
}

/// Imports an image, sprite sheet, GIF, or Aseprite document into a `.pxp` Project.
pub fn import_image_project(
    input: &Path,
    mode: ImageImportMode,
    cell_size: Option<(u32, u32)>,
) -> FileResult<Project> {
    if importers::extension(input, "ase") || importers::extension(input, "aseprite") {
        return aseprite::import(input);
    }
    if importers::extension(input, "gif") {
        return gif::import(input);
    }
    match mode {
        ImageImportMode::Single => import_png(input, None),
        ImageImportMode::Grid => {
            let Some((cw, ch)) = cell_size else {
                return Err("grid 模式必须提供 cell_w 与 cell_h。".into());
            };
            import_png(input, Some((cw, ch)))
        }
        ImageImportMode::SmartSlice => smart_slice::import(input),
        ImageImportMode::Auto => {
            if let Some((cw, ch)) = cell_size {
                import_png(input, Some((cw, ch)))
            } else {
                import_png(input, None)
            }
        }
    }
}

/// Applies a sequence of `AgentOp` mutations atomically onto `project` (or simulates if `dry_run`).
pub fn apply_ops(
    project: &mut Project,
    ops: &[AgentOp],
    dry_run: bool,
) -> FileResult<ApplyOpsReport> {
    let (working, mut report) = plan_ops(project, ops)?;
    if !dry_run {
        *project = working;
        report.dry_run = false;
    }
    Ok(report)
}

pub fn plan_ops(project: &Project, ops: &[AgentOp]) -> FileResult<(Project, ApplyOpsReport)> {
    plan_with_strokes(project, ops, &mut StrokeTrace::default())
}

pub fn plan_with_strokes(
    project: &Project,
    ops: &[AgentOp],
    trace: &mut StrokeTrace,
) -> FileResult<(Project, ApplyOpsReport)> {
    let mut working = project.clone();
    let mut pixels_modified = 0usize;
    let mut summary = Vec::with_capacity(ops.len());
    let mut serial = working.cel_store.len() + working.manifest.frames.len() + 1;

    for (index, op) in ops.iter().enumerate() {
        if matches!(op, AgentOp::ResizeCanvas { .. } | AgentOp::AutoTrim { .. }) {
            // A new coordinate system invalidates previous stroke positions.
            trace.enabled = false;
        }
        let note = apply_one(&mut working, op, &mut serial, &mut pixels_modified, trace)
            .map_err(|err| format!("Op #{index} 执行失败：{err}"))?;
        summary.push(note);
    }

    prune_unused_cels(&mut working);
    working.manifest.validated_buffers()?;

    let report = ApplyOpsReport {
        applied: ops.len(),
        dry_run: true,
        width: working.manifest.width,
        height: working.manifest.height,
        frame_count: working.manifest.frames.len(),
        layer_count: working.manifest.layers.len(),
        palette_size: working.manifest.palette.len(),
        pixels_modified,
        summary,
    };

    Ok((working, report))
}

fn apply_one(
    project: &mut Project,
    op: &AgentOp,
    serial: &mut usize,
    pixels_modified: &mut usize,
    trace: &mut StrokeTrace,
) -> FileResult<String> {
    match op {
        AgentOp::SetPalette { colors, append } => {
            let mut parsed = Vec::with_capacity(colors.len());
            for color in colors {
                parsed.push(format_rgba(parse_hex_or_transparent(color)?));
            }
            if *append {
                for hex in parsed {
                    if !project
                        .manifest
                        .palette
                        .iter()
                        .any(|c| c.eq_ignore_ascii_case(&hex))
                    {
                        project.manifest.palette.push(hex);
                    }
                }
            } else {
                project.manifest.palette = parsed;
            }
            Ok(format!("palette -> {} colors", project.manifest.palette.len()))
        }
        AgentOp::RemapPalette {
            mapping,
            frame,
            layer,
        } => {
            let mut rules = Vec::with_capacity(mapping.len());
            for (from, to) in mapping {
                rules.push((
                    resolve_color(from, &project.manifest.palette)?,
                    resolve_color(to, &project.manifest.palette)?,
                ));
            }
            let targets = collect_target_cels(project, *frame, layer.as_deref(), serial)?;
            let mut changed = 0usize;
            for cel_id in targets {
                let buf = project
                    .cel_store
                    .get_mut(&cel_id)
                    .ok_or("找不到目标 Cel 像素。")?;
                for px in buf.chunks_exact_mut(4) {
                    for &(from, to) in &rules {
                        if px == from {
                            px.copy_from_slice(&to);
                            changed += 1;
                            break;
                        }
                    }
                }
            }
            *pixels_modified += changed;
            Ok(format!("remapPalette -> {changed} pixels remapped"))
        }
        AgentOp::QuantizeToPalette {
            frame,
            layer,
            snap_alpha,
        } => {
            let palette_rgb: Vec<[u8; 4]> = project
                .manifest
                .palette
                .iter()
                .filter_map(|hex| parse_color(hex).ok())
                .filter(|c| c[3] > 0)
                .collect();
            if palette_rgb.is_empty() {
                return Err("工程调色板为空，无法执行量化。".into());
            }
            let targets = collect_target_cels(project, *frame, layer.as_deref(), serial)?;
            let mut changed = 0usize;
            for cel_id in targets {
                let buf = project
                    .cel_store
                    .get_mut(&cel_id)
                    .ok_or("找不到目标 Cel 像素。")?;
                for px in buf.chunks_exact_mut(4) {
                    if px[3] == 0 {
                        continue;
                    }
                    if *snap_alpha && px[3] < 128 {
                        px.copy_from_slice(&[0, 0, 0, 0]);
                        changed += 1;
                        continue;
                    }
                    let nearest = nearest_color([px[0], px[1], px[2]], &palette_rgb);
                    let target_alpha = if *snap_alpha { 255 } else { px[3] };
                    let next = [nearest[0], nearest[1], nearest[2], target_alpha];
                    if px != next {
                        px.copy_from_slice(&next);
                        changed += 1;
                    }
                }
            }
            *pixels_modified += changed;
            Ok(format!("quantizeToPalette -> {changed} pixels quantized"))
        }
        AgentOp::ResizeCanvas {
            width,
            height,
            anchor,
        } => {
            resize_canvas(project, *width, *height, *anchor)?;
            Ok(format!("resizeCanvas -> {width}x{height}"))
        }
        AgentOp::AddLayer {
            id,
            name,
            kind,
            parent_id,
            opacity,
            blend_mode,
            visible,
        } => {
            if project.manifest.layers.len() >= MAX_LAYERS {
                return Err(format!("图层数已达上限 {MAX_LAYERS}。").into());
            }
            if *opacity > 100 {
                return Err("图层不透明度须在 0 到 100 之间。".into());
            }
            if matches!(kind, LayerKind::Tilemap | LayerKind::Reference) {
                return Err("addLayer 仅支持 raster 或 group 图层。".into());
            }
            let layer_id = match id {
                Some(explicit) => sanitize_id(explicit)?,
                None => unique_id("layer", serial, |cand| {
                    project.manifest.layers.iter().any(|l| l.id == cand)
                }),
            };
            if project.manifest.layers.iter().any(|l| l.id == layer_id) {
                return Err(format!("图层 ID 已存在：{layer_id}").into());
            }
            if let Some(pid) = parent_id {
                if !project
                    .manifest
                    .layers
                    .iter()
                    .any(|l| &l.id == pid && l.kind == LayerKind::Group)
                {
                    return Err(format!("父分组不存在：{pid}").into());
                }
            }
            project.manifest.layers.push(Layer {
                id: layer_id.clone(),
                name: name.clone(),
                kind: *kind,
                parent_id: parent_id.clone(),
                visible: *visible,
                opacity: *opacity,
                blend_mode: *blend_mode,
                ..Layer::default()
            });
            Ok(format!("addLayer -> {layer_id} ({name})"))
        }
        AgentOp::UpdateLayer {
            layer,
            name,
            visible,
            opacity,
            locked,
            blend_mode,
            live_fx,
        } => {
            let idx = find_layer_index(project, layer)?;
            let target = &mut project.manifest.layers[idx];
            if let Some(n) = name {
                target.name = n.clone();
            }
            if let Some(v) = visible {
                target.visible = *v;
            }
            if let Some(o) = opacity {
                if *o > 100 {
                    return Err("图层不透明度须在 0 到 100 之间。".into());
                }
                target.opacity = *o;
            }
            if let Some(l) = locked {
                target.locked = *l;
            }
            if let Some(bm) = blend_mode {
                target.blend_mode = *bm;
            }
            if let Some(fx) = live_fx {
                target.live_fx = fx.clone();
            }
            Ok(format!("updateLayer -> {}", target.id))
        }
        AgentOp::RemoveLayer { layer } => {
            let idx = find_layer_index(project, layer)?;
            let layer_id = project.manifest.layers[idx].id.clone();
            let raster_remaining = project
                .manifest
                .layers
                .iter()
                .filter(|l| l.id != layer_id && l.kind == LayerKind::Raster)
                .count();
            if raster_remaining == 0 && project.manifest.layers[idx].kind == LayerKind::Raster {
                return Err("工程至少需要保留 1 个光栅图层。".into());
            }
            project.manifest.layers.remove(idx);
            for l in &mut project.manifest.layers {
                if l.parent_id.as_deref() == Some(layer_id.as_str()) {
                    l.parent_id = None;
                }
            }
            for frame in &mut project.manifest.frames {
                frame.cels.remove(&layer_id);
            }
            if project.manifest.active_layer >= project.manifest.layers.len() {
                project.manifest.active_layer = project.manifest.layers.len().saturating_sub(1);
            }
            Ok(format!("removeLayer -> {layer_id}"))
        }
        AgentOp::AddFrame {
            index,
            duration_ms,
            duplicate_from,
            linked,
        } => {
            if project.manifest.frames.len() >= MAX_FRAMES {
                return Err(format!("帧数已达上限 {MAX_FRAMES}。").into());
            }
            let insert_at = index
                .unwrap_or(project.manifest.frames.len())
                .min(project.manifest.frames.len());
            let frame_id = unique_id("frame", serial, |cand| {
                project.manifest.frames.iter().any(|f| f.id == cand)
            });
            let default_dur = (1000 / project.manifest.fps.max(1)).max(1);
            let mut cels = BTreeMap::new();
            let dur = if let Some(src_idx) = duplicate_from {
                let src = project
                    .manifest
                    .frames
                    .get(*src_idx)
                    .ok_or("duplicateFrom 帧索引越界。")?
                    .clone();
                for (layer_id, cel_id) in &src.cels {
                    if *linked {
                        cels.insert(layer_id.clone(), cel_id.clone());
                    } else if let Some(pixels) = project.cel_store.get(cel_id).cloned() {
                        let new_cel = unique_cel_id(project, "cel", serial);
                        project.cel_store.insert(new_cel.clone(), pixels);
                        cels.insert(layer_id.clone(), new_cel);
                    }
                }
                duration_ms.unwrap_or(src.duration_ms)
            } else {
                duration_ms.unwrap_or(default_dur)
            };
            project.manifest.frames.insert(
                insert_at,
                Frame {
                    id: frame_id.clone(),
                    duration_ms: dur.max(1),
                    cels,
                    events: Vec::new(),
                    marker: None,
                },
            );
            // Shift tags & boxes whose bounds lie at or after insert_at
            for tag in &mut project.manifest.tags {
                if tag.from >= insert_at {
                    tag.from += 1;
                }
                if tag.to >= insert_at {
                    tag.to += 1;
                }
            }
            Ok(format!("addFrame -> #{insert_at} ({frame_id})"))
        }
        AgentOp::UpdateFrame {
            frame,
            duration_ms,
            events,
        } => {
            let target = project
                .manifest
                .frames
                .get_mut(*frame)
                .ok_or("帧索引越界。")?;
            if let Some(d) = duration_ms {
                if *d == 0 {
                    return Err("帧时长须大于 0 毫秒。".into());
                }
                target.duration_ms = *d;
            }
            if let Some(ev) = events {
                target.events = ev.clone();
            }
            Ok(format!("updateFrame -> #{frame}"))
        }
        AgentOp::RemoveFrame { frame } => {
            if project.manifest.frames.len() <= 1 {
                return Err("工程至少需要保留 1 帧。".into());
            }
            if *frame >= project.manifest.frames.len() {
                return Err("帧索引越界。".into());
            }
            let removed = project.manifest.frames.remove(*frame);
            let max_frame = project.manifest.frames.len() - 1;
            if project.manifest.active_frame > max_frame {
                project.manifest.active_frame = max_frame;
            }
            project.manifest.tags.retain_mut(|tag| {
                if tag.from == *frame && tag.to == *frame {
                    return false;
                }
                if tag.from > *frame {
                    tag.from -= 1;
                }
                if tag.to >= *frame && tag.to > 0 {
                    tag.to -= 1;
                }
                tag.from = tag.from.min(max_frame);
                tag.to = tag.to.min(max_frame).max(tag.from);
                true
            });
            Ok(format!("removeFrame -> #{frame} ({})", removed.id))
        }
        AgentOp::SetTags { tags, replace } => {
            let max_frame = project.manifest.frames.len().saturating_sub(1);
            let mut built = Vec::with_capacity(tags.len());
            for spec in tags {
                if spec.from > spec.to || spec.to > max_frame {
                    return Err(format!(
                        "标签 {:?} 的帧范围 {}..={} 越界（总帧数 {}）。",
                        spec.name,
                        spec.from,
                        spec.to,
                        project.manifest.frames.len()
                    )
                    .into());
                }
                parse_color(&spec.color)?;
                let id = match &spec.id {
                    Some(explicit) => sanitize_id(explicit)?,
                    None => unique_id("tag", serial, |cand| {
                        project.manifest.tags.iter().any(|t| t.id == cand)
                            || built.iter().any(|t: &AnimationTag| t.id == cand)
                    }),
                };
                built.push(AnimationTag {
                    id,
                    name: spec.name.clone(),
                    from: spec.from,
                    to: spec.to,
                    direction: spec.direction,
                    r#loop: spec.r#loop,
                    color: spec.color.clone(),
                });
            }
            if *replace {
                project.manifest.tags = built;
            } else {
                for tag in built {
                    if let Some(existing) = project
                        .manifest
                        .tags
                        .iter_mut()
                        .find(|t| t.id == tag.id || t.name == tag.name)
                    {
                        *existing = tag;
                    } else {
                        project.manifest.tags.push(tag);
                    }
                }
            }
            Ok(format!("setTags -> {} tags", project.manifest.tags.len()))
        }
        AgentOp::DrawGrid {
            frame,
            layer,
            x,
            y,
            rows,
            legend,
            clear_dot,
        } => {
            let (width, height) = (project.manifest.width as i32, project.manifest.height as i32);
            let palette = project.manifest.palette.clone();
            let mut legend_rgba: BTreeMap<char, Option<[u8; 4]>> = BTreeMap::new();
            for (k, v) in legend {
                let mut chars = k.chars();
                let ch = chars.next().ok_or("drawGrid legend 键不能为空。")?;
                if chars.next().is_some() {
                    return Err(format!("drawGrid legend 键须为单个字符：{k:?}").into());
                }
                let mapped = match v {
                    Some(color_str) => Some(resolve_color(color_str, &palette)?),
                    None => None,
                };
                legend_rgba.insert(ch, mapped);
            }
            let cel_id = ensure_writable_cel(project, *frame, layer.as_deref(), serial)?;
            trace.bind(&cel_id);
            let buf = project
                .cel_store
                .get_mut(&cel_id)
                .ok_or("找不到目标 Cel 像素。")?;
            let mut count = 0usize;
            for (dy, row) in rows.iter().enumerate() {
                let py = y + dy as i32;
                if py < 0 || py >= height {
                    continue;
                }
                for (dx, ch) in row.chars().enumerate() {
                    let px = x + dx as i32;
                    if px < 0 || px >= width {
                        continue;
                    }
                    let rgba_opt = if let Some(entry) = legend_rgba.get(&ch) {
                        *entry
                    } else if ch == '.' || ch == ' ' {
                        if *clear_dot {
                            Some([0, 0, 0, 0])
                        } else {
                            None
                        }
                    } else if let Some(idx) = default_grid_char_index(ch) {
                        let hex = palette.get(idx).ok_or_else(|| {
                            format!(
                                "drawGrid 字符 '{ch}' 对应调色板索引 {idx}，超出调色板长度 {}。",
                                palette.len()
                            )
                        })?;
                        Some(parse_color(hex)?)
                    } else {
                        return Err(format!(
                            "drawGrid 遇到未定义字符 '{ch}'，请在 legend 中映射或使用 0-9/a-z/A-Z。"
                        )
                        .into());
                    };
                    if let Some(rgba) = rgba_opt {
                        trace.put_pixel(buf, width as u32, px as u32, py as u32, rgba);
                        count += 1;
                    }
                }
            }
            *pixels_modified += count;
            Ok(format!("drawGrid -> {count} pixels at ({x},{y})"))
        }
        AgentOp::SetPixels {
            frame,
            layer,
            pixels,
        } => {
            let (width, height) = (project.manifest.width as i32, project.manifest.height as i32);
            let palette = project.manifest.palette.clone();
            let cel_id = ensure_writable_cel(project, *frame, layer.as_deref(), serial)?;
            trace.bind(&cel_id);
            let buf = project
                .cel_store
                .get_mut(&cel_id)
                .ok_or("找不到目标 Cel 像素。")?;
            let mut count = 0usize;
            for pt in pixels {
                if pt.x >= 0 && pt.x < width && pt.y >= 0 && pt.y < height {
                    let rgba = resolve_color(&pt.color, &palette)?;
                    trace.put_pixel(buf, width as u32, pt.x as u32, pt.y as u32, rgba);
                    count += 1;
                }
            }
            *pixels_modified += count;
            Ok(format!("setPixels -> {count} pixels"))
        }
        AgentOp::DrawLine {
            frame,
            layer,
            x0,
            y0,
            x1,
            y1,
            color,
            thickness,
        } => {
            let (width, height) = (project.manifest.width as i32, project.manifest.height as i32);
            let rgba = resolve_color(color, &project.manifest.palette)?;
            let cel_id = ensure_writable_cel(project, *frame, layer.as_deref(), serial)?;
            trace.bind(&cel_id);
            let buf = project
                .cel_store
                .get_mut(&cel_id)
                .ok_or("找不到目标 Cel 像素。")?;
            let thick = (*thickness).clamp(1, 32) as i32;
            let count = draw_line(trace, buf, width, height, *x0, *y0, *x1, *y1, thick, rgba);
            *pixels_modified += count;
            Ok(format!("drawLine -> {count} pixels"))
        }
        AgentOp::DrawRect {
            frame,
            layer,
            x,
            y,
            w,
            h,
            color,
            fill,
        } => {
            let (width, height) = (project.manifest.width as i32, project.manifest.height as i32);
            let rgba = resolve_color(color, &project.manifest.palette)?;
            let cel_id = ensure_writable_cel(project, *frame, layer.as_deref(), serial)?;
            trace.bind(&cel_id);
            let buf = project
                .cel_store
                .get_mut(&cel_id)
                .ok_or("找不到目标 Cel 像素。")?;
            let mut count = 0usize;
            let rw = *w as i32;
            let rh = *h as i32;
            for dy in 0..rh {
                for dx in 0..rw {
                    if !*fill && dx != 0 && dy != 0 && dx != rw - 1 && dy != rh - 1 {
                        continue;
                    }
                    let px = *x + dx;
                    let py = *y + dy;
                    if px >= 0 && px < width && py >= 0 && py < height {
                        trace.put_pixel(buf, width as u32, px as u32, py as u32, rgba);
                        count += 1;
                    }
                }
            }
            *pixels_modified += count;
            Ok(format!("drawRect -> {count} pixels"))
        }
        AgentOp::DrawEllipse {
            frame,
            layer,
            cx,
            cy,
            rx,
            ry,
            color,
            fill,
        } => {
            let (width, height) = (project.manifest.width as i32, project.manifest.height as i32);
            let rgba = resolve_color(color, &project.manifest.palette)?;
            let cel_id = ensure_writable_cel(project, *frame, layer.as_deref(), serial)?;
            trace.bind(&cel_id);
            let buf = project
                .cel_store
                .get_mut(&cel_id)
                .ok_or("找不到目标 Cel 像素。")?;
            let count = draw_ellipse(trace, buf, width, height, *cx, *cy, *rx as i32, *ry as i32, *fill, rgba);
            *pixels_modified += count;
            Ok(format!("drawEllipse -> {count} pixels"))
        }
        AgentOp::FloodFill {
            frame,
            layer,
            x,
            y,
            color,
        } => {
            let (width, height) = (project.manifest.width as i32, project.manifest.height as i32);
            if *x < 0 || *x >= width || *y < 0 || *y >= height {
                return Err("floodFill 起点超出画布范围。".into());
            }
            let rgba = resolve_color(color, &project.manifest.palette)?;
            let cel_id = ensure_writable_cel(project, *frame, layer.as_deref(), serial)?;
            trace.bind(&cel_id);
            let buf = project
                .cel_store
                .get_mut(&cel_id)
                .ok_or("找不到目标 Cel 像素。")?;
            let count = flood_fill(trace, buf, width as u32, height as u32, *x as u32, *y as u32, rgba);
            *pixels_modified += count;
            Ok(format!("floodFill -> {count} pixels"))
        }
        AgentOp::ClearRect {
            frame,
            layer,
            x,
            y,
            w,
            h,
        } => {
            let (width, height) = (project.manifest.width as i32, project.manifest.height as i32);
            let cel_id = ensure_writable_cel(project, *frame, layer.as_deref(), serial)?;
            trace.bind(&cel_id);
            let buf = project
                .cel_store
                .get_mut(&cel_id)
                .ok_or("找不到目标 Cel 像素。")?;
            let mut count = 0usize;
            for dy in 0..(*h as i32) {
                for dx in 0..(*w as i32) {
                    let px = *x + dx;
                    let py = *y + dy;
                    if px >= 0 && px < width && py >= 0 && py < height {
                        trace.put_pixel(buf, width as u32, px as u32, py as u32, [0, 0, 0, 0]);
                        count += 1;
                    }
                }
            }
            *pixels_modified += count;
            Ok(format!("clearRect -> {count} pixels"))
        }
        AgentOp::ShiftCel {
            frame,
            layer,
            dx,
            dy,
            wrap,
        } => {
            let (w, h) = (project.manifest.width as i32, project.manifest.height as i32);
            let cel_id = ensure_writable_cel(project, *frame, layer.as_deref(), serial)?;
            let src = project
                .cel_store
                .get(&cel_id)
                .ok_or("找不到目标 Cel 像素。")?
                .clone();
            let mut dst = vec![0u8; src.len()];
            for y in 0..h {
                for x in 0..w {
                    let nx = if *wrap {
                        (x + dx).rem_euclid(w)
                    } else {
                        x + dx
                    };
                    let ny = if *wrap {
                        (y + dy).rem_euclid(h)
                    } else {
                        y + dy
                    };
                    if nx >= 0 && nx < w && ny >= 0 && ny < h {
                        let s = ((y * w + x) * 4) as usize;
                        let d = ((ny * w + nx) * 4) as usize;
                        dst[d..d + 4].copy_from_slice(&src[s..s + 4]);
                    }
                }
            }
            *pixels_modified += (w * h) as usize;
            project.cel_store.insert(cel_id, dst);
            Ok(format!("shiftCel -> ({dx},{dy})"))
        }
        AgentOp::FlipCel {
            frame,
            layer,
            horizontal,
            vertical,
        } => {
            let (w, h) = (project.manifest.width as usize, project.manifest.height as usize);
            let cel_id = ensure_writable_cel(project, *frame, layer.as_deref(), serial)?;
            let src = project
                .cel_store
                .get(&cel_id)
                .ok_or("找不到目标 Cel 像素。")?
                .clone();
            let mut dst = vec![0u8; src.len()];
            for y in 0..h {
                let ny = if *vertical { h - 1 - y } else { y };
                for x in 0..w {
                    let nx = if *horizontal { w - 1 - x } else { x };
                    let s = (y * w + x) * 4;
                    let d = (ny * w + nx) * 4;
                    dst[d..d + 4].copy_from_slice(&src[s..s + 4]);
                }
            }
            *pixels_modified += w * h;
            project.cel_store.insert(cel_id, dst);
            Ok(format!("flipCel -> h={horizontal} v={vertical}"))
        }
        AgentOp::CopyCel {
            src_frame,
            src_layer,
            dst_frame,
            dst_layer,
            linked,
        } => {
            let src_lid = resolve_raster_layer_id(project, src_layer.as_deref())?;
            let dst_lid = resolve_raster_layer_id(
                project,
                dst_layer.as_deref().or(src_layer.as_deref()),
            )?;
            check_layer_writable(project, &dst_lid)?;
            let src_cel_id = project
                .manifest
                .frames
                .get(*src_frame)
                .ok_or("srcFrame 越界。")?
                .cels
                .get(&src_lid)
                .cloned();
            if *dst_frame >= project.manifest.frames.len() {
                return Err("dstFrame 越界。".into());
            }
            match src_cel_id {
                None => {
                    project.manifest.frames[*dst_frame].cels.remove(&dst_lid);
                }
                Some(cid) if *linked => {
                    project.manifest.frames[*dst_frame]
                        .cels
                        .insert(dst_lid, cid);
                }
                Some(cid) => {
                    let pixels = project
                        .cel_store
                        .get(&cid)
                        .ok_or("源 Cel 像素缺失。")?
                        .clone();
                    let new_id = unique_cel_id(project, "cel", serial);
                    *pixels_modified += pixels.len() / 4;
                    project.cel_store.insert(new_id.clone(), pixels);
                    project.manifest.frames[*dst_frame]
                        .cels
                        .insert(dst_lid, new_id);
                }
            }
            Ok(format!("copyCel -> frame #{src_frame} -> #{dst_frame}"))
        }
        AgentOp::Outline {
            frame,
            layer,
            mode,
            connectivity,
            inner,
            thickness,
            color,
        } => {
            let rgba = resolve_color(color, &project.manifest.palette)?;
            let hex = format_rgba(rgba);
            if !matches!(connectivity, 4 | 8) || !matches!(thickness, 1 | 2) {
                return Err("outline 的 connectivity 须为 4 或 8，thickness 须为 1 或 2。".into());
            }
            let targets = collect_target_cels(project, *frame, layer.as_deref(), serial)?;
            let (w, h) = (project.manifest.width, project.manifest.height);
            let fx = [LiveLayerFx::Outline {
                id: "agent-outline".into(),
                enabled: true,
                mode: *mode,
                connectivity: *connectivity,
                inner: *inner,
                thickness: *thickness,
                color: hex,
            }];
            for cel_id in &targets {
                let raw = project.cel_store.get(cel_id).ok_or("目标 Cel 缺失。")?;
                let img = RgbaImage::from_raw(w, h, raw.clone()).ok_or("Cel 缓冲尺寸无效。")?;
                let next = apply_layer_live_fx(&img, &fx);
                *pixels_modified += (w * h) as usize;
                project.cel_store.insert(cel_id.clone(), next.into_raw());
            }
            Ok(format!("outline -> {} cels", targets.len()))
        }
        AgentOp::DropShadow {
            frame,
            layer,
            offset_x,
            offset_y,
            color,
            opacity,
        } => {
            if !(-16..=16).contains(offset_x) || !(-16..=16).contains(offset_y) || *opacity > 100 {
                return Err("dropShadow 参数越界（offset -16..16, opacity 0..100）。".into());
            }
            let hex = format_rgba(resolve_color(color, &project.manifest.palette)?);
            let targets = collect_target_cels(project, *frame, layer.as_deref(), serial)?;
            let (w, h) = (project.manifest.width, project.manifest.height);
            let fx = [LiveLayerFx::DropShadow {
                id: "agent-shadow".into(),
                enabled: true,
                offset_x: *offset_x,
                offset_y: *offset_y,
                color: hex,
                opacity: *opacity,
            }];
            for cel_id in &targets {
                let raw = project.cel_store.get(cel_id).ok_or("目标 Cel 缺失。")?;
                let img = RgbaImage::from_raw(w, h, raw.clone()).ok_or("Cel 缓冲尺寸无效。")?;
                let next = apply_layer_live_fx(&img, &fx);
                *pixels_modified += (w * h) as usize;
                project.cel_store.insert(cel_id.clone(), next.into_raw());
            }
            Ok(format!("dropShadow -> {} cels", targets.len()))
        }
        AgentOp::Cleanup { max_island_size } => {
            macro_runner::execute(
                project,
                &MacroDef {
                    name: "agent-cleanup".into(),
                    steps: vec![MacroStep::Cleanup {
                        max_island_size: *max_island_size,
                    }],
                },
                None,
                false,
            )?;
            Ok(format!("cleanup -> maxIslandSize={max_island_size}"))
        }
        AgentOp::AutoTrim { margin } => {
            macro_runner::execute(
                project,
                &MacroDef {
                    name: "agent-auto-trim".into(),
                    steps: vec![MacroStep::AutoTrim { margin: *margin }],
                },
                None,
                false,
            )?;
            Ok(format!(
                "autoTrim -> {}x{}",
                project.manifest.width, project.manifest.height
            ))
        }
        AgentOp::GenerateNormals { bevel } => {
            macro_runner::execute(
                project,
                &MacroDef {
                    name: "agent-generate-normals".into(),
                    steps: vec![MacroStep::GenerateNormals { bevel: *bevel }],
                },
                None,
                false,
            )?;
            Ok(format!("generateNormals -> bevel={bevel}"))
        }
        AgentOp::SetPivot {
            x,
            y,
            normalized,
            frame,
        } => {
            if !x.is_finite() || !y.is_finite() {
                return Err("pivot 坐标必须为有限数字。".into());
            }
            let pivot = Pivot {
                x: *x,
                y: *y,
                normalized: *normalized,
            };
            if let Some(f) = frame {
                if *f >= project.manifest.frames.len() {
                    return Err("pivot 帧索引越界。".into());
                }
                project.manifest.metadata.frame_pivots.insert(*f, pivot);
            } else {
                project.manifest.metadata.pivot = pivot;
            }
            Ok(format!("setPivot -> ({x},{y}) normalized={normalized}"))
        }
        AgentOp::SetSlice9 { slice9 } => {
            if let Some(s) = slice9 {
                if s.l + s.r > project.manifest.width || s.t + s.b > project.manifest.height {
                    return Err("slice9 边距之和超过画布尺寸。".into());
                }
            }
            project.manifest.metadata.slice9 = *slice9;
            Ok("setSlice9 -> updated".into())
        }
        AgentOp::UpsertBox {
            id,
            kind,
            name,
            from_frame,
            to_frame,
            rect,
            props,
        } => {
            let max_frame = project.manifest.frames.len().saturating_sub(1);
            if *from_frame > *to_frame || *to_frame > max_frame {
                return Err("判定框帧范围越界。".into());
            }
            if rect.w <= 0.0 || rect.h <= 0.0 {
                return Err("判定框宽高必须大于 0。".into());
            }
            let box_id = match id {
                Some(explicit) => sanitize_id(explicit)?,
                None => unique_id("box", serial, |cand| {
                    project.manifest.metadata.boxes.iter().any(|b| b.id == cand)
                }),
            };
            let rect_schema = rect.to_schema()?;
            let entry = MetadataBox {
                id: box_id.clone(),
                kind: *kind,
                name: name.clone(),
                from_frame: *from_frame,
                to_frame: *to_frame,
                rect: rect_schema,
                props: props
                    .iter()
                    .map(|(k, v)| (k.clone(), v.clone().into_json()))
                    .collect(),
            };
            if let Some(existing) = project
                .manifest
                .metadata
                .boxes
                .iter_mut()
                .find(|b| b.id == box_id || (id.is_none() && b.name == *name && b.kind == *kind))
            {
                *existing = entry;
            } else {
                project.manifest.metadata.boxes.push(entry);
            }
            Ok(format!("upsertBox -> {box_id} ({name})"))
        }
        AgentOp::RemoveBox { id, name } => {
            let before = project.manifest.metadata.boxes.len();
            project.manifest.metadata.boxes.retain(|b| {
                let match_id = id.as_deref().is_some_and(|i| b.id == i);
                let match_name = name.as_deref().is_some_and(|n| b.name == n);
                !(match_id || match_name)
            });
            let removed = before - project.manifest.metadata.boxes.len();
            Ok(format!("removeBox -> removed {removed}"))
        }
        AgentOp::UpsertSocket {
            id,
            name,
            keyframes,
        } => {
            let socket_id = match id {
                Some(explicit) => sanitize_id(explicit)?,
                None => unique_id("socket", serial, |cand| {
                    project
                        .manifest
                        .metadata
                        .sockets
                        .iter()
                        .any(|s| s.id == cand)
                }),
            };
            let mut converted_keys = BTreeMap::new();
            for (frame_key, &kf) in keyframes {
                let frame_idx: usize = frame_key
                    .parse()
                    .map_err(|_| format!("Socket 关键帧索引须为非负整数：{frame_key:?}"))?;
                converted_keys.insert(frame_idx, kf.to_schema()?);
            }
            let entry = Socket {
                id: socket_id.clone(),
                name: name.clone(),
                keyframes: converted_keys,
            };
            if let Some(existing) = project
                .manifest
                .metadata
                .sockets
                .iter_mut()
                .find(|s| s.id == socket_id || (id.is_none() && s.name == *name))
            {
                *existing = entry;
            } else {
                project.manifest.metadata.sockets.push(entry);
            }
            Ok(format!("upsertSocket -> {socket_id} ({name})"))
        }
        AgentOp::UpsertExportProfile { profile } => {
            let built = profile.to_schema()?;
            if let Some(existing) = project
                .manifest
                .export_profiles
                .iter_mut()
                .find(|p| p.id == built.id || p.name == built.name)
            {
                *existing = built.clone();
            } else {
                project.manifest.export_profiles.push(built.clone());
            }
            Ok(format!("upsertExportProfile -> {}", built.name))
        }
    }
}

fn default_grid_char_index(ch: char) -> Option<usize> {
    match ch {
        '0'..='9' => Some((ch as u8 - b'0') as usize),
        'a'..='z' => Some(10 + (ch as u8 - b'a') as usize),
        'A'..='Z' => Some(36 + (ch as u8 - b'A') as usize),
        _ => None,
    }
}

pub fn resolve_color(input: &str, palette: &[String]) -> FileResult<[u8; 4]> {
    let trimmed = input.trim();
    if trimmed.eq_ignore_ascii_case("transparent") || trimmed.eq_ignore_ascii_case("none") {
        return Ok([0, 0, 0, 0]);
    }
    if let Some(rest) = trimmed.strip_prefix('@') {
        let idx: usize = rest
            .parse()
            .map_err(|_| format!("无效的调色板索引颜色：{trimmed:?}"))?;
        let hex = palette
            .get(idx)
            .ok_or_else(|| format!("调色板索引 @{idx} 越界（共 {} 色）。", palette.len()))?;
        return parse_hex_or_transparent(hex);
    }
    parse_hex_or_transparent(trimmed)
}

fn parse_hex_or_transparent(input: &str) -> FileResult<[u8; 4]> {
    let trimmed = input.trim();
    if trimmed.eq_ignore_ascii_case("transparent") || trimmed.eq_ignore_ascii_case("none") {
        return Ok([0, 0, 0, 0]);
    }
    if let Some(hex) = trimmed.strip_prefix('#') {
        if hex.len() == 3 && hex.bytes().all(|b| b.is_ascii_hexdigit()) {
            let expand = |i: usize| -> Result<u8, String> {
                let d = u8::from_str_radix(&hex[i..i + 1], 16).map_err(|e| e.to_string())?;
                Ok((d << 4) | d)
            };
            return Ok([expand(0)?, expand(1)?, expand(2)?, 255]);
        }
    }
    Ok(parse_color(trimmed)?)
}

pub fn format_rgba([r, g, b, a]: [u8; 4]) -> String {
    if a == 255 {
        format!("#{r:02x}{g:02x}{b:02x}")
    } else {
        format!("#{r:02x}{g:02x}{b:02x}{a:02x}")
    }
}

fn nearest_color(rgb: [u8; 3], palette: &[[u8; 4]]) -> [u8; 4] {
    let mut best = palette[0];
    let mut best_dist = i64::MAX;
    for &c in palette {
        let dr = i64::from(rgb[0]) - i64::from(c[0]);
        let dg = i64::from(rgb[1]) - i64::from(c[1]);
        let db = i64::from(rgb[2]) - i64::from(c[2]);
        let dist = dr * dr + dg * dg + db * db;
        if dist < best_dist {
            best_dist = dist;
            best = c;
        }
    }
    best
}

fn sanitize_id(raw: &str) -> FileResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(format!("无效的标识符 {raw:?}（仅允许 1-128 位 ASCII 字母/数字/-/_）。").into());
    }
    Ok(trimmed.to_string())
}

fn unique_id(prefix: &str, serial: &mut usize, exists: impl Fn(&str) -> bool) -> String {
    loop {
        let candidate = format!("{prefix}-{}", *serial);
        *serial += 1;
        if !exists(&candidate) {
            return candidate;
        }
    }
}

fn unique_cel_id(project: &Project, prefix: &str, serial: &mut usize) -> String {
    unique_id(prefix, serial, |cand| project.cel_store.contains_key(cand))
}

fn find_layer_index(project: &Project, query: &str) -> FileResult<usize> {
    if let Some(idx) = project.manifest.layers.iter().position(|l| l.id == query) {
        return Ok(idx);
    }
    let mut matches = project.manifest.layers.iter().enumerate().filter(|(_, l)| l.name == query);
    if let Some((idx, _)) = matches.next() {
        if matches.next().is_some() {
            return Err(format!("图层名称 {query:?} 不唯一，请指定图层 ID。").into());
        }
        return Ok(idx);
    }
    Err(format!("找不到图层 {query:?}。").into())
}

pub(crate) fn resolve_raster_layer_id(project: &Project, layer: Option<&str>) -> FileResult<String> {
    if let Some(q) = layer {
        let idx = find_layer_index(project, q)?;
        let l = &project.manifest.layers[idx];
        if l.kind != LayerKind::Raster {
            return Err(format!("图层 {:?} 不是光栅图层。", l.name).into());
        }
        return Ok(l.id.clone());
    }
    if let Some(active) = project.manifest.layers.get(project.manifest.active_layer) {
        if active.kind == LayerKind::Raster {
            return Ok(active.id.clone());
        }
    }
    project
        .manifest
        .layers
        .iter()
        .find(|l| l.kind == LayerKind::Raster)
        .map(|l| l.id.clone())
        .ok_or_else(|| "工程中没有可编辑的光栅图层。".into())
}

fn cel_reference_count(project: &Project, cel_id: &str) -> usize {
    project
        .manifest
        .frames
        .iter()
        .flat_map(|f| f.cels.values())
        .filter(|id| id.as_str() == cel_id)
        .count()
}

fn check_layer_writable(project: &Project, layer_id: &str) -> FileResult<()> {
    let layer = &project.manifest.layers[find_layer_index(project, layer_id)?];
    if layer.locked {
        return Err(format!("图层 {:?} 已锁定。", layer.name).into());
    }
    Ok(())
}

fn ensure_writable_cel(
    project: &mut Project,
    frame_opt: Option<usize>,
    layer_opt: Option<&str>,
    serial: &mut usize,
) -> FileResult<String> {
    let frame_idx = frame_opt.unwrap_or(project.manifest.active_frame);
    if frame_idx >= project.manifest.frames.len() {
        return Err(format!(
            "帧索引 {frame_idx} 越界（总帧数 {}）。",
            project.manifest.frames.len()
        )
        .into());
    }
    let layer_id = resolve_raster_layer_id(project, layer_opt)?;
    check_layer_writable(project, &layer_id)?;
    let existing = project.manifest.frames[frame_idx]
        .cels
        .get(&layer_id)
        .cloned();
    match existing {
        Some(cid) => {
            // Copy-on-write unlink if shared across multiple frames
            if cel_reference_count(project, &cid) > 1 {
                let pixels = project
                    .cel_store
                    .get(&cid)
                    .ok_or("Cel 像素缺失。")?
                    .clone();
                let new_id = unique_cel_id(project, "cel", serial);
                project.cel_store.insert(new_id.clone(), pixels);
                project.manifest.frames[frame_idx]
                    .cels
                    .insert(layer_id, new_id.clone());
                Ok(new_id)
            } else {
                Ok(cid)
            }
        }
        None => {
            let bytes = (project.manifest.width as usize) * (project.manifest.height as usize) * 4;
            if project.cel_store.len() * (bytes / 4) + (bytes / 4) > MAX_UNIQUE_CEL_PIXELS {
                return Err("唯一 Cel 像素总数超出工程上限。".into());
            }
            let new_id = unique_cel_id(project, "cel", serial);
            project.cel_store.insert(new_id.clone(), vec![0u8; bytes]);
            project.manifest.frames[frame_idx]
                .cels
                .insert(layer_id, new_id.clone());
            Ok(new_id)
        }
    }
}

fn collect_target_cels(
    project: &mut Project,
    frame_opt: Option<usize>,
    layer_opt: Option<&str>,
    serial: &mut usize,
) -> FileResult<Vec<String>> {
    if frame_opt.is_some() || layer_opt.is_some() {
        let frames: Vec<usize> = match frame_opt {
            Some(f) => {
                if f >= project.manifest.frames.len() {
                    return Err("帧索引越界。".into());
                }
                vec![f]
            }
            None => (0..project.manifest.frames.len()).collect(),
        };
        let layer_ids: Vec<String> = match layer_opt {
            Some(l) => vec![resolve_raster_layer_id(project, Some(l))?],
            None => project
                .manifest
                .layers
                .iter()
                .filter(|l| l.kind == LayerKind::Raster && !l.locked)
                .map(|l| l.id.clone())
                .collect(),
        };
        let mut out = BTreeSet::new();
        for f in frames {
            for lid in &layer_ids {
                if project.manifest.frames[f].cels.contains_key(lid) {
                    let cid = ensure_writable_cel(project, Some(f), Some(lid), serial)?;
                    out.insert(cid);
                }
            }
        }
        return Ok(out.into_iter().collect());
    }

    let raster_layers: BTreeSet<&str> = project
        .manifest
        .layers
        .iter()
        .filter(|l| l.kind == LayerKind::Raster && !l.locked)
        .map(|l| l.id.as_str())
        .collect();
    let ids: BTreeSet<String> = project
        .manifest
        .frames
        .iter()
        .flat_map(|f| {
            f.cels
                .iter()
                .filter(|(lid, _)| raster_layers.contains(lid.as_str()))
                .map(|(_, cid)| cid.clone())
        })
        .collect();
    Ok(ids.into_iter().collect())
}

/// Only a desktop write requests a trace. Record the actual rasterizer's write order,
/// including overwrites and erasures, without copying a full frame per brush step.
#[derive(Default)]
pub struct StrokeTrace {
    enabled: bool,
    tip_only: bool,
    last_cel: String,
    last_point: Option<(u32, u32)>,
    slots: BTreeMap<String, u32>,
    slot: u32,
    bytes: Vec<u8>,
}

impl StrokeTrace {
    pub fn new(enabled: bool) -> Self {
        Self { enabled, ..Self::default() }
    }

    // A streaming update is already in drawing order. Only return its pen position.
    pub fn tip_only() -> Self {
        Self { tip_only: true, ..Self::default() }
    }

    fn bind(&mut self, cel_id: &str) {
        if self.tip_only {
            self.last_cel = cel_id.to_owned();
            self.last_point = None;
            return;
        }
        if !self.enabled {
            return;
        }
        let next = self.slots.len() as u32;
        self.slot = *self.slots.entry(cel_id.to_owned()).or_insert(next);
        if self.slot >= 4096 {
            self.enabled = false;
        }
    }

    fn put_pixel(&mut self, buf: &mut [u8], width: u32, x: u32, y: u32, rgba: [u8; 4]) {
        let index = y * width + x;
        let offset = index as usize * 4;
        let pixel = &mut buf[offset..offset + 4];
        if self.tip_only {
            self.last_point = Some((x, y));
        } else if self.enabled && *pixel != rgba {
            // 12-bit cel slot + 20-bit pixel offset (MAX_SIDE = 1024), followed by RGBA.
            // A very large batch still commits normally without a partial trace.
            if self.bytes.len() >= 4 * 1024 * 1024 || index >= 1 << 20 {
                self.enabled = false;
            } else {
                self.bytes.extend_from_slice(&(self.slot << 20 | index).to_le_bytes());
                self.bytes.extend_from_slice(&rgba);
            }
        }
        pixel.copy_from_slice(&rgba);
    }

    pub fn packet_metadata(self) -> Option<String> {
        if self.tip_only {
            return self.last_point.map(|(x,y)| json!({"cel":self.last_cel,"x":x,"y":y}).to_string());
        }
        if !self.enabled || self.bytes.is_empty() {
            return None;
        }
        let mut ids = vec![String::new(); self.slots.len()];
        for (id, index) in self.slots {
            ids[index as usize] = id;
        }
        let data = base64::engine::general_purpose::STANDARD.encode(self.bytes);
        Some(json!({"cels": ids, "data": data}).to_string())
    }
}

#[allow(clippy::too_many_arguments)]
fn draw_line(
    trace: &mut StrokeTrace,
    buf: &mut [u8],
    width: i32,
    height: i32,
    mut x0: i32,
    mut y0: i32,
    x1: i32,
    y1: i32,
    thickness: i32,
    rgba: [u8; 4],
) -> usize {
    let dx = (x1 - x0).abs();
    let sx = if x0 < x1 { 1 } else { -1 };
    let dy = -(y1 - y0).abs();
    let sy = if y0 < y1 { 1 } else { -1 };
    let mut err = dx + dy;
    let half = thickness / 2;
    let mut count = 0usize;
    loop {
        for oy in 0..thickness {
            for ox in 0..thickness {
                let px = x0 + ox - half;
                let py = y0 + oy - half;
                if px >= 0 && px < width && py >= 0 && py < height {
                    trace.put_pixel(buf, width as u32, px as u32, py as u32, rgba);
                    count += 1;
                }
            }
        }
        if x0 == x1 && y0 == y1 {
            break;
        }
        let e2 = 2 * err;
        if e2 >= dy {
            err += dy;
            x0 += sx;
        }
        if e2 <= dx {
            err += dx;
            y0 += sy;
        }
    }
    count
}

#[allow(clippy::too_many_arguments)]
fn draw_ellipse(
    trace: &mut StrokeTrace,
    buf: &mut [u8],
    width: i32,
    height: i32,
    cx: i32,
    cy: i32,
    rx: i32,
    ry: i32,
    fill: bool,
    rgba: [u8; 4],
) -> usize {
    if rx == 0 && ry == 0 {
        if cx >= 0 && cx < width && cy >= 0 && cy < height {
            trace.put_pixel(buf, width as u32, cx as u32, cy as u32, rgba);
            return 1;
        }
        return 0;
    }
    let rx_f = rx.max(1) as f64;
    let ry_f = ry.max(1) as f64;
    let mut count = 0usize;
    for py in (cy - ry)..=(cy + ry) {
        if py < 0 || py >= height {
            continue;
        }
        for px in (cx - rx)..=(cx + rx) {
            if px < 0 || px >= width {
                continue;
            }
            let nx = (px - cx) as f64 / rx_f;
            let ny = (py - cy) as f64 / ry_f;
            let d = nx * nx + ny * ny;
            let inside = d <= 1.0 + 1e-6;
            if !inside {
                continue;
            }
            if !fill {
                let neighbors_inside = [(-1, 0), (1, 0), (0, -1), (0, 1)].iter().all(|&(dx, dy)| {
                    let bx = (px + dx - cx) as f64 / rx_f;
                    let by = (py + dy - cy) as f64 / ry_f;
                    bx * bx + by * by <= 1.0 + 1e-6
                });
                if neighbors_inside {
                    continue;
                }
            }
            trace.put_pixel(buf, width as u32, px as u32, py as u32, rgba);
            count += 1;
        }
    }
    count
}

fn flood_fill(
    trace: &mut StrokeTrace,
    buf: &mut [u8],
    width: u32,
    height: u32,
    sx: u32,
    sy: u32,
    replacement: [u8; 4],
) -> usize {
    let start_off = ((sy * width + sx) * 4) as usize;
    let target = [
        buf[start_off],
        buf[start_off + 1],
        buf[start_off + 2],
        buf[start_off + 3],
    ];
    if target == replacement {
        return 0;
    }
    let mut visited = vec![false; (width * height) as usize];
    let mut queue = VecDeque::new();
    queue.push_back((sx, sy));
    visited[(sy * width + sx) as usize] = true;
    let mut count = 0usize;
    while let Some((x, y)) = queue.pop_front() {
        trace.put_pixel(buf, width, x, y, replacement);
        count += 1;
        for (nx, ny) in [
            (x.wrapping_sub(1), y),
            (x + 1, y),
            (x, y.wrapping_sub(1)),
            (x, y + 1),
        ] {
            if nx < width && ny < height {
                let idx = (ny * width + nx) as usize;
                if !visited[idx] {
                    let off = idx * 4;
                    if buf[off..off + 4] == target {
                        visited[idx] = true;
                        queue.push_back((nx, ny));
                    }
                }
            }
        }
    }
    count
}

fn resize_canvas(
    project: &mut Project,
    new_w: u32,
    new_h: u32,
    anchor: ResizeAnchor,
) -> FileResult<()> {
    if !(1..=MAX_SIDE).contains(&new_w) || !(1..=MAX_SIDE).contains(&new_h) {
        return Err(format!("画布尺寸须在 1 到 {MAX_SIDE} 像素之间。").into());
    }
    let (old_w, old_h) = (project.manifest.width, project.manifest.height);
    if (old_w, old_h) == (new_w, new_h) {
        return Ok(());
    }
    let dw = new_w as i32 - old_w as i32;
    let dh = new_h as i32 - old_h as i32;
    let (ox, oy) = match anchor {
        ResizeAnchor::TopLeft => (0, 0),
        ResizeAnchor::TopCenter => (dw / 2, 0),
        ResizeAnchor::TopRight => (dw, 0),
        ResizeAnchor::CenterLeft => (0, dh / 2),
        ResizeAnchor::Center => (dw / 2, dh / 2),
        ResizeAnchor::CenterRight => (dw, dh / 2),
        ResizeAnchor::BottomLeft => (0, dh),
        ResizeAnchor::BottomCenter => (dw / 2, dh),
        ResizeAnchor::BottomRight => (dw, dh),
    };
    let brush_ids: BTreeSet<String> = project
        .manifest
        .custom_brushes
        .iter()
        .map(|b| b.cel_id.clone())
        .collect();
    for (id, buf) in &mut project.cel_store {
        if brush_ids.contains(id) {
            continue;
        }
        let mut next = vec![0u8; (new_w as usize) * (new_h as usize) * 4];
        for y in 0..old_h as i32 {
            let ny = y + oy;
            if ny < 0 || ny >= new_h as i32 {
                continue;
            }
            for x in 0..old_w as i32 {
                let nx = x + ox;
                if nx < 0 || nx >= new_w as i32 {
                    continue;
                }
                let s = ((y as u32 * old_w + x as u32) * 4) as usize;
                let d = ((ny as u32 * new_w + nx as u32) * 4) as usize;
                next[d..d + 4].copy_from_slice(&buf[s..s + 4]);
            }
        }
        *buf = next;
    }
    let shift_pivot = |p: &mut Pivot| {
        if p.normalized {
            p.x = (p.x * f64::from(old_w) + f64::from(ox)) / f64::from(new_w);
            p.y = (p.y * f64::from(old_h) + f64::from(oy)) / f64::from(new_h);
        } else {
            p.x += f64::from(ox);
            p.y += f64::from(oy);
        }
    };
    shift_pivot(&mut project.manifest.metadata.pivot);
    project
        .manifest
        .metadata
        .frame_pivots
        .values_mut()
        .for_each(shift_pivot);
    for b in &mut project.manifest.metadata.boxes {
        b.rect.x += f64::from(ox);
        b.rect.y += f64::from(oy);
    }
    for key in project
        .manifest
        .metadata
        .sockets
        .iter_mut()
        .flat_map(|s| s.keyframes.values_mut())
    {
        key.x += f64::from(ox);
        key.y += f64::from(oy);
    }
    project.manifest.width = new_w;
    project.manifest.height = new_h;
    Ok(())
}

fn prune_unused_cels(project: &mut Project) {
    let mut keep = BTreeSet::new();
    for frame in &project.manifest.frames {
        for cid in frame.cels.values() {
            keep.insert(cid.clone());
        }
    }
    let materials = project.manifest.effective_material_maps();
    for cid in materials
        .cels
        .normal
        .values()
        .chain(materials.cels.emission.values())
        .chain(materials.cels.specular.values())
    {
        keep.insert(cid.clone());
    }
    for brush in &project.manifest.custom_brushes {
        keep.insert(brush.cel_id.clone());
    }
    project.cel_store.retain(|id, _| keep.contains(id));
}

/// Returns a complete, machine-readable JSON Schema describing PixelPen's CLI, MCP tools,
/// AgentOp mutations, Lint rules, Macro steps, and export targets.
pub fn schema_json() -> Value {
    let variants = vec![
        json!({ "op": "setPalette", "fields": { "colors": "string[]", "append?": "boolean" } }),
        json!({ "op": "remapPalette", "fields": { "mapping": "Record<color, color>", "frame?": "number", "layer?": "string" } }),
        json!({ "op": "quantizeToPalette", "fields": { "frame?": "number", "layer?": "string", "snapAlpha?": "boolean" } }),
        json!({ "op": "resizeCanvas", "fields": { "width": "number", "height": "number", "anchor?": "topLeft|topCenter|topRight|centerLeft|center|centerRight|bottomLeft|bottomCenter|bottomRight" } }),
        json!({ "op": "addLayer", "fields": { "id?": "string", "name": "string", "kind?": "raster|group", "parentId?": "string", "opacity?": "0..100", "blendMode?": "normal|multiply|...", "visible?": "boolean" } }),
        json!({ "op": "updateLayer", "fields": { "layer": "id|name", "name?": "string", "visible?": "boolean", "opacity?": "0..100", "locked?": "boolean", "blendMode?": "BlendMode", "liveFx?": "LiveLayerFx[]" } }),
        json!({ "op": "removeLayer", "fields": { "layer": "id|name" } }),
        json!({ "op": "addFrame", "fields": { "index?": "number", "durationMs?": "number", "duplicateFrom?": "number", "linked?": "boolean" } }),
        json!({ "op": "updateFrame", "fields": { "frame": "number", "durationMs?": "number", "events?": "FrameEvent[]" } }),
        json!({ "op": "removeFrame", "fields": { "frame": "number" } }),
        json!({ "op": "setTags", "fields": { "tags": "TagSpec[]", "replace?": "boolean" } }),
        json!({ "op": "drawGrid", "fields": { "frame?": "number", "layer?": "string", "x?": "number", "y?": "number", "rows": "string[]", "legend?": "Record<char, color|null>", "clearDot?": "boolean" } }),
        json!({ "op": "setPixels", "fields": { "frame?": "number", "layer?": "string", "pixels": "{x,y,color}[]" } }),
        json!({ "op": "drawLine", "fields": { "frame?": "number", "layer?": "string", "x0": "number", "y0": "number", "x1": "number", "y1": "number", "color": "color", "thickness?": "number" } }),
        json!({ "op": "drawRect", "fields": { "frame?": "number", "layer?": "string", "x": "number", "y": "number", "w": "number", "h": "number", "color": "color", "fill?": "boolean" } }),
        json!({ "op": "drawEllipse", "fields": { "frame?": "number", "layer?": "string", "cx": "number", "cy": "number", "rx": "number", "ry": "number", "color": "color", "fill?": "boolean" } }),
        json!({ "op": "floodFill", "fields": { "frame?": "number", "layer?": "string", "x": "number", "y": "number", "color": "color" } }),
        json!({ "op": "clearRect", "fields": { "frame?": "number", "layer?": "string", "x": "number", "y": "number", "w": "number", "h": "number" } }),
        json!({ "op": "shiftCel", "fields": { "frame?": "number", "layer?": "string", "dx": "number", "dy": "number", "wrap?": "boolean" } }),
        json!({ "op": "flipCel", "fields": { "frame?": "number", "layer?": "string", "horizontal?": "boolean", "vertical?": "boolean" } }),
        json!({ "op": "copyCel", "fields": { "srcFrame": "number", "srcLayer?": "string", "dstFrame": "number", "dstLayer?": "string", "linked?": "boolean" } }),
        json!({ "op": "outline", "fields": { "frame?": "number", "layer?": "string", "mode?": "solid|selOut", "connectivity?": "4|8", "inner?": "boolean", "thickness?": "1|2", "color?": "color" } }),
        json!({ "op": "dropShadow", "fields": { "frame?": "number", "layer?": "string", "offsetX?": "-16..16", "offsetY?": "-16..16", "color?": "color", "opacity?": "0..100" } }),
        json!({ "op": "cleanup", "fields": { "maxIslandSize?": "number" } }),
        json!({ "op": "autoTrim", "fields": { "margin?": "number" } }),
        json!({ "op": "generateNormals", "fields": { "bevel?": "1..16" } }),
        json!({ "op": "setPivot", "fields": { "x": "number", "y": "number", "normalized?": "boolean", "frame?": "number" } }),
        json!({ "op": "setSlice9", "fields": { "slice9": "{l,r,t,b}|null" } }),
        json!({ "op": "upsertBox", "fields": { "id?": "string", "kind": "hitbox|hurtbox|collider|trigger", "name": "string", "fromFrame": "number", "toFrame": "number", "rect": "{x,y,w,h}", "props?": "object" } }),
        json!({ "op": "removeBox", "fields": { "id?": "string", "name?": "string" } }),
        json!({ "op": "upsertSocket", "fields": { "id?": "string", "name": "string", "keyframes": "Record<frameIdx, {x,y,angle}>" } }),
        json!({ "op": "upsertExportProfile", "fields": { "profile": "ExportProfile" } }),
    ];
    json!({
        "schemaVersion": "1.0",
        "appVersion": env!("CARGO_PKG_VERSION"),
        "projectFormat": {
            "extension": ".pxp",
            "format": PROJECT_FORMAT,
            "version": PROJECT_VERSION,
            "limits": {
                "maxSide": MAX_SIDE,
                "maxLayers": MAX_LAYERS,
                "maxFrames": MAX_FRAMES
            }
        },
        "cliCommands": [
            "new <out.pxp> --width <w> --height <h> [--name <name>] [--fps <fps>] [--frames <n>] [--palette <#hex,...>]",
            "import-image <in.png|gif|ase|aseprite> --out <out.pxp> [--mode auto|single|grid|smart-slice] [--cell-w <w> --cell-h <h>]",
            "apply-ops <project.pxp> --ops <ops.json|-> [--out <out.pxp>] [--dry-run]",
            "render-preview <project.pxp> --out <preview.png> [--frame <idx> | --contact-sheet] [--scale <1-16>] [--grid] [--overlays] [--view color|grayscale|silhouette] [--checker dark|light|none] [--ops <ops.json|->]",
            "live-status",
            "live-inspect [--request <args.json|->]",
            "live-preview [--request <args.json|->] [--out <preview.png>]",
            "live-apply-ops --request <args.json|->",
            "live-stream [--tab-id <id> [--expected-revision <n>]] [--label <name>]  (stdin: streamed JSON array or individual operations + finish)",
            "inspect <project.pxp> [--deep] [--ascii-frame <idx>] [--region <JSON>]",
            "validate <path> --rules <rules.json> [--fix]",
            "export <project.pxp> (--all-profiles | --profile <name> | --target <target> --out <dir>)",
            "batch-export <dir> [--all-profiles] [--changed-only]",
            "run-macro <path> --macro <macro.json>",
            "schema"
        ],
        "mcpEntrypoint": "PixelPen --mcp",
        "live": {
            "target": "tabId from live-status or live-inspect. Use expectedRevision with tabId to reject stale edits.",
            "stream": {
                "tool": "pixelpen_live_stream",
                "begin": "Use tabId, expectedRevision, optional label and first ops. Returns tabId, streamId and nextSeq.",
                "append": "Send tabId, streamId, seq=nextSeq, ops immediately. Inspect with tabId and streamId. Visible before finish.",
                "finish": "Use tabId, streamId and seq=nextSeq to commit as one undo step.",
                "autosave": "Each nonempty step saves a local draft before acknowledgement. Only finish with autosave.kind=project writes the original. Otherwise check autosave.kind and autosave.error. Idle expiry keeps partial work.",
                "cancel": "Use tabId and streamId to discard the draft. Stop after CANCELLED.",
                "allowedOps": ["drawGrid","setPixels","drawLine","drawRect","drawEllipse","floodFill","clearRect"],
                "maxOpsPerStep": 256, "idleSeconds": 180
            },
            "inspect": {"tabId?":"string","streamId?":"string","expectedRevision?":"integer","deep?":"boolean","asciiFrame?":"index","region?":"{x,y,w,h,frame?,layer?}, 1..4096 pixels, omit layer for composite"},
            "preview": {"tabId?":"string","streamId?":"string","expectedRevision?":"integer","ops?":"AgentOp[] simulated only","view?":"color (default) | grayscale | silhouette","options":"frame, contactSheet, scale, grid, overlays, checker, columns"},
            "apply": {"tabId?":"string","expectedRevision?":"integer","ops":"AgentOp[]","dryRun?":"boolean","label?":"string","durationMs?":"0..12000, 0 for instant, omit for desktop speed"}
        },
        "exportTargets": [
            "godot-spriteframes", "godot-tileset", "godot-tilemap",
            "unity-2d", "unreal-paper2d", "aseprite-json",
            "tiled-tsx", "tiled-tmx", "ldtk-json",
            "png-sheet", "png-sequence", "gif", "apng", "webp"
        ],
        "agentOps": {
            "description": "Atomic array of pixel/structure/metadata mutations passed to apply-ops or pixelpen_apply_ops / pixelpen_live_apply_ops.",
            "colorSyntax": "#rrggbb | #rrggbbaa | #rgb | @<paletteIndex> | transparent",
            "variants": variants
        },
        "lintRules": {
            "maxCanvasSide": "number (optional)",
            "maxAtlasMemoryKb": "number (optional)",
            "enforcePaletteOnly": "boolean",
            "requiredTags": "string[]",
            "forbidOutOfBoundsHitbox": "boolean",
            "requireFreshSync": "boolean"
        },
        "macroSteps": [
            { "kind": "outline", "mode": "solid|selOut", "connectivity": "4|8", "inner": "boolean", "thickness": "1|2", "color": "#rrggbb" },
            { "kind": "cleanup", "maxIslandSize": "number" },
            { "kind": "autoTrim", "margin": "number" },
            { "kind": "generateNormals", "bevel": "1..16" },
            { "kind": "syncAllProfiles" }
        ]
    })
}
