use std::path::Path;
use std::sync::LazyLock;

use serde_json::{json, Value};

use crate::{agent_ops, art_guide};

pub(super) static TOOLS_CATALOG: LazyLock<Value> =
    LazyLock::new(|| annotate_tools(tool_definitions()));

/// Catch fields that would otherwise be silently ignored or sent to a desktop
/// before the caller learns how to fix them. The dispatchers still own serde,
/// operation IDs, art-guide selection and project-specific validation.
pub(super) fn argument_error(name: &str, args: &Value) -> Option<String> {
    let fields = args.as_object()?;
    let hint = match name {
        "pixelpen_schema" if !fields.is_empty() =>
            "pixelpen_schema takes no arguments. Pass {} to read the complete schema.",
        "pixelpen_live_status" if fields.keys().any(|k| !matches!(k.as_str(), "lang" | "verificationId")) =>
            "Only lang and verificationId are accepted. For topics use pixelpen_art_guide.",
        "pixelpen_live_open" if !args["path"].as_str().is_some_and(|path|
            crate::project_io::has_extension(Path::new(path), crate::schema::PROJECT_EXTENSION)) =>
            "Supply path to an existing .pxp file. For a new unsaved tab use pixelpen_live_create.",
        "pixelpen_live_create" if ["path", "outputPath", "tabId", "expectedRevision"].iter()
            .any(|key| !args[*key].is_null()) =>
            "Omit path, outputPath, tabId and expectedRevision for an unsaved tab. Use expectedTabIds from pixelpen_live_status.",
        "pixelpen_live_create" if args["kind"] == "animation" && args["frames"].is_null() =>
            "Supply frames for an animation. Use kind sprite for a single still image.",
        "pixelpen_live_create" if args["kind"] == "material3d" && !args["fps"].is_null() =>
            "Omit fps for material3d. Only sprite and animation accept fps.",
        "pixelpen_live_create" if ["intent", "kind", "width", "height"].iter().any(|key| args[*key].is_null()) =>
            "Supply intent, kind, width and height. Check pixelpen_live_status for open tabs before creating a project.",
        "pixelpen_live_apply_ops" if !args["streamId"].is_null() =>
            "Omit streamId for a committed edit. Use pixelpen_live_stream to continue a draft.",
        "pixelpen_live_inspect" | "pixelpen_live_preview" | "pixelpen_live_compare"
        | "pixelpen_live_stream" | "pixelpen_live_apply_ops"
            if (!args["expectedRevision"].is_null() || !args["streamId"].is_null())
                && args["tabId"].as_str().is_none_or(|id| id.trim().is_empty()) =>
            "Supply the matching tabId with expectedRevision or streamId. Copy tabId from pixelpen_live_inspect or stream begin.",
        "pixelpen_live_stream" => match args["action"].as_str() {
            Some("begin") if !args["streamId"].is_null() =>
                "Omit streamId on begin. To continue an existing draft use append.",
            Some("append" | "finish" | "heartbeat" | "cancel" | "stopBrush")
                if args["streamId"].as_str().is_none_or(|id| id.trim().is_empty()) =>
                "Copy tabId and streamId from the same begin response.",
            Some("append" | "finish") if args["seq"].as_u64().is_none_or(|n| n == 0) =>
                "Use the preceding nextSeq as the positive integer seq on append and finish.",
            Some("append") if fields.contains_key("ops") == fields.contains_key("batches") =>
                "For append supply either ops or collaborative batches, never both.",
            // Older clients may still use the bridge's interrupt action.
            Some("begin" | "append" | "finish" | "heartbeat" | "cancel" | "stopBrush" | "interrupt") => return None,
            _ => "Use begin, append, finish, heartbeat, cancel or stopBrush for action.",
        },
        "pixelpen_apply_ops" | "pixelpen_live_apply_ops" if args["ops"].as_array().is_none_or(Vec::is_empty) =>
            "Supply a nonempty ops array of AgentOp objects. See pixelpen_schema for operation fields.",
        "pixelpen_apply_ops" | "pixelpen_live_apply_ops" if fields.get("dryRun").is_some_and(|v| !v.is_boolean()) =>
            "Use a JSON boolean for dryRun. Set true to simulate without committing.",
        "pixelpen_validate" if fields.get("autoFix").is_some_and(|v| !v.is_boolean()) =>
            "Use a JSON boolean for autoFix. Omit it to validate without writing.",
        _ => return None,
    };
    Some(format!("INVALID_ARGS: {hint}"))
}

pub(super) fn tool_definitions() -> Value {
    let unsigned = json!({ "type":"integer", "minimum":0, "maximum":u32::MAX });
    let macro_step = json!({ "type":"object", "oneOf":[
        { "required":["kind","mode","connectivity","inner","thickness","color"], "properties":{
            "kind":{"const":"outline"}, "mode":{"enum":["solid","selOut"]},
            "connectivity":{"enum":[4,8]}, "inner":{"type":"boolean"}, "thickness":{"enum":[1,2]},
            "color":{"type":"string","pattern":"^#?([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$"}
        }},
        { "required":["kind","maxIslandSize"], "properties":{"kind":{"const":"cleanup"},"maxIslandSize":unsigned} },
        { "required":["kind","margin"], "properties":{"kind":{"const":"autoTrim"},"margin":unsigned} },
        { "required":["kind","bevel"], "properties":{"kind":{"const":"generateNormals"},"bevel":{"type":"integer","minimum":1,"maximum":16}} },
        { "required":["kind"], "properties":{"kind":{"const":"syncAllProfiles"}} }
    ]});
    let region = json!({
        "type":"object", "additionalProperties":false, "required":["x","y","w","h"],
        "description":"Exact region of up to 4096 pixels. Specify a raster layer ID for raw RGBA, otherwise composite. Returns drawGrid-compatible rows and legend.",
        "properties":{
            "x":{"type":"integer","minimum":0},"y":{"type":"integer","minimum":0},
            "w":{"type":"integer","minimum":1},"h":{"type":"integer","minimum":1},
            "frame":{"type":"integer","minimum":0},"layer":{"type":"string"}
        }
    });
    let preview = json!({
        "view": { "type":"string", "enum":["color", "grayscale", "silhouette"], "default":"color",
            "description":"Preview only. Check value groups in grayscale or the composite alpha silhouette for pose. Use a transparent subject for silhouette. No effect on pixels or visualDiff." },
        "frame": { "type": "integer", "minimum": 0 },
        "contactSheet": { "type": "boolean", "default": false },
        "scale": { "type": "integer", "minimum": 1, "maximum": 16 },
        "grid": { "type": "boolean", "default": false },
        "overlays": { "type": "boolean", "default": false },
        "checker": { "type": "string", "enum": ["dark", "light", "none"], "default": "dark" },
        "columns": { "type": "integer", "minimum": 1 },
        "region": { "type":"object", "additionalProperties":false, "required":["x","y","w","h"],
            "description":"Crop the render to this rectangle of canvas pixels before scaling. Default scale follows the region, making close-ups cheap. visualDiff still compares the full frame.",
            "properties":{"x":{"type":"integer","minimum":0},"y":{"type":"integer","minimum":0},"w":{"type":"integer","minimum":1},"h":{"type":"integer","minimum":1}} },
        "onionSkin": { "type":"string", "enum":["previous","next","both"],
            "description":"Animation motion check: blend the adjacent frame at reduced alpha under the current frame. Not allowed with contactSheet." },
        "ops": { "type":"array", "items":{"type":"object"}, "description":"Optional AgentOp batch to simulate on a copy before rendering. Never committed." }
    });
    let inspect = json!({
        "deep": { "type": "boolean", "default": false },
        "asciiFrame": { "type": "integer", "minimum": 0 },
        "region": region
    });
    let disk = |mut props: Value| {
        props["path"] = json!({"type":"string"});
        json!({"type":"object","required":["path"],"properties":props})
    };
    let live = |mut props: Value, required: &[&str]| {
        props["tabId"] = json!({"type":"string","description":"Tab ID from live_status or live_inspect. Omit both tabId and path for session.agentTabId if assigned, otherwise the active tab."});
        props["path"] = json!({"type":"string","description":"Path of an open tab."});
        props["expectedRevision"] = json!({"type":"integer","minimum":0,"description":"Requires tabId. Reject if the inspected document has changed."});
        let mut dependencies = json!({"expectedRevision":["tabId"]});
        if props.get("streamId").is_some() {
            dependencies["streamId"] = json!(["tabId"]);
        }
        json!({"type":"object","additionalProperties":false,"required":required,
            "dependentRequired":dependencies,"properties":props})
    };
    let with_draft = |mut props: Value| {
        props["streamId"] = json!({"type":"string","description":"Read an in-progress drawing using streamId and tabId from begin. Omit for committed pixels."});
        props
    };
    let mut disk_preview = preview.clone();
    disk_preview["outputPath"] = json!({"type":"string","description":"Optional .png path."});
    let operation_id = json!({
        "type":"string", "minLength":1, "maxLength":96, "pattern":"^[a-zA-Z0-9._-]+$",
        "description":"Generate a unique ID (UUID recommended) before each write. Retain it for status checks. The local. prefix is reserved for disk tools."
    });
    let brush_id = json!({"type":"string","minLength":1,"maxLength":32,"pattern":"^[A-Za-z0-9_-]+$"});
    let brushes = json!({
        "type":"array","minItems":2,"maxItems":agent_ops::MAX_BRUSHES,
        "description":"Optional on begin only. Supply tabId and expectedRevision, omit ops. Check live_status tab.brushPolicy first (default limit 3, user limit 1..8). Unique IDs. Use distinct frames, distinct raster layer IDs or disjoint rectangles on a shared frame and layer. Keep a single brush for simple tasks.",
        "items":{"type":"object","additionalProperties":false,"required":["id","frame","layer"],"properties":{
            "id":brush_id,
            "name":{"type":"string","minLength":1,"maxLength":32,"description":"Short user-facing task name in the user's language. Omit to display the layer and target."},
            "frame":{"type":"integer","minimum":0,"description":"Zero-based frame index."},
            "layer":{"type":"string","minLength":1,"description":"Exact raster layer ID from live_inspect."},
            "bounds":{"type":"object","additionalProperties":false,"required":["x","y","w","h"],
                "description":"Canvas coordinates. Omit for the whole layer. Each brush remains subject to the current writeScope.",
                "properties":{"x":{"type":"integer","minimum":0},"y":{"type":"integer","minimum":0},
                              "w":{"type":"integer","minimum":1},"h":{"type":"integer","minimum":1}}}
        }}
    });
    let batches = json!({
        "type":"array","minItems":1,"maxItems":agent_ops::MAX_BRUSHES,
        "description":"Collaborative append only. One coordinator sends ordered groups of active brush IDs, each at most once per step. Omit top-level ops. Maximum 256 total raster ops. Omit frame and layer inside groups. Bounds include mirror destinations. Crossing them rejects the whole step. Flood fill stays inside the brush rectangle. All groups share one draft and one seq=nextSeq.",
        "items":{"type":"object","additionalProperties":false,"required":["brushId","ops"],"properties":{
            "brushId":brush_id,
            "name":{"type":"string","minLength":1,"maxLength":32,"description":"When this brush changes task, send its new short task name with the first strokes. Keep its brushId and target. Omit to retain the current name."},
            "ops":{"type":"array","minItems":1,"maxItems":256,"items":{"type":"object","required":["op"],
                "properties":{"frame":false,"layer":false,"op":{"type":"string","enum":[
                    "drawGrid","setPixels","drawLine","drawRect","drawEllipse","floodFill","clearRect"]}}}}
        }}
    });
    let mut tools = json!([
        {
            "name": "pixelpen_art_guide",
            "description": concat!(
                "PixelPen's built-in art skill requires no installation. ",
                "For live drawing, refinement or critique, read status.artGuide.guide from pixelpen_live_status before pixelpen_live_inspect or pixelpen_live_stream begin. ",
                "Fetch extra references only as needed. Use topic for one or topics with includeOverview=false for several. ",
                "Offline or if the overview is missing, use {} for the overview or topics to include references in one call. ",
                "Choose character for poses and gestures, style for references and costume, light for color and shading, motion for timing and turns, materials for props and icons, nature for effects, projection for perspective and foot placement, or scenes for tiles and UI."
            ),
            "inputSchema": {
                "type":"object", "additionalProperties":false, "not":{"required":["topic","topics"]},
                "if":{"required":["includeOverview"]}, "then":{"required":["topics"]},
                "properties": {
                    // Keep selector defaults server-side. Clients may inject them into incompatible calls.
                    "topic": { "type":"string",
                        "enum": art_guide::TOPICS.iter().map(|(key, _)| *key).collect::<Vec<_>>(),
                        "description":"Read one topic only. Omitting both topic and topics returns the overview." },
                    "topics": { "type":"array", "minItems":1, "maxItems":3, "uniqueItems":true,
                        "items": { "type":"string", "enum": art_guide::TOPICS.iter().skip(1).map(|(key, _)| *key).collect::<Vec<_>>() },
                        "description":"Read 1 to 3 distinct references in order. Omit topic and leave overview out of this list." },
                    "includeOverview": { "type":"boolean",
                        "description":"Only with topics. Defaults to true. Use false to fetch just the references when status.artGuide.guide already supplies the overview." },
                    "lang": { "type":"string", "enum":["zh","en"], "default":"zh",
                        "description":"Use zh for the full Chinese edition or en for the condensed English edition." },
                    "knownCacheKey": { "type":"string", "minLength":1, "not":{"pattern":r"[\s\u0000-\u001f\u007f-\u009f]"},
                        "description":"Only pass a previous cacheKey if you still have the corresponding text in this chat. A match returns notModified=true without text. guideVersion identifies the whole catalog." }
                }
            }
        },
        {
            "name": "pixelpen_schema",
            "description": "Return PixelPen's complete machine-readable JSON Schema (all 30+ AgentOp pixel/layer/frame/metadata/FX mutations, Lint rules, Macro steps, and export targets).",
            "inputSchema": { "type": "object", "properties": {}, "additionalProperties": false }
        },
        {
            "name": "pixelpen_create_project",
            "description": "Write a .pxp project to a requested disk path. For a new unsaved desktop drawing use pixelpen_live_create instead.",
            "inputSchema": {
                "type": "object",
                "required": ["outputPath", "width", "height"],
                "properties": {
                    "outputPath": { "type": "string", "description": "Destination .pxp file path." },
                    "name": { "type": "string", "description": "Project display name." },
                    "width": { "type": "integer", "minimum": 1, "maximum": crate::schema::MAX_SIDE },
                    "height": { "type": "integer", "minimum": 1, "maximum": crate::schema::MAX_SIDE },
                    "fps": { "type": "integer", "minimum": 1, "maximum": agent_ops::MAX_DEFAULT_FPS, "default": 8 },
                    "frames": { "type": "integer", "minimum": 1, "maximum": crate::schema::MAX_FRAMES, "default": 1 },
                    "palette": { "type": "array", "items": { "type": "string" } },
                    "layers": { "type": "array", "items": { "type": "string" } }
                }
            }
        },
        {
            "name": "pixelpen_import_asset",
            "description": "Import a PNG, sprite sheet (fixed grid or smart-slice auto-detect), animated GIF, or Aseprite (.ase/.aseprite) file into a .pxp project.",
            "inputSchema": {
                "type": "object",
                "required": ["inputPath", "outputPath"],
                "dependentRequired": {"cellW":["cellH"], "cellH":["cellW"]},
                "properties": {
                    "inputPath": { "type": "string" },
                    "outputPath": { "type": "string" },
                    "mode": { "type": "string", "enum": ["auto", "single", "grid", "smart-slice"], "default": "auto" },
                    "cellW": { "type": "integer", "minimum": 1 },
                    "cellH": { "type": "integer", "minimum": 1 }
                }
            }
        },
        {
            "name": "pixelpen_inspect",
            "description": "Inspect a saved .pxp project including layers, active frame, palette and pivot. Use region for exact pixels, deep for frame diagnostics.",
            "inputSchema": disk(inspect.clone())
        },
        {
            "name": "pixelpen_apply_ops",
            "description": "Atomically apply an array of AgentOp mutations to a .pxp file on disk: drawGrid (palette ASCII grid), setPixels, drawLine, drawRect, drawEllipse, floodFill, clearRect (all with optional mirrorX/mirrorY), shiftCel, flipCel, rotateCel, copyCel, shiftRegion, flipRegion, copyRegion, outline, dropShadow, cleanup/autoTrim/generateNormals (optional frame/layer scope), quantizeToPalette, remapPalette, addLayer/addFrame, moveLayer/duplicateLayer, setTags, upsertBox/upsertSocket/removeSocket/setPivot, upsertExportProfile/removeExportProfile, etc. Supports dryRun.",
            "inputSchema": {
                "type": "object",
                "additionalProperties": false,
                "required": ["path", "ops"],
                "properties": {
                    "path": { "type": "string" },
                    "outputPath": { "type": "string", "description": "Optional separate .pxp path to save to instead of overwriting path." },
                    "dryRun": { "type": "boolean", "default": false },
                    "ops": { "type": "array", "minItems": 1, "items": { "type": "object" },
                        "description": "Use only the fields listed for each op in pixelpen_schema. Unknown fields are rejected. cleanup applies to all writable raster cels." }
                }
            }
        },
        {
            "name": "pixelpen_render_preview",
            "description": "Render a saved project or simulate candidate ops on a copy. Returns a nearest-neighbor PNG with optional grid, overlays or contact sheet.",
            "inputSchema": disk(disk_preview)
        },
        {
            "name": "pixelpen_validate",
            "description": "Lint a .pxp project or workspace folder against asset rules (canvas size, atlas memory, palette-only, visible color budget, isolated pixels, required tags, hitbox/pivot/socket bounds, sync freshness). Returns suggestedOp hints and supports autoFix=true.",
            "inputSchema": {
                "type": "object",
                "required": ["path"],
                "properties": {
                    "path": { "type": "string" },
                    "autoFix": { "type": "boolean", "default": false },
                    "rules": {
                        "type": "object",
                        "properties": {
                            "maxCanvasSide": { "type": "integer", "minimum": 1 },
                            "maxAtlasMemoryKb": { "type": "integer", "minimum": 1 },
                            "enforcePaletteOnly": { "type": "boolean" },
                            "requiredTags": { "type": "array", "items": { "type": "string" } },
                            "forbidOutOfBoundsHitbox": { "type": "boolean" },
                            "requireFreshSync": { "type": "boolean" },
                            "maxUniqueColors": { "type": "integer", "minimum": 1, "description": "Visible distinct RGBA colors allowed per composite frame, ignoring fully transparent pixels." },
                            "maxIsolatedPixels": { "type": "integer", "minimum": 1, "description": "Eight-neighbor isolated visible pixels allowed per composite frame." },
                            "pivotInBounds": { "type": "boolean" },
                            "socketFrameBounds": { "type": "boolean" }
                        }
                    }
                }
            }
        },
        {
            "name": "pixelpen_run_macro",
            "description": "Execute a PixelPen macro pipeline (outline, cleanup, autoTrim, generateNormals, syncAllProfiles) across a .pxp file or folder.",
            "inputSchema": {
                "type": "object",
                "required": ["path", "macro"],
                "properties": {
                    "path": { "type": "string" },
                    "macro": { "type": "object", "required": ["steps"], "properties": {
                        "name": { "type": "string", "default": "" },
                        "steps": { "type": "array", "minItems": 1, "items": macro_step }
                    }}
                }
            }
        },
        {
            "name": "pixelpen_export",
            "description": "Export a .pxp project to Godot 4, Unity 2D, Unreal Paper2D, Tiled, LDtk, Aseprite JSON, PNG Sheet/Sequence, GIF, APNG, or WebP. Choose allProfiles=true, a unique saved profile name or ID, or target + outputDir. Only the last mode accepts temporary export options.",
            "inputSchema": {
                "type": "object",
                "required": ["path"],
                "properties": {
                    "path": { "type": "string" },
                    "allProfiles": { "type": "boolean", "default": false },
                    "profile": { "type": "string" },
                    "target": { "type": "string" },
                    "outputDir": { "type": "string" },
                    "baseName": { "type": "string" },
                    "scale": { "type": "integer", "minimum": 1, "maximum": 8 },
                    "trim": { "type": "boolean" },
                    "dedup": { "type": "boolean" },
                    "padding": { "type": "integer", "minimum": 0 },
                    "extrude": { "type": "integer", "minimum": 0 },
                    "pot": { "type": "boolean" },
                    "columns": { "type": "integer", "minimum": 1 },
                    "layout": { "type": "string", "enum": ["packed", "grid", "stripH", "stripV"] }
                }
            }
        },
        {
            "name": "pixelpen_export_bmfont",
            "description": "Export frames 0..N-1 of a .pxp project mapped to a charset string as a standard AngelCode BMFont (.fnt + lossless .png atlas) for Godot FontFile / Unity TMP.",
            "inputSchema": {
                "type": "object",
                "required": ["path", "outputDir", "fontName", "charset"],
                "properties": {
                    "path": { "type": "string" },
                    "outputDir": { "type": "string" },
                    "fontName": { "type": "string" },
                    "charset": { "type": "string" },
                    "autoAdvance": { "type": "boolean", "default": true },
                    "letterSpacing": { "type": "integer", "default": 1 },
                    "spaceAdvance": { "type": "integer", "default": 4 },
                    "overwrite": { "type": "boolean", "default": false, "description": "Replace an existing font pair only with explicit approval." },
                    "padding": { "type": "integer", "default": 1 }
                }
            }
        },
        {
            "name": "pixelpen_unify_assets",
            "description": "Batch process PNG, GIF, Aseprite or PXP assets with optional slicing, downsampling, palette mapping, alpha snapping, cleanup, outlining and trimming. Writes new PXP files and optional PNG sheets. Duplicate names, input collisions and existing targets stop the batch before writing.",
            "inputSchema": {
                "type": "object",
                "required": ["inputPath", "outputDir"],
                "properties": {
                    "inputPath": { "type": "string" },
                    "outputDir": { "type": "string" },
                    "targetSide": { "type": "integer", "minimum": 4, "maximum": 1024 },
                    "smartSlice": { "type": "boolean", "default": false },
                    "palette": { "type": "array", "items": { "type": "string" } },
                    "paletteFrom": { "type": "string" },
                    "snapAlpha": { "type": "boolean", "default": true },
                    "cleanupMaxIsland": { "type": "integer", "default": 1 },
                    "outlineColor": { "type": "string" },
                    "outlineMode": { "type": "string", "enum": ["solid", "selOut"], "default": "solid",
                        "description": "selOut enables adaptive outlines even when outlineColor is omitted." },
                    "autoTrimMargin": { "type": "integer", "minimum": 0 },
                    "exportPng": { "type": "boolean", "default": true }
                }
            }
        },
        {
            "name": "pixelpen_batch_sync",
            "description": "Batch export/sync all .pxp projects in a workspace directory (optionally changedOnly=true).",
            "inputSchema": {
                "type": "object",
                "required": ["root"],
                "properties": {
                    "root": { "type": "string" },
                    "allProfiles": { "type": "boolean", "default": false },
                    "changedOnly": { "type": "boolean", "default": false }
                }
            }
        },
        {
            "name": "pixelpen_live_status",
            "description": "Start live work here. Includes the full built-in overview in artGuide.guide. Call pixelpen_art_guide only for relevant topics. Query the running desktop GUI (active tab, open paths, assigned agentTabId, drawing progress, frame/layer, dirty flags). Check tab.brushPolicy.maxBrushes and suggestedBrushes before planning. Check tab.drawing.brushes for stopped brushes. Optional tab.writeScope limits writes to selected pixels, zero-based frames and one layerId. Use only raster strokes there. Never edit a scoped project via disk tools.",
            "inputSchema": {
                "type": "object", "additionalProperties": false,
                "properties": {
                    "lang": {
                        "type": "string", "enum": ["zh", "en"], "default": "zh",
                        "description": "Language of the embedded art guide overview. Use en for the English edition."
                    },
                    "verificationId": {
                        "type": "string",
                        "pattern": "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$",
                        "description": "Only when explicitly verifying this client, pass the one-time UUID v4 copied from PixelPen's connection hub. Otherwise omit it."
                    }
                }
            }
        },
        {
            "name": "pixelpen_live_inspect",
            "description": "Inspect an open tab including unsaved edits. For art read pixelpen_live_status.artGuide.guide first, then use pixelpen_art_guide for topics as needed. Returns tabId, revision, project structure and optional exact pixels. Use project.activeLayerId and explicit frame for edits unless writeScope restricts the target. Then use writeScope.layerId and frames, request region for regionMask (1=selected), and stop on valid=false or WRITE_SCOPE. For draft color counts supply tabId, streamId and deep=true. Read project.frameDiagnostics[].uniqueColors (distinct visible RGBA values after compositing).",
            "inputSchema": live(with_draft(inspect), &[])
        },
        {
            "name": "pixelpen_live_preview",
            "description": "See unsaved art or a stream draft as PNG. Use view silhouette for pose, grayscale for light and color at scale 1 for the final check. Optionally simulate ops without editing, saving or creating history.",
            "inputSchema": live(with_draft(preview), &[])
        },
        {
            "name": "pixelpen_live_create",
            "description": "Create one unsaved desktop tab, without a file path. Check pixelpen_live_status first. Only for a clear drawing request on an empty welcome screen or an explicit new project. Never for connection checks or critique. Prefer the user's settings, choose suitable missing values or ask if uncertain. On TARGET_MISMATCH check the tabs again, never automatically create another. Inspect the returned tabId and revision before drawing. The user chooses the path on first save.",
            "inputSchema": {
                "type":"object","additionalProperties":false,"required":["intent","kind","width","height"],
                "properties": {
                    "intent":{"type":"string","enum":["firstDrawing","newProject"],"description":"firstDrawing only with no tabs. newProject only if the user explicitly requested a new project."},
                    "expectedTabIds":{"type":"array","items":{"type":"string","minLength":1,"maxLength":256},"uniqueItems":true,"default":[],"description":"All session.tabs[].id from live_status. Omit only when empty. Any change cancels creation."},
                    "kind":{"type":"string","enum":["sprite","animation","material3d"]},
                    "name":{"type":"string","minLength":1,"maxLength":128,"description":"Short display name, without a file path."},
                    "width":{"type":"integer","minimum":1,"maximum":crate::schema::MAX_SIDE},
                    "height":{"type":"integer","minimum":1,"maximum":crate::schema::MAX_SIDE},
                    "frames":{"type":"integer","minimum":1,"maximum":crate::schema::MAX_FRAMES,"description":"Required for animation only."},
                    // Clients that insert a default here would invalidate material3d requests.
                    "fps":{"type":"integer","minimum":1,"maximum":agent_ops::MAX_DEFAULT_FPS,"description":"2D projects only. Defaults to 8. Omit for material3d."},
                    "tileSize":{"type":"integer","minimum":0,"maximum":crate::schema::MAX_SIDE,"description":"material3d only. Omit or use 0 for a seamless tile. For an atlas choose a square cell size dividing both dimensions."}
                },
                "allOf":[
                    {"if":{"properties":{"intent":{"const":"firstDrawing"}}},"then":{"properties":{"expectedTabIds":{"maxItems":0}}}},
                    {"if":{"properties":{"kind":{"const":"animation"}}},"then":{"required":["frames"]},"else":{"properties":{"frames":false}}},
                    {"if":{"properties":{"kind":{"const":"material3d"}}},"then":{"properties":{"fps":false}},"else":{"properties":{"tileSize":false}}}
                ]
            }
        },
        {
            "name": "pixelpen_live_open",
            "description": "Open a requested existing .pxp in the desktop app. May require approval of the path. Already open tabs are reused without switching or reloading. Returns tabId, revision and created (false for reuse). Inspect this tabId before any edit. Never guess a path or open a project just to connect.",
            "inputSchema": {
                "type": "object", "additionalProperties": false, "required": ["path"],
                "properties": { "path": { "type": "string", "description": "Absolute or desktop-resolvable path of a .pxp file on disk." } }
            }
        },
        {
            "name": "pixelpen_live_compare",
            "description": "See exactly what changed as a side-by-side before/after PNG (baseline left, current right) plus a visualDiff report with changed regions, dominant color transitions and visible color counts. Baseline is the tab's previous committed Agent revision, the pre-stream document when streamId is given, or baselinePath on disk.",
            "inputSchema": live(with_draft(json!({
                "baselinePath": { "type":"string", "description":"Optional .pxp file used as the baseline instead of the previous revision." },
                "frame": { "type": "integer", "minimum": 0 },
                "view": { "type":"string", "enum":["color", "grayscale", "silhouette"], "default":"color" },
                "scale": { "type": "integer", "minimum": 1, "maximum": 16 },
                "grid": { "type": "boolean", "default": false },
                "overlays": { "type": "boolean", "default": false },
                "checker": { "type": "string", "enum": ["dark", "light", "none"], "default": "dark" },
                "region": { "type":"object", "additionalProperties":false, "required":["x","y","w","h"],
                    "properties":{"x":{"type":"integer","minimum":0},"y":{"type":"integer","minimum":0},"w":{"type":"integer","minimum":1},"h":{"type":"integer","minimum":1}} }
            })), &[])
        },
        {
            "name": "pixelpen_live_stream",
            "description": "Draw or refine live. First read pixelpen_live_status.artGuide.guide, request optional pixelpen_art_guide topics, then pixelpen_live_inspect. Follow the brief. Begin with tabId and expectedRevision. Append small groups as generated, preserving tabId, streamId and seq=nextSeq. Use ops for single-brush work. For collaboration check tab.brushPolicy, begin with brushes and no ops, then append batches through one coordinator. stopBrush keeps accepted strokes and nextSeq. Multi-brush finish always requests whole-draft review, even after all brushes stop. The user chooses whether to apply changes and whether to save to an eligible original. Heartbeat keeps the draft active. Inspect the draft using both IDs. Respect step confirmations, scoped approval and final review. Never widen scope or resume a revoked grant. Accepted strokes save a separate recovery draft. Applied changes form one undo step. Check autosave.kind (project, recovery, draft, none, discarded) and autosave.error. Only project confirms original-file saving. Use live_control stopStream to retain the accepted draft. Legacy cancel may discard it. Stop on CANCELLED. Query an uncertain operationId with live_control before taking any further action. Never automatically replay an unknown outcome.",
            "inputSchema": live(json!({
                "action": { "type":"string", "enum":["begin","append","finish","cancel","heartbeat","stopBrush"] },
                "brushes": brushes,
                "batches": batches,
                "brushId":{"type":"string","minLength":1,"maxLength":32,"pattern":"^[A-Za-z0-9_-]+$",
                    "description":"stopBrush only. Supply tabId, streamId and brushId without seq or ops. Keeps this brush's strokes. Do not append to a stopped brush. Finish can still be used after all brushes stop."},
                "label": { "type":"string", "description":"Optional title at begin only." },
                "streamId": { "type":"string", "description":"Required after begin." },
                "seq": { "type":"integer", "minimum":1, "description":"Required on append/finish. Copy the preceding nextSeq." },
                "ops": { "type":"array", "minItems":1, "maxItems":256, "items":{"type":"object"},
                    "description":"Single brush only. Optional for begin, required for single-brush append. begin accepts setup ops addLayer, updateLayer, addFrame, updateFrame, setTags and setPalette before drawing ops. Drawing ops: drawLine, drawGrid, setPixels, drawRect, drawEllipse, floodFill, clearRect. heartbeat takes no ops or seq." }
            }), &["action"])
        },
        {
            "name": "pixelpen_live_apply_ops",
            "description": "Submit an explicitly requested batch or structural edit. For real-time drawing use pixelpen_live_stream. Pin tabId and expectedRevision from live_inspect. Respect confirmation and write scope. Returns playback, changed and confirmed tab revision. A tab edit alone does not confirm a disk save. Use operationId to check uncertain outcomes via live_control. Never automatically replay cancelled or unknown writes.",
            "inputSchema": live(json!({
                "ops": { "type": "array", "minItems":1, "items": { "type": "object" } },
                "dryRun": { "type": "boolean", "default": false },
                "durationMs": { "type": "integer", "minimum": 0, "maximum": 12000, "description": "Optional stroke playback time in milliseconds. Omit for desktop speed, 0 for immediate. No effect on dry runs." },
                "label": { "type": "string", "description": "Drawing task and undo history label." }
            }), &["ops"])
        },
        {
            "name": "pixelpen_live_control",
            "description": "Query status with operationId before acting after a lost response. cancelRequest attempts to withdraw one operation before acceptance. A committing unit can finish. Check state, terminal, committed units and autosave before proceeding. stopStream requires tabId and streamId and preserves the accepted draft without applying it. Use local. IDs only for disk operations on this MCP process. Unknown outcomes must not be replayed automatically.",
            "inputSchema": {
                "type":"object", "additionalProperties":false, "required":["action"],
                "properties":{
                    "action":{"type":"string","enum":["status","cancelRequest","stopStream"]},
                    "operationId":operation_id,
                    "tabId":{"type":"string","minLength":1,"maxLength":256},
                    "streamId":{"type":"string","minLength":1,"maxLength":256}
                },
                "oneOf":[
                    {"properties":{"action":{"enum":["status","cancelRequest"]},"tabId":false,"streamId":false},"required":["operationId"]},
                    {"properties":{"action":{"const":"stopStream"},"operationId":false},"required":["tabId","streamId"]}
                ]
            }
        }
    ]);
    if let Some(array) = tools.as_array_mut() {
        for tool in array {
            let name = tool["name"].as_str().unwrap_or_default();
            if matches!(name, "pixelpen_live_apply_ops" | "pixelpen_live_stream" | "pixelpen_live_create" | "pixelpen_live_open") {
                let props = &mut tool["inputSchema"]["properties"];
                props["operationId"] = operation_id.clone();
                props["operationId"]["not"] = json!({"pattern":"^local[.]"});
                props["approvalTimeoutMs"] = json!({
                    "type":"integer","minimum":1,"maximum":180000,
                    "description":"Optional review window in milliseconds. The desktop enforces its absolute deadline and still requires approval."
                });
            } else if !name.starts_with("pixelpen_live_") && !matches!(name, "pixelpen_schema" | "pixelpen_art_guide") {
                tool["inputSchema"]["properties"]["operationId"] = json!({
                    "type":"string","minLength":7,"maxLength":96,"pattern":"^local[.][a-zA-Z0-9._-]+$",
                    "description":"Optional local.<unique-id>. Query status or cancelRequest with pixelpen_live_control on this MCP process. Reusing the same ID and arguments returns its receipt. After restart inspect the files before proceeding."
                });
            }
        }
    }
    tools
}

/// Declaration order mirrors `tool_definitions()` so reviewers can diff the two lists.
struct ToolAnnotation {
    name: &'static str,
    title: &'static str,
    read_only: bool,
    destructive: bool,
    idempotent: bool,
}

/// MCP 2025-06-18 tool annotations, table-driven so every advertised tool gets a complete,
/// consistent set. Write-side idempotency is chosen by effect:
/// - generators that rebuild the same outputs from the same project (export, bmfont, batch
///   sync, validate/autoFix) are idempotent;
/// - mutators (apply_ops, run_macro, live_stream, live_apply_ops) and project creators are
///   not; they change state or refuse to run twice;
/// - live_open reuses an already-open tab, so it is idempotent.
const TOOL_ANNOTATIONS: &[ToolAnnotation] = &[
    // Read-only tools.
    ToolAnnotation { name: "pixelpen_art_guide", title: "PixelPen Art Guide", read_only: true, destructive: false, idempotent: true },
    ToolAnnotation { name: "pixelpen_schema", title: "PixelPen Agent Schema", read_only: true, destructive: false, idempotent: true },
    // Project writers.
    ToolAnnotation { name: "pixelpen_create_project", title: "Create PixelPen Project", read_only: false, destructive: true, idempotent: false },
    ToolAnnotation { name: "pixelpen_import_asset", title: "Import Asset into PixelPen", read_only: false, destructive: true, idempotent: false },
    ToolAnnotation { name: "pixelpen_inspect", title: "Inspect PixelPen Project", read_only: true, destructive: false, idempotent: true },
    ToolAnnotation { name: "pixelpen_apply_ops", title: "Apply PixelPen Ops", read_only: false, destructive: true, idempotent: false },
    // An optional outputPath can replace an existing PNG. Hints apply to the whole tool.
    ToolAnnotation { name: "pixelpen_render_preview", title: "Render PixelPen Preview", read_only: false, destructive: true, idempotent: true },
    ToolAnnotation { name: "pixelpen_validate", title: "Validate PixelPen Assets", read_only: false, destructive: true, idempotent: true },
    ToolAnnotation { name: "pixelpen_run_macro", title: "Run PixelPen Macro", read_only: false, destructive: true, idempotent: false },
    ToolAnnotation { name: "pixelpen_export", title: "Export PixelPen Project", read_only: false, destructive: true, idempotent: true },
    ToolAnnotation { name: "pixelpen_export_bmfont", title: "Export PixelPen BMFont", read_only: false, destructive: true, idempotent: true },
    ToolAnnotation { name: "pixelpen_unify_assets", title: "Unify PixelPen Assets", read_only: false, destructive: true, idempotent: false },
    ToolAnnotation { name: "pixelpen_batch_sync", title: "Batch Sync PixelPen Workspace", read_only: false, destructive: true, idempotent: true },
    // Live bridge tools.
    ToolAnnotation { name: "pixelpen_live_status", title: "PixelPen Live Status", read_only: true, destructive: false, idempotent: true },
    ToolAnnotation { name: "pixelpen_live_inspect", title: "Inspect Live PixelPen Tab", read_only: true, destructive: false, idempotent: true },
    ToolAnnotation { name: "pixelpen_live_preview", title: "Preview Live PixelPen Tab", read_only: true, destructive: false, idempotent: true },
    ToolAnnotation { name: "pixelpen_live_create", title: "Create Unsaved PixelPen Tab", read_only: false, destructive: false, idempotent: false },
    ToolAnnotation { name: "pixelpen_live_open", title: "Open Project in PixelPen", read_only: false, destructive: false, idempotent: true },
    ToolAnnotation { name: "pixelpen_live_compare", title: "Compare Live PixelPen Tab", read_only: true, destructive: false, idempotent: true },
    ToolAnnotation { name: "pixelpen_live_stream", title: "Stream Live PixelPen Drawing", read_only: false, destructive: true, idempotent: false },
    ToolAnnotation { name: "pixelpen_live_apply_ops", title: "Apply Live PixelPen Ops", read_only: false, destructive: true, idempotent: false },
    ToolAnnotation { name: "pixelpen_live_control", title: "Check or Stop a PixelPen Operation", read_only: false, destructive: false, idempotent: true },
];

/// Adds top-level `title`, complete `annotations` and `outputSchema` to every tool in the
/// catalog. Unknown or malformed entries never panic: named unknowns get a readable title
/// and the conservative write-side profile (not read-only, destructive, not idempotent).
pub(super) fn annotate_tools(mut tools: Value) -> Value {
    if let Some(array) = tools.as_array_mut() {
        for tool in array {
            let Some(name) = tool.get("name").and_then(Value::as_str).map(str::to_owned) else {
                continue;
            };
            let Some(object) = tool.as_object_mut() else {
                continue;
            };
            let known = TOOL_ANNOTATIONS.iter().find(|entry| entry.name == name);
            let title = known
                .map(|entry| entry.title.to_owned())
                .unwrap_or_else(|| humanize_tool_name(&name));
            let (read_only, destructive, idempotent) = known
                .map(|entry| (entry.read_only, entry.destructive, entry.idempotent))
                .unwrap_or((false, true, false));
            object.insert(
                "annotations".to_owned(),
                json!({
                    "title": title,
                    "readOnlyHint": read_only,
                    "destructiveHint": destructive,
                    "idempotentHint": idempotent,
                    "openWorldHint": false
                }),
            );
            object.insert("title".to_owned(), Value::String(title));
            object.insert("outputSchema".to_owned(), json!({ "type": "object" }));
        }
    }
    tools
}

/// `pixelpen_custom_magic_tool` -> `Custom Magic Tool`; falls back to the raw name.
fn humanize_tool_name(name: &str) -> String {
    let base = name.strip_prefix("pixelpen_").unwrap_or(name);
    let mut title = String::new();
    for part in base.split(['_', '-']).filter(|part| !part.is_empty()) {
        if !title.is_empty() {
            title.push(' ');
        }
        let mut chars = part.chars();
        if let Some(first) = chars.next() {
            title.extend(first.to_uppercase());
            title.push_str(chars.as_str());
        }
    }
    if title.is_empty() {
        name.to_owned()
    } else {
        title
    }
}
