use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::Path;
use std::time::Instant;

use base64::Engine;
use image::RgbaImage;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::atlas::parse_color;
use crate::importers::{self, aseprite, gif, smart_slice};
use crate::live_fx::apply_layer_live_fx;
use crate::macro_runner;
use crate::project_io::{import_png, FileResult, PALETTE as DEFAULT_PALETTE};
use crate::schema::{
    AnimationDirection, AnimationTag, BlendMode, BoxKind, EngineOptions, ExportProfile,
    ExportTarget, Frame, FrameEvent, GameMetadata, Layer, LayerKind, LayerSplit, LiveLayerFx,
    MacroDef, MacroStep, MetadataBox, OutlineMode, PackingLayout, PackingOptions, Pivot, Project,
    ProjectManifest, Rect, Slice9, Socket, SocketKeyframe, MAX_FRAMES, MAX_LAYERS, MAX_SIDE,
    MAX_UNIQUE_CEL_PIXELS, PROJECT_FORMAT, PROJECT_VERSION,
};

#[cfg(test)]
mod tests;
mod frames;
mod resize;

pub(crate) const MAX_DEFAULT_FPS: u32 = 1000 / crate::schema::MIN_FRAME_MS;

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
    UInt(u64),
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
            Self::UInt(n) => json!(n),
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
#[serde(rename_all = "camelCase", deny_unknown_fields)]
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
#[serde(rename_all = "camelCase", deny_unknown_fields)]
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
    #[serde(default)]
    pub allow_map_approximation: Option<bool>,
    #[serde(default)]
    pub omit_map_effects: Option<bool>,
    #[serde(default)]
    pub allow_single_cycle: Option<bool>,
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
                allow_map_approximation: self.engine_options.allow_map_approximation,
                omit_map_effects: self.engine_options.omit_map_effects,
                allow_single_cycle: self.engine_options.allow_single_cycle,
            },
            auto_sync_on_save: self.auto_sync_on_save,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PixelPoint {
    pub x: i32,
    pub y: i32,
    pub color: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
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
    deny_unknown_fields,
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

impl AgentOp {
    pub(crate) fn is_stroke(&self) -> bool {
        matches!(self, Self::DrawGrid { .. } | Self::SetPixels { .. } | Self::DrawLine { .. }
            | Self::DrawRect { .. } | Self::DrawEllipse { .. } | Self::FloodFill { .. }
            | Self::ClearRect { .. })
    }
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
    if !(1..=MAX_DEFAULT_FPS).contains(&spec.fps) {
        return Err(format!("帧率须在 1 到 {MAX_DEFAULT_FPS} 之间。 / FPS must be between 1 and {MAX_DEFAULT_FPS}.").into());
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

    let duration_ms = frame_duration_ms(spec.fps);
    let cel_bytes = (spec.width as usize) * (spec.height as usize) * 4;
    if spec.frames * layers.len() > MAX_UNIQUE_CEL_PIXELS / (cel_bytes / 4) {
        return Err("工程去重后的总像素数超出上限。".into());
    }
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

fn frame_duration_ms(fps: u32) -> u32 {
    let fps = fps.clamp(1, MAX_DEFAULT_FPS);
    (1000 + fps / 2) / fps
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
    plan_with_strokes(project.clone(), ops, &mut StrokeTrace::default())
}

/// The live bridge already owns an isolated IPC snapshot. Only callers retaining
/// their original (previews, file edits) need to clone it before planning.
pub fn plan_with_strokes(
    mut working: Project,
    ops: &[AgentOp],
    trace: &mut StrokeTrace,
) -> FileResult<(Project, ApplyOpsReport)> {
    let mut pixels_modified = 0usize;
    let mut summary = Vec::with_capacity(ops.len());
    let mut serial = working.cel_store.len() + working.manifest.frames.len() + 1;

    for (index, op) in ops.iter().enumerate() {
        // Geometry below is bounded to the canvas per operation. Do not keep
        // working through the rest of a live batch once the request has expired.
        trace.check_deadline()?;
        trace.before_op(op, &working.manifest);
        let note = apply_one(&mut working, op, &mut serial, &mut pixels_modified, trace)
            .map_err(|err| format!("Op #{index} 执行失败：{err}"))?;
        summary.push(note);
    }

    trace.check_deadline()?;
    prune_unused_cels(&mut working);
    if !working.manifest.metadata.tag_plays.is_empty()
        && ops.iter().any(|op| matches!(op, AgentOp::SetTags { .. } | AgentOp::RemoveFrame { .. }))
    {
        let looping: BTreeSet<_> = working.manifest.tags.iter()
            .filter(|tag| tag.r#loop).map(|tag| &tag.id).collect();
        working.manifest.metadata.tag_plays.retain(|id, _| looping.contains(id));
    }
    // A plan (including dry-run) must be serializable with the same checks as PXP.
    crate::project_io::validate_project_buffers(&working)?;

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
            let (_, changed) = filter_cels(
                project,
                *frame,
                layer.as_deref(),
                RasterEdit::Color,
                serial,
                |buf, alpha_lock| {
                    let mut changed = 0;
                    for px in buf.chunks_exact_mut(4) {
                        for &(from, to) in &rules {
                            if px == from {
                                if let Some(next) = paint_color(px, to, alpha_lock) {
                                    px.copy_from_slice(&next);
                                    changed += 1;
                                }
                                break;
                            }
                        }
                    }
                    Ok(changed)
                },
            )?;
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
            let (_, changed) = filter_cels(
                project,
                *frame,
                layer.as_deref(),
                RasterEdit::Color,
                serial,
                |buf, alpha_lock| {
                    let mut changed = 0;
                    let snap = *snap_alpha && !alpha_lock;
                    for px in buf.chunks_exact_mut(4) {
                        if px[3] == 0 {
                            continue;
                        }
                        if snap && px[3] < 128 {
                            px.copy_from_slice(&[0, 0, 0, 0]);
                            changed += 1;
                            continue;
                        }
                        let nearest = nearest_color([px[0], px[1], px[2]], &palette_rgb);
                        let target_alpha = if snap { 255 } else { px[3] };
                        let next = [nearest[0], nearest[1], nearest[2], target_alpha];
                        if px != next {
                            px.copy_from_slice(&next);
                            changed += 1;
                        }
                    }
                    Ok(changed)
                },
            )?;
            *pixels_modified += changed;
            Ok(format!("quantizeToPalette -> {changed} pixels quantized"))
        }
        AgentOp::ResizeCanvas {
            width,
            height,
            anchor,
        } => {
            resize_canvas(project, *width, *height, *anchor, serial)?;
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
            let active = project.manifest.active_layer;
            project.manifest.active_layer = (active - usize::from(idx < active))
                .min(project.manifest.layers.len().saturating_sub(1));
            Ok(format!("removeLayer -> {layer_id}"))
        }
        AgentOp::AddFrame {
            index,
            duration_ms,
            duplicate_from,
            linked,
        } => frames::insert(project, *index, *duration_ms, *duplicate_from, *linked, serial),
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
        AgentOp::RemoveFrame { frame } => frames::remove(project, *frame, serial),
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
                if built.iter().any(|tag: &AnimationTag| tag.id == id) {
                    return Err(format!("动画标签 ID 重复 / Duplicate animation tag ID: {id}").into());
                }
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
            let mut legend_rgba: BTreeMap<char, Option<[u8; 4]>> = BTreeMap::new();
            for (k, v) in legend {
                let mut chars = k.chars();
                let ch = chars.next().ok_or("drawGrid legend 键不能为空。")?;
                if chars.next().is_some() {
                    return Err(format!("drawGrid legend 键须为单个字符：{k:?}").into());
                }
                let mapped = match v {
                    Some(color_str) => Some(resolve_color(color_str, &project.manifest.palette)?),
                    None => None,
                };
                legend_rgba.insert(ch, mapped);
            }
            let count = paint_cel(
                project,
                *frame,
                layer.as_deref(),
                serial,
                trace,
                |trace, buf, palette| {
                    let mut count = 0usize;
                    for (dy, row) in rows.iter().enumerate() {
                        let py = y.saturating_add(dy as i32);
                        if py < 0 || py >= height {
                            continue;
                        }
                        for (dx, ch) in row.chars().enumerate() {
                            let px = x.saturating_add(dx as i32);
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
                                let rgba = parse_color(hex)?;
                                legend_rgba.insert(ch, Some(rgba));
                                Some(rgba)
                            } else {
                                return Err(format!(
                                    "drawGrid 遇到未定义字符 '{ch}'，请在 legend 中映射或使用 0-9/a-z/A-Z。"
                                )
                                .into());
                            };
                            if let Some(rgba) = rgba_opt {
                                count += trace.put_pixel(buf, width as u32, px as u32, py as u32, rgba);
                            }
                        }
                    }
                    Ok(count)
                },
            )?;
            *pixels_modified += count;
            Ok(format!("drawGrid -> {count} pixels at ({x},{y})"))
        }
        AgentOp::SetPixels {
            frame,
            layer,
            pixels,
        } => {
            let (width, height) = (project.manifest.width as i32, project.manifest.height as i32);
            let count = paint_cel(
                project,
                *frame,
                layer.as_deref(),
                serial,
                trace,
                |trace, buf, palette| {
                    let mut count = 0usize;
                    for pt in pixels {
                        if pt.x >= 0 && pt.x < width && pt.y >= 0 && pt.y < height {
                            let rgba = resolve_color(&pt.color, palette)?;
                            count += trace.put_pixel(buf, width as u32, pt.x as u32, pt.y as u32, rgba);
                        }
                    }
                    Ok(count)
                },
            )?;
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
            let count = paint_cel(
                project,
                *frame,
                layer.as_deref(),
                serial,
                trace,
                |trace, buf, _| {
                    if !(1..=32).contains(thickness) {
                        return Err("drawLine 的笔宽须在 1 到 32 之间。".into());
                    }
                    Ok(draw_line(trace, buf, width, height, *x0, *y0, *x1, *y1, *thickness as i32, rgba))
                },
            )?;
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
            let count = paint_cel(
                project,
                *frame,
                layer.as_deref(),
                serial,
                trace,
                |trace, buf, _| draw_rect(trace, buf, width, height, *x, *y, *w, *h, *fill, rgba),
            )?;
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
            let count = paint_cel(
                project,
                *frame,
                layer.as_deref(),
                serial,
                trace,
                |trace, buf, _| {
                    Ok(draw_ellipse(trace, buf, width, height, *cx, *cy,
                        checked_extent(*rx)?, checked_extent(*ry)?, *fill, rgba))
                },
            )?;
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
            let count = paint_cel(
                project,
                *frame,
                layer.as_deref(),
                serial,
                trace,
                |trace, buf, _| {
                    Ok(flood_fill(trace, buf, width as u32, height as u32, *x as u32, *y as u32, rgba))
                },
            )?;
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
            let count = paint_cel(
                project,
                *frame,
                layer.as_deref(),
                serial,
                trace,
                |trace, buf, _| draw_rect(trace, buf, width, height, *x, *y, *w, *h, true, [0; 4]),
            )?;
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
            *pixels_modified += edit_single_cel(
                project,
                *frame,
                layer.as_deref(),
                RasterEdit::Shape,
                serial,
                |_, _, src, _| {
                    let mut dst = vec![0u8; src.len()];
                    for y in 0..h {
                        for x in 0..w {
                            let nx = if *wrap {
                                (x + dx.rem_euclid(w)).rem_euclid(w)
                            } else {
                                x.saturating_add(*dx)
                            };
                            let ny = if *wrap {
                                (y + dy.rem_euclid(h)).rem_euclid(h)
                            } else {
                                y.saturating_add(*dy)
                            };
                            if nx >= 0 && nx < w && ny >= 0 && ny < h {
                                let s = ((y * w + x) * 4) as usize;
                                let d = ((ny * w + nx) * 4) as usize;
                                dst[d..d + 4].copy_from_slice(&src[s..s + 4]);
                            }
                        }
                    }
                    let changed = src.chunks_exact(4)
                        .zip(dst.chunks_exact(4))
                        .filter(|(a, b)| a != b)
                        .count();
                    *src = dst;
                    Ok(changed)
                },
            )?;
            Ok(format!("shiftCel -> ({dx},{dy})"))
        }
        AgentOp::FlipCel {
            frame,
            layer,
            horizontal,
            vertical,
        } => {
            let (w, h) = (project.manifest.width as usize, project.manifest.height as usize);
            *pixels_modified += edit_single_cel(
                project,
                *frame,
                layer.as_deref(),
                RasterEdit::Shape,
                serial,
                |_, _, src, _| {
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
                    let changed = src.chunks_exact(4)
                        .zip(dst.chunks_exact(4))
                        .filter(|(a, b)| a != b)
                        .count();
                    *src = dst;
                    Ok(changed)
                },
            )?;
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
            check_layer_writable(project, &dst_lid, RasterEdit::Shape)?;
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
                    project.manifest.frames[*dst_frame]
                        .cels
                        .insert(dst_lid, new_id.clone());
                    // The old destination may be the last reference at the size limit.
                    reserve_cels(project, 1)?;
                    project.cel_store.insert(new_id, pixels);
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
            let access = if *inner { RasterEdit::Color } else { RasterEdit::Shape };
            let fx = [LiveLayerFx::Outline {
                id: "agent-outline".into(),
                enabled: true,
                mode: *mode,
                connectivity: *connectivity,
                inner: *inner,
                thickness: *thickness,
                color: hex,
            }];
            let (count, changed) = filter_fx(project, *frame, layer.as_deref(), access, serial, &fx)?;
            *pixels_modified += changed;
            Ok(format!("outline -> {count} cels"))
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
            let fx = [LiveLayerFx::DropShadow {
                id: "agent-shadow".into(),
                enabled: true,
                offset_x: *offset_x,
                offset_y: *offset_y,
                color: hex,
                opacity: *opacity,
            }];
            let (count, changed) = filter_fx(project, *frame, layer.as_deref(), RasterEdit::Shape, serial, &fx)?;
            *pixels_modified += changed;
            Ok(format!("dropShadow -> {count} cels"))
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
                None,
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
                None,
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
                None,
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

pub(crate) fn nearest_color(rgb: [u8; 3], palette: &[[u8; 4]]) -> [u8; 4] {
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
    unique_id(prefix, serial, |cand| {
        project.cel_store.contains_key(cand) || project.tilemap_store.contains_key(cand)
            || project.tile_pixel_store.contains_key(cand)
    })
}

fn find_layer_index(project: &Project, query: &str) -> FileResult<usize> {
    if query.trim().is_empty() {
        return Err("请指定非空图层 ID 或名称。".into());
    }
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
    let active = project.manifest.layers.get(project.manifest.active_layer)
        .ok_or("当前图层不存在，请指定光栅图层 ID。")?;
    if active.kind != LayerKind::Raster {
        return Err(format!("当前图层 {:?} 不是光栅图层，请指定光栅图层 ID。", active.name).into());
    }
    Ok(active.id.clone())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RasterEdit {
    Color,
    Shape,
}

fn check_layer_writable(project: &Project, layer_id: &str, edit: RasterEdit) -> FileResult<bool> {
    let layer = &project.manifest.layers[find_layer_index(project, layer_id)?];
    if project.manifest.layer_locked(layer) {
        return Err(format!("图层 {:?} 或所在组已锁定。", layer.name).into());
    }
    if edit == RasterEdit::Shape && layer.alpha_lock {
        return Err(format!("图层 {:?} 已锁定透明度，无法改变像素形状。", layer.name).into());
    }
    Ok(layer.alpha_lock)
}

fn has_other_reference(project: &Project, id: &str) -> bool {
    let manifest = &project.manifest;
    manifest.frames.iter().flat_map(|f| &f.cels)
        .filter(|(layer, cel)| *cel == id && manifest.layers.iter()
            .any(|l| l.id == **layer && l.kind == LayerKind::Raster))
        .nth(1).is_some() || manifest.auxiliary_cel_ids().any(|cel| cel == id)
}

/// Private candidate buffers can be edited in place. Do not create a cel or
/// detach a linked one until there is a real write (including alpha-lock skips).
fn edit_single_cel(
    project: &mut Project,
    frame: Option<usize>,
    layer: Option<&str>,
    access: RasterEdit,
    serial: &mut usize,
    edit: impl FnOnce(&str, bool, &mut Vec<u8>, &[String]) -> FileResult<usize>,
) -> FileResult<usize> {
    let frame = frame.unwrap_or(project.manifest.active_frame);
    if frame >= project.manifest.frames.len() {
        return Err(format!("帧索引 {frame} 越界（总帧数 {}）。", project.manifest.frames.len()).into());
    }
    let layer = resolve_raster_layer_id(project, layer)?;
    let alpha_lock = check_layer_writable(project, &layer, access)?;
    let source = project.manifest.frames[frame].cels.get(&layer);
    let mut copy = if let Some(id) = source {
        let shared = has_other_reference(project, id);
        let pixels = project.cel_store.get_mut(id).ok_or("找不到目标 Cel 像素。")?;
        if !shared {
            return edit(id, alpha_lock, pixels, &project.manifest.palette);
        }
        pixels.clone()
    } else {
        if project.manifest.width > MAX_SIDE || project.manifest.height > MAX_SIDE {
            return Err("光栅图层的画布尺寸超出上限。".into());
        }
        vec![0; project.manifest.cel_byte_len()]
    };
    let id = unique_cel_id(project, "cel", serial);
    let count = edit(&id, alpha_lock, &mut copy, &project.manifest.palette)?;
    if count > 0 {
        reserve_cels(project, 1)?;
        project.cel_store.insert(id.clone(), copy);
        project.manifest.frames[frame].cels.insert(layer, id);
    }
    Ok(count)
}

fn paint_cel(
    project: &mut Project,
    frame: Option<usize>,
    layer: Option<&str>,
    serial: &mut usize,
    trace: &mut StrokeTrace,
    draw: impl FnOnce(&mut StrokeTrace, &mut [u8], &[String]) -> FileResult<usize>,
) -> FileResult<usize> {
    edit_single_cel(
        project,
        frame,
        layer,
        RasterEdit::Color,
        serial,
        |id, alpha_lock, buf, palette| {
            trace.bind(id, alpha_lock);
            draw(trace, buf, palette)
        },
    )
}

// Reclaim cells displaced by an earlier copy or removal before rejecting a
// batch. Limit temporary growth as well as validating the final manifest.
fn reserve_cels(project: &mut Project, additional: usize) -> FileResult<()> {
    let area = project.manifest.cel_byte_len() / 4;
    if (project.cel_store.len() + additional).saturating_mul(area) > MAX_UNIQUE_CEL_PIXELS {
        prune_unused_cels(project);
        let used = project.cel_store.values().map(|buf| buf.len() / 4).sum::<usize>();
        if used + additional * area > MAX_UNIQUE_CEL_PIXELS {
            return Err("唯一 Cel 像素总数超出工程上限。".into());
        }
    }
    Ok(())
}

// Keep link relationships within a filter's scope. A shared cel must be
// detached once when another reference is locked, auxiliary or out of scope.
fn filter_cels(
    project: &mut Project,
    frame: Option<usize>,
    layer: Option<&str>,
    access: RasterEdit,
    serial: &mut usize,
    mut filter: impl FnMut(&mut Vec<u8>, bool) -> FileResult<usize>,
) -> FileResult<(usize, usize)> {
    if frame.is_some_and(|f| f >= project.manifest.frames.len()) {
        return Err("帧索引越界。".into());
    }
    let layer = layer.map(|query| resolve_raster_layer_id(project, Some(query))).transpose()?;
    if let Some(id) = &layer {
        check_layer_writable(project, id, access)?;
    }
    #[derive(Default)]
    struct Target {
        cells: Vec<(usize, usize)>,
        alpha_lock: bool,
        shared: bool,
    }
    let mut targets = BTreeMap::<String, Target>::new();
    let manifest = &project.manifest;
    for (l, node) in manifest.layers.iter().enumerate().filter(|(_, l)| l.kind == LayerKind::Raster) {
        let writable = layer.as_ref().is_none_or(|id| *id == node.id)
            && !manifest.layer_locked(node)
            && !(access == RasterEdit::Shape && node.alpha_lock);
        for (f, item) in manifest.frames.iter().enumerate() {
            let Some(id) = item.cels.get(&node.id) else { continue };
            let target = targets.entry(id.clone()).or_default();
            if writable && frame.is_none_or(|index| index == f) {
                target.cells.push((f, l));
                target.alpha_lock |= node.alpha_lock;
            } else {
                target.shared = true;
            }
        }
    }
    for id in manifest.auxiliary_cel_ids() {
        if let Some(target) = targets.get_mut(id) {
            target.shared = true;
        }
    }

    let (mut edited, mut pixels) = (0, 0);
    for (id, target) in targets {
        if target.cells.is_empty() {
            continue;
        }
        let raw = project.cel_store.get_mut(&id).ok_or("找不到目标 Cel 像素。")?;
        let changed = if target.shared {
            let mut copy = raw.clone();
            let count = filter(&mut copy, target.alpha_lock)?;
            if count > 0 {
                reserve_cels(project, 1)?;
                let new_id = unique_cel_id(project, "cel", serial);
                project.cel_store.insert(new_id.clone(), copy);
                for (f, l) in target.cells {
                    let key = &project.manifest.layers[l].id;
                    project.manifest.frames[f].cels.insert(key.clone(), new_id.clone());
                }
            }
            count
        } else {
            filter(raw, target.alpha_lock)?
        };
        if changed > 0 {
            edited += 1;
            pixels += changed;
        }
    }
    Ok((edited, pixels))
}

fn filter_fx(
    project: &mut Project,
    frame: Option<usize>,
    layer: Option<&str>,
    access: RasterEdit,
    serial: &mut usize,
    fx: &[LiveLayerFx],
) -> FileResult<(usize, usize)> {
    let (w, h) = (project.manifest.width, project.manifest.height);
    filter_cels(project, frame, layer, access, serial, |raw, _| {
        let image = RgbaImage::from_raw(w, h, std::mem::take(raw)).ok_or("Cel 缓冲尺寸无效。")?;
        let result = apply_layer_live_fx(&image, fx);
        let changed = image.pixels().zip(result.pixels()).filter(|(a, b)| a != b).count();
        *raw = result.into_raw();
        Ok(changed)
    })
}

fn paint_color(pixel: &[u8], mut rgba: [u8; 4], alpha_lock: bool) -> Option<[u8; 4]> {
    if alpha_lock {
        // Both an empty destination and an erase must preserve hidden RGB too.
        if pixel[3] == 0 || rgba[3] == 0 {
            return None;
        }
        rgba[3] = pixel[3];
    }
    (pixel != rgba).then_some(rgba)
}

/// Only a desktop write requests a trace. Record the actual rasterizer's write order,
/// including overwrites and erasures, without copying a full frame per brush step.
#[derive(Default)]
pub struct StrokeTrace {
    deadline: Option<Instant>,
    enabled: bool,
    alpha_lock: bool,
    tip_only: bool,
    pending_cel: Option<String>,
    last_cel: String,
    last_point: Option<(u32, u32)>,
    slots: BTreeMap<String, u32>,
    slot: u32,
    bytes: Vec<u8>,
    // Mixed batches can have a raster run before or after an atomic transform.
    // Preserve its actual slot addresses or the pre-write colors, respectively.
    bindings: Option<Vec<(String, String)>>,
    previous: Option<Vec<u8>>,
}

impl StrokeTrace {
    fn before_op(&mut self, op: &AgentOp, manifest: &ProjectManifest) {
        if !self.enabled {
            return;
        }
        if op.is_stroke() {
            // Multiple raster runs around a transform need multiple independent
            // starting documents. Never return a partial or misleading trace.
            if self.bindings.is_some() {
                self.enabled = false;
            }
            return;
        }
        match op {
            AgentOp::ResizeCanvas { .. } | AgentOp::AutoTrim { .. } => {
                self.enabled = false;
                return;
            }
            AgentOp::RemapPalette { .. } | AgentOp::QuantizeToPalette { .. }
            | AgentOp::ShiftCel { .. } | AgentOp::FlipCel { .. } | AgentOp::CopyCel { .. }
            | AgentOp::Outline { .. } | AgentOp::DropShadow { .. } | AgentOp::Cleanup { .. }
            | AgentOp::GenerateNormals { .. } | AgentOp::RemoveLayer { .. }
            | AgentOp::RemoveFrame { .. } | AgentOp::AddFrame { duplicate_from: Some(_), .. } => {}
            _ => return,
        }
        if self.bytes.is_empty() {
            // Reconstruct the post-transform starting pixels by undoing the
            // recorded writes in reverse order on a private copy of the result.
            self.previous = Some(Vec::new());
        } else if self.previous.is_some() {
            self.enabled = false;
        } else if self.bindings.is_none() {
            // The final references can be entirely different after a linked copy.
            let mut addresses = vec![(String::new(), String::new()); self.slots.len()];
            for frame in &manifest.frames {
                for (layer, id) in &frame.cels {
                    if let Some(&slot) = self.slots.get(id) {
                        if manifest.layers.iter().any(|l| &l.id == layer && l.kind == LayerKind::Raster) {
                            addresses[slot as usize] = (frame.id.clone(), layer.clone());
                        }
                    }
                }
            }
            self.bindings = Some(addresses);
        }
    }

    pub(crate) fn until(mut self, deadline: Instant) -> Self {
        self.deadline = Some(deadline);
        self
    }

    fn check_deadline(&self) -> FileResult<()> {
        if self.deadline.is_some_and(|deadline| Instant::now() >= deadline) {
            return Err("EXPIRED: Agent operation timed out. Inspect the document before retrying.".into());
        }
        Ok(())
    }

    pub fn new(enabled: bool) -> Self {
        Self { enabled, ..Self::default() }
    }

    // A streaming update is already in drawing order. Only return its pen position.
    pub fn tip_only() -> Self {
        Self { tip_only: true, ..Self::default() }
    }

    fn bind(&mut self, cel_id: &str, alpha_lock: bool) {
        self.alpha_lock = alpha_lock;
        if self.tip_only || self.enabled {
            // A skipped write must not add a playback slot or hide the last real pen tip.
            self.pending_cel = Some(cel_id.to_owned());
        }
    }

    fn put_pixel(&mut self, buf: &mut [u8], width: u32, x: u32, y: u32, rgba: [u8; 4]) -> usize {
        let index = y * width + x;
        let offset = index as usize * 4;
        let pixel = &mut buf[offset..offset + 4];
        let Some(rgba) = paint_color(pixel, rgba, self.alpha_lock) else {
            return 0;
        };
        if let Some(id) = self.pending_cel.take() {
            if self.tip_only {
                self.last_cel = id;
            } else {
                let next = self.slots.len() as u32;
                self.slot = *self.slots.entry(id).or_insert(next);
                if self.slot >= 4096 {
                    self.enabled = false;
                }
            }
        }
        if self.tip_only {
            self.last_point = Some((x, y));
        } else if self.enabled {
            // 12-bit cel slot + 20-bit pixel offset (MAX_SIDE = 1024), followed by RGBA.
            // A very large batch still commits normally without a partial trace.
            if self.bytes.len() >= 4 * 1024 * 1024 || index >= 1 << 20 {
                self.enabled = false;
            } else {
                self.bytes.extend_from_slice(&(self.slot << 20 | index).to_le_bytes());
                self.bytes.extend_from_slice(&rgba);
                if let Some(previous) = &mut self.previous {
                    previous.extend_from_slice(pixel);
                }
            }
        }
        pixel.copy_from_slice(&rgba);
        1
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
        let mut packet = json!({"cels": ids, "data": data});
        if let Some(bindings) = self.bindings {
            packet["bindings"] = json!(bindings);
        }
        if let Some(previous) = self.previous {
            packet["previous"] = json!(base64::engine::general_purpose::STANDARD.encode(previous));
        }
        Some(packet.to_string())
    }
}

fn checked_extent(value: u32) -> FileResult<i32> {
    i32::try_from(value).map_err(|_| "绘图尺寸超出有效范围。".into())
}

#[allow(clippy::too_many_arguments)]
fn draw_rect(
    trace: &mut StrokeTrace, buf: &mut [u8], width: i32, height: i32,
    x: i32, y: i32, w: u32, h: u32, fill: bool, rgba: [u8; 4],
) -> FileResult<usize> {
    let right = x.saturating_add(checked_extent(w)?);
    let bottom = y.saturating_add(checked_extent(h)?);
    let mut count = 0;
    for py in y.max(0)..bottom.min(height) {
        for px in x.max(0)..right.min(width) {
            // Clipping an outline must not introduce a new edge at the canvas border.
            if fill || px == x || py == y || px + 1 == right || py + 1 == bottom {
                count += trace.put_pixel(buf, width as u32, px as u32, py as u32, rgba);
            }
        }
    }
    Ok(count)
}

#[allow(clippy::too_many_arguments)]
fn draw_line(
    trace: &mut StrokeTrace,
    buf: &mut [u8],
    width: i32,
    height: i32,
    x0: i32,
    y0: i32,
    x1: i32,
    y1: i32,
    thickness: i32,
    rgba: [u8; 4],
) -> usize {
    // Jump directly to the visible steps of the original Bresenham line.
    // Restarting at rounded clipped endpoints changes the pixel phase.
    let (x0, y0) = (i64::from(x0), i64::from(y0));
    let (dx, dy) = (i64::from(x1) - x0, i64::from(y1) - y0);
    let (width, height, thickness) = (i64::from(width), i64::from(height), i64::from(thickness));
    let steep = dy.abs() > dx.abs();
    let (origin, delta, minor, limit) = if steep {
        (y0, dy, dx.abs(), height)
    } else {
        (x0, dx, dy.abs(), width)
    };
    let major = delta.abs();
    let half = thickness / 2;
    let (lo, hi) = (half - thickness + 1, limit - 1 + half);
    let (first, last) = if delta < 0 { (origin - hi, origin - lo) } else { (lo - origin, hi - origin) };
    let mut count = 0usize;
    for step in first.max(0)..=last.min(major) {
        let offset = ((i128::from(step) * i128::from(minor) + i128::from(major / 2))
            / i128::from(major.max(1))) as i64;
        let (u, v) = if steep { (offset, step) } else { (step, offset) };
        let left = x0 + u * dx.signum() - half;
        let top = y0 + v * dy.signum() - half;
        for py in top.max(0)..(top + thickness).min(height) {
            for px in left.max(0)..(left + thickness).min(width) {
                count += trace.put_pixel(buf, width as u32, px as u32, py as u32, rgba);
            }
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
            return trace.put_pixel(buf, width as u32, cx as u32, cy as u32, rgba);
        }
        return 0;
    }
    let rx_f = rx.max(1) as f64;
    let ry_f = ry.max(1) as f64;
    let mut count = 0usize;
    for py in cy.saturating_sub(ry).max(0)..=cy.saturating_add(ry).min(height - 1) {
        for px in cx.saturating_sub(rx).max(0)..=cx.saturating_add(rx).min(width - 1) {
            let nx = (f64::from(px) - f64::from(cx)) / rx_f;
            let ny = (f64::from(py) - f64::from(cy)) / ry_f;
            let d = nx * nx + ny * ny;
            let inside = d <= 1.0 + 1e-6;
            if !inside {
                continue;
            }
            if !fill {
                let neighbors_inside = [(-1, 0), (1, 0), (0, -1), (0, 1)].iter().all(|&(dx, dy)| {
                    let bx = (f64::from(px + dx) - f64::from(cx)) / rx_f;
                    let by = (f64::from(py + dy) - f64::from(cy)) / ry_f;
                    bx * bx + by * by <= 1.0 + 1e-6
                });
                if neighbors_inside {
                    continue;
                }
            }
            count += trace.put_pixel(buf, width as u32, px as u32, py as u32, rgba);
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
    let Some(replacement) = paint_color(&target, replacement, trace.alpha_lock) else {
        return 0;
    };
    let mut visited = vec![false; (width * height) as usize];
    let mut queue = VecDeque::new();
    queue.push_back((sx, sy));
    visited[(sy * width + sx) as usize] = true;
    let mut count = 0usize;
    while let Some((x, y)) = queue.pop_front() {
        count += trace.put_pixel(buf, width, x, y, replacement);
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
    serial: &mut usize,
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
    prune_unused_cels(project);
    resize::buffers(project, (new_w, new_h), (ox, oy), serial)?;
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
    for image in project.manifest.layers.iter_mut().filter_map(|l| l.ref_image.as_mut()) {
        image.x += f64::from(ox);
        image.y += f64::from(oy);
    }
    if let Some(slice) = &mut project.manifest.metadata.slice9 {
        let moved = |n: u32, offset: i32, limit: u32| n.saturating_add_signed(offset).min(limit);
        slice.l = moved(slice.l, ox, new_w);
        slice.r = moved(slice.r, dw - ox, new_w - slice.l);
        slice.t = moved(slice.t, oy, new_h);
        slice.b = moved(slice.b, dh - oy, new_h - slice.t);
    }
    Ok(())
}

fn prune_unused_cels(project: &mut Project) {
    let manifest = &project.manifest;
    let tiles: BTreeSet<_> = manifest.layers.iter().filter(|l| l.kind == LayerKind::Tilemap)
        .map(|l| l.id.as_str()).collect();
    let mut rgba: BTreeSet<_> = manifest.auxiliary_cel_ids().collect();
    let mut grids = BTreeSet::new();
    for (layer, id) in manifest.frames.iter().flat_map(|frame| &frame.cels) {
        if tiles.contains(layer.as_str()) {
            grids.insert(id.as_str());
        } else {
            rgba.insert(id.as_str());
        }
    }
    project.cel_store.retain(|id, _| rgba.contains(id.as_str()));
    project.tilemap_store.retain(|id, _| grids.contains(id.as_str()));
}

/// Returns a complete, machine-readable JSON Schema describing PixelPen's CLI, MCP tools,
/// AgentOp mutations, Lint rules, Macro steps, and export targets.
pub fn schema_json() -> Value {
    let variants = vec![
        json!({ "op": "setPalette", "fields": { "colors": "string[]", "append?": "boolean" } }),
        json!({ "op": "remapPalette", "fields": { "mapping": "Record<color, color>", "frame?": "number", "layer?": "string" } }),
        json!({ "op": "quantizeToPalette", "fields": { "frame?": "number", "layer?": "string", "snapAlpha?": "boolean" } }),
        json!({ "op": "resizeCanvas", "fields": { "width": "number", "height": "number", "anchor?": "topLeft|topCenter|topRight|centerLeft|center|centerRight|bottomLeft|bottomCenter|bottomRight" },
            "notes": "瓦片地图的锚点偏移须为整格，默认左上角。 / Anchor offsets must align to whole tile cells. Defaults to topLeft." }),
        json!({ "op": "addLayer", "fields": { "id?": "string", "name": "string", "kind?": "raster|group", "parentId?": "string", "opacity?": "0..100", "blendMode?": "normal|multiply|...", "visible?": "boolean" } }),
        json!({ "op": "updateLayer", "fields": { "layer": "id|name", "name?": "string", "visible?": "boolean", "opacity?": "0..100", "locked?": "boolean", "blendMode?": "BlendMode", "liveFx?": "LiveLayerFx[]" } }),
        json!({ "op": "removeLayer", "fields": { "layer": "id|name" } }),
        json!({ "op": "addFrame", "fields": { "index?": "0..frameCount", "durationMs?": "10..10000", "duplicateFrom?": "number", "linked?": "boolean" } }),
        json!({ "op": "updateFrame", "fields": { "frame": "number", "durationMs?": "10..10000", "events?": "FrameEvent[]" } }),
        json!({ "op": "removeFrame", "fields": { "frame": "number" } }),
        json!({ "op": "setTags", "fields": { "tags": "TagSpec[]", "replace?": "boolean" } }),
        json!({ "op": "drawGrid", "fields": { "frame?": "number", "layer?": "string", "x?": "number", "y?": "number", "rows": "string[]", "legend?": "Record<char, color|null>", "clearDot?": "boolean" } }),
        json!({ "op": "setPixels", "fields": { "frame?": "number", "layer?": "string", "pixels": "{x,y,color}[]" } }),
        json!({ "op": "drawLine", "fields": { "frame?": "number", "layer?": "string", "x0": "number", "y0": "number", "x1": "number", "y1": "number", "color": "color", "thickness?": "1..32" } }),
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
        "cliCommands": crate::cli::command_signatures(),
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
