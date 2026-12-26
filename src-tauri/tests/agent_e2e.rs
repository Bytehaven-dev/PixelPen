use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::process::{Command, Stdio};

use base64::Engine;
use image::{ImageFormat, Rgba, RgbaImage};
use serde_json::{json, Value};

fn bin() -> String {
    std::env::var("PIXELPEN_QA_EXE").unwrap_or_else(|_| env!("CARGO_BIN_EXE_pixelpen").to_string())
}

#[test]
fn cli_full_agent_authoring_preview_deep_inspect_autofix_and_import_workflow() {
    let dir = tempfile::tempdir().unwrap();
    let pxp = dir.path().join("hero.pxp");
    let preview = dir.path().join("hero_contact.png");
    let rules_file = dir.path().join("rules.json");
    let sheet_png = dir.path().join("raw_sheet.png");
    let imported_pxp = dir.path().join("imported.pxp");

    // 1. schema
    let out = Command::new(bin())
        .args(["--cli", "schema"])
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(0));
    let schema: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(schema["mcpEntrypoint"], "PixelPen --mcp");
    assert!(schema["agentOps"]["variants"].as_array().unwrap().len() >= 30);

    // 2. --json-errors structured error envelope
    let bad = Command::new(bin())
        .args(["--cli", "--json-errors", "unknown-cmd"])
        .output()
        .unwrap();
    assert_eq!(bad.status.code(), Some(2));
    let bad_json: Value = serde_json::from_slice(&bad.stdout).unwrap();
    assert_eq!(bad_json["ok"], false);
    assert_eq!(bad_json["code"], "invalid_args");

    // 3. new project
    let created = Command::new(bin())
        .args([
            "--cli",
            "new",
            pxp.to_str().unwrap(),
            "--width",
            "16",
            "--height",
            "16",
            "--frames",
            "2",
            "--fps",
            "10",
            "--palette",
            "#181425,#38b764,#a7f070,#ffffff",
        ])
        .output()
        .unwrap();
    assert_eq!(
        created.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&created.stderr)
    );
    let created_json: Value = serde_json::from_slice(&created.stdout).unwrap();
    assert_eq!(created_json["width"], 16);
    assert_eq!(created_json["frameCount"], 2);

    // 4. apply-ops via stdin (`--ops -`), first dry-run, then commit
    let ops_payload = json!({
        "ops": [
            {
                "op": "drawGrid",
                "frame": 0,
                "x": 4,
                "y": 4,
                "legend": { ".": null, "#": "@0", "G": "@1", "H": "@2", "W": "@3" },
                "rows": [
                    "..####..",
                    ".#GGGG#.",
                    "#GGHHGG#",
                    "#GWGGWG#",
                    "#GGGGGG#",
                    ".######."
                ]
            },
            {
                "op": "copyCel",
                "srcFrame": 0,
                "dstFrame": 1
            },
            {
                "op": "shiftCel",
                "frame": 1,
                "dx": 0,
                "dy": 1
            },
            {
                "op": "setPixels",
                "frame": 0,
                "pixels": [{ "x": 1, "y": 1, "color": "#ff00ff" }]
            },
            {
                "op": "setTags",
                "tags": [{ "name": "idle", "from": 0, "to": 1 }]
            },
            {
                "op": "upsertBox",
                "kind": "hitbox",
                "name": "hurt",
                "fromFrame": 0,
                "toFrame": 1,
                "rect": { "x": 12, "y": 4, "w": 10, "h": 8 }
            },
            {
                "op": "upsertSocket",
                "name": "hand",
                "keyframes": { "0": { "x": 11, "y": 8, "angle": 0 } }
            }
        ]
    });

    let mut dry_child = Command::new(bin())
        .args([
            "--cli",
            "apply-ops",
            pxp.to_str().unwrap(),
            "--ops",
            "-",
            "--dry-run",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    dry_child
        .stdin
        .take()
        .unwrap()
        .write_all(ops_payload.to_string().as_bytes())
        .unwrap();
    let dry_out = dry_child.wait_with_output().unwrap();
    assert_eq!(dry_out.status.code(), Some(0));
    let dry_json: Value = serde_json::from_slice(&dry_out.stdout).unwrap();
    assert_eq!(dry_json["report"]["dryRun"], true);

    // Commit for real
    let mut apply_child = Command::new(bin())
        .args(["--cli", "apply-ops", pxp.to_str().unwrap(), "--ops", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    apply_child
        .stdin
        .take()
        .unwrap()
        .write_all(ops_payload.to_string().as_bytes())
        .unwrap();
    let apply_out = apply_child.wait_with_output().unwrap();
    assert_eq!(
        apply_out.status.code(),
        Some(0),
        "{}",
        String::from_utf8_lossy(&apply_out.stderr)
    );

    // 5. inspect --deep --ascii-frame 0
    let insp = Command::new(bin())
        .args([
            "--cli",
            "inspect",
            pxp.to_str().unwrap(),
            "--deep",
            "--ascii-frame",
            "0",
        ])
        .output()
        .unwrap();
    assert_eq!(insp.status.code(), Some(0));
    let insp_json: Value = serde_json::from_slice(&insp.stdout).unwrap();
    assert_eq!(insp_json["frameDiagnostics"][0]["offPalettePixels"], 1);
    assert!(insp_json["frameDiagnostics"][1]["diffPixelsFromPrev"].as_u64().unwrap() > 0);
    assert_eq!(insp_json["asciiDump"]["rows"].as_array().unwrap().len(), 16);

    // 6. render-preview --contact-sheet --grid --overlays --base64
    let prev = Command::new(bin())
        .args([
            "--cli",
            "render-preview",
            pxp.to_str().unwrap(),
            "--out",
            preview.to_str().unwrap(),
            "--contact-sheet",
            "--scale",
            "6",
            "--grid",
            "--overlays",
            "--base64",
        ])
        .output()
        .unwrap();
    assert_eq!(prev.status.code(), Some(0));
    let prev_json: Value = serde_json::from_slice(&prev.stdout).unwrap();
    assert!(preview.is_file());
    let decoded_png = base64::engine::general_purpose::STANDARD
        .decode(prev_json["pngBase64"].as_str().unwrap())
        .unwrap();
    let img = image::load_from_memory_with_format(&decoded_png, ImageFormat::Png).unwrap();
    assert_eq!(img.width(), prev_json["width"].as_u64().unwrap() as u32);

    // 7. validate (detects off-palette pixel + out-of-bounds hitbox, with suggestedOp), then --fix
    fs::write(
        &rules_file,
        json!({
            "enforcePaletteOnly": true,
            "requiredTags": ["idle"],
            "forbidOutOfBoundsHitbox": true
        })
        .to_string(),
    )
    .unwrap();
    let val_fail = Command::new(bin())
        .args([
            "--cli",
            "validate",
            pxp.to_str().unwrap(),
            "--rules",
            rules_file.to_str().unwrap(),
        ])
        .output()
        .unwrap();
    assert_eq!(val_fail.status.code(), Some(1));
    let val_fail_json: Value = serde_json::from_slice(&val_fail.stdout).unwrap();
    let violations = val_fail_json["projects"][0]["violations"]
        .as_array()
        .unwrap();
    assert!(violations.iter().any(|v| v["rule"] == "enforcePaletteOnly" && v["suggestedOp"].is_object()));
    assert!(violations.iter().any(|v| v["rule"] == "forbidOutOfBoundsHitbox" && v["suggestedOp"].is_object()));

    let val_fix = Command::new(bin())
        .args([
            "--cli",
            "validate",
            pxp.to_str().unwrap(),
            "--rules",
            rules_file.to_str().unwrap(),
            "--fix",
        ])
        .output()
        .unwrap();
    assert_eq!(val_fix.status.code(), Some(0));
    let val_fix_json: Value = serde_json::from_slice(&val_fix.stdout).unwrap();
    assert_eq!(val_fix_json["success"], true);
    assert!(val_fix_json["projects"][0]["violations"]
        .as_array()
        .unwrap()
        .is_empty());

    // 8. import-image --mode grid
    let mut sheet = RgbaImage::from_pixel(16, 8, Rgba([0, 0, 0, 0]));
    sheet.put_pixel(2, 2, Rgba([255, 80, 60, 255]));
    sheet.put_pixel(10, 2, Rgba([60, 200, 255, 255]));
    sheet.save(&sheet_png).unwrap();
    let imp = Command::new(bin())
        .args([
            "--cli",
            "import-image",
            sheet_png.to_str().unwrap(),
            "--out",
            imported_pxp.to_str().unwrap(),
            "--mode",
            "grid",
            "--cell-w",
            "8",
            "--cell-h",
            "8",
        ])
        .output()
        .unwrap();
    assert_eq!(imp.status.code(), Some(0));
    let imp_json: Value = serde_json::from_slice(&imp.stdout).unwrap();
    assert_eq!(imp_json["width"], 8);
    assert_eq!(imp_json["height"], 8);
    assert_eq!(imp_json["frameCount"], 2);

    // 9. export-bmfont (.fnt + .png)
    let bmfont_dir = dir.path().join("bmfont_out");
    let bmf = Command::new(bin())
        .args([
            "--cli",
            "export-bmfont",
            imported_pxp.to_str().unwrap(),
            "--out",
            bmfont_dir.to_str().unwrap(),
            "--charset",
            "01",
            "--name",
            "DamageNums",
        ])
        .output()
        .unwrap();
    assert_eq!(bmf.status.code(), Some(0), "{}", String::from_utf8_lossy(&bmf.stderr));
    let bmf_json: Value = serde_json::from_slice(&bmf.stdout).unwrap();
    assert_eq!(bmf_json["glyphCount"], 2);
    let fnt_text = fs::read_to_string(bmfont_dir.join("DamageNums.fnt")).unwrap();
    assert!(fnt_text.contains("info face=\"DamageNums\""));
    assert!(fnt_text.contains("char id=48 "));
    assert!(bmfont_dir.join("DamageNums.png").is_file());

    // 10. unify-assets batch AI asset style pipeline
    let raw_dir = dir.path().join("raw_ai");
    let unified_dir = dir.path().join("unified_out");
    fs::create_dir_all(&raw_dir).unwrap();
    let mut hi_res = RgbaImage::from_pixel(64, 64, Rgba([0, 0, 0, 0]));
    for y in 12..52 {
        for x in 12..52 {
            hi_res.put_pixel(x, y, Rgba([220, 95, 70, 255]));
        }
    }
    hi_res.put_pixel(11, 11, Rgba([220, 95, 70, 40])); // faint anti-aliased fringe
    hi_res.save(raw_dir.join("potion.png")).unwrap();

    let uni = Command::new(bin())
        .args([
            "--cli",
            "unify-assets",
            raw_dir.to_str().unwrap(),
            "--out",
            unified_dir.to_str().unwrap(),
            "--size",
            "16",
            "--palette",
            "#181425,#c7653d,#ffd382",
            "--outline",
            "#181425",
            "--cleanup",
            "1",
        ])
        .output()
        .unwrap();
    assert_eq!(uni.status.code(), Some(0), "{}", String::from_utf8_lossy(&uni.stderr));
    let uni_json: Value = serde_json::from_slice(&uni.stdout).unwrap();
    assert_eq!(uni_json["succeeded"], 1);
    assert_eq!(uni_json["entries"][0]["width"], 16);
    assert!(unified_dir.join("potion.pxp").is_file());
    assert!(unified_dir.join("potion.png").is_file());
}

#[test]
fn mcp_stdio_real_child_process_protocol_round_trip() {
    let dir = tempfile::tempdir().unwrap();
    let pxp = dir.path().join("gem.pxp");
    let export_dir = dir.path().join("godot_out");

    let mut child = Command::new(bin())
        .arg("--mcp")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());

    fn rpc(
        stdin: &mut impl Write,
        stdout: &mut BufReader<std::process::ChildStdout>,
        msg: Value,
    ) -> Value {
        writeln!(stdin, "{msg}").unwrap();
        stdin.flush().unwrap();
        let mut line = String::new();
        stdout.read_line(&mut line).unwrap();
        serde_json::from_str(line.trim()).unwrap()
    }

    let init = rpc(
        &mut stdin,
        &mut stdout,
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": { "protocolVersion": "2025-03-26", "clientInfo": { "name": "qa", "version": "1.0" } }
        }),
    );
    assert_eq!(init["result"]["protocolVersion"], "2025-03-26");

    // Notification should produce no output
    writeln!(
        stdin,
        "{}",
        json!({"jsonrpc": "2.0", "method": "notifications/initialized"})
    )
    .unwrap();
    stdin.flush().unwrap();

    let guide = rpc(
        &mut stdin,
        &mut stdout,
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "resources/read",
            "params": { "uri": "pixelpen://guide" }
        }),
    );
    let guide_text = guide["result"]["contents"][0]["text"].as_str().unwrap();
    assert_eq!(guide_text, include_str!("../../plugins/agent-skill/SKILL.md"));

    let catalog = rpc(
        &mut stdin,
        &mut stdout,
        json!({"jsonrpc":"2.0", "id":20, "method":"tools/list"}),
    );
    let tools = catalog["result"]["tools"].as_array().unwrap();
    let art = tools.iter().find(|tool| tool["name"] == "pixelpen_art_guide").unwrap();
    assert_eq!(art["annotations"]["readOnlyHint"], true);
    let topics = art["inputSchema"]["properties"]["topic"]["enum"].as_array().unwrap();
    assert!(topics.contains(&json!("style")));
    for (i, topic) in topics.iter().enumerate() {
        let reply = rpc(
            &mut stdin, &mut stdout,
            json!({"jsonrpc":"2.0", "id":100+i, "method":"tools/call",
                "params":{"name":"pixelpen_art_guide","arguments":{"topic":topic}}}),
        );
        assert_eq!(reply["result"]["isError"], false);
        let doc: Value = serde_json::from_str(reply["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(doc["topic"], *topic);
        assert!(!doc["guide"].as_str().unwrap().is_empty());
        if topic == "overview" {
            assert_eq!(doc["guide"], guide_text);
        } else if topic == "style" {
            assert_eq!(doc["guide"], include_str!("../../plugins/agent-skill/references/style-costume.md"));
        }
    }
    for name in ["pixelpen_render_preview", "pixelpen_live_preview"] {
        let tool = tools.iter().find(|tool| tool["name"] == name).unwrap();
        let view = &tool["inputSchema"]["properties"]["view"];
        assert_eq!(view["default"], "color");
        assert_eq!(view["enum"], json!(["color", "grayscale", "silhouette"]));
    }
    for name in ["pixelpen_live_inspect", "pixelpen_live_preview", "pixelpen_live_apply_ops", "pixelpen_live_stream"] {
        let tool = tools.iter().find(|tool| tool["name"] == name).unwrap();
        let fields = &tool["inputSchema"]["properties"];
        assert_eq!(fields["expectedRevision"]["type"], "integer");
        assert_eq!(fields["tabId"]["type"], "string");
    }

    let create = rpc(
        &mut stdin,
        &mut stdout,
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "tools/call",
            "params": {
                "name": "pixelpen_create_project",
                "arguments": { "outputPath": pxp, "name": "Gem", "width": 12, "height": 12 }
            }
        }),
    );
    assert_eq!(create["result"]["isError"], false);

    let original = fs::read(&pxp).unwrap();
    let mut simulate = |ops: Value| {
        let response = rpc(
            &mut stdin,
            &mut stdout,
            json!({"jsonrpc":"2.0", "id":21, "method":"tools/call",
                "params":{"name":"pixelpen_render_preview",
                          "arguments":{"path":pxp,"ops":ops,"contactSheet":true}}}),
        );
        let text = &response["result"]["content"][0]["text"];
        serde_json::from_str::<Value>(text.as_str().unwrap()).unwrap()
    };
    let grid = json!({"op":"drawGrid","x":2,"y":3,"rows":["aa","a."],"legend":{"a":"#22ccaa"}});
    let preview = simulate(json!([grid, grid, {"op":"addFrame"}]));
    assert_eq!(preview["report"]["dryRun"], true);
    assert_eq!(preview["report"]["visualDiff"][0],
        json!({"frame":0,"changedPixels":3,"bbox":{"x":2,"y":3,"w":2,"h":2}}));
    assert_eq!(preview["report"]["visualDiff"][1]["reason"], "newFrame");
    let locked = simulate(json!([{"op":"updateLayer","layer":"layer-1","locked":true},grid]));
    assert_eq!(locked["ok"], false);
    assert_eq!(fs::read(&pxp).unwrap(), original);

    let edit = rpc(
        &mut stdin,
        &mut stdout,
        json!({
            "jsonrpc": "2.0",
            "id": 4,
            "method": "tools/call",
            "params": {
                "name": "pixelpen_apply_ops",
                "arguments": {
                    "path": pxp,
                    "ops": [
                        { "op": "drawEllipse", "cx": 6, "cy": 6, "rx": 4, "ry": 4, "color": "@10", "fill": true },
                        { "op": "outline", "color": "@0", "connectivity": 4, "thickness": 1 }
                    ]
                }
            }
        }),
    );
    assert_eq!(edit["result"]["isError"], false);

    let preview = rpc(
        &mut stdin,
        &mut stdout,
        json!({
            "jsonrpc": "2.0",
            "id": 5,
            "method": "tools/call",
            "params": {
                "name": "pixelpen_render_preview",
                "arguments": { "path": pxp, "scale": 8, "grid": true }
            }
        }),
    );
    assert_eq!(preview["result"]["isError"], false);
    let b64 = preview["result"]["content"][1]["data"].as_str().unwrap();
    let png = base64::engine::general_purpose::STANDARD
        .decode(b64)
        .unwrap();
    assert!(image::load_from_memory_with_format(&png, ImageFormat::Png).is_ok());

    let exported = rpc(
        &mut stdin,
        &mut stdout,
        json!({
            "jsonrpc": "2.0",
            "id": 6,
            "method": "tools/call",
            "params": {
                "name": "pixelpen_export",
                "arguments": {
                    "path": pxp,
                    "target": "godot-spriteframes",
                    "outputDir": export_dir,
                    "trim": true
                }
            }
        }),
    );
    assert_eq!(exported["result"]["isError"], false);
    assert!(export_dir.join("Gem.tres").is_file());

    drop(stdin);
    let status = child.wait().unwrap();
    assert_eq!(status.code(), Some(0));
}
