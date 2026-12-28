//! Private reply to a raster-only stream step. The editor still owns the base
//! document and persists the reconstructed draft before confirming the step.
use crate::project_io::{encode_project_packet, FileResult};
use crate::schema::{CelStore, LayerKind, Project};
use serde_json::json;

// Both slices are tightly packed RGBA. Return a span aligned to whole pixels.
fn changed_span(old: &[u8], next: &[u8]) -> Option<(usize, usize)> {
    if old == next {
        return None;
    }
    let first = old.iter().zip(next).position(|(a, b)| a != b)? / 4;
    let last = old.iter().zip(next).rposition(|(a, b)| a != b)? / 4;
    Some((first, last + 1 - first))
}

pub(super) fn encode(base: &CelStore<&[u8]>, next: &Project, tip: Option<&str>) -> FileResult<Vec<u8>> {
    let mut updates = Vec::new();
    let mut bindings = Vec::new();
    // A fork of a linked cel, or the first stroke in an empty slot, gets a
    // new ID. Send its full contents and exactly the slots that use it.
    if base.keys().any(|id| !next.cel_store.contains_key(id)) {
        return encode_project_packet(next, tip);
    }
    for (id, pixels) in &next.cel_store {
        match base.get(id) {
            Some(old) if old.len() == pixels.len() => {
                if let Some((start, len)) = changed_span(old, pixels) {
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
    let header = serde_json::to_vec(&json!({ "updates": updates, "bindings": bindings, "tip": tip }))?;
    let start = (8 + header.len()).next_multiple_of(4);
    let size: usize = updates.iter().map(|(_, _, n)| n * 4).sum();
    let mut packet = Vec::with_capacity(start + size);
    packet.extend_from_slice(b"PXD1");
    packet.extend_from_slice(&(header.len() as u32).to_le_bytes());
    packet.extend_from_slice(&header);
    packet.resize(start, 0);
    for (id, offset, count) in updates {
        packet.extend_from_slice(&next.cel_store[id][offset * 4..(offset + count) * 4]);
    }
    Ok(packet)
}

#[cfg(test)]
mod tests {
    use super::*;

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
}
