//! The editor owns brush registration and stop state. Each append supplies only
//! its authorized targets via private IPC, in the order of the public batches.
use super::{AgentOp, FileResult, Kind, LayerKind, ProjectManifest, StrokeTrace};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub(crate) const MAX_BRUSHES: usize = 8;

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Bounds {
    x: u32,
    y: u32,
    w: u32,
    h: u32,
}

impl Bounds {
    fn valid(self) -> bool {
        self.w > 0
            && self.h > 0
            && self.x.checked_add(self.w).is_some()
            && self.y.checked_add(self.h).is_some()
    }

    fn overlaps(self, b: Self) -> bool {
        self.x < b.x + b.w && b.x < self.x + self.w && self.y < b.y + b.h && b.y < self.y + self.h
    }

    // Validate the unclipped footprint. The regular rasterizer clips to the
    // canvas before write_pixel, so checking only emitted pixels would miss
    // negative points, oversized strokes and operations wholly off the canvas.
    fn covers(self, left: i64, top: i64, right: i64, bottom: i64) -> bool {
        left >= i64::from(self.x)
            && right < i64::from(self.x + self.w)
            && top >= i64::from(self.y)
            && bottom < i64::from(self.y + self.h)
    }
}

// Optional protocol members may be absent. Explicit null must never turn
// a malformed region into permission to paint the entire layer.
fn present<'de, T: Deserialize<'de>, D: serde::Deserializer<'de>>(d: D) -> Result<Option<T>, D::Error> {
    T::deserialize(d).map(Some)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct BrushSpec {
    id: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    name: Option<String>,
    frame: usize,
    layer: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    bounds: Option<Bounds>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BrushBatch {
    pub brush_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub count: usize,
}

pub(crate) fn valid_brush_name(name: &str) -> bool {
    !name.trim().is_empty() && name.chars().count() <= 32 && !name.chars().any(char::is_control)
}

pub(crate) fn valid_brush_id(id: &str) -> bool {
    (1..=32).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-'))
}

pub(crate) fn validate_brushes(plan: &[BrushSpec], minimum: usize) -> FileResult<()> {
    if !(minimum..=MAX_BRUSHES).contains(&plan.len()) {
        return Err(Kind::InvalidArgs.error(format!("Expected {minimum}..={MAX_BRUSHES} brushes.")));
    }
    for (i, pen) in plan.iter().enumerate() {
        if !valid_brush_id(&pen.id)
            || pen.layer.trim().is_empty()
            || pen.name.as_ref().is_some_and(|name| !valid_brush_name(name))
            || pen.bounds.is_some_and(|area| !area.valid())
        {
            return Err(Kind::InvalidArgs.error(format!("Invalid brush specification at index {i}.")));
        }
        for other in &plan[..i] {
            if pen.id == other.id {
                return Err(Kind::InvalidArgs.error("Brush IDs must be unique."));
            }
            if pen.frame == other.frame
                && pen.layer == other.layer
                && pen.bounds.zip(other.bounds).is_none_or(|(a, b)| a.overlaps(b))
            {
                return Err(
                    Kind::InvalidArgs.error("Brushes on the same frame and layer require disjoint bounds.")
                );
            }
        }
    }
    Ok(())
}

struct Run {
    id: String,
    end: usize,
    area: Bounds,
    tip: Option<(String, u32, u32)>,
}

pub(super) struct BrushTrace {
    runs: Vec<Run>,
    current: usize,
    pub(super) escaped: bool,
}

impl BrushTrace {
    pub(super) fn select(&mut self, index: usize) {
        if index == self.runs[self.current].end {
            self.current += 1;
        }
    }

    pub(super) fn contains(&self, x: u32, y: u32) -> bool {
        let b = self.runs[self.current].area;
        x.wrapping_sub(b.x) < b.w && y.wrapping_sub(b.y) < b.h
    }

    pub(super) fn finish_op(
        &mut self,
        index: usize,
        changed: bool,
        cel: &str,
        point: Option<(u32, u32)>,
    ) -> FileResult<()> {
        let run = &mut self.runs[self.current];
        if self.escaped {
            return Err(format!(
                "WRITE_SCOPE: Op #{index} crosses the bounds of brush {} (check mirroring).",
                run.id
            )
            .into());
        }
        if changed && let Some((x, y)) = point {
            run.tip = Some((cel.to_owned(), x, y));
        }
        Ok(())
    }

    pub(super) fn tips(&self) -> Value {
        Value::Array(
            self.runs
                .iter()
                .filter_map(|run| {
                    let (cel, x, y) = run.tip.as_ref()?;
                    Some(json!({"id":run.id,"cel":cel,"x":x,"y":y}))
                })
                .collect(),
        )
    }
}

impl StrokeTrace {
    /// Bind only editor-supplied frame/layer IDs before the ordinary scope
    /// preflight. Cached and full requests use this same validation.
    pub(crate) fn bind_brushes(
        &mut self,
        manifest: &ProjectManifest,
        ops: &mut [AgentOp],
        batches: Option<&[BrushBatch]>,
        plan: Option<&[BrushSpec]>,
    ) -> FileResult<()> {
        if batches.is_none() && plan.is_none() {
            return Ok(());
        }
        let mismatch = "WRITE_SCOPE: Brush plan does not match this append.";
        let (Some(batches), Some(plan)) = (batches, plan) else {
            return Err(mismatch.into());
        };
        if batches.len() != plan.len() || !self.tip_only {
            return Err(mismatch.into());
        }
        validate_brushes(plan, 1)?;
        let canvas = Bounds {
            x: 0,
            y: 0,
            w: manifest.width,
            h: manifest.height,
        };
        let mut runs = Vec::with_capacity(plan.len());
        let mut first = 0usize;
        for (batch, pen) in batches.iter().zip(plan) {
            let end = first.checked_add(batch.count).ok_or(mismatch)?;
            if batch.brush_id != pen.id || batch.count == 0 || end > ops.len() {
                return Err(mismatch.into());
            }
            let area = pen.bounds.unwrap_or(canvas);
            if pen.frame >= manifest.frames.len()
                || !manifest.layers.iter().any(|layer| {
                    layer.id == pen.layer && layer.kind == LayerKind::Raster && !manifest.layer_locked(layer)
                })
                || area.x + area.w > canvas.w
                || area.y + area.h > canvas.h
            {
                return Err(format!("WRITE_SCOPE: Invalid or locked target for brush {}.", pen.id).into());
            }
            for (offset, op) in ops[first..end].iter_mut().enumerate() {
                if !within(op, area, canvas) {
                    return Err(format!(
                        "WRITE_SCOPE: Op #{} crosses the bounds of brush {}.",
                        first + offset,
                        pen.id
                    )
                    .into());
                }
                let (frame, layer) = match op {
                    AgentOp::DrawGrid { frame, layer, .. }
                    | AgentOp::SetPixels { frame, layer, .. }
                    | AgentOp::DrawLine { frame, layer, .. }
                    | AgentOp::DrawRect { frame, layer, .. }
                    | AgentOp::DrawEllipse { frame, layer, .. }
                    | AgentOp::FloodFill { frame, layer, .. }
                    | AgentOp::ClearRect { frame, layer, .. } => (frame, layer),
                    _ => return Err(mismatch.into()),
                };
                if frame.is_some() || layer.is_some() {
                    return Err(mismatch.into());
                }
                *frame = Some(pen.frame);
                *layer = Some(pen.layer.clone());
            }
            runs.push(Run {
                id: pen.id.clone(),
                end,
                area,
                tip: None,
            });
            first = end;
        }
        if first != ops.len() {
            return Err(mismatch.into());
        }
        self.brushes = Some(Box::new(BrushTrace {
            runs,
            current: 0,
            escaped: false,
        }));
        Ok(())
    }
}

fn within(op: &AgentOp, area: Bounds, canvas: Bounds) -> bool {
    let point = |x: i64, y: i64| area.covers(x, y, x, y);
    match op {
        AgentOp::SetPixels { pixels, .. } => pixels.iter().all(|p| point(p.x.into(), p.y.into())),
        AgentOp::DrawGrid {
            x,
            y,
            rows,
            legend,
            clear_dot,
            ..
        } => rows.iter().enumerate().all(|(dy, row)| {
            row.chars().enumerate().all(|(dx, ch)| {
                let mut bytes = [0; 4];
                let key: &str = ch.encode_utf8(&mut bytes);
                let skipped = legend
                    .get(key)
                    .map_or(!clear_dot && matches!(ch, '.' | ' '), Option::is_none);
                skipped || point(i64::from(*x) + dx as i64, i64::from(*y) + dy as i64)
            })
        }),
        AgentOp::DrawRect { x, y, w, h, .. } | AgentOp::ClearRect { x, y, w, h, .. } => {
            let (x, y) = (i64::from(*x), i64::from(*y));
            *w > 0 && *h > 0 && area.covers(x, y, x + i64::from(*w) - 1, y + i64::from(*h) - 1)
        }
        AgentOp::DrawEllipse { cx, cy, rx, ry, .. } => {
            let (x, y, rx, ry) = (i64::from(*cx), i64::from(*cy), i64::from(*rx), i64::from(*ry));
            area.covers(x - rx, y - ry, x + rx, y + ry)
        }
        AgentOp::DrawLine {
            x0,
            y0,
            x1,
            y1,
            thickness,
            ..
        } => {
            let size = i64::from(*thickness);
            let left = size / 2;
            let right = size - left - 1;
            area.covers(
                i64::from(*x0.min(x1)) - left,
                i64::from(*y0.min(y1)) - left,
                i64::from(*x0.max(x1)) + right,
                i64::from(*y0.max(y1)) + right,
            )
        }
        AgentOp::FloodFill {
            x,
            y,
            mirror_x,
            mirror_y,
            ..
        } => {
            let (x, y) = (i64::from(*x), i64::from(*y));
            point(x, y)
                && (!mirror_x || point(i64::from(canvas.w) - x - 1, y))
                && (!mirror_y || point(x, i64::from(canvas.h) - y - 1))
        }
        _ => false,
    }
}
