use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use base64::Engine;
use image::RgbaImage;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::atlas::parse_color;
use crate::importers::{self, aseprite, gif, smart_slice};
use crate::live_fx::apply_layer_live_fx_owned;
use crate::macro_runner;
use crate::project_io::{import_png, FileResult, Kind, PALETTE as DEFAULT_PALETTE};
use crate::schema::{
    AnimationDirection, AnimationTag, BlendMode, BoxKind, EngineOptions, ExportProfile,
    ExportTarget, Frame, FrameEvent, GameMetadata, Layer, LayerKind, LayerSplit, LiveLayerFx,
    MacroDef, MacroStep, MetadataBox, OutlineMode, PackingLayout, PackingOptions, Pivot, Project,
    ProjectManifest, Rect, Slice9, Socket, SocketKeyframe, MAX_FRAMES, MAX_LAYERS, MAX_SIDE,
    MAX_UNIQUE_CEL_PIXELS, MIN_FRAME_MS, PROJECT_FORMAT, PROJECT_VERSION,
};

#[cfg(test)]
mod tests;
mod brushes;
pub(crate) use brushes::{BrushBatch, BrushSpec, MAX_BRUSHES, valid_brush_id, valid_brush_name, validate_brushes};
mod frames;
mod raster;
pub use raster::{format_rgba, resolve_color};
pub(crate) use raster::nearest_color;
use raster::{
    checked_extent, default_grid_char_index, draw_ellipse, draw_line, draw_rect, flood_fill,
    paint_color, parse_hex_or_transparent, region_bounds,
};
mod resize;
mod write_scope;
pub(crate) use write_scope::WriteScope;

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
            return Err(Kind::InvalidArgs.error("矩形坐标必须为有限数字。"));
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
            return Err(Kind::InvalidArgs.error("Socket 关键帧坐标必须为有限数字。"));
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
    #[serde(default)]
    pub godot_canvas_specular: Option<bool>,
    #[serde(default)]
    pub unity_urp_lit: Option<bool>,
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
                return Err(Kind::InvalidArgs.error("engineOptions.ppu 必须为正有限数。"));
            }
        }
        crate::atlas::validate_options(&self.packing_options).map_err(|msg| Kind::InvalidArgs.error(msg))?;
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
                godot_canvas_specular: self.engine_options.godot_canvas_specular,
                unity_urp_lit: self.engine_options.unity_urp_lit,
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
    MoveLayer {
        layer: String,
        index: usize,
    },
    DuplicateLayer {
        layer: String,
        #[serde(default)]
        id: Option<String>,
        #[serde(default)]
        name: Option<String>,
        /// Share the source cels instead of copying pixels.
        #[serde(default)]
        linked: bool,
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
        #[serde(default)]
        mirror_x: bool,
        #[serde(default)]
        mirror_y: bool,
    },
    SetPixels {
        #[serde(default)]
        frame: Option<usize>,
        #[serde(default)]
        layer: Option<String>,
        pixels: Vec<PixelPoint>,
        #[serde(default)]
        mirror_x: bool,
        #[serde(default)]
        mirror_y: bool,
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
        #[serde(default)]
        mirror_x: bool,
        #[serde(default)]
        mirror_y: bool,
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
        #[serde(default)]
        mirror_x: bool,
        #[serde(default)]
        mirror_y: bool,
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
        #[serde(default)]
        mirror_x: bool,
        #[serde(default)]
        mirror_y: bool,
    },
    FloodFill {
        #[serde(default)]
        frame: Option<usize>,
        #[serde(default)]
        layer: Option<String>,
        x: i32,
        y: i32,
        color: String,
        #[serde(default)]
        mirror_x: bool,
        #[serde(default)]
        mirror_y: bool,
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
        #[serde(default)]
        mirror_x: bool,
        #[serde(default)]
        mirror_y: bool,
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
    RotateCel {
        #[serde(default)]
        frame: Option<usize>,
        #[serde(default)]
        layer: Option<String>,
        /// Clockwise quarter turns: 1 (90°), 2 (180°) or 3 (270°).
        quarter_turns: u8,
    },
    ShiftRegion {
        #[serde(default)]
        frame: Option<usize>,
        #[serde(default)]
        layer: Option<String>,
        x: i32,
        y: i32,
        w: u32,
        h: u32,
        dx: i32,
        dy: i32,
        #[serde(default)]
        wrap: bool,
    },
    FlipRegion {
        #[serde(default)]
        frame: Option<usize>,
        #[serde(default)]
        layer: Option<String>,
        x: i32,
        y: i32,
        w: u32,
        h: u32,
        #[serde(default)]
        horizontal: bool,
        #[serde(default)]
        vertical: bool,
    },
    CopyRegion {
        #[serde(default)]
        src_frame: Option<usize>,
        #[serde(default)]
        src_layer: Option<String>,
        #[serde(default)]
        dst_frame: Option<usize>,
        #[serde(default)]
        dst_layer: Option<String>,
        x: i32,
        y: i32,
        w: u32,
        h: u32,
        #[serde(default)]
        dst_x: Option<i32>,
        #[serde(default)]
        dst_y: Option<i32>,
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
        /// Optional scope: one frame and/or one raster layer instead of all cels.
        #[serde(default)]
        frame: Option<usize>,
        #[serde(default)]
        layer: Option<String>,
    },
    AutoTrim {
        #[serde(default)]
        margin: u32,
        /// Optional scope: compute the trim bounds from this raster layer only.
        #[serde(default)]
        layer: Option<String>,
    },
    GenerateNormals {
        #[serde(default = "default_bevel")]
        bevel: u32,
        /// Optional scope: regenerate only this frame's normal map.
        #[serde(default)]
        frame: Option<usize>,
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
    RemoveSocket {
        #[serde(default)]
        id: Option<String>,
        #[serde(default)]
        name: Option<String>,
    },
    UpsertExportProfile {
        profile: ExportProfileInput,
    },
    RemoveExportProfile {
        #[serde(default)]
        id: Option<String>,
        #[serde(default)]
        name: Option<String>,
    },
}

impl AgentOp {
    pub(crate) fn is_stroke(&self) -> bool {
        matches!(self, Self::DrawGrid { .. } | Self::SetPixels { .. } | Self::DrawLine { .. }
            | Self::DrawRect { .. } | Self::DrawEllipse { .. } | Self::FloodFill { .. }
            | Self::ClearRect { .. })
    }

    /// Structural setup that a live stream may carry in its first `begin` step.
    /// Kept non-destructive and size-preserving so the draft stays drawable.
    pub(crate) fn is_stream_prepare(&self) -> bool {
        matches!(self, Self::AddLayer { .. } | Self::UpdateLayer { .. } | Self::AddFrame { .. }
            | Self::UpdateFrame { .. } | Self::SetTags { .. } | Self::SetPalette { .. })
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clipped_writes: Option<usize>,
    pub summary: Vec<String>,
}

/// Creates a clean, validated `.pxp` project ready for AI-assisted authoring or export.
pub fn create_project(spec: CreateProjectSpec) -> FileResult<Project> {
    if !(1..=MAX_SIDE).contains(&spec.width) || !(1..=MAX_SIDE).contains(&spec.height) {
        let kind = if spec.width == 0 || spec.height == 0 { Kind::InvalidArgs } else { Kind::Limit };
        return Err(kind.error(format!("画布宽高须在 1 到 {MAX_SIDE} 像素之间。")));
    }
    if !(1..=MAX_DEFAULT_FPS).contains(&spec.fps) {
        return Err(Kind::InvalidArgs.error(format!("帧率须在 1 到 {MAX_DEFAULT_FPS} 之间。 / FPS must be between 1 and {MAX_DEFAULT_FPS}.")));
    }
    if !(1..=MAX_FRAMES).contains(&spec.frames) {
        let kind = if spec.frames == 0 { Kind::InvalidArgs } else { Kind::Limit };
        return Err(kind.error(format!("帧数须在 1 到 {MAX_FRAMES} 之间。")));
    }
    let layer_names = spec
        .layers
        .filter(|list| !list.is_empty())
        .unwrap_or_else(|| vec!["图层 1".into()]);
    if layer_names.len() > MAX_LAYERS {
        return Err(Kind::Limit.error(format!("图层数不能超过 {MAX_LAYERS}。")));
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
        return Err(Kind::Limit.error("工程去重后的总像素数超出上限。"));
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
            material3d: None,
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
                return Err(Kind::InvalidArgs.error("grid 模式必须提供 cell_w 与 cell_h。"));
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
    working: Project,
    ops: &[AgentOp],
    trace: &mut StrokeTrace,
) -> FileResult<(Project, ApplyOpsReport)> {
    plan_steps(working, ops, trace, apply_one)
}

/// Only raster operations may run against the immutable stream base. The
/// editor owns the latest acknowledged step until the new archive is durable.
pub(crate) fn plan_stream_strokes(
    working: Project<Arc<[u8]>>,
    ops: &[AgentOp],
    trace: &mut StrokeTrace,
) -> FileResult<(Project<Arc<[u8]>>, ApplyOpsReport)> {
    plan_steps(working, ops, trace, apply_stroke)
}

fn plan_steps<P: AsRef<[u8]>>(
    mut working: Project<P>,
    ops: &[AgentOp],
    trace: &mut StrokeTrace,
    apply_one: impl Fn(&mut Project<P>, &AgentOp, &mut usize, &mut usize, &mut StrokeTrace) -> FileResult<String>,
) -> FileResult<(Project<P>, ApplyOpsReport)> {
    if let Some(scope) = &trace.scope {
        scope.check(&working, ops)?;
    }
    let mut pixels_modified = 0usize;
    let mut summary = Vec::with_capacity(ops.len());
    let mut serial = working.cel_store.len() + working.manifest.frames.len() + 1;

    for (index, op) in ops.iter().enumerate() {
        // Geometry below is bounded to the canvas per operation. Do not keep
        // working through the rest of a live batch once the request has expired.
        trace.check_deadline()?;
        let before = pixels_modified;
        if let Some(brushes) = &mut trace.brushes {
            brushes.select(index);
        }
        trace.before_op(op, &working.manifest);
        let note = apply_one(&mut working, op, &mut serial, &mut pixels_modified, trace)
            .map_err(|err| {
                let message = crate::agent_errors::with_context(
                    &err.to_string(), format_args!("Op #{index} 执行失败："),
                );
                err.context(message)
            })?;
        if let Some(brushes) = &mut trace.brushes {
            brushes.finish_op(index, pixels_modified != before, &trace.last_cel, trace.last_point)?;
        }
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
        clipped_writes: trace.scope.as_ref().map(|_| trace.clipped_writes),
        summary,
    };

    Ok((working, report))
}

#[cfg(test)]
mod error_contract_tests {
    use super::*;
    use crate::agent_errors::{ERROR_CODES, coded};

    fn project() -> Project {
        create_project(serde_json::from_value(json!({"width":2,"height":2})).unwrap()).unwrap()
    }

    #[test]
    fn published_schema_exposes_the_complete_registry() {
        assert_eq!(schema_json()["live"]["errorCodes"], json!(ERROR_CODES));
    }

    #[test]
    fn expired_trace_and_inner_step_errors_keep_their_codes() {
        let ops: Vec<AgentOp> = serde_json::from_value(json!([
            {"op":"drawGrid","rows":["0"]},
            {"op":"cleanup","frame":9}
        ])).unwrap();
        let mut expired = StrokeTrace::tip_only().until(Instant::now());
        let error = plan_with_strokes(project(), &ops, &mut expired).unwrap_err().to_string();
        assert_eq!(coded(&error)["code"], "EXPIRED");
        assert!(error.starts_with("EXPIRED: Agent operation timed out."));

        // Preflight expires before apply_one, so inject an inner failure too.
        // The same planner handles streamed raster steps and full snapshots.
        let mut trace = StrokeTrace::default();
        let error = plan_steps(project(), &ops, &mut trace, |_, _, _, _, _| {
            Err("EXPIRED: Agent operation timed out.".into())
        }).unwrap_err().to_string();
        assert_eq!(error, "EXPIRED: Op #0 执行失败：Agent operation timed out.");
        assert_eq!(coded(&error)["code"], "EXPIRED");

        let error = plan_with_strokes(project(), &ops, &mut trace).unwrap_err();
        assert_eq!(error.code(), "INVALID_ARGS");
        let error = error.to_string();
        assert!(error.contains("Op #1 执行失败：cleanup 帧索引越界。"), "{error}");
        let doc = project();
        let shared = Project::from_cels(
            doc.manifest,
            doc.cel_store.into_iter().map(|(id, data)| (id, Arc::from(data))).collect(),
        );
        let error = plan_stream_strokes(shared, &ops[1..], &mut trace).unwrap_err().to_string();
        assert_eq!(coded(&error)["code"], "INVALID_ARGS");
        assert!(error.contains("Op #0 执行失败：Only raster strokes"), "{error}");
    }

    #[test]
    fn operation_context_preserves_a_typed_source() {
        let ops: Vec<AgentOp> = serde_json::from_value(json!([
            {"op":"setPixels","pixels":[{"x":0,"y":0,"color":"@bad"}]}
        ])).unwrap();
        let err = plan_ops(&project(), &ops).unwrap_err();
        assert_eq!(err.code(), "INVALID_INPUT");
        assert!(err.downcast_ref::<std::num::ParseIntError>().is_some());
        assert!(err.to_string().contains("Op #0 执行失败：无效的调色板索引颜色"));
    }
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
            let mut rules: std::collections::HashMap<[u8; 4], [u8; 4]> =
                std::collections::HashMap::with_capacity(mapping.len());
            for (from, to) in mapping {
                let src = resolve_color(from, &project.manifest.palette)?;
                let dst = resolve_color(to, &project.manifest.palette)?;
                rules.entry(src).or_insert(dst);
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
                        let key = [px[0], px[1], px[2], px[3]];
                        if let Some(&to) = rules.get(&key) {
                            if let Some(next) = paint_color(px, to, alpha_lock) {
                                px.copy_from_slice(&next);
                                changed += 1;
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
            let mut seen_rgb = std::collections::HashSet::new();
            let palette_rgb: Vec<[u8; 4]> = project
                .manifest
                .palette
                .iter()
                .filter_map(|hex| parse_color(hex).ok())
                .filter(|c| c[3] > 0 && seen_rgb.insert([c[0], c[1], c[2]]))
                .collect();
            if palette_rgb.is_empty() {
                return Err(Kind::InvalidInput.error("工程调色板为空，无法执行量化。"));
            }
            let mut nearest_cache: std::collections::HashMap<[u8; 3], [u8; 3]> =
                std::collections::HashMap::new();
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
                        let rgb = [px[0], px[1], px[2]];
                        let nearest = *nearest_cache.entry(rgb).or_insert_with(|| {
                            let c = nearest_color(rgb, &palette_rgb);
                            [c[0], c[1], c[2]]
                        });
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
                return Err(Kind::Limit.error(format!("图层数已达上限 {MAX_LAYERS}。")));
            }
            if *opacity > 100 {
                return Err(Kind::InvalidArgs.error("图层不透明度须在 0 到 100 之间。"));
            }
            if matches!(kind, LayerKind::Tilemap | LayerKind::Reference) {
                return Err(Kind::InvalidArgs.error("addLayer 仅支持 raster 或 group 图层。"));
            }
            let layer_id = match id {
                Some(explicit) => sanitize_id(explicit)?,
                None => unique_id("layer", serial, |cand| {
                    project.manifest.layers.iter().any(|l| l.id == cand)
                }),
            };
            if project.manifest.layers.iter().any(|l| l.id == layer_id) {
                return Err(Kind::Conflict.error(format!("图层 ID 已存在：{layer_id}")));
            }
            if let Some(pid) = parent_id {
                if !project
                    .manifest
                    .layers
                    .iter()
                    .any(|l| &l.id == pid && l.kind == LayerKind::Group)
                {
                    return Err(Kind::InvalidInput.error(format!("父分组不存在：{pid}")));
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
                    return Err(Kind::InvalidArgs.error("图层不透明度须在 0 到 100 之间。"));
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
                for effect in fx {
                    if !effect.valid_parameters() {
                        return Err(Kind::InvalidArgs.error("图层的实时特效参数无效。"));
                    }
                    let color = match effect {
                        LiveLayerFx::Outline { color, .. }
                        | LiveLayerFx::DropShadow { color, .. }
                        | LiveLayerFx::ColorOverlay { color, .. } => color,
                    };
                    parse_color(color).map_err(|msg| Kind::InvalidArgs.error(msg))?;
                }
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
                return Err(Kind::InvalidInput.error("工程至少需要保留 1 个光栅图层。"));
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
        AgentOp::MoveLayer { layer, index } => {
            let from = find_layer_index(project, layer)?;
            let count = project.manifest.layers.len();
            if *index >= count {
                return Err(Kind::InvalidArgs.error(format!(
                    "index 越界：{index}（共 {count} 个图层，范围 0..={}）。",
                    count.saturating_sub(1)
                )));
            }
            if project.manifest.layer_locked(&project.manifest.layers[from]) {
                return Err(Kind::Conflict.error(format!(
                    "图层 {:?} 或所在组已锁定，无法调整顺序。",
                    project.manifest.layers[from].name
                )));
            }
            let layer_id = project.manifest.layers[from].id.clone();
            let active_id = project
                .manifest
                .layers
                .get(project.manifest.active_layer)
                .map(|l| l.id.clone());
            if from != *index {
                let moved = project.manifest.layers.remove(from);
                project.manifest.layers.insert(*index, moved);
                if let Some(active_id) = active_id {
                    if let Some(position) = project.manifest.layers.iter().position(|l| l.id == active_id) {
                        project.manifest.active_layer = position;
                    }
                }
            }
            Ok(format!("moveLayer -> {layer_id} @ {index}"))
        }
        AgentOp::DuplicateLayer { layer, id, name, linked } => {
            let source_idx = find_layer_index(project, layer)?;
            let source = project.manifest.layers[source_idx].clone();
            if matches!(source.kind, LayerKind::Tilemap | LayerKind::Reference) {
                return Err(Kind::InvalidArgs.error("duplicateLayer 仅支持光栅图层或图层组。"));
            }
            if project.manifest.layer_locked(&source) {
                return Err(Kind::Conflict.error(format!("图层 {:?} 或所在组已锁定，无法复制。", source.name)));
            }
            // The source layer followed by every descendant in flat order.
            let mut originals = vec![source.clone()];
            let mut cursor = 0;
            while cursor < originals.len() {
                let parent = originals[cursor].id.clone();
                for candidate in &project.manifest.layers {
                    if candidate.parent_id.as_deref() == Some(parent.as_str()) {
                        if matches!(candidate.kind, LayerKind::Tilemap | LayerKind::Reference) {
                            return Err(Kind::InvalidArgs.error("duplicateLayer 不支持包含瓦片或参考图层的组。"));
                        }
                        originals.push(candidate.clone());
                    }
                }
                cursor += 1;
            }
            if project.manifest.layers.len() + originals.len() > MAX_LAYERS {
                return Err(Kind::Limit.error(format!("图层数将超过上限 {MAX_LAYERS}。")));
            }
            let root_id = match id {
                Some(explicit) => sanitize_id(explicit)?,
                None => unique_id("layer", serial, |cand| {
                    project.manifest.layers.iter().any(|l| l.id == cand)
                }),
            };
            if project.manifest.layers.iter().any(|l| l.id == root_id) {
                return Err(Kind::Conflict.error(format!("图层 ID 已存在：{root_id}")));
            }
            let needed_cels = if *linked {
                0
            } else {
                originals
                    .iter()
                    .filter(|l| l.kind == LayerKind::Raster)
                    .map(|l| {
                        project
                            .manifest
                            .frames
                            .iter()
                            .filter(|f| f.cels.contains_key(&l.id))
                            .count()
                    })
                    .sum()
            };
            if needed_cels > 0 {
                reserve_cels(project, needed_cels)?;
            }
            let new_name = name.clone().unwrap_or_else(|| format!("{} copy", source.name));
            let mut created: Vec<Layer> = Vec::with_capacity(originals.len());
            let mut id_map: BTreeMap<String, String> = BTreeMap::new();
            let mut pending_cels: Vec<(String, Vec<u8>)> = Vec::with_capacity(needed_cels);
            let mut frame_updates: Vec<(usize, String, String)> = Vec::new();
            for (index, original) in originals.iter().enumerate() {
                let new_id = if index == 0 {
                    root_id.clone()
                } else {
                    unique_id("layer", serial, |cand| {
                        project.manifest.layers.iter().any(|l| l.id == cand)
                            || created.iter().any(|l: &Layer| l.id == cand)
                    })
                };
                let parent_id = match &original.parent_id {
                    Some(parent) if id_map.contains_key(parent) => id_map.get(parent).cloned(),
                    other => other.clone(),
                };
                id_map.insert(original.id.clone(), new_id.clone());
                let mut copy = original.clone();
                copy.id = new_id.clone();
                copy.parent_id = parent_id;
                if index == 0 {
                    copy.name = new_name.clone();
                }
                if original.kind == LayerKind::Raster {
                    for (frame_index, frame) in project.manifest.frames.iter().enumerate() {
                        let Some(cel_id) = frame.cels.get(&original.id) else { continue };
                        let target_cel = if *linked {
                            cel_id.clone()
                        } else {
                            let pixels = project
                                .cel_store
                                .get(cel_id)
                                .ok_or_else(|| Kind::CorruptProject.error("源 Cel 像素缺失。"))?
                                .clone();
                            let new_cel = unique_cel_id(project, "cel", serial);
                            pending_cels.push((new_cel.clone(), pixels));
                            new_cel
                        };
                        frame_updates.push((frame_index, new_id.clone(), target_cel));
                    }
                }
                created.push(copy);
            }
            for (cel_id, pixels) in pending_cels {
                *pixels_modified += pixels.len() / 4;
                project.cel_store.insert(cel_id, pixels);
            }
            for (frame_index, layer_id, cel_id) in frame_updates {
                project.manifest.frames[frame_index].cels.insert(layer_id, cel_id);
            }
            let count = created.len();
            project.manifest.layers.extend(created);
            Ok(format!("duplicateLayer -> {root_id} ({count} layers)"))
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
                .ok_or_else(|| Kind::InvalidArgs.error("帧索引越界。"))?;
            if let Some(d) = duration_ms {
                if !(MIN_FRAME_MS..=10000).contains(d) {
                    return Err(Kind::InvalidArgs.error("帧时长须在 10 到 10000 毫秒之间。"));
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
                    return Err(Kind::InvalidArgs.error(format!(
                        "标签 {:?} 的帧范围 {}..={} 越界（总帧数 {}）。",
                        spec.name,
                        spec.from,
                        spec.to,
                        project.manifest.frames.len()
                    )));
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
                    return Err(Kind::Conflict.error(format!("动画标签 ID 重复 / Duplicate animation tag ID: {id}")));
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
        AgentOp::DrawGrid { .. } | AgentOp::SetPixels { .. } | AgentOp::DrawLine { .. }
        | AgentOp::DrawRect { .. } | AgentOp::DrawEllipse { .. } | AgentOp::FloodFill { .. }
        | AgentOp::ClearRect { .. } => apply_stroke(project, op, serial, pixels_modified, trace),
        AgentOp::ShiftCel {
            frame,
            layer,
            dx,
            dy,
            wrap,
        } => {
            let (w, h) = (project.manifest.width as i32, project.manifest.height as i32);
            let (wu, hu) = (w as usize, h as usize);
            *pixels_modified += edit_single_cel(
                project,
                *frame,
                layer.as_deref(),
                RasterEdit::Shape,
                serial,
                |_, _, src, _| {
                    let mut dst = vec![0u8; src.len()];
                    if *wrap {
                        let ox = dx.rem_euclid(w) as usize;
                        let oy = dy.rem_euclid(h) as usize;
                        let row_bytes = wu * 4;
                        let split = (wu - ox) * 4;
                        for y in 0..hu {
                            let ny = (y + oy) % hu;
                            let s_row = &src[y * row_bytes..(y + 1) * row_bytes];
                            let d_row = &mut dst[ny * row_bytes..(ny + 1) * row_bytes];
                            d_row[ox * 4..].copy_from_slice(&s_row[..split]);
                            d_row[..ox * 4].copy_from_slice(&s_row[split..]);
                        }
                    } else {
                        let x_start = 0.max(-*dx);
                        let x_end = w.min(w.saturating_sub(*dx));
                        let y_start = 0.max(-*dy);
                        let y_end = h.min(h.saturating_sub(*dy));
                        if x_start < x_end && y_start < y_end {
                            let copy_bytes = (x_end - x_start) as usize * 4;
                            for y in y_start..y_end {
                                let s = (y as usize * wu + x_start as usize) * 4;
                                let d = ((y + *dy) as usize * wu + (x_start + *dx) as usize) * 4;
                                dst[d..d + copy_bytes].copy_from_slice(&src[s..s + copy_bytes]);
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
                |_, _, buf, _| {
                    if !*horizontal && !*vertical {
                        return Ok(0);
                    }
                    let mut changed = 0usize;
                    let total = w * h;
                    for y in 0..h {
                        let ny = if *vertical { h - 1 - y } else { y };
                        for x in 0..w {
                            let nx = if *horizontal { w - 1 - x } else { x };
                            let i = y * w + x;
                            let j = ny * w + nx;
                            if i >= j || j >= total {
                                continue;
                            }
                            let a = i * 4;
                            let b = j * 4;
                            let pa = [buf[a], buf[a + 1], buf[a + 2], buf[a + 3]];
                            let pb = [buf[b], buf[b + 1], buf[b + 2], buf[b + 3]];
                            if pa != pb {
                                buf[a..a + 4].copy_from_slice(&pb);
                                buf[b..b + 4].copy_from_slice(&pa);
                                changed += 2;
                            }
                        }
                    }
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
                .ok_or_else(|| Kind::InvalidArgs.error("srcFrame 越界。"))?
                .cels
                .get(&src_lid)
                .cloned();
            if *dst_frame >= project.manifest.frames.len() {
                return Err(Kind::InvalidArgs.error("dstFrame 越界。"));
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
                        .ok_or_else(|| Kind::CorruptProject.error("源 Cel 像素缺失。"))?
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
        AgentOp::RotateCel {
            frame,
            layer,
            quarter_turns,
        } => {
            if !(1..=3).contains(quarter_turns) {
                return Err(Kind::InvalidArgs.error("quarterTurns 须为 1、2 或 3（顺时针 90°/180°/270°）。"));
            }
            let turns = *quarter_turns;
            let (w, h) = (
                project.manifest.width as usize,
                project.manifest.height as usize,
            );
            if turns % 2 == 1 && w != h {
                return Err(Kind::InvalidArgs.error(format!(
                    "rotateCel 90°/270° 需要正方形画布（当前 {w}×{h}）；非正方形请改用 flipRegion/copyRegion。"
                )));
            }
            *pixels_modified += edit_single_cel(
                project,
                *frame,
                layer.as_deref(),
                RasterEdit::Shape,
                serial,
                |_, _, src, _| {
                    if turns == 2 {
                        let total = w * h;
                        let mut changed = 0usize;
                        for i in 0..total / 2 {
                            let j = total - 1 - i;
                            let a = i * 4;
                            let b = j * 4;
                            let pa = [src[a], src[a + 1], src[a + 2], src[a + 3]];
                            let pb = [src[b], src[b + 1], src[b + 2], src[b + 3]];
                            if pa != pb {
                                src[a..a + 4].copy_from_slice(&pb);
                                src[b..b + 4].copy_from_slice(&pa);
                                changed += 2;
                            }
                        }
                        return Ok(changed);
                    }
                    let mut dst = vec![0u8; src.len()];
                    for y in 0..h {
                        for x in 0..w {
                            let (nx, ny) = if turns == 1 {
                                (h - 1 - y, x)
                            } else {
                                (y, w - 1 - x)
                            };
                            let s = (y * w + x) * 4;
                            let d = (ny * w + nx) * 4;
                            dst[d..d + 4].copy_from_slice(&src[s..s + 4]);
                        }
                    }
                    let changed = src
                        .chunks_exact(4)
                        .zip(dst.chunks_exact(4))
                        .filter(|(a, b)| a != b)
                        .count();
                    *src = dst;
                    Ok(changed)
                },
            )?;
            Ok(format!("rotateCel -> {}°", u32::from(turns) * 90))
        }
        AgentOp::ShiftRegion {
            frame,
            layer,
            x,
            y,
            w,
            h,
            dx,
            dy,
            wrap,
        } => {
            let (rx, ry, rw, rh) = region_bounds(project, *x, *y, *w, *h)?;
            let width = project.manifest.width as usize;
            *pixels_modified += edit_single_cel(
                project,
                *frame,
                layer.as_deref(),
                RasterEdit::Shape,
                serial,
                |_, _, buf, _| {
                    let row_bytes = rw * 4;
                    let mut orig = Vec::with_capacity(row_bytes * rh);
                    for py in ry..ry + rh {
                        let off = (py * width + rx) * 4;
                        orig.extend_from_slice(&buf[off..off + row_bytes]);
                        buf[off..off + row_bytes].fill(0);
                    }
                    let (rw_i, rh_i) = (rw as i32, rh as i32);
                    if *wrap {
                        let ox = dx.rem_euclid(rw_i) as usize;
                        let oy = dy.rem_euclid(rh_i) as usize;
                        let split = (rw - ox) * 4;
                        for py in 0..rh {
                            let ny = (py + oy) % rh;
                            let s_row = &orig[py * row_bytes..(py + 1) * row_bytes];
                            let dst_off = ((ry + ny) * width + rx) * 4;
                            let d_row = &mut buf[dst_off..dst_off + row_bytes];
                            d_row[ox * 4..].copy_from_slice(&s_row[..split]);
                            d_row[..ox * 4].copy_from_slice(&s_row[split..]);
                        }
                    } else {
                        let x_start = 0.max(-*dx);
                        let x_end = rw_i.min(rw_i.saturating_sub(*dx));
                        let y_start = 0.max(-*dy);
                        let y_end = rh_i.min(rh_i.saturating_sub(*dy));
                        if x_start < x_end && y_start < y_end {
                            let copy_bytes = (x_end - x_start) as usize * 4;
                            for py in y_start..y_end {
                                let s = (py as usize * rw + x_start as usize) * 4;
                                let d = ((ry + (py + *dy) as usize) * width
                                    + (rx + (x_start + *dx) as usize))
                                    * 4;
                                buf[d..d + copy_bytes].copy_from_slice(&orig[s..s + copy_bytes]);
                            }
                        }
                    }
                    let mut changed = 0usize;
                    for py in 0..rh {
                        let s_row = &orig[py * row_bytes..(py + 1) * row_bytes];
                        let d_off = ((ry + py) * width + rx) * 4;
                        let d_row = &buf[d_off..d_off + row_bytes];
                        changed += s_row
                            .chunks_exact(4)
                            .zip(d_row.chunks_exact(4))
                            .filter(|(a, b)| a != b)
                            .count();
                    }
                    Ok(changed)
                },
            )?;
            Ok(format!("shiftRegion -> ({dx},{dy}) in {rw}x{rh}"))
        }
        AgentOp::FlipRegion {
            frame,
            layer,
            x,
            y,
            w,
            h,
            horizontal,
            vertical,
        } => {
            if !*horizontal && !*vertical {
                return Err(Kind::InvalidArgs.error("flipRegion 需要 horizontal 或 vertical 至少一项为 true。"));
            }
            let (rx, ry, rw, rh) = region_bounds(project, *x, *y, *w, *h)?;
            let width = project.manifest.width as usize;
            *pixels_modified += edit_single_cel(
                project,
                *frame,
                layer.as_deref(),
                RasterEdit::Shape,
                serial,
                |_, _, buf, _| {
                    let mut changed = 0usize;
                    for py in 0..rh {
                        let ny = if *vertical { rh - 1 - py } else { py };
                        for px in 0..rw {
                            let nx = if *horizontal { rw - 1 - px } else { px };
                            let i = py * rw + px;
                            let j = ny * rw + nx;
                            if i >= j {
                                continue;
                            }
                            let a = ((ry + py) * width + (rx + px)) * 4;
                            let b = ((ry + ny) * width + (rx + nx)) * 4;
                            let pa = [buf[a], buf[a + 1], buf[a + 2], buf[a + 3]];
                            let pb = [buf[b], buf[b + 1], buf[b + 2], buf[b + 3]];
                            if pa != pb {
                                buf[a..a + 4].copy_from_slice(&pb);
                                buf[b..b + 4].copy_from_slice(&pa);
                                changed += 2;
                            }
                        }
                    }
                    Ok(changed)
                },
            )?;
            Ok(format!("flipRegion -> h={horizontal} v={vertical} in {rw}x{rh}"))
        }
        AgentOp::CopyRegion {
            src_frame,
            src_layer,
            dst_frame,
            dst_layer,
            x,
            y,
            w,
            h,
            dst_x,
            dst_y,
        } => {
            let (rx, ry, rw, rh) = region_bounds(project, *x, *y, *w, *h)?;
            let src_frame = src_frame.unwrap_or(project.manifest.active_frame);
            let dst_frame = dst_frame.unwrap_or(src_frame);
            let total_frames = project.manifest.frames.len();
            if src_frame >= total_frames || dst_frame >= total_frames {
                return Err(Kind::InvalidArgs.error("copyRegion 帧索引越界。"));
            }
            let src_lid = resolve_raster_layer_id(project, src_layer.as_deref())?;
            let dst_lid = resolve_raster_layer_id(
                project,
                dst_layer.as_deref().or(src_layer.as_deref()),
            )?;
            check_layer_writable(project, &dst_lid, RasterEdit::Color)?;
            let (width, height) = (
                project.manifest.width as usize,
                project.manifest.height as usize,
            );
            // Snapshot the source region first: source and destination may be the same cel.
            let source = match project.manifest.frames[src_frame].cels.get(&src_lid) {
                Some(cid) => {
                    let data = project.cel_store.get(cid).ok_or_else(|| Kind::CorruptProject.error("源 Cel 像素缺失。"))?;
                    let row_bytes = rw * 4;
                    let mut out = Vec::with_capacity(row_bytes * rh);
                    for py in ry..ry + rh {
                        let o = (py * width + rx) * 4;
                        out.extend_from_slice(&data[o..o + row_bytes]);
                    }
                    Some(out)
                }
                None => None,
            };
            let (tx, ty) = (dst_x.unwrap_or(*x), dst_y.unwrap_or(*y));
            let count = edit_single_cel(
                project,
                Some(dst_frame),
                Some(&dst_lid),
                RasterEdit::Color,
                serial,
                |_, alpha_lock, buf, _| {
                    let mut changed = 0usize;
                    for py in 0..rh {
                        for px in 0..rw {
                            let dx_pos = tx.saturating_add(px as i32);
                            let dy_pos = ty.saturating_add(py as i32);
                            if dx_pos < 0
                                || dy_pos < 0
                                || dx_pos >= width as i32
                                || dy_pos >= height as i32
                            {
                                continue;
                            }
                            let rgba = match &source {
                                Some(data) => {
                                    let o = (py * rw + px) * 4;
                                    [data[o], data[o + 1], data[o + 2], data[o + 3]]
                                }
                                None => [0, 0, 0, 0],
                            };
                            let off = (dy_pos as usize * width + dx_pos as usize) * 4;
                            if let Some(next) = paint_color(&buf[off..off + 4], rgba, alpha_lock) {
                                buf[off..off + 4].copy_from_slice(&next);
                                changed += 1;
                            }
                        }
                    }
                    Ok(changed)
                },
            )?;
            *pixels_modified += count;
            Ok(format!(
                "copyRegion -> {rw}x{rh} @({tx},{ty}) frame #{src_frame} -> #{dst_frame}"
            ))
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
                return Err(Kind::InvalidArgs.error("outline 的 connectivity 须为 4 或 8，thickness 须为 1 或 2。"));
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
                return Err(Kind::InvalidArgs.error("dropShadow 参数越界（offset -16..16, opacity 0..100）。"));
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
        AgentOp::Cleanup { max_island_size, frame, layer } => {
            if frame.is_some_and(|f| f >= project.manifest.frames.len()) {
                return Err(Kind::InvalidArgs.error("cleanup 帧索引越界。"));
            }
            let (w, h) = (project.manifest.width, project.manifest.height);
            let limit = *max_island_size;
            let (cels, changed) = filter_cels(
                project,
                *frame,
                layer.as_deref(),
                RasterEdit::Shape,
                serial,
                |raw, _| {
                    let image = RgbaImage::from_raw(w, h, std::mem::take(raw))
                        .ok_or_else(|| Kind::CorruptProject.error("Cel 缓冲尺寸无效。"))?;
                    let result = macro_runner::cleanup(&image, limit);
                    let changed = image
                        .as_raw()
                        .chunks_exact(4)
                        .zip(result.as_raw().chunks_exact(4))
                        .filter(|(a, b)| a != b)
                        .count();
                    *raw = result.into_raw();
                    Ok(changed)
                },
            )?;
            *pixels_modified += changed;
            if frame.is_none() && layer.is_none() {
                Ok(format!("cleanup -> maxIslandSize={limit}"))
            } else {
                Ok(format!("cleanup -> maxIslandSize={limit} ({cels} cels)"))
            }
        }
        AgentOp::AutoTrim { margin, layer } => {
            if layer.is_none() {
                macro_runner::execute(
                    project,
                    &MacroDef {
                        name: "agent-auto-trim".into(),
                        steps: vec![MacroStep::AutoTrim { margin: *margin }],
                    },
                    None,
                    None,
                )?;
            } else {
                macro_runner::auto_trim(project, *margin, layer.as_deref())?;
            }
            Ok(format!(
                "autoTrim -> {}x{}",
                project.manifest.width, project.manifest.height
            ))
        }
        AgentOp::GenerateNormals { bevel, frame } => {
            if frame.is_some_and(|f| f >= project.manifest.frames.len()) {
                return Err(Kind::InvalidArgs.error("generateNormals 帧索引越界。"));
            }
            if !(1..=16).contains(bevel) {
                return Err(Kind::InvalidArgs.error("generateNormals 的 bevel 须在 1 到 16 之间。"));
            }
            macro_runner::generate_normals(project, *bevel, *frame)?;
            Ok(format!("generateNormals -> bevel={bevel}"))
        }
        AgentOp::SetPivot {
            x,
            y,
            normalized,
            frame,
        } => {
            if !x.is_finite() || !y.is_finite() {
                return Err(Kind::InvalidArgs.error("pivot 坐标必须为有限数字。"));
            }
            let pivot = Pivot {
                x: *x,
                y: *y,
                normalized: *normalized,
            };
            if let Some(f) = frame {
                if *f >= project.manifest.frames.len() {
                    return Err(Kind::InvalidArgs.error("pivot 帧索引越界。"));
                }
                project.manifest.metadata.frame_pivots.insert(*f, pivot);
            } else {
                project.manifest.metadata.pivot = pivot;
            }
            Ok(format!("setPivot -> ({x},{y}) normalized={normalized}"))
        }
        AgentOp::SetSlice9 { slice9 } => {
            if let Some(s) = slice9 {
                if s.l.saturating_add(s.r) > project.manifest.width
                    || s.t.saturating_add(s.b) > project.manifest.height
                {
                    return Err(Kind::InvalidArgs.error("slice9 边距之和超过画布尺寸。"));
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
                return Err(Kind::InvalidArgs.error("判定框帧范围越界。"));
            }
            if rect.w <= 0.0 || rect.h <= 0.0 {
                return Err(Kind::InvalidArgs.error("判定框宽高必须大于 0。"));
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
            let frame_count = project.manifest.frames.len();
            for (frame_key, &kf) in keyframes {
                let frame_idx: usize = frame_key
                    .parse()
                    .map_err(|source| Kind::InvalidArgs.caused_by(
                        format!("Socket 关键帧索引须为非负整数：{frame_key:?}"), source,
                    ))?;
                if frame_idx >= frame_count {
                    return Err(Kind::InvalidArgs.error(format!(
                        "Socket 关键帧索引 {frame_idx} 越界（共 {frame_count} 帧）。"
                    )));
                }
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
        AgentOp::RemoveSocket { id, name } => {
            let position = locate_by_id_or_name(
                &project.manifest.metadata.sockets,
                id.as_deref(),
                name.as_deref(),
                |socket| socket.id.as_str(),
                |socket| socket.name.as_str(),
                "挂点",
            )?;
            let removed = project.manifest.metadata.sockets.remove(position);
            project
                .manifest
                .metadata
                .socket_attachments
                .retain(|attachment| attachment.socket_id != removed.id);
            Ok(format!("removeSocket -> {} ({})", removed.id, removed.name))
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
        AgentOp::RemoveExportProfile { id, name } => {
            let position = locate_by_id_or_name(
                &project.manifest.export_profiles,
                id.as_deref(),
                name.as_deref(),
                |profile| profile.id.as_str(),
                |profile| profile.name.as_str(),
                "导出预设",
            )?;
            let removed = project.manifest.export_profiles.remove(position);
            Ok(format!("removeExportProfile -> {} ({})", removed.id, removed.name))
        }
    }
}

fn locate_by_id_or_name<T>(
    items: &[T],
    id: Option<&str>,
    name: Option<&str>,
    id_of: impl Fn(&T) -> &str,
    name_of: impl Fn(&T) -> &str,
    label: &str,
) -> FileResult<usize> {
    if id.is_none() && name.is_none() {
        return Err(Kind::InvalidArgs.error(format!("{label}需要 id 或 name。")));
    }
    if let Some(wanted) = id {
        if let Some(index) = items.iter().position(|item| id_of(item) == wanted) {
            return Ok(index);
        }
        if name.is_none() {
            return Err(Kind::InvalidInput.error(format!("找不到指定{label}。")));
        }
    }
    if let Some(wanted) = name {
        let mut matches = items.iter().enumerate().filter(|(_, item)| name_of(item) == wanted);
        return match (matches.next(), matches.next()) {
            (Some((index, _)), None) => Ok(index),
            (Some(_), Some(_)) => Err(Kind::Conflict.error(format!("{label}名称 {wanted:?} 不唯一，请指定 id。"))),
            _ => Err(Kind::InvalidInput.error(format!("找不到指定{label}。"))),
        };
    }
    Err(Kind::InvalidInput.error(format!("找不到指定{label}。")))
}

fn sanitize_id(raw: &str) -> FileResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(Kind::InvalidArgs.error(format!("无效的标识符 {raw:?}（仅允许 1-128 位 ASCII 字母/数字/-/_）。")));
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

fn unique_cel_id<P>(project: &Project<P>, prefix: &str, serial: &mut usize) -> String {
    unique_id(prefix, serial, |cand| {
        project.cel_store.contains_key(cand) || project.tilemap_store.contains_key(cand)
            || project.tile_pixel_store.contains_key(cand)
    })
}

fn find_layer_index<P>(project: &Project<P>, query: &str) -> FileResult<usize> {
    if query.trim().is_empty() {
        return Err(Kind::InvalidArgs.error("请指定非空图层 ID 或名称。"));
    }
    if let Some(idx) = project.manifest.layers.iter().position(|l| l.id == query) {
        return Ok(idx);
    }
    let mut matches = project.manifest.layers.iter().enumerate().filter(|(_, l)| l.name == query);
    if let Some((idx, _)) = matches.next() {
        if matches.next().is_some() {
            return Err(Kind::Conflict.error(format!("图层名称 {query:?} 不唯一，请指定图层 ID。")));
        }
        return Ok(idx);
    }
    Err(Kind::InvalidInput.error(format!("找不到图层 {query:?}。")))
}

pub(crate) fn resolve_raster_layer_id<P>(project: &Project<P>, layer: Option<&str>) -> FileResult<String> {
    if let Some(q) = layer {
        let idx = find_layer_index(project, q)?;
        let l = &project.manifest.layers[idx];
        if l.kind != LayerKind::Raster {
            return Err(Kind::InvalidInput.error(format!("图层 {:?} 不是光栅图层。", l.name)));
        }
        return Ok(l.id.clone());
    }
    let active = project.manifest.layers.get(project.manifest.active_layer)
        .ok_or_else(|| Kind::CorruptProject.error("当前图层不存在，请指定光栅图层 ID。"))?;
    if active.kind != LayerKind::Raster {
        return Err(Kind::InvalidInput.error(format!("当前图层 {:?} 不是光栅图层，请指定光栅图层 ID。", active.name)));
    }
    Ok(active.id.clone())
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum RasterEdit {
    Color,
    Shape,
}

fn check_layer_writable<P>(project: &Project<P>, layer_id: &str, edit: RasterEdit) -> FileResult<bool> {
    let layer = &project.manifest.layers[find_layer_index(project, layer_id)?];
    if project.manifest.layer_locked(layer) {
        return Err(Kind::Conflict.error(format!("图层 {:?} 或所在组已锁定。", layer.name)));
    }
    if edit == RasterEdit::Shape && layer.alpha_lock {
        return Err(Kind::Conflict.error(format!("图层 {:?} 已锁定透明度，无法改变像素形状。", layer.name)));
    }
    Ok(layer.alpha_lock)
}

fn has_other_reference<P>(project: &Project<P>, id: &str) -> bool {
    let manifest = &project.manifest;
    manifest.frames.iter().flat_map(|f| &f.cels)
        .filter(|(layer, cel)| *cel == id && manifest.layers.iter()
            .any(|l| l.id == **layer && l.kind == LayerKind::Raster))
        .nth(1).is_some() || manifest.auxiliary_cel_ids().any(|cel| cel == id)
}

fn resolve_writable_raster_layer<P>(
    project: &Project<P>,
    layer: Option<&str>,
    edit: RasterEdit,
) -> FileResult<(String, bool)> {
    let idx = if let Some(q) = layer {
        find_layer_index(project, q)?
    } else {
        let active = project.manifest.active_layer;
        if active >= project.manifest.layers.len() {
            return Err(Kind::CorruptProject.error("当前图层不存在，请指定光栅图层 ID。"));
        }
        active
    };
    let node = &project.manifest.layers[idx];
    if node.kind != LayerKind::Raster {
        return Err(Kind::InvalidInput.error(if layer.is_some() {
            format!("图层 {:?} 不是光栅图层。", node.name)
        } else {
            format!("当前图层 {:?} 不是光栅图层，请指定光栅图层 ID。", node.name)
        }));
    }
    if project.manifest.layer_locked(node) {
        return Err(Kind::Conflict.error(format!("图层 {:?} 或所在组已锁定。", node.name)));
    }
    if edit == RasterEdit::Shape && node.alpha_lock {
        return Err(Kind::Conflict.error(format!("图层 {:?} 已锁定透明度，无法改变像素形状。", node.name)));
    }
    Ok((node.id.clone(), node.alpha_lock))
}

/// Private candidate buffers can be edited in place. Do not create a cel or
/// detach a linked one until there is a real write (including alpha-lock skips).
fn edit_single_cel<P: Clone + AsRef<[u8]> + From<Vec<u8>>>(
    project: &mut Project<P>,
    frame: Option<usize>,
    layer: Option<&str>,
    access: RasterEdit,
    serial: &mut usize,
    edit: impl FnOnce(&str, bool, &mut P, &[String]) -> FileResult<usize>,
) -> FileResult<usize> {
    let frame = frame.unwrap_or(project.manifest.active_frame);
    if frame >= project.manifest.frames.len() {
        return Err(Kind::InvalidArgs.error(format!("帧索引 {frame} 越界（总帧数 {}）。", project.manifest.frames.len())));
    }
    let (layer, alpha_lock) = resolve_writable_raster_layer(project, layer, access)?;
    let expected_len = project.manifest.cel_byte_len();
    let source = project.manifest.frames[frame].cels.get(&layer);
    let mut copy = if let Some(id) = source {
        let shared = has_other_reference(project, id);
        let pixels = project.cel_store.get_mut(id).ok_or_else(|| Kind::CorruptProject.error("找不到目标 Cel 像素。"))?;
        if pixels.as_ref().len() != expected_len {
            return Err(Kind::CorruptProject.error("Cel 像素缓冲尺寸与画布不符。"));
        }
        if !shared {
            return edit(id, alpha_lock, pixels, &project.manifest.palette);
        }
        pixels.clone()
    } else {
        if project.manifest.width > MAX_SIDE || project.manifest.height > MAX_SIDE {
            return Err(Kind::Limit.error("光栅图层的画布尺寸超出上限。"));
        }
        P::from(vec![0; expected_len])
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

trait PaintBuffer: Clone + AsRef<[u8]> + From<Vec<u8>> {
    fn writable(&mut self) -> &mut [u8];
}

impl PaintBuffer for Vec<u8> {
    fn writable(&mut self) -> &mut [u8] { self }
}

impl PaintBuffer for Arc<[u8]> {
    fn writable(&mut self) -> &mut [u8] { Arc::make_mut(self) }
}

fn apply_stroke<P: PaintBuffer>(
    project: &mut Project<P>,
    op: &AgentOp,
    serial: &mut usize,
    pixels_modified: &mut usize,
    trace: &mut StrokeTrace,
) -> FileResult<String> {
    match op {
        AgentOp::DrawGrid {
            frame,
            layer,
            x,
            y,
            rows,
            legend,
            clear_dot,
            mirror_x,
            mirror_y,
        } => {
            let (width, height) = (project.manifest.width as i32, project.manifest.height as i32);
            let mut ascii_lut: [Option<Option<[u8; 4]>>; 128] = [None; 128];
            let mut legend_rgba: BTreeMap<char, Option<[u8; 4]>> = BTreeMap::new();
            for (k, v) in legend {
                let mut chars = k.chars();
                let ch = chars.next().ok_or_else(|| Kind::InvalidArgs.error("drawGrid legend 键不能为空。"))?;
                if chars.next().is_some() {
                    return Err(Kind::InvalidArgs.error(format!("drawGrid legend 键须为单个字符：{k:?}")));
                }
                let mapped = match v {
                    Some(color_str) => Some(resolve_color(color_str, &project.manifest.palette)?),
                    None => None,
                };
                if (ch as u32) < 128 {
                    ascii_lut[ch as usize] = Some(mapped);
                } else {
                    legend_rgba.insert(ch, mapped);
                }
            }
            trace.set_mirror(*mirror_x, *mirror_y);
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
                            let rgba_opt = if (ch as u32) < 128 {
                                if let Some(entry) = ascii_lut[ch as usize] {
                                    entry
                                } else if ch == '.' || ch == ' ' {
                                    let mapped = clear_dot.then_some([0, 0, 0, 0]);
                                    ascii_lut[ch as usize] = Some(mapped);
                                    mapped
                                } else if let Some(idx) = default_grid_char_index(ch) {
                                    let hex = palette.get(idx).ok_or_else(|| {
                                        Kind::InvalidInput.error(format!(
                                            "drawGrid 字符 '{ch}' 对应调色板索引 {idx}，超出调色板长度 {}。",
                                            palette.len()
                                        ))
                                    })?;
                                    let rgba = parse_color(hex)?;
                                    ascii_lut[ch as usize] = Some(Some(rgba));
                                    Some(rgba)
                                } else {
                                    return Err(Kind::InvalidInput.error(format!(
                                        "drawGrid 遇到未定义字符 '{ch}'，请在 legend 中映射或使用 0-9/a-z/A-Z。"
                                    )));
                                }
                            } else if let Some(&entry) = legend_rgba.get(&ch) {
                                entry
                            } else {
                                return Err(Kind::InvalidInput.error(format!(
                                    "drawGrid 遇到未定义字符 '{ch}'，请在 legend 中映射或使用 0-9/a-z/A-Z。"
                                )));
                            };
                            if let Some(rgba) = rgba_opt {
                                count += trace.put_pixel(buf, width as u32, px as u32, py as u32, rgba);
                            }
                        }
                    }
                    Ok(count)
                },
            )?;
            trace.set_mirror(false, false);
            *pixels_modified += count;
            Ok(format!("drawGrid -> {count} pixels at ({x},{y})"))
        }
        AgentOp::SetPixels {
            frame,
            layer,
            pixels,
            mirror_x,
            mirror_y,
        } => {
            let (width, height) = (project.manifest.width as i32, project.manifest.height as i32);
            trace.set_mirror(*mirror_x, *mirror_y);
            let count = paint_cel(
                project,
                *frame,
                layer.as_deref(),
                serial,
                trace,
                |trace, buf, palette| {
                    let mut count = 0usize;
                    let mut cache: std::collections::HashMap<&str, [u8; 4]> =
                        std::collections::HashMap::new();
                    for pt in pixels {
                        if pt.x >= 0 && pt.x < width && pt.y >= 0 && pt.y < height {
                            let rgba = if let Some(&cached) = cache.get(pt.color.as_str()) {
                                cached
                            } else {
                                let parsed = resolve_color(&pt.color, palette)?;
                                cache.insert(pt.color.as_str(), parsed);
                                parsed
                            };
                            count += trace.put_pixel(buf, width as u32, pt.x as u32, pt.y as u32, rgba);
                        }
                    }
                    Ok(count)
                },
            )?;
            trace.set_mirror(false, false);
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
            mirror_x,
            mirror_y,
        } => {
            let (width, height) = (project.manifest.width as i32, project.manifest.height as i32);
            let rgba = resolve_color(color, &project.manifest.palette)?;
            trace.set_mirror(*mirror_x, *mirror_y);
            let count = paint_cel(
                project,
                *frame,
                layer.as_deref(),
                serial,
                trace,
                |trace, buf, _| {
                    if !(1..=32).contains(thickness) {
                        return Err(Kind::InvalidArgs.error("drawLine 的笔宽须在 1 到 32 之间。"));
                    }
                    Ok(draw_line(trace, buf, width, height, *x0, *y0, *x1, *y1, *thickness as i32, rgba))
                },
            )?;
            trace.set_mirror(false, false);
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
            mirror_x,
            mirror_y,
        } => {
            let (width, height) = (project.manifest.width as i32, project.manifest.height as i32);
            let rgba = resolve_color(color, &project.manifest.palette)?;
            trace.set_mirror(*mirror_x, *mirror_y);
            let count = paint_cel(
                project,
                *frame,
                layer.as_deref(),
                serial,
                trace,
                |trace, buf, _| draw_rect(trace, buf, width, height, *x, *y, *w, *h, *fill, rgba),
            )?;
            trace.set_mirror(false, false);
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
            mirror_x,
            mirror_y,
        } => {
            let (width, height) = (project.manifest.width as i32, project.manifest.height as i32);
            let rgba = resolve_color(color, &project.manifest.palette)?;
            trace.set_mirror(*mirror_x, *mirror_y);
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
            trace.set_mirror(false, false);
            *pixels_modified += count;
            Ok(format!("drawEllipse -> {count} pixels"))
        }
        AgentOp::FloodFill {
            frame,
            layer,
            x,
            y,
            color,
            mirror_x,
            mirror_y,
        } => {
            let (width, height) = (project.manifest.width as i32, project.manifest.height as i32);
            if *x < 0 || *x >= width || *y < 0 || *y >= height {
                return Err(Kind::InvalidArgs.error("floodFill 起点超出画布范围。"));
            }
            let rgba = resolve_color(color, &project.manifest.palette)?;
            trace.set_mirror(*mirror_x, *mirror_y);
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
            trace.set_mirror(false, false);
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
            mirror_x,
            mirror_y,
        } => {
            let (width, height) = (project.manifest.width as i32, project.manifest.height as i32);
            trace.set_mirror(*mirror_x, *mirror_y);
            let count = paint_cel(
                project,
                *frame,
                layer.as_deref(),
                serial,
                trace,
                |trace, buf, _| draw_rect(trace, buf, width, height, *x, *y, *w, *h, true, [0; 4]),
            )?;
            trace.set_mirror(false, false);
            *pixels_modified += count;
            Ok(format!("clearRect -> {count} pixels"))
        }
        _ => Err(Kind::InvalidArgs.error("INVALID_ARGS: Only raster strokes can use the shared stream base.")),
    }
}

fn paint_cel<P: PaintBuffer>(
    project: &mut Project<P>,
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
            draw(trace, buf.writable(), palette)
        },
    )
}

// Reclaim cells displaced by an earlier copy or removal before rejecting a
// batch. Limit temporary growth as well as validating the final manifest.
fn reserve_cels<P: AsRef<[u8]>>(project: &mut Project<P>, additional: usize) -> FileResult<()> {
    let area = project.manifest.cel_byte_len() / 4;
    if project.cel_store.len().saturating_add(additional).saturating_mul(area) > MAX_UNIQUE_CEL_PIXELS {
        prune_unused_cels(project);
        let used = project.cel_store.values().map(|buf| buf.as_ref().len() / 4).sum::<usize>();
        if used.saturating_add(additional.saturating_mul(area)) > MAX_UNIQUE_CEL_PIXELS {
            return Err(Kind::Limit.error("唯一 Cel 像素总数超出工程上限。"));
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
        return Err(Kind::InvalidArgs.error("帧索引越界。"));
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
        let raw = project.cel_store.get_mut(&id).ok_or_else(|| Kind::CorruptProject.error("找不到目标 Cel 像素。"))?;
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
        let before = raw.clone();
        let image = RgbaImage::from_raw(w, h, std::mem::take(raw))
            .ok_or_else(|| Kind::CorruptProject.error("Cel 缓冲尺寸无效。"))?;
        let result = apply_layer_live_fx_owned(image, fx);
        let after = result.into_raw();
        let changed = before
            .chunks_exact(4)
            .zip(after.chunks_exact(4))
            .filter(|(a, b)| a != b)
            .count();
        *raw = after;
        Ok(changed)
    })
}

/// Only a desktop write requests a trace. Record the actual rasterizer's write order,
/// including overwrites and erasures, without copying a full frame per brush step.
#[derive(Default)]
pub struct StrokeTrace {
    deadline: Option<Instant>,
    scope: Option<WriteScope>,
    brushes: Option<Box<brushes::BrushTrace>>,
    clipped_writes: usize,
    enabled: bool,
    alpha_lock: bool,
    tip_only: bool,
    mirror: Option<(bool, bool)>,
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
    pub(crate) fn with_scope(mut self, scope: Option<WriteScope>) -> Self {
        self.scope = scope;
        self
    }

    pub(super) fn allows(&self, x: u32, y: u32) -> bool {
        self.scope.as_ref().is_none_or(|scope| scope.contains(x, y))
    }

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
            | AgentOp::RotateCel { .. } | AgentOp::ShiftRegion { .. } | AgentOp::FlipRegion { .. }
            | AgentOp::CopyRegion { .. }
            | AgentOp::Outline { .. } | AgentOp::DropShadow { .. } | AgentOp::Cleanup { .. }
            | AgentOp::GenerateNormals { .. } | AgentOp::RemoveLayer { .. } | AgentOp::DuplicateLayer { .. }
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

    /// Mirror every subsequent write about the canvas center axes. Cleared by each stroke arm.
    fn set_mirror(&mut self, mirror_x: bool, mirror_y: bool) {
        self.mirror = (mirror_x || mirror_y).then_some((mirror_x, mirror_y));
    }

    fn check_deadline(&self) -> FileResult<()> {
        crate::project_io::operation::checkpoint()?;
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

    pub(super) fn put_pixel(&mut self, buf: &mut [u8], width: u32, x: u32, y: u32, rgba: [u8; 4]) -> usize {
        let mut count = self.write_pixel(buf, width, x, y, rgba);
        if let Some((mirror_x, mirror_y)) = self.mirror {
            let height = (buf.len() / (width as usize * 4)) as u32;
            // On an odd-sized axis the center pixel is its own reflection.
            // Visit each destination once, including when the scope clips it.
            let (mx, my) = (width - 1 - x, height - 1 - y);
            let (mirror_x, mirror_y) = (mirror_x && mx != x, mirror_y && my != y);
            if mirror_x {
                count += self.write_pixel(buf, width, mx, y, rgba);
            }
            if mirror_y {
                count += self.write_pixel(buf, width, x, my, rgba);
            }
            if mirror_x && mirror_y {
                count += self.write_pixel(buf, width, mx, my, rgba);
            }
        }
        count
    }

    fn write_pixel(&mut self, buf: &mut [u8], width: u32, x: u32, y: u32, rgba: [u8; 4]) -> usize {
        // A brush boundary is a hard contract even for mirrored, transparent
        // or unselected pixels. Reject the candidate, never clip it silently.
        if let Some(brushes) = &mut self.brushes
            && !brushes.contains(x, y) {
            brushes.escaped = true;
            return 0;
        }
        // Mirror destinations and erasers pass through here too. Never publish
        // a clipped position in a transient playback trace or the final pen tip.
        if !self.allows(x, y) {
            self.clipped_writes += 1;
            return 0;
        }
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
            return self.last_point.map(|(x,y)| {
                let mut packet = json!({"cel":self.last_cel,"x":x,"y":y});
                if let Some(brushes) = self.brushes {
                    packet["tips"] = brushes.tips();
                }
                packet.to_string()
            });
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

fn resize_canvas(
    project: &mut Project,
    new_w: u32,
    new_h: u32,
    anchor: ResizeAnchor,
    serial: &mut usize,
) -> FileResult<()> {
    if !(1..=MAX_SIDE).contains(&new_w) || !(1..=MAX_SIDE).contains(&new_h) {
        let kind = if new_w == 0 || new_h == 0 { Kind::InvalidArgs } else { Kind::Limit };
        return Err(kind.error(format!("画布尺寸须在 1 到 {MAX_SIDE} 像素之间。")));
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

fn prune_unused_cels<P>(project: &mut Project<P>) {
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
        json!({ "op": "moveLayer", "fields": { "layer": "id|name", "index": "0..layerCount-1 (final position, 0 is bottom)" } }),
        json!({ "op": "duplicateLayer", "fields": { "layer": "id|name", "id?": "string", "name?": "string", "linked?": "boolean" }, "notes": "Copies a raster layer or a group subtree and appends the copy above the current top. linked=true shares source cels instead of copying pixels." }),
        json!({ "op": "addFrame", "fields": { "index?": "0..frameCount", "durationMs?": "10..10000", "duplicateFrom?": "number", "linked?": "boolean" } }),
        json!({ "op": "updateFrame", "fields": { "frame": "number", "durationMs?": "10..10000", "events?": "FrameEvent[]" } }),
        json!({ "op": "removeFrame", "fields": { "frame": "number" } }),
        json!({ "op": "setTags", "fields": { "tags": "TagSpec[]", "replace?": "boolean" } }),
        json!({ "op": "drawGrid", "fields": { "frame?": "number", "layer?": "string", "x?": "number", "y?": "number", "rows": "string[]", "legend?": "Record<char, color|null>", "clearDot?": "boolean", "mirrorX?": "boolean", "mirrorY?": "boolean" }, "notes": "mirrorX/mirrorY also paint the canvas-centered mirror image of every written pixel." }),
        json!({ "op": "setPixels", "fields": { "frame?": "number", "layer?": "string", "pixels": "{x,y,color}[]", "mirrorX?": "boolean", "mirrorY?": "boolean" } }),
        json!({ "op": "drawLine", "fields": { "frame?": "number", "layer?": "string", "x0": "number", "y0": "number", "x1": "number", "y1": "number", "color": "color", "thickness?": "1..32", "mirrorX?": "boolean", "mirrorY?": "boolean" } }),
        json!({ "op": "drawRect", "fields": { "frame?": "number", "layer?": "string", "x": "number", "y": "number", "w": "number", "h": "number", "color": "color", "fill?": "boolean", "mirrorX?": "boolean", "mirrorY?": "boolean" } }),
        json!({ "op": "drawEllipse", "fields": { "frame?": "number", "layer?": "string", "cx": "number", "cy": "number", "rx": "number", "ry": "number", "color": "color", "fill?": "boolean", "mirrorX?": "boolean", "mirrorY?": "boolean" } }),
        json!({ "op": "floodFill", "fields": { "frame?": "number", "layer?": "string", "x": "number", "y": "number", "color": "color", "mirrorX?": "boolean", "mirrorY?": "boolean" } }),
        json!({ "op": "clearRect", "fields": { "frame?": "number", "layer?": "string", "x": "number", "y": "number", "w": "number", "h": "number", "mirrorX?": "boolean", "mirrorY?": "boolean" } }),
        json!({ "op": "shiftCel", "fields": { "frame?": "number", "layer?": "string", "dx": "number", "dy": "number", "wrap?": "boolean" } }),
        json!({ "op": "flipCel", "fields": { "frame?": "number", "layer?": "string", "horizontal?": "boolean", "vertical?": "boolean" } }),
        json!({ "op": "rotateCel", "fields": { "frame?": "number", "layer?": "string", "quarterTurns": "1|2|3" }, "notes": "Rotates the whole cel clockwise around the canvas center. 90/270 require a square canvas; use flipRegion/copyRegion otherwise." }),
        json!({ "op": "copyCel", "fields": { "srcFrame": "number", "srcLayer?": "string", "dstFrame": "number", "dstLayer?": "string", "linked?": "boolean" } }),
        json!({ "op": "shiftRegion", "fields": { "frame?": "number", "layer?": "string", "x": "number", "y": "number", "w": "number", "h": "number", "dx": "number", "dy": "number", "wrap?": "boolean" }, "notes": "Moves pixels inside the region only; pixels shifted out of the region clear, outside pixels stay untouched." }),
        json!({ "op": "flipRegion", "fields": { "frame?": "number", "layer?": "string", "x": "number", "y": "number", "w": "number", "h": "number", "horizontal?": "boolean", "vertical?": "boolean" } }),
        json!({ "op": "copyRegion", "fields": { "srcFrame?": "number", "srcLayer?": "string", "dstFrame?": "number", "dstLayer?": "string", "x": "number", "y": "number", "w": "number", "h": "number", "dstX?": "number", "dstY?": "number" }, "notes": "Copies one rectangular region into a destination cel without clearing the rest of the destination. Source defaults to the active frame; destination frame/layer default to the source." }),
        json!({ "op": "outline", "fields": { "frame?": "number", "layer?": "string", "mode?": "solid|selOut", "connectivity?": "4|8", "inner?": "boolean", "thickness?": "1|2", "color?": "color" } }),
        json!({ "op": "dropShadow", "fields": { "frame?": "number", "layer?": "string", "offsetX?": "-16..16", "offsetY?": "-16..16", "color?": "color", "opacity?": "0..100" } }),
        json!({ "op": "cleanup", "fields": { "maxIslandSize?": "number", "frame?": "number", "layer?": "string" }, "notes": "Without frame/layer applies to every writable raster cel; with scope only that frame and/or layer." }),
        json!({ "op": "autoTrim", "fields": { "margin?": "number", "layer?": "string" }, "notes": "layer scopes the trim bounds to one raster layer." }),
        json!({ "op": "generateNormals", "fields": { "bevel?": "1..16", "frame?": "number" }, "notes": "frame regenerates only that frame's normal map." }),
        json!({ "op": "setPivot", "fields": { "x": "number", "y": "number", "normalized?": "boolean", "frame?": "number" } }),
        json!({ "op": "setSlice9", "fields": { "slice9": "{l,r,t,b}|null" } }),
        json!({ "op": "upsertBox", "fields": { "id?": "string", "kind": "hitbox|hurtbox|collider|trigger", "name": "string", "fromFrame": "number", "toFrame": "number", "rect": "{x,y,w,h}", "props?": "object" } }),
        json!({ "op": "removeBox", "fields": { "id?": "string", "name?": "string" } }),
        json!({ "op": "upsertSocket", "fields": { "id?": "string", "name": "string", "keyframes": "Record<frameIdx, {x,y,angle}>" } }),
        json!({ "op": "removeSocket", "fields": { "id?": "string", "name?": "string" }, "notes": "Also removes socket attachments that reference the socket." }),
        json!({ "op": "upsertExportProfile", "fields": { "profile": "ExportProfile" } }),
        json!({ "op": "removeExportProfile", "fields": { "id?": "string", "name?": "string" } }),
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
        "mcp": {
            "protocolVersion": "2026-07-28",
            "legacyProtocolVersions": ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"],
            "stdio": "For 2026-07-28, probe with server/discover. Every request requires io.modelcontextprotocol/protocolVersion and io.modelcontextprotocol/clientCapabilities in params._meta. Include io.modelcontextprotocol/clientInfo when available. For legacy versions, use a separate --mcp process and wait for the initialize response before sending notifications/initialized.",
            "artGuide": "pixelpen_live_status returns the complete artGuide.guide overview (lang zh or en). Fetch optional sections via pixelpen_art_guide with topic, or topics and includeOverview=false for 1-3 sections. Offline, use {} for the overview. No local skill required.",
            "toolsList": "Every tool exposes title, annotations (title, readOnlyHint, destructiveHint, idempotentHint, openWorldHint=false) and outputSchema {type:'object'}.",
            "structuredContent": "Object results repeat content[0].text JSON in structuredContent; tool errors expose {ok:false, code, error}.",
            "progress": "For synchronous tools/call, params._meta.progressToken receives notifications/progress at start and end.",
            "tasks": "2026-07-28 only. Declare extensions.io.modelcontextprotocol/tasks on each request to allow background exports, batches, macros or stream finish with an operationId. For resultType=task poll tasks/get with taskId on this process. Use tasks/cancel to request cancellation. Check terminal status and result.isError.",
            "canvasForm": "For 2026-07-28 clients declaring elicitation.form, pixelpen_live_create accepts askUser=true. On input_required, retry the same arguments with a fresh request ID, requestState and inputResponses.canvas. Desktop review and revision checks still apply.",
            "connection": "Compare version and mcpVersion on live_status. On MCP_VERSION_MISMATCH check the configured executable, reconnect, refresh tools and verify again.",
            "cancellation": "notifications/cancelled with a matching requestId suppresses that request's response.",
            "resourceTemplates": ["pixelpen://guide/{topic}", "pixelpen://guide-en/{topic}"]
        },
        "live": {
            "target": "tabId from live-status or live-inspect. Use expectedRevision with tabId to reject stale edits.",
            "tabs": "Each tab in update_live_session_state/live_status accepts agentLocked. Non-read-only writes to a locked tab return READ_ONLY; inspect, preview, compare and dry-run remain available.",
            "writeScope": "When present on a tab or inspect reply, use only the seven drawing ops. Specify the allowed zero-based frame and layer ID from writeScope on each single-brush op or on each collaborative brush spec. Omit both fields from batched ops. Request inspect.region to read regionMask (1 = selected). Pixels outside the mask are clipped. Other targets and structural ops return WRITE_SCOPE without committing the step. Stop on valid=false. Scope is set only in the desktop Agent hub.",
            "discovery": "One PixelPen desktop instance writes live-session.json (Unix 0600, Windows ACL restricted to the current user). Use tabId to address any number of open tabs in that window; clients read this single discovery file and connect over the authenticated localhost bridge.",
            "audit": "LiveBridge keeps the most recent 200 Agent stream/apply/create/open/compare operations in memory. The desktop Tauri command agent_audit_log and /status recentAudit expose atMs, tabId, label, source, opCount, result, revision and errorCode.",
            "stream": {
                "tool": "pixelpen_live_stream",
                "begin": "Use tabId, expectedRevision, optional label and operations. Optional setup ops (addLayer, updateLayer, addFrame, updateFrame, setTags, setPalette) must come before strokes. Returns tabId, streamId and nextSeq.",
                "append": "Send tabId, streamId, seq=nextSeq and ops (single brush) or batches (collaboration) immediately. Inspect with tabId and streamId. Visible before finish.",
                "brushes": {
                    "max":MAX_BRUSHES,"defaultLimit":3,
                    "begin":"Check tab.brushPolicy.maxBrushes and suggestedBrushes. Use tabId, expectedRevision and 2..8 brushes within the limit, omitting ops. One coordinator sequences all batches into a shared draft.",
                    "spec":"{id: 1..32 ASCII letters, digits, _ or -, name?: 1..32 non-control characters, frame: 0-based index, layer: exact raster layer ID, bounds?: {x,y,w,h}}. Unique IDs. Whole layer if bounds omitted. Same frame and layer require disjoint rectangles.",
                    "append":"Use batches: [{brushId,ops}] in drawing order. Include optional name (1..32 characters) with the first strokes of a new task on the same brushId. It updates only on acceptance. Send 1..8 distinct active brushes per step, each with strokes omitting frame and layer. Total 1..256. All writes including mirrors must fit the brush bounds. Flood fill stays within bounds. writeScope still applies.",
                    "stopBrush":"Use tabId, streamId, brushId without seq or ops. Accepted strokes and nextSeq are retained. Respect stopped brushes in replies and live_status. Finish even if all brushes stopped."
                },
                "heartbeat": "Send tabId and streamId to reset the idle timer without changing the draft or nextSeq. Takes no ops or seq.",
                "finish": "Use tabId, streamId and seq=nextSeq. Multi-brush finish always requests whole-draft review, even after all brushes stop. The user chooses whether to apply changes and whether to save to an eligible original. Applied changes form one undo step.",
                "autosave": "Each nonempty step saves a local draft before acknowledgement. Only finish with autosave.kind=project writes the original. Otherwise check autosave.kind and autosave.error. With write confirmation enabled, idle expiry keeps only the independent draft.",
                "cancel": "Use tabId and streamId to stop. Multi-brush or confirmation-protected streams keep accepted work in an independent draft. Otherwise cancel discards the draft. Stop after CANCELLED.",
                "allowedOps": ["drawGrid","setPixels","drawLine","drawRect","drawEllipse","floodFill","clearRect"],
                "preparedOps": ["addLayer","updateLayer","addFrame","updateFrame","setTags","setPalette"],
                "maxOpsPerStep": 256, "idleSeconds": 180
            },
            "inspect": {"tabId?":"string","streamId?":"string","expectedRevision?":"integer","deep?":"boolean","asciiFrame?":"index","region?":"{x,y,w,h,frame?,layer?}, 1..4096 pixels, omit layer for composite"},
            "preview": {"tabId?":"string","streamId?":"string","expectedRevision?":"integer","ops?":"AgentOp[] simulated only","view?":"color (default) | grayscale | silhouette","options":"frame, contactSheet, scale, grid, overlays, checker, columns, region, onionSkin"},
            "compare": {"tabId?":"string","streamId?":"string","expectedRevision?":"integer","baselinePath?":"string (.pxp file)","options":"frame, view, scale, grid, overlays, checker, region","report":"report.visualDiff carries changedPixels, changedRatio, bbox, regions[], regionCount, colorChanges[], uniqueColorsBefore/After; baseline is the previous committed Agent revision, the pre-stream document with streamId, or baselinePath"},
            "create": {"tool":"pixelpen_live_create","args":"intent (firstDrawing | newProject), kind (sprite | animation | material3d), width, height, expectedTabIds? (all session.tabs[].id, default []), name?, frames (animation only), fps? (2D), tileSize? (material atlas), operationId?, approvalTimeoutMs?","returns":"tabId, revision, created","notes":"Creates an unsaved tab for a clear first drawing on an empty workspace or a specifically requested new project. Never create for connection checks or critique. Recheck status and inspect the returned tabId. First save requires a path chosen by the user."},
            "open": {"tool":"pixelpen_live_open","args":"path (.pxp), operationId?, approvalTimeoutMs?","returns":"tabId, revision, created","notes":"Only open a requested disk project. Approval shows the path. Existing tabs for the same path are reused without switching."},
            "apply": {"tabId?":"string","expectedRevision?":"integer","ops":"AgentOp[]","dryRun?":"boolean","label?":"string","durationMs?":"0..12000, 0 for instant, omit for desktop speed"},
            "errorCodes": crate::agent_errors::ERROR_CODES,
            "errorShape": "{ok:false, code, error} in tool error text and live bridge HTTP bodies; error keeps the original message."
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
            "requireFreshSync": "boolean",
            "maxUniqueColors": "number (optional), visible colors per composite frame excluding fully transparent pixels",
            "maxIsolatedPixels": "number (optional), eight-neighbor isolated visible pixels per composite frame",
            "pivotInBounds": "boolean",
            "socketFrameBounds": "boolean"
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
