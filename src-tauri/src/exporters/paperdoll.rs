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

pub fn parts(manifest: &ProjectManifest) -> Vec<Part<'_>> {
    let mut parts = Vec::new();
    let mut names = Vec::new();
    for (z_order, layer) in manifest
        .layers
        .iter()
        .enumerate()
        .filter(|(_, layer)| layer.parent_id.is_none())
    {
        if layer.kind == LayerKind::Group && layer.group_mode == Some(GroupMode::Slot) {
            for item in manifest.layers.iter().filter(|item| {
                item.parent_id.as_deref() == Some(layer.id.as_str())
                    && item.kind != LayerKind::Reference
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
    parts
}

pub fn serialize(
    manifest: &ProjectManifest,
    parts: &[Part<'_>],
    exports: &[PartExport<'_>],
    target: ExportTarget,
    frame_range: (usize, usize),
) -> Result<Vec<u8>, String> {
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
        slots.push(json!({
            "id": slot.id, "name": slot.name, "zOrder": z_order,
            "activeItem": active.map(|part| part.layer.id.as_str()),
            "items": members.into_iter().map(item).collect::<Vec<_>>(),
        }));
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
