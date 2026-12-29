use crate::project_io::{FileResult, Kind};
use std::collections::HashMap;
use std::fmt::Write;
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Path, PathBuf};

use uuid::Uuid;

use super::SheetExport;

const SHADER: &str = include_str!(
    "../../../../plugins/unity/com.pixelpen.importer/Shaders/PixelPenPaletteSwap.shader"
);
const LICENSE: &str = include_str!("../../../../plugins/unity/com.pixelpen.importer/LICENSE.md");

/// A valid and stable MonoScript filename even for a stem containing spaces,
/// punctuation or non-Latin characters. The GUID namespaces same-named files
/// in different folders so they can coexist in a single Unity assembly.
fn class_name(stem: &str) -> String {
    let hash = stem.bytes().fold(0xcbf29ce484222325u64, |hash, b| {
        (hash ^ u64::from(b)).wrapping_mul(0x100000001b3)
    });
    format!("PixelPenSprite_{hash:016x}")
}

pub(crate) fn companion_names(stem: &str) -> [String; 4] {
    [
        format!("{}.cs", class_name(stem)),
        format!("{stem}_pbr.shader"),
        format!("{stem}_pbr.mat"),
        format!("{stem}_pbr.prefab"),
    ]
}

fn assets(stem: &str, lut: bool, emission: bool, lit_normal: bool) -> Vec<String> {
    let mut names = vec![format!("{stem}.png"), format!("{stem}.pixelpen.json")];
    names.extend(companion_names(stem));
    if emission {
        names.push(format!("{stem}_e.png"));
    }
    if lit_normal {
        names.push(format!("{stem}_n.png"));
    }
    if lut {
        names.push(format!("{stem}_lut.png"));
    }
    names
}

pub fn output_names(stem: &str, emission: bool, lit_normal: bool) -> Vec<String> {
    let files = assets(stem, false, emission, lit_normal);
    files.iter().map(|name| format!("{name}.meta"))
        .chain(files.iter().filter(|name| !name.ends_with(".png") && !name.ends_with(".json")).cloned())
        .collect()
}

fn sprite_script(class: &str, guid: &str) -> String {
    include_str!("Sprite.cs").replace("__CLASS__", class).replace("__ID__", guid)
}

fn sprite_shader(lit: bool, guid: &str) -> String {
    // Only the lit variant needs the URP package.
    let source = if lit { include_str!("SpriteLit.shader") } else { SHADER }
        .replacen("PixelPen/Palette Swap", &format!("PixelPen/Export/{guid}"), 1)
        .replace("[PerRendererData] _EmissionMap", "_EmissionMap");
    format!("/*\n{LICENSE}\n*/\n{source}")
}

fn guid_value(value: &str) -> bool {
    value.len() == 32 && value.bytes().all(|b| b.is_ascii_hexdigit()) && value != "00000000000000000000000000000000"
}

fn reference_id(line: &str) -> Option<&str> {
    let id = line.split_once(", guid: ")?.1.split_once(", type: ")?.0;
    guid_value(id).then_some(id)
}

fn paired_source(path: &Path, matches: impl FnOnce(&str) -> bool) -> bool {
    use std::io::Read;
    let mut text = String::new();
    fs::symlink_metadata(path).is_ok_and(|info| info.is_file())
        && fs::File::open(path).and_then(|file| file.take(65537).read_to_string(&mut text)).is_ok()
        && text.len() <= 65536 && matches(&text)
}

// Legacy descriptors have no fingerprints. Require both the exact material
// template and the generated shader it actually references. The public Palette
// Swap shader uses many of the same properties in hand-authored materials.
fn legacy_material(directory: &Path, stem: &str, text: &str) -> Option<bool> {
    let shader = reference_id(text.lines().find(|line| line.starts_with("  m_Shader: "))?)?;
    let mut slots = text.lines().filter_map(|line| line.strip_prefix("        m_Texture: "));
    let normal = if text.lines().any(|line| line == "    - _NormalMap:") {
        Some(reference_id(slots.next()?)?)
    } else {
        None
    };
    let emission = reference_id(slots.next()?);
    let atlas = reference_id(slots.next()?)?;
    let lut = reference_id(slots.next()?);
    let expected = material_text(stem, shader, atlas, normal, emission, lut);
    Some(text.lines().eq(expected.lines()) && paired_source(&directory.join(format!("{stem}_pbr.shader")), |source| {
        [false, true].into_iter().any(|lit| source.lines().eq(sprite_shader(lit, shader).lines()))
    }))
}

fn legacy_prefab(directory: &Path, stem: &str, text: &str) -> Option<bool> {
    let class = class_name(stem);
    let script = reference_id(text.lines().find(|line| line.starts_with("  m_Script: "))?)?;
    let (x, y) = text.lines().filter_map(|line| line.strip_prefix("  m_LocalPosition: {x: "))
        .nth(1)?.strip_suffix(", z: 0}")?.split_once(", y: ")?;
    let mut lines = text.lines();
    let id = |prefix: &str| reference_id(text.lines().find(|line| line.starts_with(prefix))?);
    let header = prefab_header(
        stem, script, id("  - {fileID: 2100000, ")?, id("  atlas: ")?, id("  metadata: ")?,
        x.parse().ok()?, y.parse().ok()?,
    );
    if !header.lines().all(|line| lines.next() == Some(line)) { return None; }
    lines.next()?.strip_prefix("  initialTag: ")?;
    lines.next()?.strip_prefix("  ppu: ")?;
    lines.next()?.strip_prefix("  pivot: {x: ")?;
    if lines.next()? != "  frames:" { return None; }
    let mut lines = lines.peekable();
    loop {
        lines.next()?.strip_prefix("  - rect: {serializedVersion: 2, ")?;
        lines.next()?.strip_prefix("    center: {x: ")?;
        lines.next()?.strip_prefix("    durationMs: ")?.parse::<u32>().ok()?;
        if lines.next_if_eq(&"  clips:").is_some() { break; }
    }
    loop {
        lines.next()?.strip_prefix("  - tag: ")?;
        if !matches!(lines.next()?, "    loop: 0" | "    loop: 1") { return None; }
        let order = lines.next()?.strip_prefix("    order: ")?;
        if order.is_empty() || order.len() % 8 != 0 || !order.bytes().all(|b| b.is_ascii_hexdigit()) { return None; }
        if lines.peek().is_none() { break; }
    }
    Some(paired_source(&directory.join(format!("{class}.cs")), |source| {
        source.lines().eq(sprite_script(&class, script).lines())
    }))
}

pub(crate) fn generated_asset(directory: &Path, stem: &str, name: &str, text: &str) -> bool {
    if name.ends_with(".prefab") {
        legacy_prefab(directory, stem, text) == Some(true)
    } else if name.ends_with(".mat") {
        legacy_material(directory, stem, text) == Some(true)
    } else if name.ends_with(".shader") {
        // A user may have customized the code without renaming it. Compare
        // both templates, allowing a changed .meta GUID or pipeline.
        text.lines().find_map(|line| line.strip_prefix("Shader \"PixelPen/Export/"))
            .and_then(|tail| tail.strip_suffix('"'))
            .is_some_and(|id| guid_value(id)
                && [false, true].into_iter().any(|lit| text.lines().eq(sprite_shader(lit, id).lines())))
    } else {
        text.lines().find_map(|line| line.strip_prefix("namespace PixelPen.Generated.G"))
            .is_some_and(|id| guid_value(id)
                && text.lines().eq(sprite_script(&class_name(stem), id).lines()))
    }
}

// Unity owns .meta files after the initial import. Retain their exact contents,
// including user overrides, secondary textures and sprite sub-asset IDs.
pub(crate) fn existing_guid(path: &Path) -> FileResult<Option<String>> {
    checked_guid(path, None)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum TextureRole {
    Atlas { indexed: bool },
    Color,
    Normal,
    Mask,
}

pub(crate) type Dependencies = HashMap<PathBuf, (Option<String>, Option<TextureRole>)>;

impl TextureRole {
    fn for_file(base: &str, file: &str, indexed: bool) -> Option<Self> {
        match file.strip_prefix(base)? {
            ".png" => Some(Self::Atlas { indexed }),
            "_e.png" | "_lut.png" => Some(Self::Color),
            "_n.png" => Some(Self::Normal),
            "_s.png" => Some(Self::Mask),
            _ => None,
        }
    }

    fn srgb(self) -> bool {
        matches!(self, Self::Atlas { indexed: false } | Self::Color)
    }

    fn validate(self, path: &Path, kind: u32, srgb: bool, convert: bool) -> FileResult<()> {
        // The standalone atlas is Default. The optional Unity plugin imports it as Sprite.
        let (valid, expected) = match self {
            Self::Atlas { .. } => (matches!(kind, 0 | 8), "Default / Sprite"),
            Self::Normal => (kind == 1 && !convert, "Normal map (Create from Grayscale: Off)"),
            Self::Color | Self::Mask => (kind == 0, "Default"),
        };
        let (zh, en) = if self.srgb() { ("开启", "Enable") } else { ("关闭", "Disable") };
        if !valid {
            return Err(Kind::Conflict.error(format!("Unity 纹理导入设置冲突。请设置 Texture Type = {expected}，{zh} sRGB 并应用，或换名导出。 \
                / Set Texture Type to {expected}. {en} sRGB and apply, or export under another name: {}", path.display())));
        }
        if srgb != self.srgb() {
            return Err(Kind::Conflict.error(format!("Unity 纹理导入设置冲突。请{zh} sRGB (Color Texture) 并应用后重试，或换名导出。 \
                / {en} sRGB (Color Texture) in Unity and apply, or export under another name: {}", path.display())));
        }
        Ok(())
    }
}

fn unity_flag(value: &str) -> Option<bool> {
    match value {
        "0" | "false" => Some(false),
        "1" | "true" => Some(true),
        _ => None,
    }
}

pub(crate) fn checked_guid(path: &Path, role: Option<TextureRole>) -> FileResult<Option<String>> {
    let info = match fs::symlink_metadata(path) {
        Ok(info) => info,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(crate::project_io::AppError::from(e).at_path(path)),
    };
    let invalid_id = || Kind::Conflict.error(format!("Unity .meta 无有效 GUID，已保留原文件 / Invalid Unity GUID: {}", path.display()));
    if !info.is_file() { return Err(invalid_id()); }
    // Sprite slice tables can precede mipmaps by hundreds of KiB. Apply
    // defaults only after a complete read, never after a truncated prefix.
    const LIMIT: u64 = 16 * 1024 * 1024;
    let invalid = || Kind::Conflict.error(format!("无法确认 Unity 纹理设置，请检查 .meta 或换名导出。 / Cannot verify Unity importer: {}", path.display()));
    if role.is_some() && info.len() > LIMIT { return Err(invalid()); }
    let file = fs::File::open(path).map_err(|e| crate::project_io::AppError::from(e).at_path(path))?;
    let mut reader = BufReader::new(file.take(LIMIT + 1));
    let mut line = String::new();
    let mut guid = None;
    let (mut kind, mut srgb, mut convert) = (None, None, None);
    let mut in_texture = false;
    let mut importer_indent = None;
    let mut section = "";
    loop {
        line.clear();
        if reader.read_line(&mut line).map_err(|e| crate::project_io::AppError::from(e).at_path(path))? == 0 { break; }
        if reader.get_ref().limit() == 0 { return Err(invalid()); }
        let raw = line.trim_start_matches('\u{feff}').trim_end();
        let field = raw.trim_start();
        if field.is_empty() || field.starts_with('#') { continue; }
        let indent = raw.len() - field.len();
        if indent == 0 {
            if let Some(value) = field.strip_prefix("guid:") {
                let value = value.trim();
                if !guid_value(value) || guid.is_some() { return Err(invalid_id()); }
                guid = Some(value.to_ascii_lowercase());
                if role.is_none() { return Ok(guid); }
            }
            in_texture = field == "TextureImporter:";
            importer_indent = None;
            section = "";
        }
        if role.is_none() { continue; }
        if !in_texture {
            if field.starts_with("sRGBTexture:") || field.starts_with("textureType:") { return Err(invalid()); }
            continue;
        }
        if indent == 0 { continue; }
        let top = *importer_indent.get_or_insert(indent);
        if indent < top { return Err(invalid()); }
        if indent == top {
            section = match field {
                "mipmaps:" => "mipmaps",
                "bumpmap:" => "bumpmap",
                _ => "",
            };
        }
        let Some((key, value)) = field.split_once(':') else { continue };
        let value = value.trim();
        match key {
            "textureType" if indent == top => {
                if kind.is_some() { return Err(invalid()); }
                kind = Some(value.parse().map_err(|source| Kind::Conflict.caused_by(invalid().to_string(), source))?);
            }
            "sRGBTexture" if indent == top || section == "mipmaps" => {
                if srgb.is_some() { return Err(invalid()); }
                srgb = Some(unity_flag(value).ok_or_else(invalid)?);
            }
            "convertToNormalMap" | "convertToNormalmap" if indent == top || section == "bumpmap" => {
                if convert.is_some() { return Err(invalid()); }
                convert = Some(unity_flag(value).ok_or_else(invalid)?);
            }
            _ => {}
        }
    }
    let guid = guid.ok_or_else(invalid_id)?;
    if let Some(role) = role {
        role.validate(path, kind.unwrap_or(0), srgb.unwrap_or(true), convert.unwrap_or(false))?;
    }
    Ok(Some(guid))
}

// The plugin also uses maps that the standalone prefab does not reference.
// Check their importers when present, without creating new .meta files.
pub(crate) fn check_extra_textures(
    directory: &Path, export: &SheetExport<'_>, companion: bool, lit: bool, required: &mut Dependencies,
) -> FileResult<()> {
    for file in [
        (!companion).then(|| export.image()),
        export.lut_image().filter(|_| !companion),
        export.normal_image().filter(|_| !lit),
        export.specular_image(),
    ].into_iter().flatten() {
        let path = directory.join(format!("{file}.meta"));
        let role = TextureRole::for_file(export.base, &file, export.has_lut);
        let guid = checked_guid(&path, role)?;
        required.insert(path, (guid, role));
    }
    Ok(())
}

// Importer timestamps can change for unrelated Unity overrides. Compare the
// actual prefab and material bindings against today's per-asset GUIDs instead.
pub(crate) fn matches_preset(
    directory: &Path, stem: &str, outputs: &std::collections::HashSet<&str>,
    normal: bool, emission: bool, specular: bool,
) -> bool {
    let companion = outputs.contains(format!("{stem}_pbr.prefab").as_str());
    let lit_normal = normal && outputs.contains(format!("{stem}_n.png.meta").as_str());
    let mut names = if companion {
        assets(stem, false, emission, lit_normal)
    } else {
        Vec::new()
    };
    let required = names.len();
    if !companion { names.push(format!("{stem}.png")); }
    if normal && !lit_normal { names.push(format!("{stem}_n.png")); }
    if specular { names.push(format!("{stem}_s.png")); }
    let mut ids = HashMap::new();
    for (i, file) in names.into_iter().enumerate() {
        let path = directory.join(format!("{file}.meta"));
        let role = TextureRole::for_file(stem, &file, false);
        match checked_guid(&path, role) {
            Ok(None) if i >= required => continue,
            Ok(Some(id)) => {
                if i < required && ids.values().any(|other| other == &id) { return false; }
                ids.insert(file, id);
            }
            _ => return false,
        }
    }
    if !companion { return !emission; }

    let atlas = &ids[&format!("{stem}.png")];
    let mat = material_text(
        stem, &ids[&format!("{stem}_pbr.shader")], atlas,
        lit_normal.then(|| ids[&format!("{stem}_n.png")].as_str()),
        emission.then(|| ids[&format!("{stem}_e.png")].as_str()), None,
    );
    if !paired_source(&directory.join(format!("{stem}_pbr.mat")), |source| source.lines().eq(mat.lines())) {
        return false;
    }
    let prefab = directory.join(format!("{stem}_pbr.prefab"));
    let Ok(file) = fs::File::open(prefab) else { return false };
    // All four bindings precede the variable-length frame and clip tables.
    let mut header = Vec::new();
    if file.take(16 * 1024).read_to_end(&mut header).is_err() { return false; }
    let header = String::from_utf8_lossy(&header);
    let linked = |prefix: &str, id: &str| {
        header.lines().find(|line| line.starts_with(prefix)).and_then(reference_id) == Some(id)
    };
    linked("  atlas: ", atlas)
        && linked("  metadata: ", &ids[&format!("{stem}.pixelpen.json")])
        && linked("  m_Script: ", &ids[&format!("{}.cs", class_name(stem))])
        && linked("  - {fileID: 2100000, ", &ids[&format!("{stem}_pbr.mat")])
}

fn importer(file: &str, role: Option<TextureRole>) -> String {
    if let Some(role) = role {
        return include_str!("Texture.meta.in")
            .replace("__SRGB__", if role.srgb() { "1" } else { "0" })
            .replace("__TYPE__", if role == TextureRole::Normal { "1" } else { "0" });
    }
    let kind = if file.ends_with(".mat") {
        "NativeFormatImporter:\n  mainObjectFileID: 2100000"
    } else if file.ends_with(".json") {
        "TextScriptImporter:"
    } else if file.ends_with(".cs") {
        "MonoImporter:\n  serializedVersion: 2\n  defaultReferences: []\n  executionOrder: -50"
    } else if file.ends_with(".shader") {
        "ShaderImporter:"
    } else {
        "PrefabImporter:"
    };
    format!("{kind}\n  externalObjects: {{}}\n")
}

fn quoted(text: &str) -> String {
    serde_json::to_string(text).unwrap()
}

fn material_text(
    base: &str, shader: &str, atlas: &str, normal: Option<&str>, emission: Option<&str>, lut: Option<&str>,
) -> String {
    let texture = |id: Option<&str>| id.map_or_else(
        || "{fileID: 0}".to_owned(),
        |guid| format!("{{fileID: 2800000, guid: {guid}, type: 3}}"),
    );
    let mut normal_slot = String::new();
    if normal.is_some() {
        writeln!(normal_slot, "    - _NormalMap:\n        m_Texture: {}\n        m_Scale: {{x: 1, y: 1}}\n        m_Offset: {{x: 0, y: 0}}",
            texture(normal)).unwrap();
    }
    include_str!("Emission.mat")
        .replace("__SHADER__", shader)
        .replace("__ATLAS__", atlas)
        .replace("__NORMAL_SLOT__", &normal_slot)
        .replace("__EMISSION__", &texture(emission))
        .replace("__LUT__", &texture(lut))
        .replace("__INDEXED__", if lut.is_some() { "1" } else { "0" })
        .replace("__NAME__", &quoted(&format!("{base}_pbr")))
}

fn prefab_header(
    base: &str, script: &str, material: &str, atlas: &str, manifest: &str, dx: f32, dy: f32,
) -> String {
    include_str!("Sprite.prefab")
        .replace("__SCRIPT__", script)
        .replace("__MATERIAL__", material)
        .replace("__ATLAS__", atlas)
        .replace("__MANIFEST__", manifest)
        .replace("__X__", &dx.to_string()).replace("__Y__", &dy.to_string())
        .replace("__NAME__", &quoted(&format!("{base}_pbr")))
}

#[cfg(test)]
fn generate(
    directory: &Path,
    export: &SheetExport<'_>,
    ppu: Option<f64>,
) -> FileResult<Vec<(String, String)>> {
    build(directory, export, ppu, false, true, &mut HashMap::new(), &mut HashMap::new())
}

pub(crate) fn build(
    directory: &Path, export: &SheetExport<'_>, ppu: Option<f64>, lit: bool, emission: bool,
    planned: &mut HashMap<PathBuf, String>, required: &mut Dependencies,
) -> FileResult<Vec<(String, String)>> {
    let base = export.base;
    let class = class_name(base);
    let mut files = Vec::new();
    let mut ids = HashMap::new();
    let normal = export.normal_image().filter(|_| lit);
    for file in assets(base, export.has_lut, emission, normal.is_some()) {
        let meta = format!("{file}.meta");
        let path = directory.join(&meta);
        let role = TextureRole::for_file(base, &file, export.has_lut);
        // A macro can stage several revisions before any .meta reaches disk.
        // Only the first revision creates it. Later ones depend on its GUID.
        let id = if let Some(id) = planned.get(&path) {
            required.insert(path, (Some(id.clone()), role));
            id.clone()
        } else if let Some(id) = checked_guid(&path, role)? {
            required.insert(path, (Some(id.clone()), role));
            id
        } else {
            let id = Uuid::new_v4().simple().to_string();
            planned.insert(path, id.clone());
            let settings = importer(&file, role);
            files.push((meta, format!("fileFormatVersion: 2\nguid: {id}\n{settings}")));
            id
        };
        if ids.values().any(|other| other == &id) {
            return Err(Kind::Conflict.error(format!("重复的 Unity GUID / Duplicate Unity GUID: {file}.meta")));
        }
        ids.insert(file, id);
    }
    let script = format!("{class}.cs");
    let shader = format!("{base}_pbr.shader");
    let material = format!("{base}_pbr.mat");
    let code = sprite_script(&class, &ids[&script]);
    let shader_source = sprite_shader(lit, &ids[&shader]);
    let id = |path: Option<String>| path.as_ref().and_then(|p| ids.get(p)).map(String::as_str);
    let mat = material_text(
        base, &ids[&shader], &ids[&export.image()], id(normal),
        id(Some(format!("{base}_e.png"))), id(export.lut_image()),
    );
    let (px, py) = export.pivot_px();
    let ppu = ppu.unwrap_or(16.0) as f32;
    let height = export.canvas_size().h;
    let pivot_y = f64::from(height) - py;
    let first = export.clips.first().ok_or_else(|| Kind::CorruptProject.error("Unity prefab has no animation"))?;
    // PrefabUtility can restore the serialized child transform after OnEnable.
    let initial = first.frame_indices.first()
        .and_then(|&i| export.atlas.frames.get(i)).ok_or_else(|| Kind::CorruptProject.error("Unity prefab has no initial frame"))?;
    let area = super::flip_rect(initial.trim_rect, initial.source_size.h);
    let dx = (f64::from(area.x) + f64::from(area.w) * 0.5 - px) as f32 / ppu;
    let dy = (f64::from(area.y) + f64::from(area.h) * 0.5 - pivot_y) as f32 / ppu;
    let mut prefab = prefab_header(
        base, &ids[&script], &ids[&material], &ids[&export.image()],
        &ids[&format!("{base}.pixelpen.json")], dx, dy,
    );
    writeln!(prefab, "  initialTag: {}", quoted(&first.name)).unwrap();
    writeln!(prefab, "  ppu: {ppu}\n  pivot: {{x: {px}, y: {pivot_y}}}\n  frames:").unwrap();
    for f in &export.atlas.frames {
        let rect = super::flip_rect(f.region, export.atlas.size().h);
        let trim = super::flip_rect(f.trim_rect, f.source_size.h);
        let cx = f64::from(trim.x) + f64::from(trim.w) * 0.5;
        let cy = f64::from(trim.y) + f64::from(trim.h) * 0.5;
        if !(((cx - px) as f32 / ppu).is_finite() && ((cy - pivot_y) as f32 / ppu).is_finite()) {
            return Err(Kind::Limit.error("Unity 轴心偏移超出范围 / Increase Unity pixels per unit"));
        }
        writeln!(prefab, "  - rect: {{serializedVersion: 2, x: {}, y: {}, width: {}, height: {}}}",
            rect.x, rect.y, rect.w, rect.h).unwrap();
        writeln!(prefab, "    center: {{x: {cx}, y: {cy}}}\n    durationMs: {}",
            export.manifest.frames.get(f.source_index)
                .ok_or_else(|| Kind::CorruptProject.error("Unity prefab frame is missing"))?.duration_ms).unwrap();
    }
    prefab.push_str("  clips:\n");
    for clip in export.clips {
        writeln!(prefab, "  - tag: {}\n    loop: {}", quoted(&clip.name), u8::from(clip.looping)).unwrap();
        prefab.push_str("    order: ");
        // Unity serializes an int[] as packed little-endian hexadecimal bytes.
        for &index in &clip.frame_indices {
            write!(prefab, "{:08x}", (index as u32).swap_bytes()).unwrap();
        }
        prefab.push('\n');
    }
    files.push((script, code));
    files.push((shader, shader_source));
    files.push((material, mat));
    files.push((format!("{base}_pbr.prefab"), prefab));
    Ok(files)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exporters::test_support::{context, fixture_atlas, project, test_clips};

    #[test]
    fn fix171r2_08_long_unity_slice_tables_do_not_hide_the_importer() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("Long.png.meta");
        let guid = "1234567890abcdef1234567890abcdef";
        let mut header = format!("\u{feff}fileFormatVersion: 2\r\nguid: {guid}\r\nTextureImporter:\r\n  internalIDToNameTable:\r\n");
        for i in 0..512 {
            writeln!(header, "  - first:\n      213: {i}\n    second: {}_{i}", "Hero".repeat(26)).unwrap();
        }
        assert!(header.len() > 65536);
        let indexed = Some(TextureRole::Atlas { indexed: true });
        let diffuse = Some(TextureRole::Atlas { indexed: false });
        for flag in ["0", "false", "1", "true"] {
            let text = format!("{header}  mipmaps:\r\n    sRGBTexture: {flag}\r\n  textureType: 8\r\n  userData: keep\r\n");
            fs::write(&path, &text).unwrap();
            let (valid, other) = if unity_flag(flag).unwrap() { (diffuse, indexed) } else { (indexed, diffuse) };
            assert_eq!(checked_guid(&path, valid).unwrap().as_deref(), Some(guid));
            assert!(checked_guid(&path, other).unwrap_err().to_string().contains("sRGB"));
            assert_eq!(fs::read_to_string(&path).unwrap(), text);
        }
        fs::write(&path, &header).unwrap();
        assert!(checked_guid(&path, diffuse).is_ok());
        assert!(checked_guid(&path, indexed).is_err());
        fs::write(&path, format!("guid: {guid}\nTextureImporter:\n    mipmaps:\n        sRGBTexture: 0\n    textureType: 8\n")).unwrap();
        assert!(checked_guid(&path, indexed).is_ok());
        fs::File::options().write(true).open(&path).unwrap().set_len(16 * 1024 * 1024 + 1).unwrap();
        assert!(checked_guid(&path, diffuse).unwrap_err().to_string().contains("Cannot verify Unity importer"));
    }

    #[test]
    fn fix171r2_08_unity_textures_use_their_own_type_and_color_space() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("Hero_n.png.meta");
        let mut meta = String::from("guid: 1234567890abcdef1234567890abcdef\nTextureImporter:\n");
        for (kind, srgb, normal, color, mask) in [
            (0, 1, false, true, false), (0, 0, false, false, true),
            (1, 0, true, false, false), (1, 1, false, false, false), (8, 1, false, false, false),
        ] {
            fs::write(&path, format!("{meta}  textureType: {kind}\n  mipmaps:\n    sRGBTexture: {srgb}\n")).unwrap();
            assert_eq!(checked_guid(&path, Some(TextureRole::Normal)).is_ok(), normal);
            assert_eq!(checked_guid(&path, Some(TextureRole::Color)).is_ok(), color);
            assert_eq!(checked_guid(&path, Some(TextureRole::Mask)).is_ok(), mask);
        }
        meta.push_str("  textureType: 1\n  mipmaps:\n    sRGBTexture: 0\n  bumpmap:\n    convertToNormalMap: 1\n");
        fs::write(&path, &meta).unwrap();
        assert!(checked_guid(&path, Some(TextureRole::Normal)).unwrap_err().to_string().contains("Normal map"));
        meta.push_str("  sRGBTexture: 1\n");
        fs::write(&path, &meta).unwrap();
        assert!(checked_guid(&path, Some(TextureRole::Normal)).unwrap_err().to_string().contains("Cannot verify Unity importer"));
    }

    #[test]
    fn prefab_handles_reversed_clips_luts_and_names_without_writing_user_text_into_code() {
        let temp = tempfile::tempdir().unwrap();
        let project = project();
        let atlas = fixture_atlas(true);
        let mut clips = test_clips();
        clips[0].name = "跑步 \"夜\"".into();
        let mut export = context(&project, &atlas, &clips);
        export.has_lut = true;
        export.base = "11 中文 __ATLAS__";
        let outputs = generate(temp.path(), &export, Some(32.0)).unwrap();
        let find = |suffix: &str| &outputs.iter().find(|(p,_)| p.ends_with(suffix)).unwrap().1;
        assert!(find(".prefab").contains("  initialTag: \"跑步 \\\"夜\\\"\""));
        assert!(find(".prefab").contains("    order: 0100000000000000"));
        assert!(find(".prefab").contains("  ppu: 32"));
        assert!(find(".prefab").contains("11 中文 __ATLAS___pbr"));
        assert!(find(".mat").contains("_UsePalette: 1"));
        assert!(find("__ATLAS__.png.meta").contains("sRGBTexture: 0"));
        assert!(find("_lut.png.meta").contains("sRGBTexture: 1"));
        assert!(!find(".cs").contains("中文") && !find(".cs").contains("跑步"));
        assert!(!find(".shader").contains("[PerRendererData] _EmissionMap"));
    }

    #[test]
    fn malformed_or_duplicated_unity_ids_are_never_replaced() {
        let temp = tempfile::tempdir().unwrap();
        let project = project();
        let atlas = fixture_atlas(true);
        let clips = test_clips();
        let export = context(&project, &atlas, &clips);
        let path = temp.path().join("Fixture.png.meta");
        fs::write(&path, "guid: not-a-guid").unwrap();
        assert!(generate(temp.path(), &export, None).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "guid: not-a-guid");
        fs::write(&path, "guid: 1234567890abcdef1234567890abcdef").unwrap();
        fs::copy(&path, temp.path().join("Fixture_e.png.meta")).unwrap();
        assert!(generate(temp.path(), &export, None).is_err());
    }
}
