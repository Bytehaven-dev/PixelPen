//! Native Godot 4 material. Only the PNGs are replaced on a normal re-export.
use super::{EnginePackage, MaterialInput};
use crate::project_io::{AppError, FileResult, Kind};
use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

// BaseMaterial3D samples albedo/emission as colors and normal/ORM as data.
const MAPS: [(&str, &str); 4] = [
    ("BaseColor", "albedo_texture"),
    ("Normal", "normal_texture"),
    ("ORM", "orm_texture"),
    ("Emission", "emission_texture"),
];

fn material(input: &MaterialInput<'_>, mode: &str) -> String {
    let mut text = String::from("[gd_resource type=\"ORMMaterial3D\" format=3]\n\n");
    for (kind, _) in MAPS {
        text.push_str(&format!(
            "[ext_resource type=\"Texture2D\" path=\"{}_{kind}.png\" id=\"{kind}\"]\n",
            input.name
        ));
    }
    // Alpha scissor keeps pixel cutouts sharp. Keep all slots connected, even
    // when emission is still black, so later edits only need a PNG reimport.
    text.push_str("\n[resource]\ntransparency = 2\nalpha_scissor_threshold = 0.5\n");
    text.push_str("normal_enabled = true\nao_enabled = true\nemission_enabled = true\n");
    for (kind, slot) in MAPS {
        text.push_str(&format!("{slot} = ExtResource(\"{kind}\")\n"));
    }
    // NEAREST_WITH_MIPMAPS for surfaces. Atlas mip levels mix adjacent cells.
    let filter = if input.atlas { 0 } else { 2 };
    text.push_str(&format!(
        "texture_filter = {filter}\ntexture_repeat = {}\nmetadata/pixelpen_material3d = \"{mode}\"\n",
        !input.atlas
    ));
    text
}

// Seed import parameters once. Godot supplies the UID, destination, and other
// project-specific fields. Detect 3D must not silently switch to lossy VRAM.
fn import_settings(atlas: bool, normal: bool, uid: Option<&str>) -> String {
    let normal_mode = if normal { 1 } else { 2 }; // Enable / Disable
    let mipmaps = !atlas;
    let identity = uid.map(|v| format!("\nuid=\"{v}\"")).unwrap_or_default();
    format!(
        r#"[remap]

importer="texture"
type="CompressedTexture2D"{identity}

[params]

compress/mode=0
compress/normal_map={normal_mode}
mipmaps/generate={mipmaps}
roughness/mode=1
process/fix_alpha_border=false
process/premult_alpha=false
process/normal_map_invert_y=false
detect_3d/compress_to=0
"#
    )
}

fn conflict(path: &Path) -> AppError {
    Kind::Conflict.error(format!(
        "已有 Godot 文件与此材质或贴图引用不匹配。请检查文件或换用其他名称。 / \
         Existing Godot file or texture binding does not match. Check it or choose another name. {}",
        path.display()
    ))
}

fn existing(path: &Path) -> FileResult<Option<String>> {
    match fs::symlink_metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Ok(meta) if meta.is_file() && meta.len() <= 1024 * 1024 => {
            fs::read_to_string(path).map(Some).map_err(|source| {
                let message = conflict(path).to_string();
                if source.kind() == ErrorKind::InvalidData {
                    Kind::Conflict.caused_by(message, source)
                } else {
                    AppError::from(source).context(message)
                }
            })
        }
        Err(source) => Err(AppError::from(source).context(conflict(path).to_string())),
        Ok(_) => Err(conflict(path)),
    }
}

fn property<'a>(text: &'a str, key: &str) -> Option<&'a str> {
    text.lines().find_map(|line| {
        let (name, value) = line.split_once('=')?;
        (name.trim() == key).then(|| value.trim())
    })
}

fn attribute<'a>(line: &'a str, prefix: &str) -> Option<&'a str> {
    line.split_once(prefix)?.1.split_once('"').map(|(v, _)| v)
}

fn texture_uid(uid: &str) -> Option<&str> {
    let code = uid.strip_prefix("uid://")?;
    (!code.is_empty() && code.bytes().all(|b| b.is_ascii_alphanumeric())).then_some(uid)
}

// ResourceSaver may change the external IDs, add UIDs and resolve relative
// paths to res://. Match each slot -> ID -> file. If a sidecar went missing,
// its UID can be recovered from the matching external resource declaration.
fn texture_uids<'a>(
    text: &'a str,
    input: &MaterialInput<'_>,
    mode: &str,
) -> Option<[Option<&'a str>; 4]> {
    let (header, body) = text.split_once("\n[resource]")?;
    if !header.starts_with("[gd_resource type=\"ORMMaterial3D\" ")
        || property(body, "metadata/pixelpen_material3d")? != format!("\"{mode}\"")
    {
        return None;
    }
    let project_dir = input
        .directory
        .ancestors()
        .find(|p| p.join("project.godot").is_file());
    let mut uids = [None; 4];
    for (index, (kind, slot)) in MAPS.into_iter().enumerate() {
        let id = property(body, slot)?.strip_prefix("ExtResource(\"")?.strip_suffix("\")")?;
        let declaration = header.lines().find(|line| {
            line.starts_with("[ext_resource type=\"Texture2D\" ")
                && attribute(line, " id=\"") == Some(id)
        })?;
        let path = attribute(declaration, " path=\"")?;
        let file = format!("{}_{kind}.png", input.name);
        if let Some(relative) = path.strip_prefix("res://") {
            if project_dir?.join(relative) != input.directory.join(file) {
                return None;
            }
        } else if path != file {
            return None;
        }
        if let Some(uid) = attribute(declaration, " uid=\"") {
            uids[index] = Some(texture_uid(uid)?);
        }
    }
    Some(uids)
}

pub(super) fn files(input: &MaterialInput<'_>) -> FileResult<EnginePackage> {
    // Godot's filesystem scanner skips dotfiles, even with valid extensions.
    if input.name.starts_with('.') {
        return Err(Kind::InvalidInput.error("Godot 文件名不能以点开头。 / Godot filenames cannot start with a dot."));
    }
    let mut package = EnginePackage::default();
    let mode = if input.atlas { "v1_atlas" } else { "v1_tile" };
    let name = format!("{}.tres", input.name);
    let path = input.directory.join(&name);
    let saved = existing(&path)?;
    let uids = match &saved {
        Some(text) => texture_uids(text, input, mode).ok_or_else(|| conflict(&path))?,
        None => [None; 4],
    };

    // Godot can assign import UIDs before it resaves the .tres. Check the
    // effective IDs across both existing and recovered sidecars.
    let mut seen = HashSet::new();
    let mut png_slots = Vec::with_capacity(4);
    for ((kind, _), uid) in MAPS.into_iter().zip(uids) {
        let png = format!("{}_{kind}.png", input.name);
        let settings = format!("{png}.import");
        let path = input.directory.join(&settings);
        let saved_settings = existing(&path)?;
        let effective_uid = if let Some(text) = &saved_settings {
            let imported = match property(text, "uid") {
                Some(raw) => Some(raw.strip_prefix('"').and_then(|s| s.strip_suffix('"'))
                    .and_then(texture_uid).ok_or_else(|| conflict(&path))?),
                None => None,
            };
            if property(text, "importer") != Some("\"texture\"")
                || property(text, "type") != Some("\"CompressedTexture2D\"")
                || (uid.is_some() && imported != uid)
            {
                return Err(conflict(&path));
            }
            imported
        } else {
            let seed = import_settings(input.atlas, kind == "Normal", uid);
            package.outputs.push((settings, seed.into_bytes()));
            uid
        };
        if let Some(id) = effective_uid && !seen.insert(id.to_owned()) {
            return Err(conflict(&path));
        }
        if let Some(text) = saved_settings {
            package.retained.push((path, text));
        }
        let slot = package.outputs.len();
        package.outputs.push((png, Vec::new()));
        png_slots.push(slot);
    }
    let encoded = input.encode_maps([input.base, input.normal, input.orm, input.emission])?;
    for (slot, png) in png_slots.into_iter().zip(encoded) {
        package.outputs[slot].1 = png;
    }
    if let Some(text) = saved {
        package.retained.push((path, text));
    } else {
        package.outputs.push((name, material(input, mode).into_bytes()));
    }
    Ok(package)
}
