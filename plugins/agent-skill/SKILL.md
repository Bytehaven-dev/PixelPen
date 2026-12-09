---
name: pixelpen-studio
description: Create, edit, visually inspect, lint/auto-fix, and export lossless pixel art & 2D game assets (.pxp) using PixelPen's embedded MCP server or headless CLI. Use whenever the user asks to generate, modify, slice, recolor, animate, validate, or export sprites, tilesets, hitboxes, sockets, or engine assets for Godot, Unity, Unreal, Tiled, LDtk, or Aseprite.
---

# PixelPen AI Agent Skill

PixelPen ships a single-binary lossless pixel-art authoring & game-asset pipeline with both an **embedded stdio MCP Server** (`PixelPen --mcp`) and a **headless JSON CLI** (`PixelPen --cli`).

## Recommended Authoring Loop

1. **Discover exact schemas first** (if unsure of any op field):
   - MCP: `pixelpen_schema` (or resource `pixelpen://schema`)
   - CLI: `PixelPen --cli schema`
2. **Check if the user has PixelPen desktop open**:
   - Call `pixelpen_live_status` to see the user's open tabs, active `.pxp` path, active frame, and canvas size.
   - When modifying an open document in real time, prefer `pixelpen_live_apply_ops` so changes render live on the user's canvas and push cleanly onto their `Ctrl+Z` undo stack.
3. **Create or Import `.pxp`**:
   - From scratch: `pixelpen_create_project` (or `PixelPen --cli new hero.pxp --width 32 --height 32 --frames 4 --fps 8`)
   - From AI-generated PNG / sprite sheet / GIF / Aseprite: `pixelpen_import_asset` with `mode: "smart-slice"` (auto-detects frame islands) or `mode: "grid"` (`cellW`, `cellH`).
4. **Author Pixels with Palette ASCII Grids & Primitives**:
   - Prefer `drawGrid` with a compact `legend` (`"."` → `null` transparent/skip, single characters → `"#rrggbb"` or `"@paletteIndex"`).
   - Follow with structural/polish ops in the **same atomic transaction** (`ops: [...]`):
     - `quantizeToPalette` — lock imported or drawn art strictly to the project palette
     - `outline` (`mode: "solid" | "selOut"`) — crisp 1px/2px pixel outlines
     - `dropShadow`, `cleanup`, `autoTrim`, `generateNormals`
     - `setTags`, `setPivot`, `setSlice9`, `upsertBox` (`hitbox`/`hurtbox`/`collider`/`trigger`), `upsertSocket`
   - Use `dryRun: true` before risky batch mutations.
5. **Visually Verify Before Finishing**:
   - Call `pixelpen_render_preview` with `grid: true`, `overlays: true` (and `contactSheet: true` for multi-frame animations).
   - It returns an upscaled nearest-neighbor PNG directly as an MCP image block with pixel coordinate axis numbers and color-coded Hitbox/Pivot/Socket markers.
   - Inspect the rendered PNG and patch exact `(x, y)` coordinates with `setPixels` or `drawGrid` if anything looks off.
6. **Validate & Auto-Fix**:
   - Call `pixelpen_validate` (`autoFix: true`) against project budgets (`maxCanvasSide`, `maxAtlasMemoryKb`, `enforcePaletteOnly`, `requiredTags`, `forbidOutOfBoundsHitbox`, `requireFreshSync`).
7. **Export to Game Engine**:
   - Call `pixelpen_export` or `pixelpen_batch_sync` targeting `godot-spriteframes`, `godot-tileset`, `godot-tilemap`, `unity-2d`, `unreal-paper2d`, `tiled-tsx`, `tiled-tmx`, `ldtk-json`, `aseprite-json`, `png-sheet`, `png-sequence`, `gif`, `apng`, or `webp`.

## Minimal `drawGrid` Example

```json
[
  {
    "op": "drawGrid",
    "frame": 0,
    "x": 4,
    "y": 4,
    "legend": { ".": null, "#": "@0", "G": "#38b764", "H": "#a7f070", "W": "#ffffff" },
    "rows": [
      "..####..",
      ".#GGGG#.",
      "#GGHHGG#",
      "#GWGGWG#",
      "#GGGGGG#",
      ".######."
    ]
  },
  { "op": "setTags", "tags": [{ "name": "idle", "from": 0, "to": 0 }] },
  { "op": "upsertBox", "kind": "hitbox", "name": "body", "fromFrame": 0, "toFrame": 0, "rect": { "x": 4, "y": 4, "w": 8, "h": 6 } }
]
```
