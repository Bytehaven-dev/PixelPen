use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Instant, SystemTime};

use base64::{engine::general_purpose::STANDARD, Engine};
use image::RgbaImage;
use serde::Serialize;
use tauri::ipc::Request;
use tempfile::{NamedTempFile, TempPath};

use crate::atlas::{self, AtlasBuilder, FrameRenderer, MaterialImages, PaletteLut, Size};
use crate::exporters::{
    aseprite, godot, media, paperdoll, tiled, tilemap::MapExport, unity, unreal,
};
use crate::exporters::{clips, ExportOptions, PaletteMode, SheetExport};
use crate::project_io::{copy_request_body, decode_project_packet, open_project, run_file};
use crate::schema::{
    BatchSyncEntry, BatchSyncReport, BatchSyncStatus, ExportProfile, ExportTarget, LayerKind,
    LayerSplit, Project, ProjectManifest, WorkspaceAssetKind, WorkspaceProfile,
    WorkspaceSyncStatus,
};

static EXPORT_LOCK: Mutex<()> = Mutex::new(());

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub profile_id: String,
    pub profile_name: String,
    pub success: bool,
    pub elapsed_ms: u64,
    pub files: Vec<String>,
    pub error: Option<String>,
}

pub fn run_profile<P: AsRef<[u8]>>(
    project: &Project<P>,
    profile: &ExportProfile,
    project_path: Option<&Path>,
    options: &ExportOptions,
) -> ExportResult {
    let _guard = EXPORT_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    execute_profile(project, profile, project_path, options)
}

pub fn run_profiles<'p, P: AsRef<[u8]>>(
    project: &Project<P>,
    profiles: impl IntoIterator<Item = &'p ExportProfile>,
    project_path: Option<&Path>,
    options: &ExportOptions,
) -> Vec<ExportResult> {
    let _guard = EXPORT_LOCK
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    profiles
        .into_iter()
        .map(|profile| execute_profile(project, profile, project_path, options))
        .collect()
}

fn execute_profile<P: AsRef<[u8]>>(
    project: &Project<P>,
    profile: &ExportProfile,
    project_path: Option<&Path>,
    options: &ExportOptions,
) -> ExportResult {
    let start = Instant::now();
    let mut files = Vec::new();
    let outcome = prepare_batch(project, profile, project_path, options)
        .and_then(|batch| batch.publish(&mut files));
    ExportResult {
        profile_id: profile.id.clone(),
        profile_name: profile.name.clone(),
        success: outcome.is_ok(),
        elapsed_ms: start.elapsed().as_millis() as u64,
        files,
        error: outcome.err(),
    }
}

pub(crate) struct ExportBatch {
    directory: PathBuf,
    names: HashSet<String>,
    pending: Vec<(PathBuf, TempPath)>,
}

impl ExportBatch {
    fn stage(
        &mut self,
        name: &str,
        write: impl FnOnce(&mut File) -> Result<(), String>,
    ) -> Result<(), String> {
        validate_component(name)?;
        if !self.names.insert(name.to_lowercase()) {
            return Err(format!("The export would write {name} more than once."));
        }
        let path = self.directory.join(name);
        match fs::metadata(&path) {
            Ok(info) if !info.is_file() => {
                return Err(format!("{} is already a directory.", path.display()))
            }
            Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                return Err(format!("Could not inspect {}: {error}", path.display()));
            }
            _ => {}
        }
        let mut temp = NamedTempFile::new_in(&self.directory)
            .map_err(|error| format!("Could not stage {}: {error}", path.display()))?;
        write(temp.as_file_mut()).map_err(|error| format!("{}: {error}", path.display()))?;
        temp.as_file()
            .sync_all()
            .map_err(|error| format!("Could not flush {}: {error}", path.display()))?;
        self.pending.push((path, temp.into_temp_path()));
        Ok(())
    }

    pub(crate) fn png(&mut self, name: &str, png: &RgbaImage) -> Result<(), String> {
        self.stage(name, |file| media::write_png(file, png))
    }

    pub(crate) fn bytes(&mut self, name: &str, value: &[u8]) -> Result<(), String> {
        self.stage(name, |file| {
            file.write_all(value).map_err(|error| error.to_string())
        })
    }

    fn previous_version(&self, path: &Path) -> Result<Option<TempPath>, String> {
        let mut source = match File::open(path) {
            Ok(source) => source,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(format!(
                    "Could not open {} for backup: {error}",
                    path.display()
                ))
            }
        };
        let backup = (|| -> io::Result<_> {
            let mut backup = NamedTempFile::new_in(&self.directory)?;
            io::copy(&mut source, backup.as_file_mut())?;
            backup.as_file().sync_all()?;
            Ok(backup.into_temp_path())
        })()
        .map_err(|error| format!("Could not back up {}: {error}", path.display()))?;
        Ok(Some(backup))
    }

    fn publish(self, files: &mut Vec<String>) -> Result<(), String> {
        // Prepare both versions before touching any destination paths. The
        // staged list puts image dependencies before their descriptors.
        let backups: Vec<_> = self
            .pending
            .iter()
            .map(|(path, _)| self.previous_version(path))
            .collect::<Result<_, _>>()?;
        let mut published = Vec::new();
        for ((path, temporary), backup) in self.pending.into_iter().zip(backups) {
            if let Err(error) = temporary.persist(&path) {
                let mut message = format!("Could not publish {}: {}", path.display(), error.error);
                rollback(published, files, &mut message);
                return Err(message);
            }
            published.push((path, backup));
        }
        files.extend(
            published
                .into_iter()
                .map(|(path, _)| path.display().to_string()),
        );
        Ok(())
    }
}

fn rollback(
    published: Vec<(PathBuf, Option<TempPath>)>,
    files: &mut Vec<String>,
    message: &mut String,
) {
    for (path, backup) in published.into_iter().rev() {
        let result = if let Some(backup) = backup {
            backup.persist(&path).map_err(|error| error.error)
        } else {
            fs::remove_file(&path)
        };
        if let Err(error) = result {
            let path = path.display().to_string();
            message.push_str(&format!("\nCould not restore {path}: {error}"));
            files.push(path);
        }
    }
}

struct Selection<'a> {
    layer: Option<&'a str>,
    slot: Option<&'a str>,
    suffix: Option<String>,
    tag: Option<usize>,
    first: usize,
    last: usize,
}

fn prepare_batch<P: AsRef<[u8]>>(
    project: &Project<P>,
    profile: &ExportProfile,
    project_path: Option<&Path>,
    options: &ExportOptions,
) -> Result<ExportBatch, String> {
    atlas::validate_options(&profile.packing_options)?;
    let manifest = &project.manifest;
    manifest.validated_buffers()?;
    let range = options
        .frame
        .map(|frame| (frame, frame))
        .unwrap_or((0, manifest.frames.len() - 1));
    if range.1 >= manifest.frames.len() {
        return Err(format!("Frame {} does not exist.", range.1));
    }
    let (output_dir, base) = profile_location(manifest, profile, project_path)?;

    let tag_labels = tag_labels(manifest);
    let split = profile.packing_options.layer_split;
    let parts = if split == LayerSplit::BySlotItem {
        paperdoll::parts(manifest)
    } else {
        Vec::new()
    };
    let selections = profile_selections(manifest, profile, range, &tag_labels, &parts);
    if selections.is_empty() {
        return Err("There are no visible top-level layers to export.".into());
    }
    let variants = variants(manifest, options)?;
    let target = profile.target;
    if options.palette_mode == PaletteMode::Lut && animated_media(target) {
        return Err(
            "Animated media does not support palette-index frames and a separate shader LUT."
                .into(),
        );
    }
    if native_map(target)
        && (split == LayerSplit::BySlotItem
            || options.palette_mode != PaletteMode::Diffuse
            || options.variant_id.is_some())
    {
        return Err("原生地图导出使用原色瓦片和常规图层拆分。".into());
    }

    fs::create_dir_all(&output_dir)
        .map_err(|error| format!("Could not create {}: {error}", output_dir.display()))?;
    let mut batch = ExportBatch {
        directory: output_dir,
        names: HashSet::new(),
        pending: Vec::new(),
    };
    let mut part_exports = Vec::new();
    for (variant, variant_label) in variants {
        let variant_base = append_suffix(&base, variant_label.as_deref());
        for selection in &selections {
            let export_base = append_suffix(&variant_base, selection.suffix.as_deref());
            let start = batch.pending.len();
            let use_frame = selected_frame(manifest, selection, options);
            if native_map(target) {
                MapExport::new(project, profile, &export_base, use_frame, selection.layer)?
                    .stage(&mut batch, project, profile)?;
                continue;
            }
            let renderer = match (selection.slot, selection.layer) {
                (Some(slot), Some(item)) => FrameRenderer::slot_item(project, slot, item, variant),
                _ => FrameRenderer::new(project, selection.layer, variant),
            };
            let lut = (options.palette_mode == PaletteMode::Lut)
                .then(|| PaletteLut::new(manifest))
                .transpose()?;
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
                        let (mut image, mut materials) = renderer.frame(index)?;
                        if let Some(lut) = lut.as_ref() {
                            lut.encode(&mut image)?;
                        }
                        if target == ExportTarget::UnrealPaper2d {
                            if let Some(normal) = &mut materials.normal {
                                normal
                                    .pixels_mut()
                                    .filter(|pixel| pixel[3] != 0)
                                    .for_each(|pixel| pixel[1] = 255 - pixel[1]);
                            }
                        }
                        builder.push_materials(index, image, materials)?;
                    }
                    let atlas = builder.finish()?;
                    let clips = clips(manifest, selection.first, selection.last, selection.tag);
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
                    let files = batch.pending[start..]
                        .iter()
                        .filter_map(|(path, _)| {
                            path.file_name()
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

fn native_map(target: ExportTarget) -> bool {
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

fn stage_atlas(
    batch: &mut ExportBatch,
    profile: &ExportProfile,
    export: &SheetExport<'_>,
    lut: Option<&PaletteLut>,
) -> Result<(), String> {
    batch.png(&export.image(), &export.atlas.sheet)?;
    if let (Some(name), Some(image)) = (export.normal_image(), &export.atlas.normal_sheet) {
        batch.png(&name, image)?;
    }
    if let (Some(name), Some(image)) = (export.emission_image(), &export.atlas.emission_sheet) {
        batch.png(&name, image)?;
    }
    if let (Some(name), Some(image)) = (export.specular_image(), &export.atlas.specular_sheet) {
        batch.png(&name, image)?;
    }
    if let (Some(name), Some(lut)) = (export.lut_image(), lut) {
        batch.png(&name, lut.image())?;
    }

    let base = export.base;
    match profile.target {
        ExportTarget::GodotSpriteframes => {
            let resource =
                godot::sprite_frames(export, profile.engine_options.res_prefix.as_deref());
            batch.bytes(
                &format!("{base}.meta.json"),
                &godot::sprite_metadata(export)?,
            )?;
            batch.bytes(&format!("{base}.tres"), &resource)?;
        }
        ExportTarget::Unity2d => batch.bytes(
            &format!("{base}.pixelpen.json"),
            &unity::serialize(export, profile.engine_options.ppu)?,
        )?,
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
        _ => unreachable!("other targets are dispatched before packing an animation atlas"),
    }
    Ok(())
}

fn stage_tiles<P: AsRef<[u8]>>(
    batch: &mut ExportBatch,
    base: &str,
    profile: &ExportProfile,
    manifest: &ProjectManifest,
    renderer: &FrameRenderer<'_, P>,
    frame: usize,
    lut: Option<&PaletteLut>,
) -> Result<(), String> {
    let tile_config = &manifest.tile_config;
    let cell = Size {
        w: tile_config.grid_w,
        h: tile_config.grid_h,
    };
    if cell.w == 0 || cell.h == 0 || manifest.width % cell.w != 0 || manifest.height % cell.h != 0 {
        return Err("The canvas must be exactly divisible by the tile grid size.".into());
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
    let tiles = atlas::pack_tile_materials(
        &diffuse,
        materials.named(),
        cell,
        topology.count,
        &profile.packing_options,
    )?;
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
        _ => unreachable!(),
    }
}

fn stage_media_frame(
    batch: &mut ExportBatch,
    name: &str,
    (diffuse, materials): (RgbaImage, MaterialImages),
    scale: u32,
) -> Result<(), String> {
    batch.png(name, &media::scale(diffuse, scale)?)?;
    let stem = name.strip_suffix(".png").unwrap_or(name);
    for (suffix, map) in materials.named() {
        if let Some(image) = map {
            batch.png(
                &format!("{stem}_{suffix}.png"),
                &media::scale(image.clone(), scale)?,
            )?;
        }
    }
    Ok(())
}

fn stage_sequence<P: AsRef<[u8]>>(
    batch: &mut ExportBatch,
    base: &str,
    manifest: &ProjectManifest,
    profile: &ExportProfile,
    selection: &Selection<'_>,
    tag_labels: &[String],
    renderer: &FrameRenderer<'_, P>,
    lut: Option<&PaletteLut>,
) -> Result<(), String> {
    for index in selection.first..=selection.last {
        let (mut diffuse, materials) = renderer.frame(index)?;
        if let Some(lut) = lut {
            lut.encode(&mut diffuse)?;
        }
        let diffuse = media::scale(diffuse, profile.packing_options.scale)?;
        let mut maps = Vec::new();
        for (suffix, image) in materials.named() {
            if let Some(image) = image {
                maps.push((
                    suffix,
                    media::scale(image.clone(), profile.packing_options.scale)?,
                ));
            }
        }
        for tag in sequence_tags(manifest, index, selection.tag, tag_labels) {
            let name = media::sequence_name(base, tag, index + 1);
            batch.png(&name, &diffuse)?;
            for (suffix, image) in &maps {
                batch.png(
                    &format!("{}_{suffix}.png", name.strip_suffix(".png").unwrap()),
                    image,
                )?;
            }
        }
    }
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

fn stage_animation<P: AsRef<[u8]>>(
    batch: &mut ExportBatch,
    base: &str,
    manifest: &ProjectManifest,
    profile: &ExportProfile,
    selection: &Selection<'_>,
    renderer: &FrameRenderer<'_, P>,
) -> Result<(), String> {
    let (order, looping) = if let Some(tag) = selection.tag {
        let clip = clips(manifest, selection.first, selection.last, Some(tag)).remove(0);
        (
            clip.frame_indices
                .into_iter()
                .map(|index| index + selection.first)
                .collect::<Vec<_>>(),
            clip.looping,
        )
    } else {
        ((selection.first..=selection.last).collect(), true)
    };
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
    batch.stage(&format!("{base}.{extension}"), |file| {
        match profile.target {
            ExportTarget::Gif => media::write_gif(file, &durations, frames, looping),
            ExportTarget::Apng => media::write_apng(file, &durations, frames, looping),
            _ => media::write_webp(file, &durations, frames, looping),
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
                    layer.parent_id.is_none() && layer.visible && layer.kind != LayerKind::Reference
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
) -> Result<Vec<(Option<&'a str>, Option<String>)>, String> {
    if let Some(id) = &options.variant_id {
        if options.palette_mode != PaletteMode::Diffuse {
            return Err(
                "Select a variant with diffuse mode, or choose variants or LUT mode.".into(),
            );
        }
        if !manifest
            .palette_variants
            .iter()
            .any(|variant| &variant.id == id)
        {
            return Err(format!("Palette variant {id:?} does not exist."));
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

fn profile_location(
    manifest: &ProjectManifest,
    profile: &ExportProfile,
    path: Option<&Path>,
) -> Result<(PathBuf, String), String> {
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

fn expected_files<P: AsRef<[u8]>>(
    project: &Project<P>,
    profile: &ExportProfile,
    path: &Path,
) -> Result<Vec<PathBuf>, String> {
    let manifest = &project.manifest;
    let (directory, base) = profile_location(manifest, profile, Some(path))?;
    let labels = tag_labels(manifest);
    let split = profile.packing_options.layer_split;
    let parts = if split == LayerSplit::BySlotItem {
        paperdoll::parts(manifest)
    } else {
        Vec::new()
    };
    let selections = profile_selections(
        manifest,
        profile,
        (0, manifest.frames.len() - 1),
        &labels,
        &parts,
    );
    if selections.is_empty() {
        return Err("导出预设没有可用图层。".into());
    }
    let maps = manifest.effective_material_maps();
    let map_suffixes = [
        ("n", maps.normal_enabled),
        ("e", maps.emission_enabled),
        ("s", maps.specular_enabled),
    ];
    let mut names = Vec::new();
    for selection in selections {
        let stem = append_suffix(&base, selection.suffix.as_deref());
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
                let stem = if selection.tag.is_some() {
                    &base
                } else {
                    &stem
                };
                for index in selection.first..=selection.last {
                    for tag in sequence_tags(manifest, index, selection.tag, &labels) {
                        let name = media::sequence_name(stem, tag, index + 1);
                        sheet(name.strip_suffix(".png").unwrap());
                    }
                }
            }
            target if native_map(target) => {
                let frame = selected_frame(manifest, &selection, &ExportOptions::default());
                let map = MapExport::new(project, profile, &stem, frame, selection.layer)?;
                names.extend(map.files().map(str::to_owned));
            }
            target => {
                sheet(&stem);
                let descriptors: &[&str] = match target {
                    ExportTarget::GodotSpriteframes => &[".tres", ".meta.json"],
                    ExportTarget::GodotTileset => &["_tileset.tres"],
                    ExportTarget::Unity2d => &[".pixelpen.json"],
                    ExportTarget::UnrealPaper2d => &[".ue_anim.json", ".paper2dsprites"],
                    ExportTarget::AsepriteJson => &[".json"],
                    ExportTarget::TiledTsx => &[".tsx"],
                    _ => &[],
                };
                names.extend(descriptors.iter().map(|suffix| format!("{stem}{suffix}")));
            }
        }
    }
    if split == LayerSplit::BySlotItem {
        names.push(format!("{base}.paperdoll.json"));
    }
    names
        .into_iter()
        .map(|name| {
            validate_component(&name)?;
            Ok(directory.join(name))
        })
        .collect()
}

fn profile_fresh<P: AsRef<[u8]>>(
    project: &Project<P>,
    profile: &ExportProfile,
    path: &Path,
    source_time: SystemTime,
) -> bool {
    expected_files(project, profile, path).is_ok_and(|files| files_fresh(&files, source_time))
}

fn files_fresh(files: &[PathBuf], source_time: SystemTime) -> bool {
    !files.is_empty()
        && files.iter().all(|path| {
            fs::metadata(path).is_ok_and(|metadata| {
                metadata.is_file() && metadata.modified().is_ok_and(|time| time >= source_time)
            })
        })
}

/// Preview output locations and freshness without writing files or returning entire sequences.
pub(crate) fn workspace_profiles<P: AsRef<[u8]>>(
    project: &Project<P>,
    path: &Path,
    modified_at: SystemTime,
) -> Vec<WorkspaceProfile> {
    project
        .manifest
        .export_profiles
        .iter()
        .map(|profile| {
            let files = expected_files(project, profile, path).unwrap_or_default();
            WorkspaceProfile {
                id: profile.id.clone(),
                name: profile.name.clone(),
                target: profile.target,
                auto_sync_on_save: profile.auto_sync_on_save,
                fresh: files_fresh(&files, modified_at),
                output_dir: resolve_directory(&profile.output_dir, Some(path))
                    .map(|dir| dir.to_string_lossy().into_owned())
                    .unwrap_or_else(|_| profile.output_dir.clone()),
                file_count: files.len(),
                first_file: files
                    .first()
                    .and_then(|file| file.file_name())
                    .map(|name| name.to_string_lossy().into_owned()),
            }
        })
        .collect()
}

pub fn workspace_sync_status<P: AsRef<[u8]>>(
    project: &Project<P>,
    path: &Path,
    modified_at: SystemTime,
) -> WorkspaceSyncStatus {
    let profiles = &project.manifest.export_profiles;
    if profiles.is_empty() {
        return WorkspaceSyncStatus::Unconfigured;
    }
    if profiles
        .iter()
        .all(|profile| profile_fresh(project, profile, path, modified_at))
    {
        WorkspaceSyncStatus::Synced
    } else {
        WorkspaceSyncStatus::Stale
    }
}

pub(crate) fn max_atlas_memory<P: AsRef<[u8]>>(project: &Project<P>) -> Result<u64, String> {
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
            paperdoll::parts(manifest)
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
            };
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

pub fn sync_workspace(
    root_dir: &Path,
    changed_only: bool,
    all_profiles: bool,
) -> Result<BatchSyncReport, String> {
    sync_workspace_jobs(root_dir, changed_only, all_profiles, None)
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncChoice {
    path: PathBuf,
    modified_at_ms: u64,
    profile_ids: HashSet<String>,
}

fn sync_workspace_jobs(
    root_dir: &Path,
    changed_only: bool,
    all_profiles: bool,
    choices: Option<Vec<SyncChoice>>,
) -> Result<BatchSyncReport, String> {
    use BatchSyncStatus::{Failed, Skipped, Synced};
    // Only a directory scan can supply input paths. An empty explicit list must never mean "all".
    let mut selection = choices.map(|list| {
        list.into_iter()
            .map(|item| (item.path.clone(), item))
            .collect::<BTreeMap<_, _>>()
    });
    let mut entries = Vec::new();
    for asset in crate::workspace_scan::asset_paths(root_dir)? {
        if asset.kind != WorkspaceAssetKind::Pxp {
            continue;
        }
        let path = asset.path;
        let choice = if let Some(selected) = &mut selection {
            let Some(choice) = selected.remove(&path) else {
                continue;
            };
            Some(choice)
        } else {
            None
        };
        let mut entry = BatchSyncEntry {
            path: path.to_string_lossy().into_owned(),
            status: Skipped,
            files: Vec::new(),
            error: None,
        };
        // A long-running job can outlive the original directory listing.
        if choice.as_ref().is_some_and(|item| {
            fs::metadata(&path)
                .and_then(|meta| meta.modified())
                .map(|time| {
                    time != asset.modified
                        || time
                            .duration_since(std::time::UNIX_EPOCH)
                            .unwrap_or_default()
                            .as_millis() as u64
                            != item.modified_at_ms
                })
                .unwrap_or(true)
        }) {
            entry.status = Failed;
            entry.error =
                Some("Project changed after scan. Refresh and review before syncing.".into());
            entries.push(entry);
            continue;
        }
        let project = match open_project(&path) {
            Ok(project) => project,
            Err(error) => {
                entry.status = Failed;
                entry.error = Some(error.to_string());
                entries.push(entry);
                continue;
            }
        };
        let mut selected = project
            .manifest
            .export_profiles
            .iter()
            .filter(|profile| match &choice {
                Some(item) => item.profile_ids.contains(&profile.id),
                None => all_profiles || profile.auto_sync_on_save,
            })
            .peekable();
        if selected.peek().is_some() {
            // Use the same ordered write lock as GUI single-project sync.
            let _guard = EXPORT_LOCK
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let mut errors = Vec::new();
            for profile in selected {
                if changed_only && profile_fresh(&project, profile, &path, asset.modified) {
                    continue;
                }
                let result =
                    execute_profile(&project, profile, Some(&path), &ExportOptions::default());
                entry.status = Synced;
                entry.files.extend(result.files);
                if let Some(error) = result.error {
                    errors.push(format!("{} · {error}", result.profile_name));
                }
            }
            if !errors.is_empty() {
                entry.status = Failed;
                entry.error = Some(errors.join("\n"));
            }
        }
        entries.push(entry);
    }
    if let Some(missing) = selection {
        for (path, _) in missing {
            entries.push(BatchSyncEntry {
                path: path.to_string_lossy().into_owned(),
                status: Failed,
                files: Vec::new(),
                error: Some(
                    "Project missing from this folder. Refresh and review before syncing.".into(),
                ),
            });
        }
    }
    Ok(BatchSyncReport { entries })
}

#[tauri::command]
pub async fn batch_sync_workspace(
    root_dir: PathBuf,
    changed_only: bool,
    choices: Option<Vec<SyncChoice>>,
) -> Result<BatchSyncReport, String> {
    run_file(move || {
        Ok(sync_workspace_jobs(
            &root_dir,
            changed_only,
            false,
            choices,
        )?)
    })
    .await
}

fn resolve_directory(value: &str, project_path: Option<&Path>) -> Result<PathBuf, String> {
    let directory = Path::new(value);
    if value.trim().is_empty() {
        return Err("An output directory is required.".into());
    }
    if directory.is_absolute() {
        return Ok(directory.into());
    }
    if directory.has_root()
        || matches!(
            directory.components().next(),
            Some(std::path::Component::Prefix(_))
        )
    {
        return Err(
            "Use an absolute output directory or a path relative to the saved project.".into(),
        );
    }
    let project_path = project_path
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or("A relative output directory requires a saved project path.")?;
    let parent = project_path
        .parent()
        .ok_or("The project path has no parent directory.")?;
    std::path::absolute(parent.join(directory)).map_err(|error| error.to_string())
}

fn append_suffix(base: &str, suffix: Option<&str>) -> String {
    suffix.map_or_else(|| base.into(), |suffix| format!("{base}_{suffix}"))
}

pub(crate) fn unique_labels<'a>(
    names: impl IntoIterator<Item = &'a str>,
    reserved: &[&str],
) -> Vec<String> {
    let mut counts: HashMap<String, usize> = HashMap::new();
    let mut used: HashSet<String> = reserved.iter().map(|label| label.to_lowercase()).collect();
    names
        .into_iter()
        .map(|name| {
            let label = safe_component(name, "unnamed");
            let key = label.to_lowercase();
            let counter = counts.entry(key).or_default();
            loop {
                *counter += 1;
                let candidate = if *counter == 1 {
                    label.clone()
                } else {
                    format!("{label}_{counter}")
                };
                if used.insert(candidate.to_lowercase()) {
                    break candidate;
                }
            }
        })
        .collect()
}

fn invalid_filename_char(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '<' | '>' | ':' | '"' | '/' | '\\' | '|' | '?' | '*' | '\u{fffe}' | '\u{ffff}'
        )
}

fn safe_component(value: &str, fallback: &str) -> String {
    let name: String = value
        .chars()
        .map(|c| if invalid_filename_char(c) { '_' } else { c })
        .collect();
    let name = name.trim_matches([' ', '.']);
    if name.is_empty() {
        fallback.into()
    } else if windows_reserved(name) {
        format!("_{name}")
    } else {
        name.into()
    }
}

fn validate_component(name: &str) -> Result<(), String> {
    if name.is_empty()
        || name.ends_with([' ', '.'])
        || name.encode_utf16().count() > 255
        || name.chars().any(invalid_filename_char)
        || windows_reserved(name)
    {
        return Err(format!("Invalid output filename or base name: {name:?}."));
    }
    Ok(())
}

fn windows_reserved(name: &str) -> bool {
    let prefix = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    matches!(
        prefix.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || prefix
        .strip_prefix("COM")
        .or_else(|| prefix.strip_prefix("LPT"))
        .is_some_and(|suffix| {
            matches!(
                suffix,
                "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
        })
}

fn command_options(request: &Request<'_>) -> Result<ExportOptions, String> {
    let Some(header) = request.headers().get("x-pixelpen-export-options") else {
        return Ok(ExportOptions::default());
    };
    let bytes = STANDARD
        .decode(header.as_bytes())
        .map_err(|error| format!("Invalid export options: {error}"))?;
    serde_json::from_slice(&bytes).map_err(|error| format!("Invalid export options: {error}"))
}

/// project = PXP1 pixel packet, profile = its sole exportProfiles entry,
/// project_path = packet destination. The profile is not written to the project.
#[tauri::command]
pub async fn run_export_profile(request: Request<'_>) -> Result<ExportResult, String> {
    let options = command_options(&request)?;
    let bytes = copy_request_body(request)?;
    run_file(move || {
        let (project, destination) = decode_project_packet(&bytes)?;
        let [profile] = project.manifest.export_profiles.as_slice() else {
            return Err("A single-profile export packet must contain exactly one profile.".into());
        };
        Ok(run_profile(
            &project,
            profile,
            destination.as_deref().map(Path::new),
            &options,
        ))
    })
    .await
}

#[tauri::command]
pub async fn sync_all_profiles(request: Request<'_>) -> Result<Vec<ExportResult>, String> {
    let options = command_options(&request)?;
    let bytes = copy_request_body(request)?;
    run_file(move || {
        let (project, destination) = decode_project_packet(&bytes)?;
        let enabled = project
            .manifest
            .export_profiles
            .iter()
            .filter(|profile| profile.auto_sync_on_save);
        Ok(run_profiles(
            &project,
            enabled,
            destination.as_deref().map(Path::new),
            &options,
        ))
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exporters::test_support::project;
    use crate::project_io::atomic_write;
    use crate::schema::{EngineOptions, PackingLayout, PackingOptions};

    fn profile(output: &str, target: ExportTarget) -> ExportProfile {
        ExportProfile {
            id: "local".into(),
            name: "Test profile".into(),
            target,
            output_dir: output.into(),
            base_name: "hero".into(),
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
            auto_sync_on_save: true,
        }
    }

    #[test]
    fn an_unpublishable_descriptor_keeps_the_previous_image_and_reports_failure() {
        let temp = tempfile::tempdir().unwrap();
        let project_path = temp.path().join("project.pxp");
        let output = temp.path().join("game/sprites");
        fs::create_dir_all(output.join("hero.tres")).unwrap();
        let png = output.join("hero.png");
        atomic_write(&png, |file| {
            file.write_all(b"earlier version")?;
            Ok(())
        })
        .unwrap();
        let project = project();
        let preset = profile("game/sprites", ExportTarget::GodotSpriteframes);
        let result = run_profile(
            &project,
            &preset,
            Some(&project_path),
            &ExportOptions::default(),
        );
        assert!(!result.success);
        assert!(result.files.is_empty());
        assert!(result.error.as_deref().unwrap().contains("hero.tres"));
        assert_eq!(fs::read(&png).unwrap(), b"earlier version");
        assert_eq!(fs::read_dir(&output).unwrap().count(), 2);
    }

    #[cfg(windows)]
    #[test]
    fn a_locked_descriptor_rolls_back_already_published_files() {
        use std::os::windows::fs::OpenOptionsExt;
        let output = tempfile::tempdir().unwrap();
        let png = output.path().join("hero.png");
        let descriptor = output.path().join("hero.tres");
        for path in [&png, &descriptor] {
            atomic_write(path, |file| {
                file.write_all(b"previous asset")?;
                Ok(())
            })
            .unwrap();
        }
        // Allow readers, but withhold FILE_SHARE_DELETE so atomic replacement fails.
        let guard = File::options()
            .read(true)
            .share_mode(1)
            .open(&descriptor)
            .unwrap();
        let preset = profile(
            output.path().to_str().unwrap(),
            ExportTarget::GodotSpriteframes,
        );
        let result = run_profile(&project(), &preset, None, &ExportOptions::default());
        assert!(!result.success);
        assert!(result
            .error
            .as_deref()
            .unwrap()
            .contains("Could not publish"));
        assert!(result.files.is_empty());
        assert_eq!(fs::read(&png).unwrap(), b"previous asset");
        assert_eq!(fs::read(&descriptor).unwrap(), b"previous asset");
        assert_eq!(fs::read_dir(output.path()).unwrap().count(), 2);
        drop(guard);
    }

    #[test]
    fn one_failed_profile_does_not_prevent_a_later_profile_from_publishing() {
        let temp = tempfile::tempdir().unwrap();
        let project_path = temp.path().join("project.pxp");
        let project = project();
        let invalid = profile("", ExportTarget::GodotSpriteframes);
        let valid = profile("assets/sprites", ExportTarget::PngSheet);
        let result = run_profiles(
            &project,
            [&invalid, &valid],
            Some(&project_path),
            &ExportOptions {
                frame: Some(0),
                ..Default::default()
            },
        );
        assert_eq!(result.len(), 2);
        assert!(!result[0].success);
        assert!(result[1].success);
        assert_eq!(result[1].files.len(), 1);
        let png = image::open(temp.path().join("assets/sprites/hero.png")).unwrap();
        assert_eq!((png.width(), png.height()), (48, 48));
    }

    #[test]
    fn selected_workspace_sync_only_writes_reviewed_projects_and_profiles() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut doc = project();
        let auto = profile("auto", ExportTarget::PngSheet);
        let mut manual = profile("manual", ExportTarget::PngSheet);
        manual.id = "manual".into();
        manual.name = "Manual".into();
        manual.auto_sync_on_save = false;
        doc.manifest.export_profiles = vec![auto, manual];
        let path = root.join("a.pxp");
        crate::project_io::write_project(&path, &doc).unwrap();
        doc.manifest.export_profiles[1].output_dir = "other".into();
        crate::project_io::write_project(&root.join("b.pxp"), &doc).unwrap();
        let asset = crate::workspace_scan::scan(root)
            .unwrap()
            .into_iter()
            .find(|item| item.name == "a.pxp")
            .unwrap();
        assert_eq!(asset.profiles.len(), 2);
        assert_eq!(asset.profiles[0].first_file.as_deref(), Some("hero.png"));
        assert!(!asset.profiles[1].auto_sync_on_save);
        let choose = || SyncChoice {
            path: path.clone(),
            modified_at_ms: asset.modified_at_ms,
            profile_ids: HashSet::from(["manual".into()]),
        };
        let sync = |choices| {
            sync_workspace_jobs(root, true, false, Some(choices))
                .unwrap()
                .entries
        };
        assert!(sync(vec![]).is_empty());
        let entries = sync(vec![choose(), choose()]);
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].status, BatchSyncStatus::Synced);
        assert!(root.join("manual/hero.png").is_file());
        assert!(!root.join("auto").exists());
        assert!(!root.join("other").exists());
        assert_eq!(sync(vec![choose()])[0].status, BatchSyncStatus::Skipped);
        let updated = crate::workspace_scan::scan(root)
            .unwrap()
            .into_iter()
            .find(|item| item.name == "a.pxp")
            .unwrap();
        assert!(!updated.profiles[0].fresh && updated.profiles[1].fresh);
    }

    #[test]
    fn selected_workspace_sync_rejects_changes_and_unscanned_inputs() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut doc = project();
        doc.manifest.export_profiles = vec![profile("export", ExportTarget::PngSheet)];
        let path = root.join("hero.pxp");
        crate::project_io::write_project(&path, &doc).unwrap();
        let choice = |path| SyncChoice {
            path,
            modified_at_ms: 0,
            profile_ids: HashSet::from(["local".into()]),
        };
        let inputs = vec![
            choice(path),
            choice(root.join("missing.pxp")),
            choice(root.join("../hidden.pxp")),
        ];
        let report = sync_workspace_jobs(root, false, true, Some(inputs)).unwrap();
        assert_eq!(report.entries.len(), 3);
        assert!(report
            .entries
            .iter()
            .all(|entry| entry.status == BatchSyncStatus::Failed));
        assert!(!root.join("export").exists());
    }

    #[test]
    fn workspace_skips_fresh_projects_and_detects_a_missing_companion() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let mut project = project();
        let path = root.join("hero.pxp");
        project.manifest.export_profiles = vec![profile("export", ExportTarget::GodotSpriteframes)];
        crate::project_io::write_project(&path, &project).unwrap();
        for skipped in [".git", "node_modules", "target"] {
            let folder = root.join(skipped);
            fs::create_dir(&folder).unwrap();
            crate::project_io::write_project(&folder.join("skipped.pxp"), &project).unwrap();
        }
        let first = sync_workspace(root, true, false).unwrap();
        assert_eq!(first.entries.len(), 1);
        assert_eq!(first.entries[0].status, BatchSyncStatus::Synced);
        let second = sync_workspace(root, true, false).unwrap();
        assert_eq!(second.entries[0].status, BatchSyncStatus::Skipped);
        let card = crate::workspace_scan::scan(root)
            .unwrap()
            .into_iter()
            .find(|asset| asset.kind == WorkspaceAssetKind::Pxp)
            .unwrap();
        assert_eq!(card.sync_status, WorkspaceSyncStatus::Synced);
        assert!(card.thumbnail_png.unwrap().starts_with(b"\x89PNG"));
        fs::remove_file(root.join("export/hero.meta.json")).unwrap();
        assert_eq!(
            sync_workspace(root, true, false).unwrap().entries[0].status,
            BatchSyncStatus::Synced
        );
    }

    #[test]
    fn paperdoll_exports_hidden_slot_items_and_retains_presets() {
        use crate::schema::{GroupMode, Layer, OutfitPreset};

        let dir = tempfile::tempdir().unwrap();
        let mut project = project();
        let m = &mut project.manifest;
        let first = m.layers[0].id.clone();
        let second = m.layers[1].id.clone();
        let slot_id = "equipment".to_owned();
        for (idx, name) in ["Copper", "Silver"].into_iter().enumerate() {
            m.layers[idx].parent_id = Some(slot_id.clone());
            m.layers[idx].name = name.into();
            m.layers[idx].visible = idx == 0;
            m.layers[idx].opacity = 100;
        }
        m.layers.insert(
            0,
            Layer {
                id: slot_id.clone(),
                name: "Equipment".into(),
                kind: LayerKind::Group,
                visible: true,
                opacity: 100,
                group_mode: Some(GroupMode::Slot),
                ..Layer::default()
            },
        );
        m.outfit_presets.push(OutfitPreset {
            id: "silver".into(),
            name: "Silver".into(),
            active_items: [(slot_id, Some(second.clone()))].into(),
            variant_id: None,
        });
        let mut preset = profile(
            dir.path().to_str().unwrap(),
            ExportTarget::GodotSpriteframes,
        );
        preset.packing_options.layer_split = LayerSplit::BySlotItem;
        let result = run_profile(&project, &preset, None, &ExportOptions::default());
        assert!(result.success, "{:?}", result.error);
        let meta: serde_json::Value =
            serde_json::from_slice(&fs::read(dir.path().join("hero.paperdoll.json")).unwrap())
                .unwrap();
        let slot = &meta["slots"][0];
        assert_eq!(slot["activeItem"], first);
        assert_eq!(slot["items"][1]["id"], second);
        assert_eq!(
            meta["outfitPresets"][0]["activeItems"]["equipment"],
            slot["items"][1]["id"]
        );
        let file = slot["items"][1]["exports"][0]["files"][0].as_str().unwrap();
        let sheet = image::open(dir.path().join(file)).unwrap().into_rgba8();
        assert!(sheet.pixels().any(|pixel| pixel[3] != 0));
    }
}
