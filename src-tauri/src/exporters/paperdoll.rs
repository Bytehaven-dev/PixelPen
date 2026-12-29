use crate::project_io::{FileResult, Kind};
use serde::Serialize;
use serde_json::{json, Value};

use crate::schema::{ExportTarget, GroupMode, Layer, LayerKind, ProjectManifest};
use crate::sync::unique_labels;

use super::json_bytes;

pub struct Part<'a> {
    pub layer: &'a Layer,
    pub slot: Option<&'a Layer>,
    pub z_order: usize,
    pub label: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PartExport<'a> {
    pub layer_id: &'a str,
    pub variant_id: Option<&'a str>,
    pub files: Vec<String>,
}

pub fn parts(manifest: &ProjectManifest) -> FileResult<Vec<Part<'_>>> {
    if let Some(slot) = manifest.layers.iter().find(|layer| {
        layer.kind == LayerKind::Group && layer.group_mode == Some(GroupMode::Slot)
            && (layer.parent_id.is_some() || layer.clipping_mask == Some(true))
    }) {
        return Err(Kind::InvalidInput.error(format!(
            "装备槽「{0}」必须是顶层非剪贴组才能分件导出。 / Move equipment slot “{0}” to the top level and remove clipping before exporting parts.",
            slot.name
        )));
    }
    let mut parts = Vec::new();
    let mut names = Vec::new();
    for (z_order, layer) in manifest
        .layers
        .iter()
        .enumerate()
        .filter(|(_, layer)| layer.parent_id.is_none() && layer.clipping_mask != Some(true))
    {
        if layer.kind == LayerKind::Group && layer.group_mode == Some(GroupMode::Slot) {
            for item in manifest.layers.iter().filter(|item| {
                item.parent_id.as_deref() == Some(layer.id.as_str())
                    && item.kind != LayerKind::Reference
                    && item.clipping_mask != Some(true)
            }) {
                parts.push(Part {
                    layer: item,
                    slot: Some(layer),
                    z_order,
                    label: String::new(),
                });
                names.push(format!("{}_{}", layer.name, item.name));
            }
        } else if layer.visible && layer.kind != LayerKind::Reference {
            parts.push(Part {
                layer,
                slot: None,
                z_order,
                label: String::new(),
            });
            names.push(layer.name.clone());
        }
    }
    for (part, label) in parts
        .iter_mut()
        .zip(unique_labels(names.iter().map(String::as_str), &[]))
    {
        part.label = label;
    }
    Ok(parts)
}

pub fn serialize(
    manifest: &ProjectManifest,
    parts: &[Part<'_>],
    exports: &[PartExport<'_>],
    target: ExportTarget,
    frame_range: (usize, usize),
) -> FileResult<Vec<u8>> {
    let item = |part: &Part<'_>| {
        let references: Vec<_> = exports
            .iter()
            .filter(|entry| entry.layer_id == part.layer.id)
            .collect();
        json!({
            "id": part.layer.id, "name": part.layer.name, "zOrder": part.z_order,
            "exports": references,
        })
    };
    let mut slots = Vec::new();
    for (z_order, slot) in manifest.layers.iter().enumerate().filter(|(_, layer)| {
        layer.parent_id.is_none()
            && layer.kind == LayerKind::Group
            && layer.group_mode == Some(GroupMode::Slot)
    }) {
        let members: Vec<_> = parts
            .iter()
            .filter(|part| part.slot.is_some_and(|group| group.id == slot.id))
            .collect();
        let active = slot
            .visible
            .then(|| members.iter().rfind(|part| part.layer.visible))
            .flatten();
        let mut entry = json!({
            "id": slot.id, "name": slot.name, "zOrder": z_order,
            "activeItem": active.map(|part| part.layer.id.as_str()),
            "items": members.into_iter().map(item).collect::<Vec<_>>(),
        });
        // Keep the original source indices. Multiple playback positions can refer
        // to the same source frame, and a cropped export need not start at zero.
        let orders: serde_json::Map<_, _> = slot
            .frame_order
            .range(frame_range.0..=frame_range.1)
            .map(|(source, order)| (source.to_string(), json!(order)))
            .collect();
        if !orders.is_empty() {
            entry["frameOrder"] = Value::Object(orders);
        }
        slots.push(entry);
    }
    let base_layers: Vec<Value> = parts
        .iter()
        .filter(|part| part.slot.is_none())
        .map(item)
        .collect();
    json_bytes(&json!({
        "schemaVersion": "1.0", "target": target,
        "sourceSize": {"w": manifest.width, "h": manifest.height},
        "fps": manifest.fps, "fromFrame": frame_range.0, "toFrame": frame_range.1,
        "slots": slots, "baseLayers": base_layers, "outfitPresets": manifest.outfit_presets,
    }))
}
