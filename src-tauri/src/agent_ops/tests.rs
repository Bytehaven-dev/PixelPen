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

#[test]
fn playback_candidates_match_committed_pixels_and_preserve_the_tile_alias() {
    let mut doc = create_project(serde_json::from_value(json!({
        "width": 3, "height": 1, "frames": 2, "layers": ["base", "ink"]
    })).unwrap()).unwrap();
    let first = doc.manifest.frames[0].cels[INK].clone();
    let second = doc.manifest.frames[1].cels[INK].clone();
    doc.cel_store.get_mut(&first).unwrap()[8..].copy_from_slice(&[0, 0, 255, 255]);
    doc.cel_store.get_mut(&second).unwrap()[4..8].copy_from_slice(&[128, 128, 0, 255]);
    // A tile grid in frame 1 deliberately shares its ID with frame 2's raster.
    doc.manifest.layers.push(Layer {
        id: "ground".into(), name: "ground".into(), kind: LayerKind::Tilemap,
        tileset_id: Some("ground".into()), visible: true, opacity: 100, ..Default::default()
    });
    doc.manifest.tilesets.push(serde_json::from_value(json!({
        "id":"ground", "name":"ground", "tileW":1, "tileH":1, "autoTileMode":"none",
        "tiles":[{"index":1, "celId":"pix-ground-1", "props":{}}]
    })).unwrap());
    doc.tile_pixel_store.insert("pix-ground-1".into(), vec![1; 4]);
    doc.manifest.frames[0].cels.insert("ground".into(), second.clone());
    doc.tilemap_store.insert(second, vec![0; 3]);

    let paint = json!({"op":"setPixels","frame":1,"pixels":[{"x":0,"y":0,"color":"#ff0000"}]});
    let shift = json!({"op":"shiftCel","frame":1,"dx":1,"dy":0});
    let mut samples = Vec::new();
    for (name, steps) in [
        ("paint", json!([paint])),
        ("shift", json!([paint, shift])),
        ("flip", json!([paint, {"op":"flipCel","frame":1,"horizontal":true}])),
        ("remap", json!([paint, {"op":"remapPalette","mapping":{"#ff0000":"#0077cc"}}])),
        ("link", json!([paint, {"op":"copyCel","srcFrame":1,"dstFrame":0,"linked":true}])),
        ("before", json!([shift, paint, {"op":"setPixels","frame":1,"pixels":[{"x":0,"y":0,"color":"#ffff00"}]}])),
        ("middle", json!([paint, shift, paint])),
    ] {
        let batch = ops(steps);
        let mut trace = StrokeTrace::new(true);
        let (candidate, _) = plan_with_strokes(doc.clone(), &batch, &mut trace).unwrap();
        let mut committed = doc.clone();
        apply_ops(&mut committed, &batch, false).unwrap();
        assert_eq!(candidate, committed, "{name}");
        assert_eq!(candidate.tilemap_store, doc.tilemap_store, "{name}");
        let metadata = trace.packet_metadata();
        assert_eq!(metadata.is_none(), name == "middle", "{name}");
        samples.push(json!({"name": name, "trace": metadata, "manifest": candidate.manifest, "rgba": candidate.cel_store}));
    }
    if let Some(path) = std::env::var_os("PIXELPEN_PLAYBACK_FIXTURES") {
        let playback = json!({"manifest": doc.manifest, "rgba": doc.cel_store, "grids": doc.tilemap_store,
            "tilePixels": doc.tile_pixel_store, "samples": samples});
        std::fs::write(Path::new(&path).join("playback.json"), playback.to_string()).unwrap();
    }
}

#[test]
fn brush_targets_are_exact_and_cannot_weaken_scope_or_change_active_cels() {
    let doc = fixture();
    let groups = [BrushBatch { brush_id: "left".into(), name: None, count: 1 }];
    let payload = json!([{"op":"drawGrid","rows":["000"]}]);
    let scope: WriteScope = serde_json::from_value(json!({
        "width":3,"height":1,"layerId":INK,"frameIds":[doc.manifest.frames[0].id],
        "bounds":{"x":0,"y":0,"w":3,"h":1},"bits":"BQ=="
    })).unwrap();
    let draw = |plan: Value| -> FileResult<_> {
        let plans: Vec<BrushSpec> = serde_json::from_value(plan)?;
        let mut trace = StrokeTrace::tip_only().with_scope(Some(scope.clone()));
        let mut commands = ops(payload.clone());
        trace.bind_brushes(&doc.manifest, &mut commands, Some(&groups), Some(&plans))?;
        plan_with_strokes(doc.clone(), &commands, &mut trace)
    };
    for invalid in [
        json!([{"id":"left","frame":0,"layer":"Ink"}]), // display name
        json!([{"id":"other","frame":0,"layer":INK}]),
        json!([{"id":"left","frame":0,"layer":OPEN}]),
        json!([{"id":"left","frame":1,"layer":INK}]),
        json!([{"id":"left","frame":0,"layer":INK,"bounds":{"x":0,"y":0,"w":4,"h":1}}]),
    ] {
        assert!(draw(invalid).unwrap_err().to_string().starts_with("WRITE_SCOPE:"));
    }
    let (next, report) = draw(json!([{"id":"left","frame":0,"layer":INK}])).unwrap();
    assert_eq!(report.clipped_writes, Some(1));
    assert_eq!(pixels(&next, INK, 0), &[255,0,0,255,10,20,30,88,255,0,0,255]);
    assert_eq!(pixels(&doc, INK, 0), SOURCE);
    assert!(StrokeTrace::tip_only().bind_brushes(&doc.manifest, &mut ops(payload), Some(&groups), None).is_err());
}

#[test]
fn brush_tips_follow_detached_cels_and_ignore_skipped_batches() {
    let mut doc = fixture();
    let source = doc.manifest.frames[0].cels[INK].clone();
    doc.manifest.frames[1].cels.insert(INK.into(), source.clone());
    doc.manifest.layers[0].alpha_lock = true;
    let plan: Vec<BrushSpec> = serde_json::from_value(json!([
        {"id":"next","frame":1,"layer":INK},
        {"id":"paint","frame":0,"layer":OPEN},
        {"id":"empty","frame":0,"layer":INK}
    ])).unwrap();
    let groups = ["next","paint","empty"].map(|id| BrushBatch { brush_id:id.into(), name:None, count:1 });
    let mut commands = ops(json!([
        {"op":"drawGrid","rows":[".0."]},
        {"op":"drawGrid","rows":["0.."],"mirrorX":true},
        {"op":"drawGrid","rows":["0.."]}
    ]));
    let mut trace = StrokeTrace::tip_only();
    trace.bind_brushes(&doc.manifest, &mut commands, Some(&groups), Some(&plan)).unwrap();
    let (next, _) = plan_with_strokes(doc, &commands, &mut trace).unwrap();
    assert_ne!(next.manifest.frames[1].cels[INK], source);
    assert_eq!(pixels(&next, INK, 0), SOURCE);
    let tip: Value = serde_json::from_str(&trace.packet_metadata().unwrap()).unwrap();
    assert_eq!(tip["tips"], json!([
        {"id":"next","cel":next.manifest.frames[1].cels[INK],"x":1,"y":0},
        {"id":"paint","cel":next.manifest.frames[0].cels[OPEN],"x":2,"y":0}
    ]));
    assert_eq!(tip["cel"], next.manifest.frames[0].cels[OPEN]);
    let mut trace = StrokeTrace::tip_only();
    let mut unchanged = ops(json!([{"op":"drawGrid","rows":[".0."]}]));
    trace.bind_brushes(&next.manifest, &mut unchanged, Some(&groups[..1]), Some(&plan[..1])).unwrap();
    plan_with_strokes(next, &unchanged, &mut trace).unwrap();
    assert!(trace.packet_metadata().is_none());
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

#[test]
fn move_and_duplicate_layers_track_order_cels_and_locks() {
    let mut doc = fixture();
    apply_ops(&mut doc, &ops(json!([{"op":"moveLayer","layer":"layer-1","index":1}])), false).unwrap();
    let ids: Vec<&str> = doc.manifest.layers.iter().map(|l| l.id.as_str()).collect();
    assert_eq!(ids, ["layer-2", "layer-1"]);
    assert_eq!(doc.manifest.active_layer, 1);
    assert_rejected(&doc, json!({"op":"moveLayer","layer":"layer-1","index":2}), "越界");
    assert_rejected(&doc, json!({"op":"moveLayer","layer":"missing","index":0}), "找不到图层");

    let source_pixels = pixels(&doc, "layer-1", 0).to_vec();
    let report = apply_ops(&mut doc, &ops(json!([{"op":"duplicateLayer","layer":"layer-1","name":"Ink copy"}])), false).unwrap();
    assert!(report.summary[0].starts_with("duplicateLayer ->"), "{:?}", report.summary);
    let copy = doc.manifest.layers.last().unwrap();
    assert_eq!(copy.name, "Ink copy");
    assert_ne!(copy.id, "layer-1");
    assert_eq!(pixels(&doc, &copy.id, 0), source_pixels.as_slice());
    assert_ne!(doc.manifest.frames[0].cels[&copy.id], doc.manifest.frames[0].cels["layer-1"]);
    // An independent copy is not a linked cel: editing one keeps the other intact.
    let copy_id = copy.id.clone();
    apply_ops(&mut doc, &ops(json!([{"op":"clearRect","layer":copy_id,"x":0,"y":0,"w":3,"h":1}])), false).unwrap();
    assert_ne!(pixels(&doc, &copy_id, 0), source_pixels.as_slice());
    assert_eq!(pixels(&doc, "layer-1", 0), source_pixels.as_slice());

    // linked=true adds another reference to the same cels, including on a second frame.
    apply_ops(&mut doc, &ops(json!([{"op":"duplicateLayer","layer":"layer-1","id":"ink-link","linked":true}])), false).unwrap();
    for frame in &doc.manifest.frames {
        assert_eq!(frame.cels.get("ink-link"), frame.cels.get("layer-1"));
    }
    assert_rejected(&doc, json!({"op":"duplicateLayer","layer":"layer-1","id":"ink-link"}), "已存在");

    let mut locked = fixture();
    lock_parent(&mut locked);
    assert_rejected(&locked, json!({"op":"moveLayer","layer":"layer-1","index":1}), "锁定");
    assert_rejected(&locked, json!({"op":"duplicateLayer","layer":"layer-1"}), "锁定");
}

#[test]
fn remove_socket_and_export_profile_by_id_or_name() {
    let mut doc = fixture();
    let setup = ops(json!([
        {"op":"upsertSocket","id":"hand","name":"Hand","keyframes":{"0":{"x":1.0,"y":2.0,"angle":0.0}}},
        {"op":"upsertExportProfile","profile":{"id":"hero","name":"Hero","target":"godot-spriteframes","outputDir":"out","baseName":"hero"}}
    ]));
    apply_ops(&mut doc, &setup, false).unwrap();
    assert_eq!(doc.manifest.metadata.sockets.len(), 1);
    assert_eq!(doc.manifest.export_profiles.len(), 1);
    let attachment: crate::schema::SocketAttachment = serde_json::from_value(json!({
        "socketId":"hand","sourcePath":"sword.png","offsetX":0,"offsetY":0,"angleOffset":0,
        "zOrder":"front","visible":true
    }))
    .unwrap();
    doc.manifest.metadata.socket_attachments.push(attachment);
    apply_ops(&mut doc, &ops(json!([{"op":"removeSocket","name":"Hand"}])), false).unwrap();
    assert!(doc.manifest.metadata.sockets.is_empty());
    assert!(doc.manifest.metadata.socket_attachments.is_empty());
    assert_rejected(&doc, json!({"op":"removeSocket","id":"hand"}), "找不到");
    assert_rejected(&doc, json!({"op":"removeSocket"}), "需要 id 或 name");

    apply_ops(&mut doc, &ops(json!([{"op":"removeExportProfile","id":"hero"}])), false).unwrap();
    assert!(doc.manifest.export_profiles.is_empty());
    assert_rejected(&doc, json!({"op":"removeExportProfile","name":"Hero"}), "找不到");
}

#[test]
fn schema_lists_every_agent_op_once() {
    let schema = schema_json();
    let mut names: Vec<String> = schema["agentOps"]["variants"]
        .as_array()
        .unwrap()
        .iter()
        .map(|variant| variant["op"].as_str().unwrap().to_string())
        .collect();
    let expected = [
        "setPalette", "remapPalette", "quantizeToPalette", "resizeCanvas", "addLayer", "updateLayer",
        "removeLayer", "moveLayer", "duplicateLayer", "addFrame", "updateFrame", "removeFrame", "setTags",
        "drawGrid", "setPixels", "drawLine", "drawRect", "drawEllipse", "floodFill", "clearRect",
        "shiftCel", "flipCel", "copyCel", "rotateCel", "shiftRegion", "flipRegion", "copyRegion",
        "outline", "dropShadow", "cleanup", "autoTrim",
        "generateNormals", "setPivot", "setSlice9", "upsertBox", "removeBox", "upsertSocket",
        "removeSocket", "upsertExportProfile", "removeExportProfile",
    ];
    names.sort();
    let mut expected_sorted = expected.to_vec();
    expected_sorted.sort_unstable();
    assert_eq!(names, expected_sorted);
}

#[test]
fn schema_documents_p2_mcp_and_live_bridge_controls() {
    let schema = schema_json();
    assert_eq!(schema["mcp"]["protocolVersion"], "2026-07-28");
    assert_eq!(
        schema["mcp"]["legacyProtocolVersions"],
        json!(["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"])
    );
    assert_eq!(
        schema["mcp"]["resourceTemplates"],
        json!(["pixelpen://guide/{topic}", "pixelpen://guide-en/{topic}"])
    );
    assert!(
        schema["mcp"]["structuredContent"]
            .as_str()
            .unwrap()
            .contains("structuredContent")
    );
    assert!(
        schema["live"]["tabs"]
            .as_str()
            .unwrap()
            .contains("agentLocked")
    );
    assert!(schema["live"].get("instances").is_none());
    assert!(
        schema["live"]["discovery"]
            .as_str()
            .unwrap()
            .contains("live-session.json")
    );
    assert!(schema["live"]["audit"].as_str().unwrap().contains("agent_audit_log"));
}

fn reject(doc: &Project, op: Value, reason: &str) {
    let mut copy = doc.clone();
    let error = apply_ops(&mut copy, &ops(json!([op])), false).unwrap_err().to_string();
    assert!(error.contains(reason), "{error}");
    assert_eq!(copy, *doc);
}

#[test]
fn rotate_cel_and_region_ops_edit_only_the_selected_area() {
    let spec = serde_json::from_value(json!({
        "width":4,"height":4,"frames":1,"layers":["Ink"],"palette":["#ff0000","#00ff00","#0000ff"]
    }))
    .unwrap();
    let mut doc = create_project(spec).unwrap();
    let paint = ops(json!([
        {"op":"setPixels","pixels":[
            {"x":0,"y":0,"color":"#ff0000"},
            {"x":1,"y":0,"color":"#00ff00"},
            {"x":0,"y":1,"color":"#0000ff"}
        ]}
    ]));
    apply_ops(&mut doc, &paint, false).unwrap();
    let red = [255, 0, 0, 255];
    let green = [0, 255, 0, 255];
    let blue = [0, 0, 255, 255];
    let at = |doc: &Project, x: usize, y: usize| -> [u8; 4] {
        let id = &doc.manifest.frames[0].cels[INK];
        let raw = &doc.cel_store[id];
        let o = (y * 4 + x) * 4;
        [raw[o], raw[o + 1], raw[o + 2], raw[o + 3]]
    };
    assert_eq!(at(&doc, 0, 0), red);

    // 90° clockwise: (x, y) -> (3 - y, x).
    apply_ops(&mut doc, &ops(json!([{"op":"rotateCel","quarterTurns":1}])), false).unwrap();
    assert_eq!(at(&doc, 3, 0), red);
    assert_eq!(at(&doc, 3, 1), green);
    assert_eq!(at(&doc, 2, 0), blue);
    apply_ops(&mut doc, &ops(json!([{"op":"rotateCel","quarterTurns":3}])), false).unwrap();
    assert_eq!(at(&doc, 0, 0), red);
    assert_eq!(at(&doc, 1, 0), green);
    assert_eq!(at(&doc, 0, 1), blue);
    reject(&doc, json!({"op":"rotateCel","quarterTurns":4}), "quarterTurns");
    reject(&doc, json!({"op":"rotateCel","quarterTurns":0,"layer":"missing"}), "quarterTurns");

    // flipRegion mirrors only the given rect: columns 0..2 -> 0 and 1 swap, column 2 stays.
    apply_ops(&mut doc, &ops(json!([{"op":"flipRegion","x":0,"y":0,"w":2,"h":1,"horizontal":true}])), false).unwrap();
    assert_eq!(at(&doc, 0, 0), green);
    assert_eq!(at(&doc, 1, 0), red);
    assert_eq!(at(&doc, 0, 1), blue);
    reject(&doc, json!({"op":"flipRegion","x":0,"y":0,"w":2,"h":1}), "horizontal");
    reject(&doc, json!({"op":"flipRegion","x":3,"y":0,"w":2,"h":1,"horizontal":true}), "画布内");

    // shiftRegion moves inside the region only: (0,0) -> (1,0), rest cleared, outside kept.
    apply_ops(&mut doc, &ops(json!([{"op":"shiftRegion","x":0,"y":0,"w":2,"h":2,"dx":1,"dy":0}])), false).unwrap();
    assert_eq!(at(&doc, 0, 0), [0; 4]);
    assert_eq!(at(&doc, 1, 0), green);
    assert_eq!(at(&doc, 0, 1), [0; 4]);
    assert_eq!(at(&doc, 1, 1), blue);
    // wrap moves inside the region again.
    apply_ops(&mut doc, &ops(json!([{"op":"shiftRegion","x":0,"y":0,"w":2,"h":2,"dx":1,"dy":0,"wrap":true}])), false).unwrap();
    assert_eq!(at(&doc, 0, 0), green);
    assert_eq!(at(&doc, 0, 1), blue);
    assert_eq!(at(&doc, 1, 0), [0; 4]);

    // copyRegion copies the rect into another layer without clearing the destination.
    let setup = ops(json!([{"op":"addLayer","name":"Top"}]));
    apply_ops(&mut doc, &setup, false).unwrap();
    let top = doc.manifest.layers.last().unwrap().id.clone();
    apply_ops(&mut doc, &ops(json!([{"op":"setPixels","layer":top,"pixels":[{"x":3,"y":3,"color":"#ff0000"}]}])), false).unwrap();
    apply_ops(&mut doc, &ops(json!([{"op":"copyRegion","srcLayer":INK,"dstLayer":top,"x":0,"y":0,"w":1,"h":1,"dstX":2,"dstY":2}])), false).unwrap();
    let top_raw = &doc.cel_store[&doc.manifest.frames[0].cels[&top]];
    assert_eq!(&top_raw[((2 * 4 + 2) * 4)..((2 * 4 + 2) * 4) + 4], green);
    assert_eq!(&top_raw[((3 * 4 + 3) * 4)..((3 * 4 + 3) * 4) + 4], red);
    reject(&doc, json!({"op":"copyRegion","srcFrame":0,"dstFrame":5,"x":0,"y":0,"w":1,"h":1}), "帧索引");
}

#[test]
fn drawing_ops_mirror_around_canvas_axes_and_ops_accept_scope() {
    let spec = serde_json::from_value(json!({
        "width":6,"height":4,"frames":2,"layers":["Ink"],"palette":["#ff0000"]
    }))
    .unwrap();
    let mut doc = create_project(spec).unwrap();
    apply_ops(&mut doc, &ops(json!([
        {"op":"drawRect","x":0,"y":0,"w":1,"h":1,"color":"#ff0000","mirrorX":true,"mirrorY":true}
    ])), false).unwrap();
    let raw = &doc.cel_store[&doc.manifest.frames[0].cels[INK]];
    let lit: Vec<(usize, usize)> = raw
        .chunks_exact(4)
        .enumerate()
        .filter(|(_, px)| px[3] != 0)
        .map(|(i, _)| (i % 6, i / 6))
        .collect();
    assert_eq!(lit, vec![(0, 0), (5, 0), (0, 3), (5, 3)]);

    // cleanup with frame/layer scope only touches the selected frame.
    let dirty = ops(json!([
        {"op":"setPixels","frame":0,"pixels":[{"x":0,"y":0,"color":"#ff0000"},{"x":5,"y":3,"color":"#ff0000"}]},
        {"op":"setPixels","frame":1,"pixels":[{"x":0,"y":0,"color":"#ff0000"}]},
        {"op":"cleanup","frame":0,"layer":INK,"maxIslandSize":1}
    ]));
    apply_ops(&mut doc, &dirty, false).unwrap();
    let frame0 = &doc.cel_store[&doc.manifest.frames[0].cels[INK]];
    assert!(frame0.iter().all(|&b| b == 0), "scoped cleanup cleared isolated pixels in frame 0");
    let frame1 = &doc.cel_store[&doc.manifest.frames[1].cels[INK]];
    assert_eq!(frame1[3], 255, "unscoped frame 1 survived");
    reject(&doc, json!({"op":"cleanup","frame":9}), "帧索引");

    // autoTrim scoped to the layer only considers that layer's pixels.
    let mut trimmed = doc.clone();
    apply_ops(&mut trimmed, &ops(json!([{"op":"autoTrim","margin":0,"layer":INK}])), false).unwrap();
    assert!(trimmed.manifest.width <= 6 && trimmed.manifest.height <= 4);
    reject(&doc, json!({"op":"autoTrim","layer":"missing"}), "找不到");

    // generateNormals frame scope validates the frame index.
    reject(&doc, json!({"op":"generateNormals","bevel":16,"frame":9}), "帧索引");
    reject(&doc, json!({"op":"generateNormals","bevel":17}), "bevel");
    // Cleanup cleared frame 0. Leave it eligible for "fill missing" and
    // do not generate a normal for the nonempty frame outside the scope.
    apply_ops(&mut doc, &ops(json!([{"op":"generateNormals","bevel":2,"frame":0}])), false).unwrap();
    assert!(doc.manifest.effective_material_maps().cels.normal.is_empty());
    apply_ops(&mut doc, &ops(json!([
        {"op":"setPixels","frame":0,"pixels":[{"x":2,"y":1,"color":"#ff0000"}]},
        {"op":"generateNormals","bevel":2,"frame":0}
    ])), false).unwrap();
    assert!(doc.manifest.effective_material_maps().cels.normal.get(&doc.manifest.frames[0].id).is_some());
    assert!(doc.manifest.effective_material_maps().cels.normal.get(&doc.manifest.frames[1].id).is_none());
}
