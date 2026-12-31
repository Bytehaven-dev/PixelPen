//! Unity 6 URP Lit, metallic workflow. No sprite importer or runtime scripts required.
use super::{EnginePackage, MaterialInput};
use crate::project_io::{AppError, FileResult, Kind};
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::Path;
use uuid::Uuid;

// com.unity.render-pipelines.universal/Shaders/Lit.shader.meta
const LIT: &str = "933532a4fcc9baf4fa0491de14d08ed7";
const MAPS: [&str; 4] = ["BaseColor", "Normal", "Mask", "Emission"];
const SLOTS: [(&str, usize); 5] = [
    ("_BaseMap", 0), ("_BumpMap", 1), ("_MetallicGlossMap", 2),
    ("_OcclusionMap", 2), ("_EmissionMap", 3),
];
type Guids = [String; 5]; // Four textures followed by the material.

fn conflict(path: &Path) -> AppError {
    Kind::Conflict.error(format!(
        "Unity 资源归属、贴图引用或平铺模式不匹配，已保留原文件。请检查 .meta 或换名导出。 / \
         Unity asset ownership, texture bindings or tiling mode differ. Check the .meta files or export under another name: {}",
        path.display()
    ))
}

fn exists(path: &Path) -> FileResult<bool> {
    match fs::symlink_metadata(path) {
        Ok(info) if info.is_file() => Ok(true),
        Ok(_) => Err(conflict(path)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(AppError::from(e).at_path(path)),
    }
}

fn read_yaml(path: &Path) -> FileResult<String> {
    const LIMIT: u64 = 1024 * 1024;
    let mut yaml = String::new();
    fs::File::open(path)
        .and_then(|file| file.take(LIMIT + 1).read_to_string(&mut yaml))
        .map_err(|e| AppError::from(e).at_path(path))?;
    if yaml.len() > LIMIT as usize {
        return Err(conflict(path));
    }
    Ok(yaml)
}

// Unity keeps importer.userData when it reserializes .meta files. Store the same
// GUID set on each asset so a lost sidecar can be rebuilt without breaking links.
fn parse_meta(yaml: &str, prefix: &str, index: usize) -> Option<Guids> {
    let field = |key: &str| {
        let mut lines = yaml.lines().filter_map(|line| line.strip_prefix(key));
        let value = lines.next()?.trim();
        lines.next().is_none().then_some(value)
    };
    let owner = field("  userData:")?.strip_prefix(prefix)?;
    let mut parts = owner.split('-');
    let ids: Guids = std::array::from_fn(|_| parts.next().unwrap_or_default().to_owned());
    if parts.next().is_some() || field("guid:")? != ids[index] {
        return None;
    }
    for (i, id) in ids.iter().enumerate() {
        if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            || id.bytes().all(|b| b == b'0') || id == LIT || ids[..i].contains(id)
        {
            return None;
        }
    }
    let importer = if index == 4 { "NativeFormatImporter:" } else { "TextureImporter:" };
    yaml.lines().any(|line| line.trim_end() == importer).then_some(ids)
}

// Check the actual bindings, too. A different .mat might have replaced the
// original while leaving its sidecar in place. Never rewrite an existing .mat.
fn bound_to(yaml: &str, ids: &Guids) -> bool {
    if !yaml.lines().any(|line| line == "Material:") {
        return false;
    }
    let mut slot = None;
    let mut found = [false; SLOTS.len()];
    let mut lit = false;
    for line in yaml.lines().map(str::trim) {
        if line.starts_with("m_Shader:") {
            lit = line == format!("m_Shader: {{fileID: 4800000, guid: {LIT}, type: 3}}");
        } else if let Some(name) = line.strip_prefix("- ").and_then(|s| s.strip_suffix(':')) {
            slot = SLOTS.iter().position(|&(key, _)| name == key);
        } else if line.starts_with("m_Texture:") && let Some(i) = slot.take() {
            let id = &ids[SLOTS[i].1];
            found[i] = line == format!("m_Texture: {{fileID: 2800000, guid: {id}, type: 3}}");
        }
    }
    lit && found.into_iter().all(|v| v)
}

pub(super) fn files(input: &MaterialInput<'_>) -> FileResult<EnginePackage> {
    if input.name.starts_with('.') {
        return Err(Kind::InvalidInput.error("Unity 会忽略以点开头的文件。 / Unity ignores filenames starting with a dot."));
    }
    let names: [String; 5] = std::array::from_fn(|i| match MAPS.get(i) {
        Some(map) => format!("{}_URP_{map}.png", input.name),
        None => format!("{}.mat", input.name),
    });
    let prefix = if input.atlas {
        "PixelPenURP1-atlas-"
    } else {
        "PixelPenURP1-tile-"
    };
    let mut result = EnginePackage::default();
    let mut package = None;
    let mut present = [false; 5];
    let mut has_meta = [false; 5];
    for (i, name) in names.iter().enumerate() {
        let meta = input.directory.join(format!("{name}.meta"));
        present[i] = exists(&input.directory.join(name))?;
        has_meta[i] = exists(&meta)?;
        if has_meta[i] {
            let text = read_yaml(&meta)?;
            let ids = parse_meta(&text, prefix, i).ok_or_else(|| conflict(&meta))?;
            if package.as_ref().is_some_and(|previous| previous != &ids) {
                return Err(conflict(&meta));
            }
            package = Some(ids);
            result.retained.push((meta, text));
        }
    }
    if package.is_none() && let Some(i) = present.iter().position(|&yes| yes) {
        return Err(conflict(&input.directory.join(&names[i])));
    }
    let ids = package.unwrap_or_else(|| std::array::from_fn(|_| Uuid::new_v4().simple().to_string()));
    let material_path = input.directory.join(&names[4]);
    if present[4] {
        let text = read_yaml(&material_path)?;
        if !bound_to(&text, &ids) {
            return Err(conflict(&material_path));
        }
        result.retained.push((material_path, text));
    }

    // URP reads metal from R, occlusion from G, smoothness from A. Do not
    // premultiply by A: a fully rough surface can still be metallic.
    let encoded = if input.encode_pngs {
        let mut mask = input.orm.to_vec();
        for p in mask.chunks_exact_mut(4) {
            let (ao, roughness, metallic) = (p[0], p[1], p[2]);
            p.copy_from_slice(&[metallic, ao, 0, 255 - roughness]);
        }
        input.encode_maps([input.base, input.normal, &mask, input.emission])?
    } else {
        std::array::from_fn(|_| Vec::new())
    };
    let mut encoded = encoded.into_iter();
    let owner = format!("{prefix}{}", ids.join("-"));
    for (i, name) in names.into_iter().enumerate() {
        if !has_meta[i] {
            let importer = if i == 4 {
                "NativeFormatImporter:\n  externalObjects: {}\n  mainObjectFileID: 2100000".into()
            } else {
                texture_importer(i, input.atlas)
            };
            let meta = format!("fileFormatVersion: 2\nguid: {}\n{importer}\n  userData: {owner}\n", ids[i]);
            result.outputs.push((format!("{name}.meta"), meta.into_bytes()));
        }
        if i < 4 {
            let png = encoded.next().unwrap_or_default();
            result.outputs.push((name, png));
        } else if !present[i] {
            result.outputs.push((name, material(input, &ids)?.into_bytes()));
        }
    }
    Ok(result)
}

fn texture_importer(index: usize, atlas: bool) -> String {
    let srgb = u8::from(matches!(index, 0 | 3));
    let normal = u8::from(index == 1);
    let wrap = u8::from(atlas); // Repeat for a tile, Clamp for a fixed UV atlas.
    let mipmaps = u8::from(!atlas); // Downsampling a fixed atlas mixes adjacent cells.
    format!(r#"TextureImporter:
  externalObjects: {{}}
  serializedVersion: 13
  mipmaps:
    enableMipMap: {mipmaps}
    sRGBTexture: {srgb}
  bumpmap:
    convertToNormalMap: 0
    flipGreenChannel: 0
  textureSettings:
    serializedVersion: 2
    filterMode: 0
    aniso: 1
    wrapU: {wrap}
    wrapV: {wrap}
    wrapW: {wrap}
  nPOTScale: 0
  spriteMode: 0
  alphaUsage: 1
  alphaIsTransparency: 0
  textureType: {normal}
  textureShape: 1
  platformSettings:
  - serializedVersion: 3
    buildTarget: DefaultTexturePlatform
    maxTextureSize: 4096
    textureFormat: -1
    textureCompression: 0
    overridden: 0"#)
}

fn material(input: &MaterialInput<'_>, ids: &Guids) -> FileResult<String> {
    let name = serde_json::to_string(input.name).map_err(|e| Kind::Internal.caused_by(e.to_string(), e))?;
    let mut maps = String::new();
    // Older URP material upgrade passes read the legacy _MainTex and _GlossMapScale.
    for (slot, i) in SLOTS.into_iter().chain([("_MainTex", 0)]) {
        let id = &ids[i];
        maps.push_str(&format!(r#"    - {slot}:
        m_Texture: {{fileID: 2800000, guid: {id}, type: 3}}
        m_Scale: {{x: 1, y: 1}}
        m_Offset: {{x: 0, y: 0}}
"#));
    }
    // Keep the emission slot enabled even for a black initial map. Painting
    // emission later should only change pixels, not overwrite material edits.
    Ok(format!(r#"%YAML 1.1
%TAG !u! tag:unity3d.com,2011:
--- !u!21 &2100000
Material:
  serializedVersion: 8
  m_Name: {name}
  m_Shader: {{fileID: 4800000, guid: {LIT}, type: 3}}
  m_ValidKeywords:
  - _ALPHATEST_ON
  - _EMISSION
  - _METALLICSPECGLOSSMAP
  - _NORMALMAP
  - _OCCLUSIONMAP
  m_InvalidKeywords: []
  m_LightmapFlags: 2
  m_CustomRenderQueue: 2450
  stringTagMap:
    RenderType: TransparentCutout
  m_SavedProperties:
    serializedVersion: 3
    m_TexEnvs:
{maps}    m_Ints: []
    m_Floats:
    - _WorkflowMode: 1
    - _Metallic: 1
    - _Smoothness: 1
    - _SmoothnessTextureChannel: 0
    - _GlossMapScale: 1
    - _BumpScale: 1
    - _OcclusionStrength: 1
    - _Surface: 0
    - _AlphaClip: 1
    - _Cutoff: 0.5
    - _SrcBlend: 1
    - _DstBlend: 0
    - _ZWrite: 1
    m_Colors:
    - _BaseColor: {{r: 1, g: 1, b: 1, a: 1}}
    - _Color: {{r: 1, g: 1, b: 1, a: 1}}
    - _EmissionColor: {{r: 1, g: 1, b: 1, a: 1}}
"#))
}
