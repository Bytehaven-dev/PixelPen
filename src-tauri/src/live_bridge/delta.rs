//! Private reply to a raster-only stream step. The editor still owns the base
//! document and persists the reconstructed draft before confirming the step.
use crate::project_io::{encode_project_packet, FileResult};
use crate::schema::{CelStore, LayerKind, Project};
use serde_json::json;

/// A failed delta decode may fetch this exact, already computed candidate.
/// The full retry is private editor IPC. It never reconstructs an operation.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct FullCandidateRequest {
    pub request_id: String,
    pub tab_id: String,
    pub revision: u64,
}

// Both slices are tightly packed RGBA. Return a span aligned to whole pixels.
fn changed_span(old: &[u8], next: &[u8]) -> Option<(usize, usize)> {
    if std::ptr::eq(old, next) {
        return None;
    }
    // Compare large equal regions as slices, then refine only the two edges.
    const BLOCK: usize = 4096;
    let mut chunks = old.chunks(BLOCK).zip(next.chunks(BLOCK));
    let left = chunks.position(|(a, b)| a != b)? * BLOCK;
    let right = chunks.rposition(|(a, b)| a != b).map_or(left, |i| left + (i + 1) * BLOCK);
    let first = (left + old[left..].iter().zip(&next[left..]).position(|(a, b)| a != b)?) / 4;
    let end = (right + BLOCK).min(old.len());
    let last = (right + old[right..end].iter().zip(&next[right..end]).rposition(|(a, b)| a != b)?) / 4;
    Some((first, last + 1 - first))
}

pub(super) fn encode<P: AsRef<[u8]>, Q: AsRef<[u8]>>(
    base: &CelStore<P>,
    next: &Project<Q>,
    tip: Option<&str>,
) -> FileResult<Vec<u8>> {
    let mut updates = Vec::new();
    let mut bindings = Vec::new();
    // A fork of a linked cel, or the first stroke in an empty slot, gets a
    // new ID. Send its full contents and exactly the slots that use it.
    if base.keys().any(|id| !next.cel_store.contains_key(id)) {
        return encode_project_packet(next, tip);
    }
    for (id, pixels) in &next.cel_store {
        let pixels = pixels.as_ref();
        match base.get(id) {
            Some(old) if old.as_ref().len() == pixels.len() => {
                if let Some((start, len)) = changed_span(old.as_ref(), pixels) {
                    updates.push((id, start, len));
                }
            }
            Some(_) => return encode_project_packet(next, tip),
            None => updates.push((id, 0, pixels.len() / 4)),
        }
    }
    if next.cel_store.len() != base.len() {
        // Grid IDs are scoped to the tilemap store and can equal an RGBA ID.
        let raster: std::collections::BTreeSet<_> = next.manifest.layers.iter()
            .filter(|l| l.kind == LayerKind::Raster).map(|l| &l.id).collect();
        for (i, frame) in next.manifest.frames.iter().enumerate() {
            for (layer, id) in &frame.cels {
                if raster.contains(layer) && !base.contains_key(id) && next.cel_store.contains_key(id) {
                    bindings.push((i, layer, id));
                }
            }
        }
    }
    let header = serde_json::to_vec(&json!({ "updates": updates, "bindings": bindings, "tip": tip, "crc32": true }))?;
    let start = (8 + header.len()).next_multiple_of(4);
    let size: usize = updates.iter().map(|(_, _, n)| n * 4).sum();
    let mut packet = Vec::with_capacity(start + size + 4);
    packet.extend_from_slice(b"PXD1");
    packet.extend_from_slice(&(header.len() as u32).to_le_bytes());
    packet.extend_from_slice(&header);
    packet.resize(start, 0);
    for (id, offset, count) in updates {
        packet.extend_from_slice(&next.cel_store[id].as_ref()[offset * 4..(offset + count) * 4]);
    }
    // Include the header: an intact span at the wrong index is also corrupt.
    let mut crc = flate2::Crc::new();
    crc.update(&packet);
    packet.extend_from_slice(&crc.sum().to_le_bytes());
    Ok(packet)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn raster_binding_skips_a_grid_with_the_same_id() {
        let spec = serde_json::from_value(json!({"width": 2, "height": 1, "frames": 2})).unwrap();
        let mut doc = crate::agent_ops::create_project(spec).unwrap();
        doc.manifest.layers.push(crate::schema::Layer {
            id: "map".into(), kind: LayerKind::Tilemap, ..Default::default()
        });
        doc.cel_store.clear();
        doc.manifest.frames[0].cels = [("map".into(), "cel-3".into())].into();
        doc.manifest.frames[1].cels = [("layer-1".into(), "cel-3".into())].into();
        doc.tilemap_store.insert("cel-3".into(), vec![0, 0]);
        let rgba = vec![255, 0, 0, 255, 0, 0, 0, 0];
        doc.cel_store.insert("cel-3".into(), rgba.clone());
        let tip = json!({"cel":"cel-3", "x":0, "y":0}).to_string();
        let packet = encode(&CelStore::<Vec<u8>>::new(), &doc, Some(&tip)).unwrap();
        assert_eq!(&packet[..4], b"PXD1");
        let len = u32::from_le_bytes(packet[4..8].try_into().unwrap()) as usize;
        let header: serde_json::Value = serde_json::from_slice(&packet[8..8 + len]).unwrap();
        assert_eq!(header["bindings"], json!([[1, "layer-1", "cel-3"]]));
        assert_eq!(header["updates"], json!([["cel-3", 0, 2]]));
        assert_eq!(header["crc32"], true);
        assert_eq!(&packet[(8 + len).next_multiple_of(4)..packet.len() - 4], rgba);
        if let Some(path) = std::env::var_os("PIXELPEN_PLAYBACK_FIXTURES") {
            std::fs::write(std::path::Path::new(&path).join("alias.pxd"), packet).unwrap();
        }
    }

    #[test]
    fn spans_preserve_all_channels_and_skip_identical_ink() {
        let before = [0u8; 32];
        assert_eq!(changed_span(&before, &before), None);
        let mut next = before;
        next[7] = 255;
        assert_eq!(changed_span(&before, &next), Some((1, 1)));
        next[20] = 50;
        assert_eq!(changed_span(&before, &next), Some((1, 5)));
    }

    #[test]
    fn spans_cover_the_exact_edges_across_blocks_and_partial_tails() {
        let original = vec![0; 4 * 4096 + 28];
        for i in [0, 4095, 4096, 8197, 16384, 16411] {
            for j in [0, 4094, 4100, 8202, 13000, 16411] {
                let mut next = original.clone();
                next[i] = 7;
                next[j] = 8;
                let first = i.min(j) / 4;
                assert_eq!(changed_span(&original, &next), Some((first, i.max(j) / 4 - first + 1)));
            }
        }
    }
}
