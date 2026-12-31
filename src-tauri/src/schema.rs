use std::{
    borrow::Cow,
    collections::{BTreeMap, BTreeSet},
};

use serde::{de, Deserialize, Deserializer, Serialize};
use serde_json::{value::RawValue, Value};

pub const PROJECT_FORMAT: &str = "pixel-pen";
/// The editor and PXP1 IPC packets use the normalized, in-memory schema.
pub const PROJECT_VERSION: u32 = 1;
/// Archives carrying fields that would be silently discarded by 1.7.0.
pub const EXTENDED_ARCHIVE_VERSION: u32 = 2;
pub const PROJECT_EXTENSION: &str = "pxp";

pub const MAX_SIDE: u32 = 1024;
pub const MAX_TILEMAP_SIDE: u32 = 256;
pub const MAX_LAYERS: usize = 64;
pub const MAX_FRAMES: usize = 512;
pub const MIN_FRAME_MS: u32 = 10;
pub const MAX_UNIQUE_CEL_PIXELS: usize = 64 * 1024 * 1024;
pub const MAX_CUSTOM_BRUSHES: usize = 16;
pub const TILE_INDEX_MASK: u32 = 0x00ff_ffff;
pub const TILE_FLIP_H: u32 = 1 << 29;
pub const TILE_FLIP_V: u32 = 1 << 30;
pub const TILE_ROT_90: u32 = 1 << 31;

pub type LayerId = String;
pub type FrameId = String;
pub type CelId = String;
pub type CelStore<P = Vec<u8>> = BTreeMap<CelId, P>;
pub type TilemapStore<T = Vec<u32>> = BTreeMap<CelId, T>;
pub type TilePixelStore<P = Vec<u8>> = BTreeMap<CelId, P>;

#[derive(Debug, Clone, PartialEq)]
pub struct Project<P = Vec<u8>, T = Vec<u32>> {
    pub manifest: ProjectManifest,
    pub cel_store: CelStore<P>,
    pub tilemap_store: TilemapStore<T>,
    pub tile_pixel_store: TilePixelStore<P>,
}

impl<P> Project<P> {
    pub fn from_cels(manifest: ProjectManifest, cel_store: CelStore<P>) -> Self {
        Self {
            manifest,
            cel_store,
            tilemap_store: Default::default(),
            tile_pixel_store: Default::default(),
        }
    }
}

impl<P: AsRef<[u8]>, T: AsRef<[u32]>> Project<P, T> {
    /// Render a temporary layer selection without copying pixel or tilemap buffers.
    pub(crate) fn with_manifest(&self, manifest: ProjectManifest) -> Project<&[u8], &[u32]> {
        Project {
            manifest,
            cel_store: self.cel_store.iter().map(|(id, data)| (id.clone(), data.as_ref())).collect(),
            tilemap_store: self.tilemap_store.iter().map(|(id, data)| (id.clone(), data.as_ref())).collect(),
            tile_pixel_store: self.tile_pixel_store.iter().map(|(id, data)| (id.clone(), data.as_ref())).collect(),
        }
    }
}

impl Project<&[u8]> {
    pub fn into_owned(self) -> Project {
        Project {
            manifest: self.manifest,
            cel_store: self
                .cel_store
                .into_iter()
                .map(|(id, bytes)| (id, bytes.to_vec()))
                .collect(),
            tilemap_store: self.tilemap_store,
            tile_pixel_store: self
                .tile_pixel_store
                .into_iter()
                .map(|(id, bytes)| (id, bytes.to_vec()))
                .collect(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectManifest {
    pub format: String,
    pub version: u32,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub active_frame: usize,
    pub active_layer: usize,
    pub palette: Vec<String>,
    pub palette_variants: Vec<PaletteVariant>,
    pub layers: Vec<Layer>,
    pub frames: Vec<Frame>,
    pub tags: Vec<AnimationTag>,
    pub metadata: GameMetadata,
    pub tile_config: TileConfig,
    /// Runtime projection of the normal channel for exporters.
    #[serde(skip)]
    pub normal_map: NormalMapData,
    pub export_profiles: Vec<ExportProfile>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tilesets: Vec<Tileset>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub outfit_presets: Vec<OutfitPreset>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub custom_brushes: Vec<CustomBrush>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub material_maps: Option<MaterialMapsData>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub material3d: Option<Material3DSettings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_track: Option<AudioTrackRef>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Material3DSettings {
    pub layers: BTreeMap<String, LayerId>,
    pub normal_source: String,
    #[serde(deserialize_with = "deserialize_number")]
    pub strength: f64,
    pub tile_size: u32,
    pub atlas: bool,
}

impl ProjectManifest {
    /// Match the editor's spriteBaseView for sprite generation and saved
    /// profiles. Browsing a 3D channel must not change a later disk sync.
    /// Keep the original manifest (including its selection) for PXP saves.
    pub(crate) fn sprite_view(&self) -> Option<Self> {
        let sources = &self.material3d.as_ref()?.layers;
        let base = sources.get("base")?;
        let visibility = |layer: &Layer| {
            if sources.values().any(|id| id == &layer.id) { layer.id == *base } else { layer.visible }
        };
        if self.layers.iter().all(|layer| layer.visible == visibility(layer)) {
            return None;
        }
        let mut view = self.clone();
        for layer in &mut view.layers {
            layer.visible = visibility(layer);
        }
        Some(view)
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BlendMode {
    #[default]
    Normal,
    Multiply,
    Screen,
    Overlay,
    Add,
    Darken,
    Lighten,
    SoftLight,
    ColorDodge,
    ColorBurn,
    Color,
    Luminosity,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LayerKind {
    #[default]
    Raster,
    Group,
    Reference,
    Tilemap,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GroupMode {
    Normal,
    Slot,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum OutlineMode {
    Solid,
    SelOut,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum LiveLayerFx {
    Outline {
        id: String,
        enabled: bool,
        mode: OutlineMode,
        connectivity: u8,
        inner: bool,
        thickness: u8,
        color: String,
    },
    DropShadow {
        id: String,
        enabled: bool,
        offset_x: i8,
        offset_y: i8,
        color: String,
        opacity: u8,
    },
    ColorOverlay {
        id: String,
        enabled: bool,
        color: String,
        opacity: u8,
    },
}

impl LiveLayerFx {
    pub(crate) fn valid_parameters(&self) -> bool {
        match *self {
            Self::Outline {
                connectivity,
                thickness,
                ..
            } => matches!(connectivity, 4 | 8) && matches!(thickness, 1 | 2),
            Self::DropShadow {
                offset_x,
                offset_y,
                opacity,
                ..
            } => (-16..=16).contains(&offset_x) && (-16..=16).contains(&offset_y) && opacity <= 100,
            Self::ColorOverlay { opacity, .. } => opacity <= 100,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceImage {
    pub path: String,
    #[serde(deserialize_with = "deserialize_number")]
    pub x: f64,
    #[serde(deserialize_with = "deserialize_number")]
    pub y: f64,
    #[serde(deserialize_with = "deserialize_number")]
    pub scale: f64,
    pub opacity: u8,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Layer {
    pub id: LayerId,
    pub name: String,
    pub kind: LayerKind,
    pub parent_id: Option<LayerId>,
    pub visible: bool,
    pub opacity: u8,
    pub locked: bool,
    pub alpha_lock: bool,
    pub blend_mode: BlendMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collapsed: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ref_image: Option<ReferenceImage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clipping_mask: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub group_mode: Option<GroupMode>,
    /// Exact order overrides for a top-level slot, keyed by zero-based source frame.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub frame_order: BTreeMap<usize, AttachmentZOrder>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tileset_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height_bias: Option<i8>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub live_fx: Vec<LiveLayerFx>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameEvent {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Frame {
    pub id: FrameId,
    pub duration_ms: u32,
    pub cels: BTreeMap<LayerId, CelId>,
    pub events: Vec<FrameEvent>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub marker: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AnimationDirection {
    Forward,
    Reverse,
    Pingpong,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnimationTag {
    pub id: String,
    pub name: String,
    pub from: usize,
    pub to: usize,
    pub direction: AnimationDirection,
    #[serde(rename = "loop")]
    pub r#loop: bool,
    pub color: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaletteVariant {
    pub id: String,
    pub name: String,
    pub colors: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Rect {
    #[serde(deserialize_with = "deserialize_number")]
    pub x: f64,
    #[serde(deserialize_with = "deserialize_number")]
    pub y: f64,
    #[serde(deserialize_with = "deserialize_number")]
    pub w: f64,
    #[serde(deserialize_with = "deserialize_number")]
    pub h: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pivot {
    #[serde(deserialize_with = "deserialize_number")]
    pub x: f64,
    #[serde(deserialize_with = "deserialize_number")]
    pub y: f64,
    pub normalized: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Slice9 {
    pub l: u32,
    pub r: u32,
    pub t: u32,
    pub b: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BoxKind {
    Hitbox,
    Hurtbox,
    Collider,
    Trigger,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataBox {
    pub id: String,
    pub kind: BoxKind,
    pub name: String,
    pub from_frame: usize,
    pub to_frame: usize,
    pub rect: Rect,
    #[serde(deserialize_with = "deserialize_props")]
    pub props: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SocketKeyframe {
    #[serde(deserialize_with = "deserialize_number")]
    pub x: f64,
    #[serde(deserialize_with = "deserialize_number")]
    pub y: f64,
    #[serde(deserialize_with = "deserialize_number")]
    pub angle: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Socket {
    pub id: String,
    pub name: String,
    pub keyframes: BTreeMap<usize, SocketKeyframe>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AttachmentZOrder {
    Front,
    Back,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SocketAttachment {
    pub socket_id: String,
    pub source_path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame: Option<usize>,
    #[serde(
        default,
        deserialize_with = "deserialize_optional_number",
        skip_serializing_if = "Option::is_none"
    )]
    pub anchor_x: Option<f64>,
    #[serde(
        default,
        deserialize_with = "deserialize_optional_number",
        skip_serializing_if = "Option::is_none"
    )]
    pub anchor_y: Option<f64>,
    #[serde(deserialize_with = "deserialize_number")]
    pub offset_x: f64,
    #[serde(deserialize_with = "deserialize_number")]
    pub offset_y: f64,
    #[serde(deserialize_with = "deserialize_number")]
    pub angle_offset: f64,
    pub z_order: AttachmentZOrder,
    /// Host animation frames. Missing keys use z_order regardless of the attachment clock.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub frame_order: BTreeMap<usize, AttachmentZOrder>,
    pub visible: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GameMetadata {
    pub pivot: Pivot,
    pub slice9: Option<Slice9>,
    pub boxes: Vec<MetadataBox>,
    pub sockets: Vec<Socket>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub frame_pivots: BTreeMap<usize, Pivot>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub socket_attachments: Vec<SocketAttachment>,
    /// Total plays of an imported animation. Missing or zero means infinite.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub animation_plays: Option<u32>,
    /// Finite repetitions beyond the existing one-shot/loop flag, by tag ID.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub tag_plays: BTreeMap<String, u16>,
}

impl Default for GameMetadata {
    fn default() -> Self {
        Self {
            pivot: Pivot {
                x: 0.5,
                y: 1.0,
                normalized: true,
            },
            slice9: None,
            boxes: Vec::new(),
            sockets: Vec::new(),
            frame_pivots: BTreeMap::new(),
            socket_attachments: Vec::new(),
            animation_plays: None,
            tag_plays: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AutoTileMode {
    None,
    Blob16,
    Blob47,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum GridKind {
    Orthogonal,
    Isometric,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TileConfig {
    pub grid_w: u32,
    pub grid_h: u32,
    #[serde(default)]
    pub show_grid: bool,
    pub wrap_x: bool,
    pub wrap_y: bool,
    pub auto_tile_mode: AutoTileMode,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grid_kind: Option<GridKind>,
}

impl Default for TileConfig {
    fn default() -> Self {
        Self {
            grid_w: 16,
            grid_h: 16,
            show_grid: false,
            wrap_x: false,
            wrap_y: false,
            auto_tile_mode: AutoTileMode::None,
            grid_kind: None,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalMapData {
    pub enabled: bool,
    pub cels: BTreeMap<FrameId, CelId>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MaterialCels {
    pub normal: BTreeMap<FrameId, CelId>,
    pub emission: BTreeMap<FrameId, CelId>,
    pub specular: BTreeMap<FrameId, CelId>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MaterialMapsData {
    pub normal_enabled: bool,
    /// Source encoding of all 2D normal cels. Older projects default to +Y.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub normal_invert_y: bool,
    pub emission_enabled: bool,
    pub specular_enabled: bool,
    pub cels: MaterialCels,
}

impl MaterialMapsData {
    pub fn from_normal_map(normal: &NormalMapData) -> Self {
        let mut materials = Self::default();
        materials.set_normal_map(normal);
        materials
    }

    pub fn set_normal_map(&mut self, normal: &NormalMapData) {
        self.normal_enabled = normal.enabled;
        self.cels.normal.clone_from(&normal.cels);
    }

    pub fn to_normal_map(&self) -> NormalMapData {
        NormalMapData {
            enabled: self.normal_enabled,
            cels: self.cels.normal.clone(),
        }
    }
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TileCollision {
    #[default]
    None,
    Full,
    SlopeL,
    SlopeR,
    CustomRect,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TileEntry {
    pub index: u32,
    pub cel_id: CelId,
    #[serde(default)]
    pub collision: TileCollision,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub collision_rect: Option<Rect>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terrain_mask: Option<u8>,
    #[serde(default, deserialize_with = "deserialize_props")]
    pub props: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Tileset {
    pub id: String,
    pub name: String,
    pub tile_w: u32,
    pub tile_h: u32,
    pub auto_tile_mode: AutoTileMode,
    pub tiles: Vec<TileEntry>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutfitPreset {
    pub id: String,
    pub name: String,
    pub active_items: BTreeMap<LayerId, Option<LayerId>>,
    pub variant_id: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BrushTintMode {
    Original,
    FgTint,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomBrush {
    pub id: String,
    pub name: String,
    pub w: u32,
    pub h: u32,
    pub cel_id: CelId,
    pub tint_mode: BrushTintMode,
    pub spacing: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioTrackRef {
    pub path: String,
    #[serde(deserialize_with = "deserialize_number")]
    pub offset_ms: f64,
    #[serde(deserialize_with = "deserialize_number")]
    pub volume: f64,
    pub muted: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ExportTarget {
    GodotSpriteframes,
    GodotTileset,
    #[serde(rename = "unity-2d")]
    Unity2d,
    UnrealPaper2d,
    AsepriteJson,
    TiledTsx,
    PngSheet,
    PngSequence,
    Gif,
    TiledTmx,
    GodotTilemap,
    LdtkJson,
    Apng,
    Webp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PackingLayout {
    Grid,
    StripH,
    StripV,
    Packed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LayerSplit {
    Merged,
    ByTopLevelLayer,
    ByTag,
    BySlotItem,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PackingOptions {
    pub layout: PackingLayout,
    pub pot: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub square: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub columns: Option<u32>,
    pub trim: bool,
    pub padding: u32,
    pub extrude: u32,
    pub dedup: bool,
    pub layer_split: LayerSplit,
    pub scale: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineOptions {
    #[serde(
        default,
        deserialize_with = "deserialize_optional_number",
        skip_serializing_if = "Option::is_none"
    )]
    pub ppu: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub res_prefix: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_map_approximation: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub omit_map_effects: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_single_cycle: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub godot_canvas_specular: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unity_urp_lit: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportProfile {
    pub id: String,
    pub name: String,
    pub target: ExportTarget,
    pub output_dir: String,
    pub base_name: String,
    pub packing_options: PackingOptions,
    pub engine_options: EngineOptions,
    pub auto_sync_on_save: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "mode",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum SmartSheetOptions {
    Grid { cell_w: u32, cell_h: u32 },
    AutoDetect,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MacroDef {
    #[serde(default)]
    pub name: String,
    pub steps: Vec<MacroStep>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum MacroStep {
    Outline {
        mode: OutlineMode,
        connectivity: u8,
        inner: bool,
        thickness: u8,
        color: String,
    },
    Cleanup {
        max_island_size: u32,
    },
    AutoTrim {
        margin: u32,
    },
    GenerateNormals {
        bevel: u32,
    },
    SyncAllProfiles,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceAssetKind {
    Pxp,
    Aseprite,
    Png,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum WorkspaceSyncStatus {
    Synced,
    Stale,
    Unconfigured,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceProfile {
    pub id: String,
    pub name: String,
    pub target: ExportTarget,
    pub auto_sync_on_save: bool,
    pub fresh: bool,
    pub output_dir: String,
    pub file_count: usize,
    pub first_file: Option<String>,
    #[serde(default)]
    pub output_files: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub output_keys: Vec<WorkspaceOutputKey>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorkspaceOutputKey {
    pub key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub identity: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceAsset {
    pub path: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub profiles: Vec<WorkspaceProfile>,
    pub relative_path: String,
    pub name: String,
    pub kind: WorkspaceAssetKind,
    pub modified_at_ms: u64,
    pub sync_status: WorkspaceSyncStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub frame_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tag_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thumbnail_png: Option<Vec<u8>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum BatchSyncStatus {
    Synced,
    Skipped,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchSyncEntry {
    pub path: String,
    pub status: BatchSyncStatus,
    pub files: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub failed_profile_ids: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchSyncReport {
    pub entries: Vec<BatchSyncEntry>,
}

// Read JSON decimal tokens directly to retain the same f64 value on disk and over IPC.
fn parse_number<E: de::Error>(token: &str) -> Result<f64, E> {
    token
        .parse::<f64>()
        .ok()
        .filter(|number| number.is_finite())
        .ok_or_else(|| E::custom("invalid JSON number"))
}

fn deserialize_number<'de, D: Deserializer<'de>>(decoder: D) -> Result<f64, D::Error> {
    parse_number(Box::<RawValue>::deserialize(decoder)?.get())
}

fn deserialize_optional_number<'de, D: Deserializer<'de>>(
    decoder: D,
) -> Result<Option<f64>, D::Error> {
    Option::<Box<RawValue>>::deserialize(decoder)?
        .as_deref()
        .map(|raw| parse_number(raw.get()))
        .transpose()
}

fn deserialize_props<'de, D: Deserializer<'de>>(
    decoder: D,
) -> Result<BTreeMap<String, Value>, D::Error> {
    struct PropsVisitor;
    impl<'de> de::Visitor<'de> for PropsVisitor {
        type Value = BTreeMap<String, Value>;
        fn expecting(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            formatter.write_str("a map of property values")
        }
        fn visit_map<A: de::MapAccess<'de>>(self, mut access: A) -> Result<Self::Value, A::Error> {
            let mut props = BTreeMap::new();
            while let Some((key, raw)) = access.next_entry::<String, Box<RawValue>>()? {
                props.insert(key, read_property(&raw, 128)?);
            }
            Ok(props)
        }
    }
    decoder.deserialize_map(PropsVisitor)
}

struct PropertyParser<'a> {
    src: &'a str,
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> PropertyParser<'a> {
    fn new(src: &'a str) -> Self {
        Self {
            src,
            bytes: src.as_bytes(),
            pos: 0,
        }
    }

    fn skip_ws(&mut self) {
        while let Some(&b) = self.bytes.get(self.pos) {
            if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
                self.pos += 1;
            } else {
                break;
            }
        }
    }

    fn parse_string<E: de::Error>(&mut self) -> Result<String, E> {
        if self.bytes.get(self.pos) != Some(&b'"') {
            return Err(E::custom("expected JSON string"));
        }
        let start = self.pos;
        let mut cursor = start + 1;
        let mut has_escape = false;
        while let Some(&b) = self.bytes.get(cursor) {
            if b == b'\\' {
                has_escape = true;
                cursor += 2;
            } else if b == b'"' {
                self.pos = cursor + 1;
                if !has_escape {
                    return Ok(self.src[start + 1..cursor].to_owned());
                }
                return serde_json::from_str(&self.src[start..=cursor]).map_err(E::custom);
            } else {
                cursor += 1;
            }
        }
        Err(E::custom("unterminated JSON string"))
    }

    fn parse_value<E: de::Error>(&mut self, remaining_depth: usize) -> Result<Value, E> {
        if remaining_depth == 0 {
            return Err(E::custom("property nesting limit exceeded"));
        }
        self.skip_ws();
        match self.bytes.get(self.pos) {
            Some(b'[') => {
                self.pos += 1;
                self.skip_ws();
                let mut items = Vec::new();
                if self.bytes.get(self.pos) == Some(&b']') {
                    self.pos += 1;
                    return Ok(Value::Array(items));
                }
                loop {
                    items.push(self.parse_value(remaining_depth - 1)?);
                    self.skip_ws();
                    match self.bytes.get(self.pos) {
                        Some(b',') => self.pos += 1,
                        Some(b']') => {
                            self.pos += 1;
                            return Ok(Value::Array(items));
                        }
                        _ => return Err(E::custom("invalid JSON array")),
                    }
                }
            }
            Some(b'{') => {
                self.pos += 1;
                self.skip_ws();
                let mut map = serde_json::Map::new();
                if self.bytes.get(self.pos) == Some(&b'}') {
                    self.pos += 1;
                    return Ok(Value::Object(map));
                }
                loop {
                    self.skip_ws();
                    let key = self.parse_string()?;
                    self.skip_ws();
                    if self.bytes.get(self.pos) != Some(&b':') {
                        return Err(E::custom("expected ':' in JSON object"));
                    }
                    self.pos += 1;
                    let value = self.parse_value(remaining_depth - 1)?;
                    map.insert(key, value);
                    self.skip_ws();
                    match self.bytes.get(self.pos) {
                        Some(b',') => self.pos += 1,
                        Some(b'}') => {
                            self.pos += 1;
                            return Ok(Value::Object(map));
                        }
                        _ => return Err(E::custom("invalid JSON object")),
                    }
                }
            }
            Some(b'"') => self.parse_string().map(Value::String),
            Some(b'-' | b'0'..=b'9') => {
                let start = self.pos;
                while let Some(&b) = self.bytes.get(self.pos) {
                    if matches!(b, b'0'..=b'9' | b'-' | b'+' | b'.' | b'e' | b'E') {
                        self.pos += 1;
                    } else {
                        break;
                    }
                }
                let token = &self.src[start..self.pos];
                if let Ok(integer) = token.parse::<i64>() {
                    Ok(Value::from(integer))
                } else if let Ok(integer) = token.parse::<u64>() {
                    Ok(Value::from(integer))
                } else {
                    Ok(Value::from(parse_number::<E>(token)?))
                }
            }
            Some(b't') if self.src[self.pos..].starts_with("true") => {
                self.pos += 4;
                Ok(Value::Bool(true))
            }
            Some(b'f') if self.src[self.pos..].starts_with("false") => {
                self.pos += 5;
                Ok(Value::Bool(false))
            }
            Some(b'n') if self.src[self.pos..].starts_with("null") => {
                self.pos += 4;
                Ok(Value::Null)
            }
            _ => Err(E::custom("invalid JSON property value")),
        }
    }
}

fn read_property<E: de::Error>(raw: &RawValue, remaining_depth: usize) -> Result<Value, E> {
    let mut parser = PropertyParser::new(raw.get());
    let value = parser.parse_value(remaining_depth)?;
    parser.skip_ws();
    if parser.pos != parser.bytes.len() {
        return Err(E::custom("trailing tokens in JSON property"));
    }
    Ok(value)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum CelLocation {
    Raster,
    Normal,
    Emission,
    Specular,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct BufferSize(pub u32, pub u32);

impl BufferSize {
    pub fn area(self) -> usize {
        self.0 as usize * self.1 as usize
    }

    pub fn bytes(self) -> usize {
        self.area() * 4
    }

    fn is_raster_size(self) -> bool {
        (1..=MAX_SIDE).contains(&self.0) && (1..=MAX_SIDE).contains(&self.1)
    }
}

pub(crate) struct TilemapLayout<'a> {
    pub size: BufferSize,
    tilesets: BTreeSet<&'a str>,
}

#[derive(Default)]
struct TileIndexSet {
    words: Vec<u64>,
}

impl TileIndexSet {
    fn insert(&mut self, index: u32) -> bool {
        let word = (index as usize) >> 6;
        let mask = 1u64 << (index & 63);
        if word >= self.words.len() {
            self.words.resize(word + 1, 0);
        }
        let existed = (self.words[word] & mask) != 0;
        self.words[word] |= mask;
        !existed
    }

    #[inline]
    fn contains(&self, index: u32) -> bool {
        let word = (index as usize) >> 6;
        self.words
            .get(word)
            .is_some_and(|&bits| (bits & (1u64 << (index & 63))) != 0)
    }
}

#[derive(Default)]
pub(crate) struct BufferLayout<'a> {
    pub cels: BTreeMap<&'a str, (BufferSize, CelLocation)>,
    pub tilemaps: BTreeMap<&'a str, TilemapLayout<'a>>,
    pub tile_pixels: BTreeMap<&'a str, BufferSize>,
    tile_indices: BTreeMap<&'a str, TileIndexSet>,
}

impl<'a> BufferLayout<'a> {
    fn add_cel(
        &mut self,
        id: &'a str,
        size: BufferSize,
        location: CelLocation,
    ) -> Result<(), &'static str> {
        if !valid_storage_id(id) {
            return Err("Cel ID 无效。");
        }
        // Affinity order is raster/brush, normal, emission, specular. Linked IDs share one file.
        let (previous, _) = self.cels.entry(id).or_insert((size, location));
        if *previous != size {
            return Err("共享 Cel 的像素尺寸不一致。");
        }
        Ok(())
    }

    pub fn byte_len(&self) -> usize {
        self.cels
            .values()
            .map(|(size, _)| size.bytes())
            .sum::<usize>()
            + self
                .tilemaps
                .values()
                .map(|tilemap| tilemap.size.bytes())
                .sum::<usize>()
            + self
                .tile_pixels
                .values()
                .map(|size| size.bytes())
                .sum::<usize>()
    }

    pub fn validate_tilemap(&self, id: &str, cells: &[u32]) -> Result<(), &'static str> {
        let tilemap = &self.tilemaps[id];
        if cells.len() != tilemap.size.area() {
            return Err("瓦片地图缓冲尺寸与网格不符。");
        }
        let allowed_bits = TILE_INDEX_MASK | TILE_FLIP_H | TILE_FLIP_V | TILE_ROT_90;
        if tilemap.tilesets.len() == 1
            && let Some(&tileset) = tilemap.tilesets.iter().next()
            && let Some(set) = self.tile_indices.get(tileset)
        {
            if cells.iter().any(|&cell| {
                let index = cell & TILE_INDEX_MASK;
                cell & !allowed_bits != 0 || (index != 0 && !set.contains(index))
            }) {
                return Err("瓦片地图含无效的瓦片索引或标志位。");
            }
            return Ok(());
        }
        let indices: Vec<_> = tilemap
            .tilesets
            .iter()
            .map(|tileset| &self.tile_indices[tileset])
            .collect();
        if cells.iter().any(|&cell| {
            let index = cell & TILE_INDEX_MASK;
            cell & !allowed_bits != 0
                || (index != 0 && indices.iter().any(|set| !set.contains(index)))
        }) {
            return Err("瓦片地图含无效的瓦片索引或标志位。");
        }
        Ok(())
    }
}

pub(crate) fn valid_storage_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

pub(crate) fn validate_size(
    width: u32,
    height: u32,
    layers: usize,
    frames: usize,
) -> Result<(), &'static str> {
    if !(1..=MAX_SIDE).contains(&width) || !(1..=MAX_SIDE).contains(&height) {
        return Err("画布宽高须在 1 到 1024 像素之间。");
    }
    if !(1..=MAX_LAYERS).contains(&layers) || !(1..=MAX_FRAMES).contains(&frames) {
        return Err("每个工程须有 1 到 64 个图层和 1 到 512 帧。");
    }
    Ok(())
}

impl ProjectManifest {
    pub fn cel_byte_len(&self) -> usize {
        self.width as usize * self.height as usize * 4
    }

    /// A locked group protects every descendant, including nested groups.
    pub(crate) fn layer_locked(&self, layer: &Layer) -> bool {
        let mut node = layer;
        for _ in 0..self.layers.len() {
            if node.locked {
                return true;
            }
            let Some(id) = &node.parent_id else {
                return false;
            };
            let Some(parent) = self.layers.iter().find(|p| p.id == *id) else {
                return true;
            };
            node = parent;
        }
        true // Fail closed on an invalid parent cycle during a batch.
    }

    /// A material or brush may share its RGBA buffer with a raster cel.
    pub(crate) fn auxiliary_cel_ids(&self) -> impl Iterator<Item = &str> {
        let maps = self.material_maps.as_ref().map(|m| &m.cels);
        let normal = maps.map_or(&self.normal_map.cels, |m| &m.normal);
        normal
            .values()
            .chain(
                maps.into_iter()
                    .flat_map(|m| m.emission.values().chain(m.specular.values())),
            )
            .chain(self.custom_brushes.iter().map(|b| &b.cel_id))
            .map(String::as_str)
    }

    /// Pick the oldest archive format that can preserve the current project.
    /// In particular a negative-Y setting matters even before the first stroke.
    pub(crate) fn archive_version(&self) -> u32 {
        if self.v2_features().next().is_some() { EXTENDED_ARCHIVE_VERSION } else { PROJECT_VERSION }
    }

    /// Use the same predicates for the writer and the compatibility prompt.
    pub(crate) fn v2_features(&self) -> impl Iterator<Item = &'static str> {
        [
            self.material3d.is_some().then_some("material3d"),
            self.material_maps.as_ref().is_some_and(|maps| maps.normal_invert_y).then_some("normalInvertY"),
            self.layers.iter().any(|layer| !layer.frame_order.is_empty()).then_some("layerFrameOrder"),
            self.metadata.socket_attachments.iter().any(|item| !item.frame_order.is_empty()).then_some("socketFrameOrder"),
            self.export_profiles.iter().any(|p| p.engine_options.godot_canvas_specular == Some(true)).then_some("godotCanvasSpecular"),
            self.export_profiles.iter().any(|p| p.engine_options.unity_urp_lit == Some(true)).then_some("unityUrpLit"),
        ].into_iter().flatten()
    }

    pub fn effective_material_maps(&self) -> Cow<'_, MaterialMapsData> {
        match &self.material_maps {
            Some(maps) => Cow::Borrowed(maps),
            None => Cow::Owned(MaterialMapsData::from_normal_map(&self.normal_map)),
        }
    }

    pub fn set_material_maps(&mut self, maps: MaterialMapsData) {
        self.normal_map = maps.to_normal_map();
        self.material_maps = Some(maps);
    }

    pub(crate) fn with_material_maps(mut self) -> Self {
        let maps = self
            .material_maps
            .take()
            .unwrap_or_else(|| MaterialMapsData::from_normal_map(&self.normal_map));
        self.set_material_maps(maps);
        self
    }

    pub(crate) fn validated_buffers(&self) -> Result<BufferLayout<'_>, &'static str> {
        if self.format != PROJECT_FORMAT || self.version != PROJECT_VERSION {
            return Err("无法识别此工程版本。");
        }
        let has_tilemap = self
            .layers
            .iter()
            .any(|layer| layer.kind == LayerKind::Tilemap);
        let material_cels = self.material_maps.as_ref().map(|maps| &maps.cels);
        let normal_cels = material_cels.map_or(&self.normal_map.cels, |cels| &cels.normal);
        let needs_canvas_rgba = self
            .layers
            .iter()
            .any(|layer| layer.kind == LayerKind::Raster)
            || self
                .material_maps
                .as_ref()
                .map_or(self.normal_map.enabled, |maps| {
                    maps.normal_enabled
                        || maps.emission_enabled
                        || maps.specular_enabled
                        || !maps.cels.emission.is_empty()
                        || !maps.cels.specular.is_empty()
                })
            || !normal_cels.is_empty();
        if !has_tilemap || needs_canvas_rgba {
            validate_size(
                self.width,
                self.height,
                self.layers.len(),
                self.frames.len(),
            )?;
        } else if self.width == 0 || self.height == 0 {
            return Err("瓦片地图画布宽高须大于 0。");
        } else if !(1..=MAX_LAYERS).contains(&self.layers.len())
            || !(1..=MAX_FRAMES).contains(&self.frames.len())
        {
            return Err("每个工程须有 1 到 64 个图层和 1 到 512 帧。");
        }
        if self.fps == 0
            || self.active_frame >= self.frames.len()
            || self.active_layer >= self.layers.len()
        {
            return Err("帧率或当前图层、帧索引无效。");
        }

        let mut layout = BufferLayout::default();
        let tilesets = self.validate_tilesets(&mut layout)?;
        let mut layers = BTreeMap::new();
        let mut tile_layers = BTreeMap::new();
        for layer in &self.layers {
            if layer.id.is_empty()
                || layer.opacity > 100
                || layers.insert(layer.id.as_str(), layer).is_some()
            {
                return Err("图层 ID 或不透明度无效。");
            }
            if layer.height_bias.is_some_and(|h| !(-16..=16).contains(&h))
                || layer.live_fx.iter().any(|fx| !fx.valid_parameters())
            {
                return Err("图层的高度偏差或实时特效参数无效。");
            }
            if !layer.frame_order.is_empty()
                && (layer.kind != LayerKind::Group
                    || layer.group_mode != Some(GroupMode::Slot)
                    || layer.parent_id.is_some()
                    || layer.clipping_mask == Some(true)
                    || layer.frame_order.keys().any(|&frame| frame >= self.frames.len()))
            {
                return Err("装备槽位或遮挡帧无效。 / Invalid equipment slot or draw-order frame.");
            }
            if layer.kind == LayerKind::Tilemap {
                let tileset = layer
                    .tileset_id
                    .as_deref()
                    .and_then(|id| tilesets.get(id))
                    .ok_or("瓦片地图图层必须关联现有瓦片集。")?;
                let size = BufferSize(
                    self.width.div_ceil(tileset.tile_w),
                    self.height.div_ceil(tileset.tile_h),
                );
                if size.0 > MAX_TILEMAP_SIDE || size.1 > MAX_TILEMAP_SIDE {
                    return Err("瓦片地图网格宽高最多为 256 格。");
                }
                tile_layers.insert(layer.id.as_str(), (tileset.id.as_str(), size));
            }
            if let Some(image) = &layer.ref_image {
                if !image.x.is_finite()
                    || !image.y.is_finite()
                    || !image.scale.is_finite()
                    || image.scale <= 0.0
                    || image.opacity > 100
                {
                    return Err("参考图层的位置、缩放或不透明度无效。");
                }
            }
        }
        if let Some(material) = &self.material3d {
            let channels = ["base", "height", "normal", "roughness", "metallic", "ao", "emission"];
            if !matches!(material.normal_source.as_str(), "height" | "paint")
                || !(0.0..=64.0).contains(&material.strength)
                || material.tile_size > MAX_SIDE
                || (material.atlas && (material.tile_size == 0
                    || self.width % material.tile_size != 0 || self.height % material.tile_size != 0))
                || material.layers.len() != channels.len()
                || material.layers.values().collect::<BTreeSet<_>>().len() != channels.len()
                || channels.iter().any(|&key| {
                    material.layers.get(key).and_then(|id| layers.get(id.as_str()))
                        .is_none_or(|layer| layer.kind != LayerKind::Raster)
                })
            {
                return Err("3D 材质工程通道或图集尺寸无效。 / Invalid material layers or atlas dimensions.");
            }
        }
        for layer in &self.layers {
            let mut node = layer;
            let mut depth = 0;
            while let Some(parent_id) = &node.parent_id {
                depth += 1;
                let Some(parent) = layers.get(parent_id.as_str()) else {
                    return Err("图层组不存在。");
                };
                if parent.kind != LayerKind::Group || depth >= self.layers.len() {
                    return Err("图层组关系无效。");
                }
                node = parent;
            }
        }

        let mut frames = BTreeSet::new();
        let canvas = BufferSize(self.width, self.height);
        for frame in &self.frames {
            if frame.marker.as_ref().is_some_and(|note| note.encode_utf16().count() > 160) {
                return Err("帧标记备注最多为 160 个字符。");
            }
            if frame.id.is_empty()
                || !frames.insert(frame.id.as_str())
                || !(MIN_FRAME_MS..=10000).contains(&frame.duration_ms)
            {
                return Err("帧 ID 或时长无效。");
            }
            for (layer_id, cel_id) in &frame.cels {
                match layers.get(layer_id.as_str()).map(|layer| layer.kind) {
                    Some(LayerKind::Raster) => {
                        layout.add_cel(cel_id, canvas, CelLocation::Raster)?
                    }
                    Some(LayerKind::Tilemap) => {
                        if !valid_storage_id(cel_id) {
                            return Err("瓦片地图 Cel ID 无效。");
                        }
                        let (tileset, size) = tile_layers[layer_id.as_str()];
                        let reference =
                            layout
                                .tilemaps
                                .entry(cel_id)
                                .or_insert_with(|| TilemapLayout {
                                    size,
                                    tilesets: BTreeSet::new(),
                                });
                        if reference.size != size {
                            return Err("共享瓦片地图 Cel 的网格尺寸不一致。");
                        }
                        reference.tilesets.insert(tileset);
                    }
                    _ => return Err("Cel 必须关联现有的光栅图层或瓦片地图图层。"),
                }
            }
        }
        self.validate_brushes(&mut layout)?;
        let candidates = [
            (CelLocation::Normal, Some(normal_cels)),
            (
                CelLocation::Emission,
                material_cels.map(|cels| &cels.emission),
            ),
            (
                CelLocation::Specular,
                material_cels.map(|cels| &cels.specular),
            ),
        ];
        for (location, cels) in candidates {
            for (frame_id, cel_id) in cels.into_iter().flatten() {
                if !frames.contains(frame_id.as_str()) {
                    return Err(if location == CelLocation::Normal {
                        "法线 Cel 关联了不存在的帧。"
                    } else {
                        "材质 Cel 关联了不存在的帧。"
                    });
                }
                layout.add_cel(cel_id, canvas, location)?;
            }
        }
        let total_pixels = layout
            .cels
            .values()
            .map(|(size, _)| size.area() as u64)
            .sum::<u64>()
            + layout
                .tilemaps
                .values()
                .map(|layout| layout.size.area() as u64)
                .sum::<u64>()
            + layout
                .tile_pixels
                .values()
                .map(|size| size.area() as u64)
                .sum::<u64>();
        if total_pixels > MAX_UNIQUE_CEL_PIXELS as u64 {
            return Err("工程去重后的总像素数超出上限。");
        }

        self.validate_metadata()?;
        Ok(layout)
    }

    fn validate_tilesets<'a>(
        &'a self,
        layout: &mut BufferLayout<'a>,
    ) -> Result<BTreeMap<&'a str, &'a Tileset>, &'static str> {
        let mut tilesets = BTreeMap::new();
        for tileset in &self.tilesets {
            let size = BufferSize(tileset.tile_w, tileset.tile_h);
            if tileset.id.is_empty()
                || !size.is_raster_size()
                || tilesets.insert(tileset.id.as_str(), tileset).is_some()
            {
                return Err("瓦片集 ID 或瓦片尺寸无效。");
            }
            let mut indices = TileIndexSet::default();
            for tile in &tileset.tiles {
                if !(1..=65535).contains(&tile.index)
                    || !indices.insert(tile.index)
                    || !valid_storage_id(&tile.cel_id)
                {
                    return Err("瓦片索引或像素 Cel ID 无效。");
                }
                if tile
                    .collision_rect
                    .is_some_and(|r| ![r.x, r.y, r.w, r.h].into_iter().all(f64::is_finite))
                {
                    return Err("瓦片碰撞矩形无效。");
                }
                let previous = layout.tile_pixels.entry(&tile.cel_id).or_insert(size);
                if *previous != size {
                    return Err("共享瓦片像素的尺寸不一致。");
                }
            }
            layout.tile_indices.insert(tileset.id.as_str(), indices);
        }
        Ok(tilesets)
    }

    fn validate_brushes<'a>(&'a self, layout: &mut BufferLayout<'a>) -> Result<(), &'static str> {
        if self.custom_brushes.len() > MAX_CUSTOM_BRUSHES {
            return Err("工程最多包含 16 个自定义笔刷。");
        }
        let mut ids = BTreeSet::new();
        for brush in &self.custom_brushes {
            let size = BufferSize(brush.w, brush.h);
            if brush.id.is_empty()
                || !ids.insert(brush.id.as_str())
                || !size.is_raster_size()
                || !(1..=64).contains(&brush.spacing)
            {
                return Err("自定义笔刷的 ID、尺寸或间距无效。");
            }
            layout.add_cel(&brush.cel_id, size, CelLocation::Raster)?;
        }
        Ok(())
    }

    fn validate_metadata(&self) -> Result<(), &'static str> {
        let metadata = &self.metadata;
        let mut ids = BTreeSet::new();
        if self.tags.iter().any(|tag| tag.id.trim().is_empty() || !ids.insert(&tag.id)) {
            return Err("动画标签 ID 不能为空或重复。 / Animation tag IDs must be nonempty and unique.");
        }
        let frame_count = self.frames.len();
        if metadata.socket_attachments.iter().any(|attachment| {
            attachment.frame_order.keys().any(|&frame| frame >= frame_count)
        }) {
            return Err("挂点附件的遮挡帧无效。 / Invalid attachment draw-order frame.");
        }
        let valid_span = |from, to| from <= to && to < frame_count;
        if self.tags.iter().any(|tag| !valid_span(tag.from, tag.to))
            || metadata
                .boxes
                .iter()
                .any(|b| !valid_span(b.from_frame, b.to_frame))
            || metadata
                .sockets
                .iter()
                .any(|socket| socket.keyframes.keys().any(|&frame| frame >= frame_count))
            || metadata
                .frame_pivots
                .keys()
                .any(|&frame| frame >= frame_count)
        {
            return Err("动画标签、判定框或挂点的帧索引无效。");
        }
        if ![metadata.pivot.x, metadata.pivot.y]
            .into_iter()
            .all(f64::is_finite)
            || metadata.boxes.iter().any(|b| {
                ![b.rect.x, b.rect.y, b.rect.w, b.rect.h]
                    .into_iter()
                    .all(f64::is_finite)
            })
            || metadata
                .sockets
                .iter()
                .flat_map(|socket| socket.keyframes.values())
                .any(|key| ![key.x, key.y, key.angle].into_iter().all(f64::is_finite))
            || metadata
                .frame_pivots
                .values()
                .any(|p| !p.x.is_finite() || !p.y.is_finite())
            || metadata.socket_attachments.iter().any(|attachment| {
                attachment.source_path.is_empty()
                    || !metadata
                        .sockets
                        .iter()
                        .any(|socket| socket.id == attachment.socket_id)
                    || ![
                        attachment.offset_x,
                        attachment.offset_y,
                        attachment.angle_offset,
                    ]
                    .into_iter()
                    .all(f64::is_finite)
                    || attachment.anchor_x.is_some_and(|value| !value.is_finite())
                    || attachment.anchor_y.is_some_and(|value| !value.is_finite())
            })
            || self.audio_track.as_ref().is_some_and(|track| {
                track.path.is_empty()
                    || !track.offset_ms.is_finite()
                    || !(0.0..=1.0).contains(&track.volume)
            })
            || self.export_profiles.iter().any(|profile| {
                profile
                    .engine_options
                    .ppu
                    .is_some_and(|ppu| !ppu.is_finite())
            })
        {
            return Err("游戏元数据或导出参数含无效的数值。");
        }
        Ok(())
    }
}
