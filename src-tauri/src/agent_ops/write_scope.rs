//! Captured by the desktop, never supplied by a public Agent operation.
use super::{resolve_raster_layer_id, AgentOp, FileResult, LayerKind, Project};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Deserializer};
use serde_json::{json, Value};
use std::collections::BTreeSet;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WriteScope {
    width: u32,
    height: u32,
    frame_ids: BTreeSet<String>,
    layer_id: String,
    bounds: Bounds,
    #[serde(deserialize_with = "decode_bits")]
    bits: Vec<u8>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Bounds {
    x: u32,
    y: u32,
    w: u32,
    h: u32,
}

fn decode_bits<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<u8>, D::Error> {
    STANDARD.decode(String::deserialize(d)?).map_err(serde::de::Error::custom)
}

impl WriteScope {
    // Row-major bits, least significant bit first. The bounding box alone is
    // insufficient for lasso selections, holes and disconnected components.
    pub(super) fn contains(&self, x: u32, y: u32) -> bool {
        let b = &self.bounds;
        let (x, y) = (x.wrapping_sub(b.x), y.wrapping_sub(b.y));
        if x >= b.w || y >= b.h {
            return false;
        }
        let index = (y * b.w + x) as usize;
        self.bits[index / 8] & (1 << (index % 8)) != 0
    }

    fn valid<P>(&self, project: &Project<P>) -> bool {
        let m = &project.manifest;
        let b = &self.bounds;
        self.width == m.width && self.height == m.height
            && b.w > 0 && b.h > 0
            && b.x.checked_add(b.w).is_some_and(|end| end <= m.width)
            && b.y.checked_add(b.h).is_some_and(|end| end <= m.height)
            && self.bits.len() == (b.w as usize * b.h as usize).div_ceil(8)
            && self.bits.iter().any(|byte| *byte != 0)
            && !self.frame_ids.is_empty()
            && m.frames.iter().filter(|f| self.frame_ids.contains(&f.id)).count() == self.frame_ids.len()
            && m.layers.iter().any(|l| l.id == self.layer_id && l.kind == LayerKind::Raster && !m.layer_locked(l))
    }

    pub(crate) fn describe<P>(&self, project: &Project<P>, region: Option<&crate::agent_preview::PixelRegion>) -> Value {
        let frames: Vec<_> = project.manifest.frames.iter().enumerate()
            .filter(|(_, frame)| self.frame_ids.contains(&frame.id)).map(|(index, _)| index).collect();
        let b = &self.bounds;
        let mut info = json!({
            "layerId": self.layer_id, "frames": frames, "valid": self.valid(project),
            "bounds": {"x": b.x, "y": b.y, "w": b.w, "h": b.h},
            "pixelsPerFrame": self.bits.iter().map(|n| n.count_ones()).sum::<u32>(),
            "strokesOnly": true
        });
        // read_region has already validated the requested area (<=4096 px).
        if let Some(r) = region.filter(|_| self.valid(project)) {
            let rows: Vec<String> = (r.y..r.y + r.h).map(|y| {
                (r.x..r.x + r.w).map(|x| if self.contains(x, y) { '1' } else { '0' }).collect()
            }).collect();
            info["regionMask"] = json!(rows);
        }
        info
    }

    /// Check the entire step before tracing, allocating a cel, or staging a draft.
    /// Explicit IDs survive reordering. A removed target must never fall back to
    /// the currently focused frame/layer.
    pub(super) fn check<P>(&self, project: &Project<P>, ops: &[AgentOp]) -> FileResult<()> {
        if ops.is_empty() { return Ok(()); }
        if !self.valid(project) {
            return Err("WRITE_SCOPE: Target changed or locked. Reset the write scope in the Agent hub.".into());
        }
        for (i, op) in ops.iter().enumerate() {
            let (frame, layer) = match op {
                AgentOp::DrawGrid { frame, layer, .. } | AgentOp::SetPixels { frame, layer, .. }
                | AgentOp::DrawLine { frame, layer, .. } | AgentOp::DrawRect { frame, layer, .. }
                | AgentOp::DrawEllipse { frame, layer, .. } | AgentOp::FloodFill { frame, layer, .. }
                | AgentOp::ClearRect { frame, layer, .. } => (frame, layer),
                _ => return Err(format!("WRITE_SCOPE: Op #{i} rejected. Only raster strokes are allowed.").into()),
            };
            let index = frame.unwrap_or(project.manifest.active_frame);
            if !project.manifest.frames.get(index).is_some_and(|f| self.frame_ids.contains(&f.id))
                || resolve_raster_layer_id(project, layer.as_deref()).as_deref().ok() != Some(self.layer_id.as_str())
            {
                return Err(format!("WRITE_SCOPE: Op #{i} targets a protected frame or layer. Check live_inspect.writeScope.").into());
            }
        }
        Ok(())
    }
}
