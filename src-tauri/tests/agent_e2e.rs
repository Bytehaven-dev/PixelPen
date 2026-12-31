use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use base64::Engine;
use image::{ImageFormat, Rgba, RgbaImage};
use serde_json::{json, Value};

#[path = "support/binary.rs"]
mod binary;
#[path = "support/mock_desktop.rs"]
mod mock_desktop;
use binary::bin;
use mock_desktop::MockDesktop;

fn run_cli(args: &[&str], stdin: Option<&str>) -> std::process::Output {
    let mut command = Command::new(bin());
    command.args(args);
    if stdin.is_some() {
        command.stdin(Stdio::piped());
    }
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = command.spawn().unwrap();
    if let Some(input) = stdin {
        child
            .stdin
            .take()
            .unwrap()
            .write_all(input.as_bytes())
            .unwrap();
    }
    child.wait_with_output().unwrap()
}

struct McpSession {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
}

impl McpSession {
    fn spawn(discovery: Option<&Path>) -> Self {
        let mut command = Command::new(bin());
        command
            .arg("--mcp")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(discovery) = discovery {
            command.env("PIXELPEN_LIVE_SESSION_FILE", discovery);
        }
        let mut child = command.spawn().unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        Self {
            child,
            stdin: Some(stdin),
            stdout,
        }
    }

    fn send(&mut self, message: &Value) {
        let stdin = self.stdin.as_mut().unwrap();
        writeln!(stdin, "{message}").unwrap();
        stdin.flush().unwrap();
    }

    fn read(&mut self) -> Value {
        let mut line = String::new();
        let read = self.stdout.read_line(&mut line).unwrap();
        assert!(read > 0, "MCP server closed stdout");
        serde_json::from_str(line.trim()).unwrap()
    }

    fn rpc(&mut self, message: Value) -> Value {
        let id = message.get("id").cloned().expect("request id");
        self.send(&message);
        loop {
            let reply = self.read();
            if reply.get("id") == Some(&id) {
                return reply;
            }
        }
    }

    fn call(&mut self, id: u64, name: &str, arguments: Value) -> Value {
        self.rpc(json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": { "name": name, "arguments": arguments }
        }))
    }

    fn close(mut self) {
        self.stdin.take();
        let status = self.child.wait().unwrap();
        assert_eq!(status.code(), Some(0), "MCP child exit status");
    }
}

impl Drop for McpSession {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn write_live_discovery(path: &Path, pid: u32, port: u16, token: &str, started_at_ms: u64) {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).unwrap();
    }
    fs::write(
        path,
        serde_json::to_vec_pretty(&json!({
            "pid": pid,
            "port": port,
            "token": token,
            "version": "test-1.0",
            "startedAtMs": started_at_ms
        }))
        .unwrap(),
    )
    .unwrap();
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
fn cli_new_agent_ops_edit_regions_layers_metadata_and_mirrors() {
    let dir = tempfile::tempdir().unwrap();
    let pxp = dir.path().join("ops.pxp");
    let created = run_cli(
        &[
            "--cli",
            "new",
            pxp.to_str().unwrap(),
            "--width",
            "4",
            "--height",
            "4",
            "--frames",
            "2",
            "--palette",
            "#ff0000,#00ff00,#0000ff,#ffffff",
        ],
        None,
    );
    assert_eq!(created.status.code(), Some(0), "{}", String::from_utf8_lossy(&created.stderr));

    let ops = json!([
        {"op":"addLayer","id":"top","name":"Top"},
        {
            "op":"drawGrid","frame":0,"layer":"layer-1","x":0,"y":0,
            "rows":["R...","G...","B...","...."],
            "legend":{".":null,"R":"@0","G":"@1","B":"@2"}
        },
        {"op":"rotateCel","frame":0,"layer":"layer-1","quarterTurns":1},
        {"op":"copyRegion","srcFrame":0,"srcLayer":"layer-1","dstFrame":1,"dstLayer":"layer-1","x":0,"y":0,"w":4,"h":1,"dstX":0,"dstY":0},
        {"op":"shiftRegion","frame":1,"layer":"layer-1","x":0,"y":0,"w":2,"h":2,"dx":1,"dy":0,"wrap":true},
        {"op":"flipRegion","frame":1,"layer":"layer-1","x":0,"y":0,"w":4,"h":4,"horizontal":true},
        {
            "op":"drawGrid","frame":0,"layer":"top","x":0,"y":3,"rows":["W..."],
            "legend":{"W":"@3"},"mirrorX":true
        },
        {
            "op":"drawGrid","frame":0,"layer":"top","x":1,"y":0,"rows":["W"],
            "legend":{"W":"@3"},"mirrorY":true
        },
        {"op":"duplicateLayer","layer":"top","id":"copy","name":"Copy"},
        {"op":"moveLayer","layer":"top","index":0},
        {"op":"upsertSocket","id":"hand","name":"Hand","keyframes":{"0":{"x":1,"y":2,"angle":0}}},
        {"op":"removeSocket","id":"hand"},
        {"op":"upsertExportProfile","profile":{"id":"hero","name":"Hero","target":"godot-spriteframes","outputDir":"out","baseName":"hero"}},
        {"op":"removeExportProfile","id":"hero"}
    ]);
    let applied = run_cli(
        &["--cli", "apply-ops", pxp.to_str().unwrap(), "--ops", "-"],
        Some(&json!({ "ops": ops }).to_string()),
    );
    assert_eq!(applied.status.code(), Some(0), "{}", String::from_utf8_lossy(&applied.stderr));

    let inspect = |region: Value| -> Value {
        let out = run_cli(
            &[
                "--cli",
                "inspect",
                pxp.to_str().unwrap(),
                "--region",
                &region.to_string(),
            ],
            None,
        );
        assert_eq!(out.status.code(), Some(0), "{}", String::from_utf8_lossy(&out.stderr));
        let json: Value = serde_json::from_slice(&out.stdout).unwrap();
        json["region"].clone()
    };
    let color_at = |region: &Value, x: usize, y: usize| -> String {
        let row = region["rows"][y].as_str().unwrap();
        let symbol = row.chars().nth(x).unwrap().to_string();
        match region["legend"][&symbol].as_str().unwrap_or("#00000000") {
            "#00000000" => "transparent".to_string(),
            color => color.to_string(),
        }
    };

    // rotateCel turned the first column into the top row, then region ops
    // copied that row into frame 1, wrapped part of it, and flipped it.
    let frame0 = inspect(json!({"frame":0,"layer":"layer-1","x":0,"y":0,"w":4,"h":4}));
    assert_eq!(color_at(&frame0, 3, 0), "#ff0000");
    assert_eq!(color_at(&frame0, 2, 0), "#00ff00");
    assert_eq!(color_at(&frame0, 1, 0), "#0000ff");
    assert_eq!(color_at(&frame0, 0, 0), "transparent");
    let frame1 = inspect(json!({"frame":1,"layer":"layer-1","x":0,"y":0,"w":4,"h":4}));
    assert_eq!(color_at(&frame1, 0, 0), "#ff0000");
    assert_eq!(color_at(&frame1, 1, 0), "#00ff00");
    assert_eq!(color_at(&frame1, 2, 0), "transparent");
    assert_eq!(color_at(&frame1, 3, 0), "#0000ff");

    let mirrored = inspect(json!({"frame":0,"layer":"top","x":0,"y":0,"w":4,"h":4}));
    for (x, y) in [(1usize, 0usize), (0, 3), (1, 3), (3, 3)] {
        assert_eq!(color_at(&mirrored, x, y), "#ffffff", "mirror pixel ({x},{y})");
    }
    assert_eq!(color_at(&mirrored, 2, 3), "transparent");

    let inspected = run_cli(&["--cli", "inspect", pxp.to_str().unwrap()], None);
    assert_eq!(inspected.status.code(), Some(0));
    let info: Value = serde_json::from_slice(&inspected.stdout).unwrap();
    let layers: Vec<&str> = info["layers"]
        .as_array()
        .unwrap()
        .iter()
        .map(|layer| layer["id"].as_str().unwrap())
        .collect();
    assert_eq!(layers, ["top", "layer-1", "copy"]);
    assert_eq!(info["exportProfiles"], json!([]));

    // Removed socket must no longer resolve.
    let removed_again = run_cli(
        &["--cli", "apply-ops", pxp.to_str().unwrap(), "--ops", "-"],
        Some(&json!({"ops":[{"op":"removeSocket","id":"hand"}]}).to_string()),
    );
    assert_eq!(removed_again.status.code(), Some(1));
    assert!(
        String::from_utf8_lossy(&removed_again.stdout).contains("找不到")
            || String::from_utf8_lossy(&removed_again.stderr).contains("找不到")
    );
}

#[test]
fn mcp_live_tools_cover_compare_open_status_and_stable_error_codes_via_desktop() {
    let dir = tempfile::tempdir().unwrap();
    let discovery = dir.path().join("live-session.json");
    let token = "secret-token-that-must-not-leak";
    let png_path = dir.path().join("compare.png");
    RgbaImage::from_pixel(2, 2, Rgba([12, 34, 56, 255]))
        .save(&png_path)
        .unwrap();
    let compare_png = base64::engine::general_purpose::STANDARD.encode(fs::read(&png_path).unwrap());

    let compare_png_for_handler = compare_png.clone();
    let desktop = MockDesktop::start(move |method, path, body| match (method, path) {
        ("GET", "/status") => (
            200,
            json!({
                "ok": true,
                "pid": 4242,
                "version": "test-1.0",
                "session": {
                    "activeTabId": "tab-1",
                    "agentTabId": null,
                    "tabs": [],
                    "updatedAtMs": 100,
                    "readOnly": false
                }
            }),
        ),
        ("POST", "/compare") => {
            if body["baselinePath"] == "missing.pxp" {
                (
                    400,
                    json!({
                        "ok": false,
                        "code": "NO_BASELINE",
                        "error": "NO_BASELINE: no previous revision is available"
                    }),
                )
            } else {
                (
                    200,
                    json!({
                        "ok": true,
                        "tabId": "tab-1",
                        "revision": 7,
                        "width": 2,
                        "height": 2,
                        "frames": [0],
                        "scale": 1,
                        "view": "color",
                        "region": null,
                        "baselinePath": null,
                        "pngBase64": compare_png_for_handler.clone(),
                        "report": {
                            "frame": 0,
                            "baselineFrame": 0,
                            "resized": false,
                            "baselineWidth": 2,
                            "baselineHeight": 2,
                            "visualDiff": {
                                "frame": 0,
                                "changedPixels": 2,
                                "changedRatio": 0.5,
                                "bbox": {"x":0,"y":0,"w":2,"h":1},
                                "regions": [{"x":0,"y":0,"w":2,"h":1,"changedPixels":2}],
                                "regionCount": 1,
                                "colorChanges": [],
                                "uniqueColorsBefore": 1,
                                "uniqueColorsAfter": 2
                            }
                        }
                    }),
                )
            }
        }
        ("POST", "/create") => (
            200,
            json!({"ok":true,"tabId":"first-drawing","revision":0,"path":null,"created":true}),
        ),
        ("POST", "/open") => {
            let path = body["path"].as_str().unwrap_or_default();
            if path.contains("missing") {
                (
                    404,
                    json!({"ok": false, "code": "NOT_FOUND", "error": "NOT_FOUND: project file does not exist"}),
                )
            } else {
                (
                    200,
                    json!({"ok": true, "tabId": "opened-tab", "path": path, "revision": 0, "created": true}),
                )
            }
        }
        ("POST", "/apply-ops" | "/apply-ops-checked") => (
            400,
            json!({
                "ok": false,
                "code": "READ_ONLY",
                "error": "READ_ONLY: tab-1 is locked for Agent writes"
            }),
        ),
        _ => (404, json!({"ok": false, "code": "NOT_FOUND", "error": "unknown endpoint"})),
    });
    write_live_discovery(&discovery, 4242, desktop.port, token, 1_700_000_000_000);

    let mut mcp = McpSession::spawn(Some(&discovery));
    let init = mcp.rpc(json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2025-06-18",
            "clientInfo": {"name": "qa", "version": "1.0"}
        }
    }));
    assert_eq!(init["result"]["protocolVersion"], "2025-06-18");
    let instructions = init["result"]["instructions"].as_str().unwrap();
    let first_status = instructions.find("pixelpen_live_status").unwrap();
    let first_overview = instructions.find("artGuide.guide").unwrap();
    let first_guide = instructions.find("pixelpen_art_guide").unwrap();
    assert!(first_status < first_overview && first_overview < first_guide);
    assert!(first_guide < instructions.find("pixelpen_live_inspect").unwrap());
    assert!(first_overview < 160, "the first lines must work with partial tool discovery");
    assert!(instructions.contains("includeOverview=false"));
    assert!(instructions.contains("structuredContent"));
    assert!(instructions.contains("progressToken"));
    assert!(instructions.contains("notifications/cancelled"));

    let tools = mcp.rpc(json!({"jsonrpc": "2.0", "id": 2, "method": "tools/list"}));
    let definitions = tools["result"]["tools"].as_array().unwrap();
    for tool in definitions {
        assert!(tool["title"].is_string(), "missing title for {tool}");
        assert_eq!(tool["outputSchema"], json!({"type":"object"}));
        assert_eq!(tool["annotations"]["openWorldHint"], false);
        for key in ["title", "readOnlyHint", "destructiveHint", "idempotentHint"] {
            assert!(
                tool["annotations"].get(key).is_some(),
                "missing annotation {key} for {tool}"
            );
        }
    }
    let templates = mcp.rpc(json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "resources/templates/list"
    }));
    let templates = templates["result"]["resourceTemplates"].as_array().unwrap();
    assert!(templates.iter().any(|item| item["uriTemplate"] == "pixelpen://guide/{topic}"));
    assert!(templates.iter().any(|item| item["uriTemplate"] == "pixelpen://guide-en/{topic}"));
    let en_guide = mcp.rpc(json!({
        "jsonrpc": "2.0",
        "id": 4,
        "method": "resources/read",
        "params": {"uri": "pixelpen://guide-en/style"}
    }));
    assert_eq!(
        en_guide["result"]["contents"][0]["text"],
        include_str!("../../plugins/agent-skill/en/references/style-costume.md")
    );

    // Real stdio progress notifications precede the final structured result.
    mcp.send(&json!({
        "jsonrpc": "2.0",
        "id": "progress-e2e",
        "method": "tools/call",
        "params": {
            "name": "pixelpen_schema",
            "arguments": {},
            "_meta": {"progressToken": "e2e-token"}
        }
    }));
    let mut progress = Vec::new();
    let schema_reply = loop {
        let line = mcp.read();
        if line.get("method") == Some(&json!("notifications/progress")) {
            progress.push(line);
        } else if line.get("id") == Some(&json!("progress-e2e")) {
            break line;
        }
    };
    assert_eq!(progress.len(), 2, "{progress:?}");
    assert_eq!(progress[0]["params"]["progressToken"], "e2e-token");
    assert_eq!(progress[0]["params"]["progress"], 0);
    assert_eq!(progress[0]["params"]["total"], 1);
    assert_eq!(progress[1]["params"]["progress"], 1);
    assert_eq!(progress[1]["params"]["total"], 1);
    assert_eq!(schema_reply["result"]["isError"], false);
    let schema_summary: Value =
        serde_json::from_str(schema_reply["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(schema_summary, schema_reply["result"]["structuredContent"]);

    // Two concurrent calls keep their own ids and payloads apart.
    mcp.send(&json!({
        "jsonrpc": "2.0", "id": "concurrent-schema", "method": "tools/call",
        "params": {"name": "pixelpen_schema", "arguments": {}}
    }));
    mcp.send(&json!({
        "jsonrpc": "2.0", "id": 12, "method": "tools/call",
        "params": {"name": "pixelpen_art_guide", "arguments": {"topic": "light", "lang": "en"}}
    }));
    let mut concurrent = Vec::new();
    while concurrent.len() < 2 {
        concurrent.push(mcp.read());
    }
    let schema_concurrent = concurrent
        .iter()
        .find(|line| line["id"] == "concurrent-schema")
        .unwrap();
    let guide_concurrent = concurrent.iter().find(|line| line["id"] == 12).unwrap();
    let schema_concurrent_json: Value = serde_json::from_str(
        schema_concurrent["result"]["content"][0]["text"].as_str().unwrap(),
    )
    .unwrap();
    assert_eq!(schema_concurrent_json["mcp"]["protocolVersion"], "2026-07-28");
    let guide_concurrent_json: Value = serde_json::from_str(
        guide_concurrent["result"]["content"][0]["text"].as_str().unwrap(),
    )
    .unwrap();
    assert_eq!(guide_concurrent_json["lang"], "en");
    assert_eq!(guide_concurrent_json["topic"], "light");

    let status = mcp.call(5, "pixelpen_live_status", json!({}));
    assert_eq!(status["result"]["isError"], false, "{status}");
    let status_text = status["result"]["content"][0]["text"].as_str().unwrap();
    let status_json: Value = serde_json::from_str(status_text).unwrap();
    assert_eq!(status_json, status["result"]["structuredContent"]);
    assert_eq!(status_json["pid"], 4242);
    assert_eq!(status_json["version"], "test-1.0");
    assert_eq!(status_json["mcpVersion"], env!("CARGO_PKG_VERSION"));
    let hint = &status_json["artGuide"];
    assert_eq!(hint["tool"], "pixelpen_art_guide");
    assert_eq!(hint["topic"], "overview");
    assert_eq!(hint["lang"], "zh");
    assert_eq!(hint["guide"], include_str!("../../plugins/agent-skill/SKILL.md"));
    assert!(hint.get("topics").is_none());
    assert!(hint["instruction"].as_str().unwrap().contains("includeOverview=false"));
    assert!(hint["guideVersion"].is_string());
    assert!(status_json.get("artDirection").is_none());

    // A tools-only client already has the overview. Fetch just the required references.
    let guide_tool = hint["tool"].as_str().unwrap();
    let requests_before = desktop.requests().len();
    let bundled = mcp.call(13, guide_tool, json!({
        "topics":["character","style","light"], "includeOverview":false
    }));
    let text = bundled["result"]["content"][0]["text"].as_str().unwrap();
    let guide: Value = serde_json::from_str(text).unwrap();
    assert_eq!(guide, bundled["result"]["structuredContent"]);
    assert_eq!(guide["guideVersion"], hint["guideVersion"]);
    assert!(guide.get("guide").is_none() && !text.contains("name: pixelpen-studio"));
    assert_eq!(guide["topics"][0]["topic"], "character");
    assert_eq!(guide["topics"][1]["topic"], "style");
    assert_eq!(guide["topics"][2]["topic"], "light");
    assert!(text.len() <= 64 * 1024);
    let unchanged = mcp.call(14, guide_tool, json!({
        "topics":["character","style","light"], "includeOverview":false, "knownCacheKey":guide["cacheKey"]
    }));
    let cached = &unchanged["result"]["structuredContent"];
    assert_eq!(cached["notModified"], true);
    assert!(cached.get("guide").is_none() && cached.get("topics").is_none());
    assert_eq!(desktop.requests().len(), requests_before, "guide lookup must never contact the canvas");
    let again = mcp.call(15, "pixelpen_live_status", json!({}));
    assert_eq!(again["result"]["structuredContent"]["artGuide"], *hint);
    let english = mcp.call(16, "pixelpen_live_status", json!({"lang":"en"}));
    let en = &english["result"]["structuredContent"]["artGuide"];
    assert_eq!(en["lang"], "en");
    assert_eq!(en["guideVersion"], hint["guideVersion"]);
    assert_eq!(en["guide"], include_str!("../../plugins/agent-skill/en/SKILL.md"));
    let count = desktop.requests().len();
    let invalid_lang = mcp.call(17, "pixelpen_live_status", json!({"lang":"fr"}));
    assert_eq!(invalid_lang["result"]["structuredContent"]["code"], "INVALID_ARGS");
    for id in [18, 19] {
        let invalid_id = mcp.call(id, guide_tool, json!({"operationId":"local.guide"}));
        assert_eq!(invalid_id["result"]["structuredContent"]["code"], "INVALID_ARGS");
    }
    assert_eq!(desktop.requests().len(), count);
    assert!(
        status_json.get("instances").is_none(),
        "single-instance status must not expose an instance list"
    );
    assert!(!status_text.contains(token), "live status leaked the discovery token");

    let compare = mcp.call(6, "pixelpen_live_compare", json!({"tabId": "tab-1"}));
    assert_eq!(compare["result"]["isError"], false, "{compare}");
    assert_eq!(compare["result"]["content"][1]["type"], "image");
    assert_eq!(compare["result"]["content"][1]["mimeType"], "image/png");
    assert_eq!(compare["result"]["content"][1]["data"], compare_png);
    let compare_summary: Value =
        serde_json::from_str(compare["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(compare_summary, compare["result"]["structuredContent"]);
    assert!(compare_summary.get("pngBase64").is_none());
    assert_eq!(compare_summary["report"]["visualDiff"]["changedPixels"], 2);
    assert_eq!(compare_summary["report"]["visualDiff"]["regionCount"], 1);

    let opened = mcp.call(
        7,
        "pixelpen_live_open",
        json!({"path": "C:/art/new.pxp"}),
    );
    assert_eq!(opened["result"]["isError"], false, "{opened}");
    let opened_summary: Value =
        serde_json::from_str(opened["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(opened_summary, opened["result"]["structuredContent"]);
    assert_eq!(opened_summary["tabId"], "opened-tab");
    assert_eq!(opened_summary["created"], true);

    let apply = mcp.call(
        8,
        "pixelpen_live_apply_ops",
        json!({
            "tabId": "tab-1",
            "expectedRevision": 7,
            "ops": [{"op":"clearRect","x":0,"y":0,"w":1,"h":1}]
        }),
    );
    assert_eq!(apply["result"]["isError"], true, "{apply}");
    let apply_error: Value =
        serde_json::from_str(apply["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(apply_error, apply["result"]["structuredContent"]);
    assert_eq!(apply_error["ok"], false);
    assert_eq!(apply_error["code"], "READ_ONLY");
    assert!(apply_error["error"].as_str().unwrap().starts_with("READ_ONLY:"));

    let no_baseline = mcp.call(
        9,
        "pixelpen_live_compare",
        json!({"tabId": "tab-1", "baselinePath": "missing.pxp"}),
    );
    assert_eq!(no_baseline["result"]["isError"], true);
    let no_baseline_error: Value =
        serde_json::from_str(no_baseline["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(no_baseline_error["code"], "NO_BASELINE");
    assert_eq!(no_baseline_error, no_baseline["result"]["structuredContent"]);

    let missing = mcp.call(
        10,
        "pixelpen_live_open",
        json!({"path": "C:/art/missing.pxp"}),
    );
    assert_eq!(missing["result"]["isError"], true);
    let missing_error: Value =
        serde_json::from_str(missing["result"]["content"][0]["text"].as_str().unwrap()).unwrap();
    assert_eq!(missing_error["code"], "NOT_FOUND");
    assert_eq!(missing_error, missing["result"]["structuredContent"]);
    let spec = json!({
        "operationId":"create-test-1","intent":"firstDrawing","kind":"animation",
        "width":32,"height":24,"frames":6,"fps":12
    });
    let created = mcp.call(11, "pixelpen_live_create", spec.clone());
    assert_eq!(created["result"]["isError"], false, "{created}");
    let receipt = &created["result"]["structuredContent"];
    assert_eq!(receipt["tabId"], "first-drawing");
    assert_eq!(receipt["revision"], 0);
    assert_eq!(receipt["created"], true);
    assert!(receipt["path"].is_null());
    let mut invalid = spec.clone();
    invalid["outputPath"] = json!("unwanted.pxp");
    let denied = mcp.call(12, "pixelpen_live_create", invalid);
    assert_eq!(denied["result"]["isError"], true, "{denied}");
    assert_eq!(denied["result"]["structuredContent"]["code"], "INVALID_ARGS");
    mcp.close();

    let requests = desktop.requests();
    assert!(requests.iter().any(|request| request.method == "GET" && request.path == "/status"));
    let creates: Vec<_> = requests.iter().filter(|request| request.path == "/create").collect();
    assert_eq!(creates.len(), 1);
    assert_eq!(creates[0].body, spec);
    let compare_request = requests
        .iter()
        .find(|request| request.path == "/compare" && request.body["tabId"] == "tab-1" && request.body.get("baselinePath").is_none())
        .unwrap();
    assert_eq!(compare_request.body["tabId"], "tab-1");
    let open_request = requests
        .iter()
        .find(|request| request.path == "/open" && request.body["path"] == "C:/art/new.pxp")
        .unwrap();
    assert_eq!(open_request.body["path"], "C:/art/new.pxp");
    let apply_request = requests
        .iter()
        .find(|request| request.path == "/apply-ops-checked")
        .expect("expectedRevision upgrades /apply-ops to /apply-ops-checked");
    assert_eq!(apply_request.body["expectedRevision"], 7);
    assert_eq!(apply_request.body["ops"][0]["op"], "clearRect");
    assert!(!format!("{requests:?}").contains(token));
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
    let diff0 = &preview["report"]["visualDiff"][0];
    assert_eq!(diff0["frame"], 0);
    assert_eq!(diff0["changedPixels"], 3);
    assert_eq!(diff0["changedRatio"], 0.0208);
    assert_eq!(diff0["bbox"], json!({"x":2,"y":3,"w":2,"h":2}));
    assert_eq!(diff0["regions"], json!([{"x":2,"y":3,"w":2,"h":2,"changedPixels":3}]));
    assert_eq!(diff0["regionCount"], 1);
    assert_eq!(diff0["colorChanges"], json!([{"from":"#00000000","to":"#22ccaa","pixels":3}]));
    assert_eq!(diff0["uniqueColorsBefore"], 0);
    assert_eq!(diff0["uniqueColorsAfter"], 1);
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
