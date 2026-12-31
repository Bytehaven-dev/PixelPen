use std::collections::BTreeMap;
use std::io::{BufReader, Read};
use std::path::{Path, PathBuf};

use image::RgbaImage;

use crate::project_io::{AppError, FileResult, Kind};
use crate::atlas::{self, AtlasBuilder, FrameRenderer, MaterialImages, PaletteLut, RenderCache, Size};
use crate::exporters::{
    aseprite, godot, media, paperdoll, tiled, tilemap::MapExport, unity, unreal,
};
use crate::exporters::{clips, ExportOptions, PaletteMode, SheetExport};
use crate::schema::{
    ExportProfile, ExportTarget, LayerKind, LayerSplit, Project, ProjectManifest,
};

use super::batch::{ExportBatch, ExportMode, Review};
use super::{
    append_suffix, resolve_directory, safe_component, unique_labels, validate_component,
};

struct Selection<'a> {
    layer: Option<&'a str>,
    slot: Option<&'a str>,
    suffix: Option<String>,
    tag: Option<usize>,
    first: usize,
    last: usize,
}

pub(super) fn prepare_batch<P: AsRef<[u8]>, T: AsRef<[u32]>>(
    project: &Project<P, T>,
    profile: &ExportProfile,
    project_path: Option<&Path>,
    options: &ExportOptions,
    mode: ExportMode,
    cache: Option<&RenderCache>,
) -> FileResult<ExportBatch> {
    // One-off dialogs supply their exact preview document (including baked
    // lighting). A profile run from disk or a macro has no workspace view.
    if !matches!(mode, ExportMode::Preview | ExportMode::Reviewed(Review::Confirmed(_)))
        && let Some(view) = project.manifest.sprite_view()
    {
        return render_batch(&project.with_manifest(view), profile, project_path, options, mode, cache);
    }
    render_batch(project, profile, project_path, options, mode, cache)
}

fn render_batch<'a, P: AsRef<[u8]>, T: AsRef<[u32]>>(
    project: &'a Project<P, T>,
    profile: &'a ExportProfile,
    project_path: Option<&Path>,
    options: &'a ExportOptions,
    mode: ExportMode,
    cache: Option<&'a RenderCache>,
) -> FileResult<ExportBatch> {
    atlas::validate_options(&profile.packing_options)?;
    let manifest = &project.manifest;
    manifest.validated_buffers().map_err(|msg| Kind::CorruptProject.error(msg))?;
    let selected_tag = if let Some(id) = &options.tag_id {
        if !animated_media(profile.target) || options.frame.is_some()
            || profile.packing_options.layer_split != LayerSplit::Merged
        {
            return Err(Kind::InvalidInput.error("请选择合并图层的动画格式，并只指定一项帧范围。 / Select a single range for a merged animation."));
        }
        Some(manifest.tags.iter().position(|tag| &tag.id == id)
            .ok_or_else(|| Kind::InvalidInput.error("动画 Tag 已不存在，请重新选择。 / The animation tag no longer exists."))?)
    } else {
        None
    };
    let range = if let Some(index) = selected_tag {
        let tag = &manifest.tags[index];
        (tag.from, tag.to)
    } else {
        options.frame.map(|frame| (frame, frame)).unwrap_or((0, manifest.frames.len() - 1))
    };
    if range.1 >= manifest.frames.len() {
        return Err(Kind::InvalidInput.error(format!("Frame {} does not exist.", range.1)));
    }
    let (output_dir, base) = profile_location(manifest, profile, project_path)?;

    let tag_labels = tag_labels(manifest);
    let split = profile.packing_options.layer_split;
    let parts = if split == LayerSplit::BySlotItem {
        paperdoll::parts(manifest)?
    } else {
        Vec::new()
    };
    let selections = if let Some(tag) = selected_tag {
        vec![Selection {
            layer: None,
            slot: None,
            suffix: None,
            tag: Some(tag),
            first: range.0,
            last: range.1,
        }]
    } else {
        profile_selections(manifest, profile, range, &tag_labels, &parts)
    };
    if selections.is_empty() {
        return Err(Kind::InvalidInput.error("There are no visible top-level layers to export."));
    }
    let variants = variants(manifest, options)?;
    let target = profile.target;
    if options.palette_mode == PaletteMode::Lut && animated_media(target) {
        return Err(Kind::Unsupported.error(
            "Animated media does not support palette-index frames and a separate shader LUT.",
        ));
    }
    if native_map(target)
        && (split == LayerSplit::BySlotItem
            || options.palette_mode != PaletteMode::Diffuse
            || options.variant_id.is_some())
    {
        return Err(Kind::Unsupported.error("原生地图导出使用原色瓦片和常规图层拆分。"));
    }

    let mut batch = ExportBatch::plan(output_dir, mode, range)?;
    batch.pin_versions = target == ExportTarget::GodotSpriteframes;
    // Older split packets select one material track per part. Multi-skin
    // packets add the skin ID to that key, with None for the main palette.
    let mut branches = BTreeMap::new();
    let mut keyed_by_skin = false;
    for branch in &options.material_branches {
        keyed_by_skin |= branch.variant_id.is_some();
        branches.insert(
            (branch.root_layer_id.as_deref(), branch.item_id.as_deref(), branch.variant_id.as_deref()),
            &branch.cels,
        );
    }
    let lut = (!native_map(target) && options.palette_mode == PaletteMode::Lut)
        .then(|| PaletteLut::new(manifest))
        .transpose()?;
    let mut part_exports = Vec::new();
    for (variant, variant_label) in variants {
        let variant_base = append_suffix(&base, variant_label.as_deref());
        for selection in &selections {
            crate::project_io::checkpoint()?;
            let export_base = append_suffix(&variant_base, selection.suffix.as_deref());
            let start = batch.outputs.len();
            let use_frame = selected_frame(manifest, selection, options);
            batch.range = if native_map(target)
                || matches!(target, ExportTarget::GodotTileset | ExportTarget::TiledTsx)
            {
                (use_frame, use_frame)
            } else {
                (selection.first, selection.last)
            };
            if native_map(target) {
                MapExport::new(project, profile, &export_base, use_frame, selection.layer)?
                    .stage(&mut batch, project, profile)?;
                continue;
            }
            let renderer = match (selection.slot, selection.layer) {
                (Some(slot), Some(item)) => FrameRenderer::slot_item(project, slot, item, variant),
                _ => FrameRenderer::new(project, selection.layer, variant),
            };
            // Temporary materials belong to one export snapshot and must not
            // enter the cache shared by saved profiles.
            let renderer = if !branches.is_empty() {
                let root = selection.slot.or(selection.layer);
                let item = selection.slot.and(selection.layer);
                let skin = if keyed_by_skin { variant } else { None };
                let cels = branches.get(&(root, item, skin))
                    .ok_or_else(|| Kind::InvalidInput.error("Missing temporary material maps for this export branch."))?;
                renderer.with_branch_cels(cels)
            } else if variant.is_some() && variant == options.emission_variant.as_deref() {
                renderer.with_extracted_emission()
            } else if let Some(cache) = cache {
                renderer.with_cache(cache)
            } else {
                renderer
            };
            match profile.target {
                ExportTarget::GodotTileset | ExportTarget::TiledTsx => {
                    stage_tiles(
                        &mut batch,
                        &export_base,
                        profile,
                        manifest,
                        &renderer,
                        use_frame,
                        lut.as_ref(),
                    )?;
                }
                ExportTarget::PngSequence => {
                    let prefix = if selection.tag.is_some() {
                        &variant_base
                    } else {
                        &export_base
                    };
                    stage_sequence(
                        &mut batch,
                        prefix,
                        manifest,
                        profile,
                        selection,
                        &tag_labels,
                        &renderer,
                        lut.as_ref(),
                    )?;
                }
                ExportTarget::Gif | ExportTarget::Apng | ExportTarget::Webp => stage_animation(
                    &mut batch,
                    &export_base,
                    manifest,
                    profile,
                    selection,
                    &renderer,
                )?,
                ExportTarget::PngSheet if options.frame.is_some() => {
                    let (mut diffuse, materials) = renderer.frame(selection.first)?;
                    if let Some(lut) = lut.as_ref() {
                        lut.encode(&mut diffuse)?;
                    }
                    stage_media_frame(
                        &mut batch,
                        &format!("{export_base}.png"),
                        (diffuse, materials),
                        profile.packing_options.scale,
                    )?;
                    if let Some(lut) = lut.as_ref() {
                        batch.png(&format!("{export_base}_lut.png"), lut.image())?;
                    }
                }
                _ => {
                    let mut builder = AtlasBuilder::new(&profile.packing_options)?;
                    for index in selection.first..=selection.last {
                        let (mut image, materials) = renderer.frame(index)?;
                        if let Some(lut) = lut.as_ref() {
                            lut.encode(&mut image)?;
                        }
                        builder.push_materials(index, image, materials).map_err(|msg| Kind::Limit.error(msg))?;
                    }
                    let mut atlas = if batch.mode.is_preview() {
                        builder.finish_preview()
                    } else {
                        builder.finish()
                    }
                    .map_err(|message| {
                        if crate::project_io::operation::stopped() {
                            Kind::Cancelled.error(message)
                        } else {
                            Kind::Limit.error(message)
                        }
                    })?;
                    if !batch.mode.is_preview() {
                        adapt_engine_maps(profile, manifest, &mut atlas.normal_sheet, &mut atlas.specular_sheet);
                    }
                    let mut clips = clips(manifest, selection.first, selection.last, selection.tag);
                    if matches!(target, ExportTarget::GodotSpriteframes | ExportTarget::Unity2d) {
                        crate::exporters::expand_engine_repeats(
                            &mut clips,
                            profile.engine_options.allow_single_cycle == Some(true),
                            (target == ExportTarget::Unity2d)
                                .then_some(&manifest.frames[selection.first..=selection.last]),
                        )?;
                    }
                    let export = SheetExport {
                        manifest,
                        atlas: &atlas,
                        base: &export_base,
                        clips: &clips,
                        layer_root: selection.layer,
                        has_lut: lut.is_some(),
                        scale: profile.packing_options.scale,
                        aseprite_format: options.aseprite_format,
                    };
                    stage_atlas(&mut batch, profile, &export, lut.as_ref())?;
                }
            }
            if split == LayerSplit::BySlotItem {
                if let Some(id) = selection.layer {
                    let files = batch.outputs[start..]
                        .iter()
                        .filter_map(|output| {
                            output.path.file_name()
                                .map(|name| name.to_string_lossy().into_owned())
                        })
                        .collect();
                    part_exports.push(paperdoll::PartExport {
                        layer_id: id,
                        variant_id: variant,
                        files,
                    });
                }
            }
        }
    }
    if split == LayerSplit::BySlotItem {
        batch.range = range;
        batch.bytes(
            &format!("{base}.paperdoll.json"),
            &paperdoll::serialize(manifest, &parts, &part_exports, target, range)?,
        )?;
    }
    Ok(batch)
}

fn selected_frame(
    manifest: &ProjectManifest,
    selection: &Selection<'_>,
    options: &ExportOptions,
) -> usize {
    let frame = options.frame.unwrap_or(manifest.active_frame);
    if (selection.first..=selection.last).contains(&frame) {
        frame
    } else {
        selection.first
    }
}

pub(super) fn native_map(target: ExportTarget) -> bool {
    matches!(
        target,
        ExportTarget::TiledTmx | ExportTarget::GodotTilemap | ExportTarget::LdtkJson
    )
}

fn animated_media(target: ExportTarget) -> bool {
    matches!(
        target,
        ExportTarget::Gif | ExportTarget::Apng | ExportTarget::Webp
    )
}

fn tag_labels(manifest: &ProjectManifest) -> Vec<String> {
    unique_labels(
        manifest.tags.iter().map(|tag| tag.name.as_str()),
        &["default"],
    )
}

fn sequence_tags<'a>(
    manifest: &ProjectManifest,
    frame: usize,
    tag: Option<usize>,
    labels: &'a [String],
) -> Vec<&'a str> {
    let mut names: Vec<_> = manifest
        .tags
        .iter()
        .enumerate()
        .filter(|&(index, candidate)| {
            (candidate.from..=candidate.to).contains(&frame) && tag.is_none_or(|tag| tag == index)
        })
        .map(|(index, _)| labels[index].as_str())
        .collect();
    if names.is_empty() {
        names.push("default");
    }
    names
}

// Only convert private packed images, never source cels or shared frame-cache entries.
// The editor applies the same conversions after atlas deduplication and extrusion.
fn adapt_engine_maps(
    profile: &ExportProfile,
    manifest: &ProjectManifest,
    normal: &mut Option<RgbaImage>,
    specular: &mut Option<RgbaImage>,
) {
    let target = profile.target;
    let invert_y = match target {
        ExportTarget::GodotTileset | ExportTarget::GodotSpriteframes | ExportTarget::Unity2d => false,
        ExportTarget::UnrealPaper2d => true,
        _ => return, // Generic images preserve the project encoding.
    };
    if let Some(map) = normal {
        if manifest.material_maps.as_ref().is_some_and(|maps| maps.normal_invert_y) != invert_y {
            atlas::flip_normal_y(map.as_mut());
        }
    }
    if matches!(target, ExportTarget::GodotTileset | ExportTarget::GodotSpriteframes)
        && profile.engine_options.godot_canvas_specular == Some(true)
    {
        if let Some(map) = specular {
            godot::pack_canvas_specular(map.as_mut());
        }
    }
}

// A disabled map still leaves scene instances in existing engine projects.
// Keep the compact sync plan and the actual batch on the same set of paths.
fn include_companion(directory: &Path, base: &str, target: ExportTarget, requested: bool) -> FileResult<bool> {
    let suffixes: &[&str] = match target {
        ExportTarget::GodotSpriteframes => &[godot::EMISSION_SCENE_SUFFIX],
        ExportTarget::Unity2d => &["_pbr.prefab", "_pbr.mat"],
        _ => return Ok(false),
    };
    if requested {
        return Ok(true);
    }
    for suffix in suffixes {
        let path = directory.join(format!("{base}{suffix}"));
        match std::fs::symlink_metadata(&path) {
            Ok(_) => return Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(AppError::from(e).at_path(&path)),
        }
    }
    Ok(false)
}

// Keep the last generated contents in the existing engine descriptor, in the
// same transaction as the assets. Unity owns its .meta files, so exclude them.
type AssetFingerprints = BTreeMap<String, String>;

fn fingerprint(bytes: &[u8]) -> String {
    // Stable across platforms and CRLF conversion in a project checkout.
    let mut hash = crate::exporters::FNV1A64_OFFSET;
    for (i, &b) in bytes.iter().enumerate() {
        if b == b'\r' && bytes.get(i + 1) == Some(&b'\n') { continue; }
        hash = crate::exporters::fnv1a64_step(hash, b);
    }
    format!("fnv1a64:{hash:016x}")
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct EngineDescriptor {
    image: Option<String>,
    meta: Option<serde::de::IgnoredAny>,
    lut_image: Option<String>,
    normal_image: Option<String>,
    emission_image: Option<String>,
    specular_image: Option<String>,
    pixelpen_generated: Option<AssetFingerprints>,
}

fn engine_descriptor(path: &Path) -> Option<EngineDescriptor> {
    const LIMIT: u64 = 64 * 1024 * 1024;
    let info = std::fs::symlink_metadata(path).ok()?;
    if !info.is_file() || info.len() > LIMIT { return None; }
    let file = std::fs::File::open(path).ok()?;
    serde_json::from_reader(BufReader::new(file.take(LIMIT))).ok()
}

fn previous_assets(path: &Path) -> Option<AssetFingerprints> {
    // Only a missing or pre-fingerprint descriptor can use legacy recognition.
    // An unreadable or invalid one cannot authorize an automatic replacement.
    if matches!(std::fs::symlink_metadata(path), Err(e) if e.kind() == std::io::ErrorKind::NotFound) {
        return None;
    }
    engine_descriptor(path).map_or_else(|| Some(AssetFingerprints::new()), |record| record.pixelpen_generated)
}

fn stage_descriptor<'a>(
    batch: &mut ExportBatch, name: &str, mut descriptor: serde_json::Value,
    companions: impl Iterator<Item = (&'a str, &'a [u8])>,
) -> FileResult<Option<AssetFingerprints>> {
    let mut assets: AssetFingerprints = companions
        .map(|(name, bytes)| (name.to_owned(), fingerprint(bytes))).collect();
    let previous = if assets.is_empty() {
        // Removing an already retired companion does not invalidate the
        // remaining atlas. Its old ownership marker can stay in the descriptor.
        if matches!(batch.mode, ExportMode::Verify(_))
            && let Some(stored) = previous_assets(&batch.directory.join(name))
            && !stored.is_empty()
        {
            descriptor["pixelpenGenerated"] = serde_json::json!(stored);
        }
        None
    } else {
        let previous = previous_assets(&batch.directory.join(name));
        // A retired Godot scene can disappear independently of the still
        // required SpriteFrames. Compare the descriptor with its old scene
        // marker, but always validate the freshly rendered .tres fingerprint.
        if matches!(batch.mode, ExportMode::Verify(_))
            && let Some(base) = name.strip_suffix(".meta.json")
            && assets.len() == 1 && assets.contains_key(&format!("{base}.tres"))
            && let scene = format!("{base}{}", godot::EMISSION_SCENE_SUFFIX)
            && let Some(stored) = previous.as_ref().and_then(|map| map.get(&scene))
        {
            assets.insert(scene, stored.clone());
        }
        descriptor["pixelpenGenerated"] = serde_json::json!(assets);
        previous
    };
    batch.bytes(name, &crate::exporters::json_bytes(&descriptor)?)?;
    Ok(previous)
}

fn stage_companion(
    batch: &mut ExportBatch, base: &str, name: &str, data: &[u8], requested: bool,
    previous: Option<&AssetFingerprints>,
) -> FileResult<()> {
    batch.bytes(name, data)?;
    // Only an explicitly requested, reviewed overwrite can replace a foreign
    // asset. The version pinned by stage() is checked again at publication.
    let output = batch.outputs.last().ok_or_else(|| Kind::Internal.error("Missing staged output."))?;
    if output.version.is_none() || output.conflict.is_some()
        || (requested && batch.mode.allows_explicit_overwrite())
    {
        return Ok(());
    }
    check_companion(&output.path, base, name, previous, Some(data))
}

// A one-off LUT export can be newer than the saved diffuse preset. Its pixels
// are still indexed even if the LUT has been moved or the importer corrected.
// Resolve all paths from the output plan, never from untrusted JSON filenames.
pub(super) fn engine_outputs_fresh(files: &[PathBuf]) -> bool {
    let mut outputs = None;
    for path in files {
        let Some(name) = path.file_name().and_then(|n| n.to_str()) else { return false };
        let (base, target) = if let Some(base) = name.strip_suffix(".pixelpen.json") {
            (base, ExportTarget::Unity2d)
        } else if let Some(base) = name.strip_suffix(".meta.json") {
            (base, ExportTarget::GodotSpriteframes)
        } else if let Some(base) = name.strip_suffix(".ue_anim.json") {
            (base, ExportTarget::UnrealPaper2d)
        } else {
            continue;
        };
        let names = outputs.get_or_insert_with(|| files.iter()
            .filter_map(|file| file.file_name()?.to_str()).collect::<std::collections::HashSet<_>>());
        let atlas = format!("{base}.png");
        if !names.contains(atlas.as_str()) { continue; }
        let Some(record) = engine_descriptor(path) else { return false };
        // Aseprite splits can include both "coat" and "coat.meta". In that
        // format the image is nested under meta, paired with the full stem.
        if record.image.is_none() && record.meta.is_some()
            && names.contains(format!("{}.png", name.trim_end_matches(".json")).as_str()) {
            continue;
        }
        if record.image.as_deref() != Some(atlas.as_str()) || record.lut_image.is_some() { return false; }
        for (image, suffix) in [
            (&record.normal_image, "n"), (&record.emission_image, "e"), (&record.specular_image, "s"),
        ] {
            if let Some(image) = image
                && (*image != format!("{base}_{suffix}.png") || !names.contains(image.as_str()))
            {
                return false;
            }
        }
        let previous = record.pixelpen_generated.as_ref();
        let check = |name: &str| check_companion(&path.with_file_name(name), base, name, previous, None).is_ok();
        match target {
            ExportTarget::Unity2d => {
                if names.contains(format!("{base}_pbr.prefab").as_str())
                    && !unity::prefab::companion_names(base).iter().all(|name| check(name)) {
                    return false;
                }
                let Some(dir) = path.parent() else { return false };
                if !unity::prefab::matches_preset(
                    dir, base, names, record.normal_image.is_some(),
                    record.emission_image.is_some(), record.specular_image.is_some(),
                ) { return false; }
            }
            ExportTarget::GodotSpriteframes => {
                let frames = format!("{base}.tres");
                // Legacy outputs have no baseline. Expected::render compares
                // those with the full newly rendered SpriteFrames resource.
                if previous.is_some_and(|assets| assets.contains_key(&frames)) && !check(&frames) { return false; }
                let scene = format!("{base}{}", godot::EMISSION_SCENE_SUFFIX);
                if names.contains(scene.as_str()) && !check(&scene) { return false; }
            }
            _ => {}
        }
    }
    true
}

fn check_companion(
    path: &Path, base: &str, name: &str, previous: Option<&AssetFingerprints>,
    rendered: Option<&[u8]>,
) -> FileResult<()> {
    // Long animations can exceed 64 KiB. Never infer ownership from a prefix.
    const LIMIT: u64 = 16 * 1024 * 1024;
    let invalid = || format!("无法核对资源 / Cannot verify engine asset: {}", path.display());
    let info = std::fs::symlink_metadata(path)
        .map_err(|source| AppError::from(source).context(invalid()))?;
    if !info.is_file() || info.len() > LIMIT {
        return Err(Kind::Conflict.error(invalid()));
    }
    let mut bytes = Vec::new();
    std::fs::File::open(path).and_then(|file| file.take(LIMIT + 1).read_to_end(&mut bytes))
        .map_err(|e| AppError::from(e).at_path(path))?;
    let generated = if bytes.len() as u64 > LIMIT {
        false
    } else if name.ends_with(".tres") {
        // Pre-1.7.2 descriptors may already track the scene, but not the
        // SpriteFrames. Only adopt an untracked file if nothing would change.
        match previous.and_then(|assets| assets.get(name)) {
            Some(stored) => *stored == fingerprint(&bytes),
            None => rendered.is_some_and(|data| data == bytes.as_slice()),
        }
    } else if name.ends_with(godot::EMISSION_SCENE_SUFFIX)
        && previous.is_some_and(|assets| assets.len() == 1 && assets.contains_key(&format!("{base}.tres")))
    {
        // A SpriteFrames-only export has never recorded this scene. As with
        // pre-fingerprint exports, require a complete match to our generator.
        std::str::from_utf8(&bytes).is_ok_and(|text| godot::generated_scene(base, text))
    } else if let Some(assets) = previous {
        assets.get(name).is_some_and(|stored| *stored == fingerprint(&bytes))
    } else if let Ok(text) = std::str::from_utf8(&bytes) {
        if name.ends_with(godot::EMISSION_SCENE_SUFFIX) {
            godot::generated_scene(base, text)
        } else {
            unity::prefab::generated_asset(path.parent().ok_or_else(|| Kind::InvalidInput.error("Missing output directory"))?, base, name, text)
        }
    } else {
        false
    };
    if !generated {
        if name.ends_with(".tres") {
            return Err(Kind::Conflict.error(format!(
                "SpriteFrames 已更改或缺少生成记录，本预设未写入。请在导出预设中核对后确认覆盖 / SpriteFrames changed or unverified. Review the export profile to overwrite · {}",
                path.display()
            )));
        }
        return Err(Kind::Conflict.error(format!("输出冲突，无法确认是 PixelPen 生成的资源，已保留原文件 / Unknown engine asset: {}", path.display())));
    }
    Ok(())
}

fn stage_atlas(
    batch: &mut ExportBatch,
    profile: &ExportProfile,
    export: &SheetExport<'_>,
    lut: Option<&PaletteLut>,
) -> FileResult<()> {
    let sheet_size = export.atlas.size();
    let stage_sheet = |batch: &mut ExportBatch, name: &str, image: &RgbaImage| -> FileResult<()> {
        if batch.mode.is_preview() {
            batch.stage(name, Some([sheet_size.w, sheet_size.h]), |_| Ok(()))
        } else {
            batch.png(name, image)
        }
    };
    stage_sheet(batch, &export.image(), &export.atlas.sheet)?;
    if let (Some(name), Some(image)) = (export.normal_image(), &export.atlas.normal_sheet) {
        stage_sheet(batch, &name, image)?;
    }
    if let (Some(name), Some(image)) = (export.emission_image(), &export.atlas.emission_sheet) {
        stage_sheet(batch, &name, image)?;
    }
    if let (Some(name), Some(image)) = (export.specular_image(), &export.atlas.specular_sheet) {
        stage_sheet(batch, &name, image)?;
    }
    if let (Some(name), Some(lut)) = (export.lut_image(), lut) {
        batch.png(&name, lut.image())?;
    }

    let base = export.base;
    match profile.target {
        ExportTarget::GodotSpriteframes => {
            let prefix = profile.engine_options.res_prefix.as_deref();
            let resource = godot::sprite_frames(export, prefix);
            let emission = export.atlas.emission_sheet.is_some();
            let name = format!("{base}{}", godot::EMISSION_SCENE_SUFFIX);
            let scene = if include_companion(&batch.directory, base, profile.target, emission)? {
                let scene = if emission {
                    godot::emission_scene(export, prefix)
                } else {
                    godot::sprite_scene(export, prefix)
                }.ok_or_else(|| Kind::InvalidInput.error("Godot scene has no animation"))?;
                Some(scene)
            } else {
                None
            };
            let frames = format!("{base}.tres");
            let previous = stage_descriptor(
                batch, &format!("{base}.meta.json"), godot::sprite_descriptor(export)?,
                std::iter::once((frames.as_str(), resource.as_slice()))
                    .chain(scene.iter().map(|bytes| (name.as_str(), bytes.as_slice()))),
            )?;
            stage_companion(batch, base, &frames, &resource, true, previous.as_ref())?;
            if let Some(scene) = scene {
                stage_companion(batch, base, &name, &scene, emission, previous.as_ref())?;
            }
        }
        ExportTarget::Unity2d => {
            let ppu = profile.engine_options.ppu;
            let descriptor = unity::descriptor(export, ppu)?;
            let lit = profile.engine_options.unity_urp_lit == Some(true)
                && (export.atlas.normal_sheet.is_some()
                    || export.atlas.emission_sheet.is_some()
                    || export.atlas.specular_sheet.is_some());
            let emission = export.atlas.emission_sheet.is_some();
            let mut files = Vec::new();
            let companion = include_companion(&batch.directory, base, profile.target, lit || emission)?;
            if companion {
                let mut local = Default::default();
                let planned = match &mut batch.mode {
                    ExportMode::Staged(_, created) => created,
                    _ => &mut local,
                };
                files = unity::prefab::build(
                    &batch.directory, export, ppu, lit, emission, planned, &mut batch.unity_dependencies,
                )?;
            }
            unity::prefab::check_extra_textures(
                &batch.directory, export, companion, lit, &mut batch.unity_dependencies,
            )?;
            let previous = stage_descriptor(
                batch, &format!("{base}.pixelpen.json"), descriptor,
                files.iter().filter(|(name, _)| !name.ends_with(".meta"))
                    .map(|(name, contents)| (name.as_str(), contents.as_bytes())),
            )?;
            for (name, contents) in files {
                if name.ends_with(".meta") {
                    batch.bytes(&name, contents.as_bytes())?;
                } else {
                    stage_companion(batch, base, &name, contents.as_bytes(), lit || emission, previous.as_ref())?;
                }
            }
        }
        ExportTarget::UnrealPaper2d => {
            batch.bytes(&format!("{base}.ue_anim.json"), &unreal::animation(export)?)?;
            batch.bytes(&format!("{base}.paper2dsprites"), &unreal::sprites(export)?)?;
        }
        ExportTarget::AsepriteJson => {
            batch.bytes(
                &format!("{base}.json"),
                &aseprite::serialize(export, export.aseprite_format)?,
            )?;
        }
        ExportTarget::PngSheet => {}
        _ => return Err(Kind::Unsupported.error("Unsupported animation atlas target.")),
    }
    Ok(())
}

fn stage_tiles<P: AsRef<[u8]>, T: AsRef<[u32]>>(
    batch: &mut ExportBatch,
    base: &str,
    profile: &ExportProfile,
    manifest: &ProjectManifest,
    renderer: &FrameRenderer<'_, P, T>,
    frame: usize,
    lut: Option<&PaletteLut>,
) -> FileResult<()> {
    let tile_config = &manifest.tile_config;
    let cell = Size {
        w: tile_config.grid_w,
        h: tile_config.grid_h,
    };
    if cell.w == 0 || cell.h == 0 || manifest.width % cell.w != 0 || manifest.height % cell.h != 0 {
        return Err(Kind::InvalidInput.error("The canvas must be exactly divisible by the tile grid size."));
    }
    let topology = tiled::TileTopology::new(
        tile_config.auto_tile_mode,
        manifest.width / cell.w,
        manifest.height / cell.h,
    )?;
    let (mut diffuse, materials) = renderer.frame(frame)?;
    let has_lut = lut.is_some();
    if let Some(lut) = lut {
        lut.encode(&mut diffuse)?;
        batch.png(&format!("{base}_lut.png"), lut.image())?;
    }
    let mut tiles = atlas::pack_tile_materials(
        &diffuse,
        materials.named(),
        cell,
        topology.count,
        &profile.packing_options,
    )?;
    adapt_engine_maps(profile, manifest, &mut tiles.normal_sheet, &mut tiles.specular_sheet);
    batch.png(&format!("{base}.png"), &tiles.sheet)?;
    for (suffix, map) in tiles.named_materials() {
        if let Some(image) = map {
            batch.png(&format!("{base}_{suffix}.png"), image)?;
        }
    }
    match profile.target {
        ExportTarget::GodotTileset => {
            let data = godot::tileset(
                base,
                &tiles,
                &topology,
                profile.engine_options.res_prefix.as_deref(),
                has_lut,
            );
            batch.bytes(&format!("{base}_tileset.tres"), &data)
        }
        ExportTarget::TiledTsx => batch.bytes(
            &format!("{base}.tsx"),
            &tiled::serialize(base, &tiles, &topology, has_lut)?,
        ),
        _ => Err(Kind::Unsupported.error("Unsupported tile target.")),
    }
}

fn stage_media_frame(
    batch: &mut ExportBatch,
    name: &str,
    (diffuse, materials): (RgbaImage, MaterialImages),
    scale: u32,
) -> FileResult<()> {
    batch.png(name, &media::scale(diffuse, scale)?)?;
    let stem = name.strip_suffix(".png").unwrap_or(name);
    for (suffix, map) in materials.into_named() {
        if let Some(image) = map {
            batch.png(
                &format!("{stem}_{suffix}.png"),
                &media::scale(image, scale)?,
            )?;
        }
    }
    Ok(())
}

fn stage_sequence<P: AsRef<[u8]>, T: AsRef<[u32]>>(
    batch: &mut ExportBatch,
    base: &str,
    manifest: &ProjectManifest,
    profile: &ExportProfile,
    selection: &Selection<'_>,
    tag_labels: &[String],
    renderer: &FrameRenderer<'_, P, T>,
    lut: Option<&PaletteLut>,
) -> FileResult<()> {
    for index in selection.first..=selection.last {
        crate::project_io::checkpoint()?;
        batch.range = (index, index);
        let tags = sequence_tags(manifest, index, selection.tag, tag_labels);
        let (mut diffuse, materials) = renderer.frame(index)?;
        if let Some(lut) = lut {
            lut.encode(&mut diffuse)?;
        }
        let diffuse = media::scale(diffuse, profile.packing_options.scale)?;
        let mut maps = Vec::new();
        for (suffix, image) in materials.into_named() {
            if let Some(image) = image {
                maps.push((
                    suffix,
                    media::scale(image, profile.packing_options.scale)?,
                ));
            }
        }
        if tags.len() > 1 && !batch.mode.is_preview() {
            // Overlapping tags share identical scaled frame pixels; encode once.
            let mut diffuse_png = Vec::new();
            media::write_png(&mut diffuse_png, &diffuse)?;
            let diffuse_size = [diffuse.width(), diffuse.height()];
            let mut map_pngs = Vec::with_capacity(maps.len());
            for (suffix, image) in &maps {
                let mut png = Vec::new();
                media::write_png(&mut png, image)?;
                map_pngs.push((*suffix, [image.width(), image.height()], png));
            }
            for tag in tags {
                let name = media::sequence_name(base, tag, index + 1);
                batch.stage(&name, Some(diffuse_size), |file| {
                    file.write_all(&diffuse_png).map_err(Into::into)
                })?;
                let stem = name
                    .strip_suffix(".png")
                    .ok_or_else(|| Kind::Internal.error("Invalid PNG sequence name."))?;
                for (suffix, size, png) in &map_pngs {
                    batch.stage(&format!("{stem}_{suffix}.png"), Some(*size), |file| {
                        file.write_all(png).map_err(Into::into)
                    })?;
                }
            }
        } else {
            for tag in tags {
                let name = media::sequence_name(base, tag, index + 1);
                batch.png(&name, &diffuse)?;
                let stem = name
                    .strip_suffix(".png")
                    .ok_or_else(|| Kind::Internal.error("Invalid PNG sequence name."))?;
                for (suffix, image) in &maps {
                    batch.png(&format!("{stem}_{suffix}.png"), image)?;
                }
            }
        }
    }
    batch.range = (selection.first, selection.last);
    if let Some(lut) = lut {
        let base = if let Some(tag) = selection.tag {
            append_suffix(base, Some(&tag_labels[tag]))
        } else {
            base.into()
        };
        batch.png(&format!("{base}_lut.png"), lut.image())?;
    }
    Ok(())
}

fn stage_animation<P: AsRef<[u8]>, T: AsRef<[u32]>>(
    batch: &mut ExportBatch,
    base: &str,
    manifest: &ProjectManifest,
    profile: &ExportProfile,
    selection: &Selection<'_>,
    renderer: &FrameRenderer<'_, P, T>,
) -> FileResult<()> {
    let (order, plays) = if let Some(tag) = selection.tag {
        let mut clip = clips(manifest, selection.first, selection.last, Some(tag))
            .into_iter().next().ok_or_else(|| Kind::CorruptProject.error("Missing animation tag."))?;
        // An explicit one-play count overrides a saved loop flag. A one-shot
        // ping-pong ends on its first pose, just as in the editor preview.
        if clip.plays == 1
            && clip.direction == crate::schema::AnimationDirection::Pingpong
            && clip.frame_indices.last() != Some(&clip.from)
        {
            clip.frame_indices.push(clip.from);
        }
        (
            clip.frame_indices
                .into_iter()
                .map(|index| index + selection.first)
                .collect::<Vec<_>>(),
            clip.plays,
        )
    } else {
        ((selection.first..=selection.last).collect(), manifest.metadata.animation_plays.unwrap_or(0))
    };
    let plays = media::PlayCount(plays);
    // Preview skips the writer. Check the effective count before staging either format.
    if profile.target == ExportTarget::Gif {
        plays.gif()?;
    } else if profile.target == ExportTarget::Webp {
        plays.webp()?;
    }
    let durations: Vec<_> = order
        .iter()
        .map(|&index| manifest.frames[index].duration_ms)
        .collect();
    let frames = order
        .into_iter()
        .map(|index| media::scale(renderer.diffuse(index)?, profile.packing_options.scale));
    let extension = match profile.target {
        ExportTarget::Gif => "gif",
        ExportTarget::Apng => "apng",
        _ => "webp",
    };
    let size = media::frame_size(manifest.width, manifest.height, profile.packing_options.scale)?;
    batch.stage(&format!("{base}.{extension}"), Some([size.w, size.h]), |file| {
        match profile.target {
            ExportTarget::Gif => media::write_gif(file, &durations, frames, plays),
            ExportTarget::Apng => media::write_apng(file, &durations, frames, plays),
            _ => media::write_webp(file, &durations, frames, plays),
        }
    })
}

fn selections<'a>(
    manifest: &'a ProjectManifest,
    split: LayerSplit,
    (first, last): (usize, usize),
    tag_labels: &[String],
    parts: &[paperdoll::Part<'a>],
) -> Vec<Selection<'a>> {
    match split {
        LayerSplit::ByTopLevelLayer => {
            let layers: Vec<_> = manifest
                .layers
                .iter()
                .filter(|layer| {
                    layer.parent_id.is_none()
                        && layer.visible
                        && layer.kind != LayerKind::Reference
                        && layer.clipping_mask != Some(true)
                })
                .collect();
            let labels = unique_labels(layers.iter().map(|layer| layer.name.as_str()), &[]);
            layers
                .into_iter()
                .zip(labels)
                .map(|(layer, label)| Selection {
                    layer: Some(&layer.id),
                    slot: None,
                    suffix: Some(label),
                    tag: None,
                    first,
                    last,
                })
                .collect()
        }
        LayerSplit::ByTag => {
            let selections: Vec<_> = manifest
                .tags
                .iter()
                .enumerate()
                .filter_map(|(i, tag)| {
                    let start = first.max(tag.from);
                    let end = last.min(tag.to);
                    (start <= end).then(|| Selection {
                        layer: None,
                        slot: None,
                        suffix: Some(tag_labels[i].clone()),
                        tag: Some(i),
                        first: start,
                        last: end,
                    })
                })
                .collect();
            if selections.is_empty() {
                vec![Selection {
                    layer: None,
                    slot: None,
                    suffix: None,
                    tag: None,
                    first,
                    last,
                }]
            } else {
                selections
            }
        }
        LayerSplit::Merged => vec![Selection {
            layer: None,
            slot: None,
            suffix: None,
            tag: None,
            first,
            last,
        }],
        LayerSplit::BySlotItem => parts
            .iter()
            .map(|part| Selection {
                layer: Some(&part.layer.id),
                slot: part.slot.map(|slot| slot.id.as_str()),
                suffix: Some(part.label.clone()),
                tag: None,
                first,
                last,
            })
            .collect(),
    }
}

fn profile_selections<'a>(
    manifest: &'a ProjectManifest,
    profile: &ExportProfile,
    range: (usize, usize),
    tag_labels: &[String],
    parts: &[paperdoll::Part<'a>],
) -> Vec<Selection<'a>> {
    let mut selected = selections(
        manifest,
        profile.packing_options.layer_split,
        range,
        tag_labels,
        parts,
    );
    if native_map(profile.target) {
        selected.retain(|selection| {
            manifest.layers.iter().any(|layer| {
                layer.kind == LayerKind::Tilemap
                    && selection
                        .layer
                        .is_none_or(|root| crate::exporters::under_layer(manifest, layer, root))
            })
        });
    }
    selected
}

fn variants<'a>(
    manifest: &'a ProjectManifest,
    options: &'a ExportOptions,
) -> FileResult<Vec<(Option<&'a str>, Option<String>)>> {
    if let Some(id) = &options.variant_id {
        if options.palette_mode != PaletteMode::Diffuse {
            return Err(Kind::InvalidInput.error("Select a variant with diffuse mode, or choose variants or LUT mode."));
        }
        if !manifest
            .palette_variants
            .iter()
            .any(|variant| &variant.id == id)
        {
            return Err(Kind::InvalidInput.error(format!("Palette variant {id:?} does not exist.")));
        }
        return Ok(vec![(Some(id), None)]);
    }
    let mut exports = vec![(None, None)];
    if options.palette_mode == PaletteMode::Variants {
        let labels = unique_labels(
            manifest
                .palette_variants
                .iter()
                .map(|variant| variant.name.as_str()),
            &[],
        );
        exports.extend(
            manifest
                .palette_variants
                .iter()
                .zip(labels)
                .map(|(variant, label)| (Some(variant.id.as_str()), Some(label))),
        );
    }
    Ok(exports)
}

pub(super) fn profile_location(
    manifest: &ProjectManifest,
    profile: &ExportProfile,
    path: Option<&Path>,
) -> FileResult<(PathBuf, String)> {
    let directory = resolve_directory(&profile.output_dir, path)?;
    let base = if profile.base_name.is_empty() {
        let name = path
            .and_then(Path::file_stem)
            .and_then(|name| name.to_str())
            .unwrap_or(&manifest.name);
        safe_component(name, "pixelpen")
    } else {
        profile.base_name.clone()
    };
    validate_component(&base)?;
    Ok((directory, base))
}

pub(crate) fn expected_files<P: AsRef<[u8]>>(
    project: &Project<P>,
    profile: &ExportProfile,
    path: Option<&Path>,
) -> FileResult<Vec<PathBuf>> {
    output_paths(project, profile, path, &ExportOptions::default())
}

/// Claim names even if an importer or an existing asset will prevent publication.
/// This also covers one-off exports, which used to lose all claims on a failed preview.
pub(super) fn output_paths<P: AsRef<[u8]>>(
    project: &Project<P>,
    profile: &ExportProfile,
    path: Option<&Path>,
    options: &ExportOptions,
) -> FileResult<Vec<PathBuf>> {
    let view = project.manifest.sprite_view();
    let manifest = view.as_ref().unwrap_or(&project.manifest);
    let (directory, base) = profile_location(manifest, profile, path)?;
    let labels = tag_labels(manifest);
    let split = profile.packing_options.layer_split;
    let parts = if split == LayerSplit::BySlotItem {
        paperdoll::parts(manifest)?
    } else {
        Vec::new()
    };
    let last = manifest.frames.len().checked_sub(1)
        .ok_or_else(|| Kind::CorruptProject.error("The project contains no frames."))?;
    let range = options.frame.map(|frame| (frame, frame)).unwrap_or((0, last));
    if range.1 >= manifest.frames.len() {
        return Err(Kind::InvalidInput.error(format!("Frame {} does not exist.", range.1)));
    }
    let selections = profile_selections(manifest, profile, range, &labels, &parts);
    if selections.is_empty() {
        return Err(Kind::InvalidInput.error("导出预设没有可用图层。"));
    }
    let maps = manifest.effective_material_maps();
    let map_suffixes = [
        ("n", maps.normal_enabled),
        ("e", maps.emission_enabled),
        ("s", maps.specular_enabled),
    ];
    let mut names = Vec::new();
    let indexed = options.palette_mode == PaletteMode::Lut;
    let prefixes: Vec<_> = variants(manifest, options)?.into_iter()
        .map(|(_, label)| append_suffix(&base, label.as_deref())).collect();
    for (variant_base, selection) in prefixes.iter().flat_map(|prefix| {
        selections.iter().map(move |selection| (prefix, selection))
    }) {
        let stem = append_suffix(variant_base, selection.suffix.as_deref());
        let mut sheet = |stem: &str| {
            names.push(format!("{stem}.png"));
            for (suffix, enabled) in map_suffixes {
                if enabled {
                    names.push(format!("{stem}_{suffix}.png"));
                }
            }
        };
        match profile.target {
            ExportTarget::Gif => names.push(format!("{stem}.gif")),
            ExportTarget::Apng => names.push(format!("{stem}.apng")),
            ExportTarget::Webp => names.push(format!("{stem}.webp")),
            ExportTarget::PngSequence => {
                let prefix = if selection.tag.is_some() {
                    variant_base
                } else {
                    &stem
                };
                for index in selection.first..=selection.last {
                    for tag in sequence_tags(manifest, index, selection.tag, &labels) {
                        let name = media::sequence_name(prefix, tag, index + 1);
                        sheet(name.strip_suffix(".png").ok_or_else(|| Kind::Internal.error("Invalid PNG sequence name."))?);
                    }
                }
                if indexed {
                    names.push(format!("{stem}_lut.png"));
                }
            }
            target if native_map(target) => {
                let frame = selected_frame(manifest, selection, options);
                let map = MapExport::new(project, profile, &stem, frame, selection.layer)?;
                names.extend(map.files().map(str::to_owned));
            }
            target => {
                sheet(&stem);
                if indexed {
                    names.push(format!("{stem}_lut.png"));
                }
                let lit = target == ExportTarget::Unity2d && profile.engine_options.unity_urp_lit == Some(true)
                    && (maps.normal_enabled || maps.emission_enabled || maps.specular_enabled);
                // If inspection fails, reserve the possible companion too. The
                // actual export will surface the error before publishing anything.
                let companion = include_companion(&directory, &stem, target, maps.emission_enabled || lit)
                    .unwrap_or(true);
                let descriptors: &[&str] = match target {
                    ExportTarget::GodotSpriteframes if companion => {
                        &[".tres", ".meta.json", godot::EMISSION_SCENE_SUFFIX]
                    }
                    ExportTarget::GodotSpriteframes => &[".tres", ".meta.json"],
                    ExportTarget::GodotTileset => &["_tileset.tres"],
                    ExportTarget::Unity2d => &[".pixelpen.json"],
                    ExportTarget::UnrealPaper2d => &[".ue_anim.json", ".paper2dsprites"],
                    ExportTarget::AsepriteJson => &[".json"],
                    ExportTarget::TiledTsx => &[".tsx"],
                    _ => &[],
                };
                names.extend(descriptors.iter().map(|suffix| format!("{stem}{suffix}")));
                if target == ExportTarget::Unity2d && companion {
                    names.extend(unity::prefab::output_names(&stem, maps.emission_enabled, lit && maps.normal_enabled));
                    if indexed {
                        names.push(format!("{stem}_lut.png.meta"));
                    }
                }
            }
        }
    }
    if split == LayerSplit::BySlotItem {
        names.push(format!("{base}.paperdoll.json"));
    }
    // The base was validated and all labels are sanitized. Stage validates the
    // final components. A too-long companion must not free a valid atlas name.
    Ok(names.into_iter().map(|name| directory.join(name)).collect())
}

pub(crate) fn max_atlas_memory_with_cache<P: AsRef<[u8]>>(
    project: &Project<P>,
    cache: &RenderCache,
) -> Result<u64, String> {
    if let Some(view) = project.manifest.sprite_view() {
        // Sprite view alters visibility; use a dedicated cache so entries never
        // alias the caller's un-filtered project cache.
        let view_cache = RenderCache::default();
        return measure_atlas_memory(&project.with_manifest(view), &view_cache);
    }
    measure_atlas_memory(project, cache)
}

fn measure_atlas_memory<P: AsRef<[u8]>, T: AsRef<[u32]>>(
    project: &Project<P, T>,
    cache: &RenderCache,
) -> Result<u64, String> {
    use crate::schema::{EngineOptions, PackingLayout, PackingOptions};

    let default = ExportProfile {
        id: "lint".into(),
        name: "默认图集".into(),
        target: ExportTarget::PngSheet,
        output_dir: ".".into(),
        base_name: String::new(),
        packing_options: PackingOptions {
            layout: PackingLayout::Packed,
            pot: false,
            square: None,
            columns: None,
            trim: true,
            padding: 1,
            extrude: 0,
            dedup: true,
            layer_split: LayerSplit::Merged,
            scale: 1,
        },
        engine_options: EngineOptions::default(),
        auto_sync_on_save: false,
    };
    let manifest = &project.manifest;
    let profiles: Vec<_> = manifest
        .export_profiles
        .iter()
        .filter(|profile| {
            !animated_media(profile.target) && profile.target != ExportTarget::PngSequence
        })
        .collect();
    let profiles = if profiles.is_empty() {
        vec![&default]
    } else {
        profiles
    };
    let labels = tag_labels(manifest);
    let mut max = 0;
    for profile in profiles {
        let parts = if profile.packing_options.layer_split == LayerSplit::BySlotItem {
            paperdoll::parts(manifest)?
        } else {
            Vec::new()
        };
        for selection in profile_selections(
            manifest,
            profile,
            (0, manifest.frames.len() - 1),
            &labels,
            &parts,
        ) {
            if native_map(profile.target) {
                let frame = selected_frame(manifest, &selection, &ExportOptions::default());
                let map = MapExport::new(project, profile, "lint", frame, selection.layer)?;
                max = max.max(map.texture_memory(&profile.packing_options)?);
                continue;
            }
            let renderer = match (selection.slot, selection.layer) {
                (Some(slot), Some(item)) => FrameRenderer::slot_item(project, slot, item, None),
                _ => FrameRenderer::new(project, selection.layer, None),
            }
            .with_cache(cache);
            if matches!(
                profile.target,
                ExportTarget::TiledTsx | ExportTarget::GodotTileset
            ) {
                let frame = selected_frame(manifest, &selection, &ExportOptions::default());
                let (image, materials) = renderer.frame(frame)?;
                let grid = &manifest.tile_config;
                if grid.grid_w == 0 || grid.grid_h == 0 {
                    return Err("瓦片网格尺寸无效。".into());
                }
                let topology = tiled::TileTopology::new(
                    grid.auto_tile_mode,
                    manifest.width / grid.grid_w,
                    manifest.height / grid.grid_h,
                )?;
                let sheet = atlas::pack_tile_materials(
                    &image,
                    materials.named(),
                    Size {
                        w: grid.grid_w,
                        h: grid.grid_h,
                    },
                    topology.count,
                    &profile.packing_options,
                )?;
                let channels = 1 + sheet
                    .named_materials()
                    .iter()
                    .filter(|(_, image)| image.is_some())
                    .count() as u64;
                max = max.max(
                    u64::from(sheet.sheet.width()) * u64::from(sheet.sheet.height()) * 4 * channels,
                );
                continue;
            }
            let mut builder = AtlasBuilder::new(&profile.packing_options)?;
            for index in selection.first..=selection.last {
                let (diffuse, materials) = renderer.frame(index)?;
                builder.push_materials(index, diffuse, materials)?;
            }
            max = max.max(builder.memory_bytes()?);
        }
    }
    Ok(max)
}
