use super::*;
use crate::agent_preview::{preview_plan, PreviewOptions};

const INK: &str = "layer-1";
const OPEN: &str = "layer-2";
const SOURCE: [u8; 12] = [15, 14, 13, 0, 10, 20, 30, 88, 12, 34, 56, 255];

fn fixture() -> Project {
    let spec = serde_json::from_value(json!({
        "width":3,"height":1,"frames":2,"layers":["Ink","Open"],"palette":["#ff0000"]
    }))
    .unwrap();
    let mut doc = create_project(spec).unwrap();
    let id = &doc.manifest.frames[0].cels[INK];
    doc.cel_store.get_mut(id).unwrap().copy_from_slice(&SOURCE);
    doc
}

fn lock_parent(doc: &mut Project) {
    for (id, parent) in [("root", None), ("nested", Some("root"))] {
        doc.manifest.layers.push(Layer {
            id: id.into(),
            name: id.into(),
            kind: LayerKind::Group,
            parent_id: parent.map(str::to_owned),
            locked: parent.is_none(),
            visible: true,
            opacity: 100,
            ..Default::default()
        });
    }
    doc.manifest.layers[0].parent_id = Some("nested".into());
    doc.manifest.validated_buffers().unwrap();
}

fn pixels<'a>(doc: &'a Project, layer: &str, frame: usize) -> &'a [u8] {
    &doc.cel_store[&doc.manifest.frames[frame].cels[layer]]
}

fn ops(value: Value) -> Vec<AgentOp> {
    serde_json::from_value(value).unwrap()
}

fn preview(doc: &Project, ops: &[AgentOp]) -> FileResult<Vec<u8>> {
    let options = PreviewOptions {
        scale: Some(1),
        contact_sheet: true,
        ..Default::default()
    };
    Ok(preview_plan(doc, &options, ops)?.0.png_bytes)
}

fn assert_rejected(doc: &Project, op: Value, reason: &str) {
    // A successful first operation must also be rolled back on a later rejection.
    let batch = ops(json!([{"op":"drawGrid","layer":OPEN,"rows":["0"]}, op]));
    let mut copy = doc.clone();
    let error = apply_ops(&mut copy, &batch, false).unwrap_err().to_string();
    assert!(error.contains(reason), "{error} for {batch:?}");
    assert_eq!(copy, *doc);
    assert_eq!(preview(doc, &batch).unwrap_err().to_string(), error);
    assert_eq!(
        plan_with_strokes(doc.clone(), &batch, &mut StrokeTrace::tip_only())
            .unwrap_err()
            .to_string(),
        error
    );
}

#[test]
fn nested_lock_protects_explicit_active_and_empty_targets() {
    let mut doc = fixture();
    lock_parent(&mut doc);
    doc.manifest.frames[1].cels.remove(INK);
    for op in [
        json!({"op":"drawGrid","rows":["0"]}),
        json!({"op":"setPixels","layer":"Ink","frame":1,"pixels":[{"x":1,"y":0,"color":"#123"}]}),
        json!({"op":"clearRect","x":0,"y":0,"w":3,"h":1}),
        json!({"op":"shiftCel","dx":1,"dy":0}),
        json!({"op":"flipCel","horizontal":true}),
        json!({"op":"copyCel","srcLayer":OPEN,"srcFrame":0,"dstLayer":INK,"dstFrame":1}),
        json!({"op":"copyCel","srcLayer":OPEN,"srcFrame":0,"dstLayer":INK,"dstFrame":0,"linked":true}),
        json!({"op":"outline","layer":INK,"inner":true}),
        json!({"op":"dropShadow","layer":INK}),
        json!({"op":"remapPalette","layer":INK,"mapping":{"#0c2238":"#fff"}}),
        json!({"op":"quantizeToPalette","frame":1,"layer":INK}),
    ] {
        assert_rejected(&doc, op, "锁定");
    }
}

#[test]
fn non_raster_selection_requires_a_target_but_explicit_new_layers_still_work() {
    let mut doc = fixture();
    lock_parent(&mut doc);
    doc.manifest.layers[2].locked = false;
    doc.manifest.active_layer = 2;
    for kind in [LayerKind::Reference, LayerKind::Tilemap, LayerKind::Group] {
        doc.manifest.layers[2].kind = kind;
        assert_rejected(&doc, json!({"op":"drawGrid","rows":["0"]}), "光栅图层");
        assert_rejected(&doc, json!({"op":"copyCel","srcFrame":0,"dstFrame":1}), "光栅图层");
    }
    let batch = ops(json!([
        {"op":"addLayer","id":"new-ink","name":"New","parentId":"nested"},
        {"op":"drawGrid","layer":"new-ink","rows":["0"]},
        {"op":"copyCel","srcLayer":"New","srcFrame":0,"dstFrame":1}
    ]));
    let expected = preview(&doc, &batch).unwrap();
    apply_ops(&mut doc, &batch, false).unwrap();
    assert_eq!(pixels(&doc, INK, 0), SOURCE);
    assert_eq!(pixels(&doc, "new-ink", 0), pixels(&doc, "new-ink", 1));
    assert_eq!(&pixels(&doc, "new-ink", 1)[..4], &[255, 0, 0, 255]);
    assert_eq!(preview(&doc, &[]).unwrap(), expected);
}

#[test]
fn alpha_lock_preserves_partial_alpha_and_hidden_rgb_in_preview_stream_and_playback() {
    let mut doc = fixture();
    doc.manifest.layers[0].alpha_lock = true;
    for op in [
        json!({"op":"drawGrid","rows":["aaa"],"legend":{"a":"#ff0000bb"}}),
        json!({"op":"setPixels","pixels":[
            {"x":0,"y":0,"color":"#f00"},
            {"x":1,"y":0,"color":"#f00"},
            {"x":2,"y":0,"color":"#ff000010"}
        ]}),
        json!({"op":"drawLine","x0":0,"y0":0,"x1":2,"y1":0,"color":"@0"}),
        json!({"op":"drawRect","x":0,"y":0,"w":3,"h":1,"color":"@0"}),
        json!({"op":"drawEllipse","cx":1,"cy":0,"rx":1,"ry":0,"color":"@0"}),
    ] {
        let batch = ops(json!([op]));
        let expected = preview(&doc, &batch).unwrap();
        let mut tip = StrokeTrace::tip_only();
        let (after, report) = plan_with_strokes(doc.clone(), &batch, &mut tip).unwrap();
        assert_eq!(report.pixels_modified, 2);
        assert_eq!(pixels(&after, INK, 0), &[15,14,13,0,255,0,0,88,255,0,0,255]);
        assert_eq!(preview(&after, &[]).unwrap(), expected);
        assert_eq!(
            serde_json::from_str::<Value>(&tip.packet_metadata().unwrap()).unwrap(),
            json!({"cel":doc.manifest.frames[0].cels[INK],"x":2,"y":0})
        );
        let mut playback = StrokeTrace::new(true);
        let (replayed, _) = plan_with_strokes(doc.clone(), &batch, &mut playback).unwrap();
        assert_eq!(replayed, after);
        let trace: Value = serde_json::from_str(&playback.packet_metadata().unwrap()).unwrap();
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(trace["data"].as_str().unwrap())
            .unwrap();
        assert_eq!(bytes, [1,0,0,0,255,0,0,88,2,0,0,0,255,0,0,255]);
    }
    let batch = ops(json!([{"op":"floodFill","x":1,"y":0,"color":"#f00"}]));
    let (after, report) = plan_ops(&doc, &batch).unwrap();
    assert_eq!(report.pixels_modified, 1);
    assert_eq!(&pixels(&after, INK, 0)[4..8], &[255,0,0,88]);
}

#[test]
fn skipped_writes_never_create_or_unlink_a_cel() {
    let mut doc = fixture();
    doc.manifest.layers[0].alpha_lock = true;
    doc.manifest.frames[1].cels = doc.manifest.frames[0].cels.clone();
    doc.manifest.frames[1].cels.remove(OPEN);
    prune_unused_cels(&mut doc);
    let noop = ops(json!([
        {"op":"clearRect","x":0,"y":0,"w":3,"h":1},
        {"op":"drawGrid","rows":["..."],"clearDot":true},
        {"op":"drawGrid","rows":["aaa"],"legend":{"a":"#abcdee00"}},
        {"op":"setPixels","pixels":[{"x":1,"y":0,"color":"transparent"}]},
        {"op":"floodFill","x":0,"y":0,"color":"@0"},
        {"op":"floodFill","x":1,"y":0,"color":"none"},
        {"op":"clearRect","frame":1,"layer":OPEN,"x":0,"y":0,"w":1,"h":1}
    ]));
    let mut trace = StrokeTrace::tip_only();
    let (after, report) = plan_with_strokes(doc.clone(), &noop, &mut trace).unwrap();
    assert_eq!(after, doc);
    assert_eq!(report.pixels_modified, 0);
    assert!(trace.packet_metadata().is_none());

    let mixed = ops(json!([
        {"op":"drawGrid","layer":OPEN,"rows":["0"]},
        {"op":"clearRect","x":0,"y":0,"w":3,"h":1}
    ]));
    for mut trace in [StrokeTrace::tip_only(), StrokeTrace::new(true)] {
        plan_with_strokes(doc.clone(), &mixed, &mut trace).unwrap();
        let tip_only = trace.tip_only;
        let info: Value = serde_json::from_str(&trace.packet_metadata().unwrap()).unwrap();
        let id = &doc.manifest.frames[0].cels[OPEN];
        if tip_only {
            assert_eq!(info, json!({"cel":id,"x":0,"y":0}));
        } else {
            assert_eq!(info["cels"], json!([id]));
        }
    }
    let (changed, _) = plan_ops(&doc, &ops(json!([{"op":"drawGrid","rows":[".0"]}]))).unwrap();
    assert_ne!(changed.manifest.frames[0].cels[INK], changed.manifest.frames[1].cels[INK]);
    assert_eq!(pixels(&changed, INK, 1), SOURCE);
}

#[test]
fn alpha_lock_blocks_shape_replacement_but_allows_color_filters() {
    let mut doc = fixture();
    doc.manifest.layers[0].alpha_lock = true;
    for op in [
        json!({"op":"copyCel","srcFrame":1,"dstFrame":0,"linked":true}),
        json!({"op":"copyCel","srcFrame":1,"dstFrame":0}),
        json!({"op":"flipCel","vertical":true}),
        json!({"op":"shiftCel","dx":1,"dy":0}),
        json!({"op":"outline","layer":INK}),
        json!({"op":"dropShadow","layer":INK}),
    ] {
        assert_rejected(&doc, op, "透明度");
    }
    let batch = ops(json!([
        {"op":"remapPalette","layer":INK,"mapping":{"#0a141e58":"#abcdef","#0f0e0d00":"#def","#0c2238":"transparent"}},
        {"op":"outline","layer":INK,"inner":true,"color":"#abcdef"}
    ]));
    let (remapped, _) = plan_ops(&doc, &batch[..1]).unwrap();
    assert_eq!(pixels(&remapped, INK, 0), &[15, 14, 13, 0, 171, 205, 239, 88, 12, 34, 56, 255]);
    let (tinted, _) = plan_ops(&doc, &batch).unwrap();
    assert_eq!(pixels(&tinted, INK, 0), &[15,14,13,0,171,205,239,88,171,205,239,255]);
    let batch = ops(json!([{"op":"quantizeToPalette","snapAlpha":true}]));
    let (snapped, _) = plan_ops(&doc, &batch).unwrap();
    assert_eq!(pixels(&snapped, INK, 0), &[15,14,13,0,255,0,0,88,255,0,0,255]);
    for operation in [
        json!({"op":"cleanup","maxIslandSize":3}),
        json!({"op":"outline"}),
        json!({"op":"dropShadow","offsetY":0}),
    ] {
        assert_eq!(plan_ops(&doc, &ops(json!([operation]))).unwrap().0, doc);
    }
}

#[test]
fn bulk_filters_detach_only_writable_links_and_keep_nested_locks_unchanged() {
    let mut doc = fixture();
    lock_parent(&mut doc);
    let batch = ops(json!([
        {"op":"copyCel","srcFrame":0,"srcLayer":INK,"dstFrame":0,"dstLayer":OPEN,"linked":true},
        {"op":"copyCel","srcFrame":0,"srcLayer":INK,"dstFrame":1,"dstLayer":OPEN,"linked":true}
    ]));
    apply_ops(&mut doc, &batch, false).unwrap();
    for operation in [
        json!({"op":"cleanup","maxIslandSize":2}),
        json!({"op":"outline"}),
        json!({"op":"remapPalette","mapping":{"#0c2238":"#fff"}}),
        json!({"op":"dropShadow","offsetX":-1,"offsetY":0}),
        json!({"op":"quantizeToPalette"}),
    ] {
        let filter = ops(json!([operation]));
        let (after, _) = plan_ops(&doc, &filter).unwrap();
        assert_eq!(pixels(&after, INK, 0), SOURCE);
        assert_ne!(pixels(&after, OPEN, 0), SOURCE, "{filter:?}");
        assert_eq!(after.manifest.frames[0].cels[OPEN], after.manifest.frames[1].cels[OPEN]);
        assert_eq!(preview(&doc, &filter).unwrap(), preview(&after, &[]).unwrap());
    }
}

#[test]
fn material_references_survive_paint_and_color_filters() {
    let mut doc = fixture();
    let source = doc.manifest.frames[0].cels[INK].clone();
    let mut maps = doc.manifest.effective_material_maps().into_owned();
    maps.cels.emission.insert(doc.manifest.frames[0].id.clone(), source.clone());
    doc.manifest.set_material_maps(maps);
    for operation in [json!({"op":"drawGrid","rows":["0"]}), json!({"op":"quantizeToPalette"})] {
        let (after, _) = plan_ops(&doc, &ops(json!([operation]))).unwrap();
        assert_eq!(after.cel_store[&source], SOURCE);
        assert_ne!(after.manifest.frames[0].cels[INK], source);
    }
}

#[test]
fn live_plan_reuses_private_buffers_and_scoped_filters_isolate_links() {
    let doc = fixture();
    let edited = pixels(&doc, INK, 0).as_ptr();
    let untouched = pixels(&doc, OPEN, 0).as_ptr();
    let batch = ops(json!([{"op":"drawGrid","rows":["0"]}]));
    let (doc, _) = plan_with_strokes(doc, &batch, &mut StrokeTrace::tip_only()).unwrap();
    assert_eq!(pixels(&doc, INK, 0).as_ptr(), edited);
    assert_eq!(pixels(&doc, OPEN, 0).as_ptr(), untouched);

    let batch = ops(json!([
        {"op":"addFrame","duplicateFrom":0,"linked":true},
        {"op":"addFrame","duplicateFrom":0,"linked":false},
        {"op":"remapPalette","frame":2,"layer":"Ink","mapping":{"#ff0000":"#00ff00"}}
    ]));
    let (after, _) = plan_ops(&doc, &batch).unwrap();
    assert_eq!(pixels(&after, INK, 0), pixels(&doc, INK, 0));
    assert_eq!(&pixels(&after, INK, 2)[..4], &[0, 255, 0, 255]);
    assert_eq!(pixels(&after, INK, 3), pixels(&doc, INK, 0));
    let frames = &after.manifest.frames;
    assert_eq!(frames[0].cels[OPEN], frames[2].cels[OPEN]);
    assert_ne!(frames[0].cels[OPEN], frames[3].cels[OPEN]);
}

#[test]
fn oversized_creation_and_resize_are_rejected_before_allocating_the_cels() {
    let spec = serde_json::from_value(json!({"width":1024,"height":1024,"frames":512})).unwrap();
    assert!(create_project(spec).unwrap_err().to_string().contains("上限"));
    let spec = serde_json::from_value(json!({"width":1,"height":1,"frames":65})).unwrap();
    let doc = create_project(spec).unwrap();
    let resize = ops(json!([{"op":"resizeCanvas","width":1024,"height":1024}]));
    assert!(plan_ops(&doc, &resize).unwrap_err().to_string().contains("上限"));
}
