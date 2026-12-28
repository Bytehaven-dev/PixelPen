<div align="center">

<img src="public/pixelpen.png" alt="PixelPen Logo" width="84" height="84" />

# PixelPen

**A native pixel art, 2D animation, and game-engine pipeline studio for indie developers**

[![Release](https://img.shields.io/github/v/release/Bytehaven-dev/PixelPen?style=flat-square&color=a3e635&labelColor=181e26)](https://github.com/Bytehaven-dev/PixelPen/releases/latest)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64%20%7C%20macOS%20Apple%20Silicon-38bdf8?style=flat-square&labelColor=181e26)](https://github.com/Bytehaven-dev/PixelPen/releases)
[![Tauri](https://img.shields.io/badge/Tauri-2.x-f59e0b?style=flat-square&labelColor=181e26)](https://tauri.app/)
[![Rust](https://img.shields.io/badge/Rust-2024-f97316?style=flat-square&labelColor=181e26)](https://www.rust-lang.org/)
[![Vite](https://img.shields.io/badge/Vite-8%20%28Rolldown%29-646cff?style=flat-square&labelColor=181e26)](https://vite.dev/)
[![React](https://img.shields.io/badge/React-19%20%2B%20TS%207-61dafb?style=flat-square&labelColor=181e26)](https://react.dev/)
[![Application GPL-3.0-only](https://img.shields.io/badge/license-GPL--3.0--only-22c55e?style=flat-square&labelColor=181e26)](#licensing)

[![Godot](https://img.shields.io/badge/Godot-4.3%2B-478cbf?style=flat-square&logo=godotengine&logoColor=white)](plugins/godot/addons/pixelpen_runtime/README.md)
[![Unity](https://img.shields.io/badge/Unity-2022.3%20%2F%206-222c37?style=flat-square&logo=unity&logoColor=white)](plugins/unity/com.pixelpen.importer/README.md)

[简体中文](README.md) · **English**

[Samples](#samples) · [Highlights](#highlights) · [Architecture](#architecture) · [Import & Export](#pipeline) · [Engine Plugins](#plugins) · [Headless CLI](#cli) · [Shortcuts](#shortcuts) · [Build from Source](#build) · [Artwork & licensing](#licensing)

</div>

---

**PixelPen** is a lightweight, offline-first pixel art desktop studio built with **Tauri 2 + Rust + React 19**. It unifies pixel drawing, frame animation, tilemap authoring, 2D PBR lighting maps, game-engine metadata (pivots, 9-slice, hitboxes, sockets, frame events), paper-doll outfit rigging, and multi-engine export into one cohesive workflow—hit `Ctrl+S` to paint and auto-sync assets straight into Godot, Unity, and more. The interface supports Simplified Chinese and English.

<a id="samples"></a>
## Sample projects

Try painting ocean tiles, animating a character or watching an Agent draw a potion. Click a preview or title below, download the `.pxp` project and drop it into PixelPen to edit it.

Select a sample on the home screen to open an editable copy. If recent projects are shown, choose **Samples** first. While editing, click the PixelPen logo to return home or press `Ctrl+K` and search for a sample by name. Your current project stays open in its tab.

<table>
  <tr>
    <td align="center" width="50%"><a href="src-tauri/assets/harbor.pxp"><img src="docs/samples/harbor.gif" width="400" alt="Tidewatch at sunset with a moving pennant, waves and a sailboat" /></a></td>
    <td align="center" width="25%"><a href="src-tauri/assets/fox.pxp"><img src="docs/samples/fox.gif" width="160" alt="Forest Courier fox animation with six frames" /></a></td>
    <td align="center" width="25%"><a href="src-tauri/assets/potion.pxp"><img src="docs/samples/potion.gif" width="144" alt="Starlight Potion drawing steps from outline to highlights" /></a></td>
  </tr>
  <tr>
    <td valign="top"><b><a href="src-tauri/assets/harbor.pxp">Tidewatch</a></b> · 160 × 96 · 8 frames<br/>Edit the 16 × 16 ocean tiles and toggle the wave layer to see how reflected light changes the scene.</td>
    <td valign="top"><b><a href="src-tauri/assets/fox.pxp">Forest Courier</a></b> · 48 × 48 · 6 frames<br/>Play the timeline. Inspect the fox, shadow and scarf layers separately.</td>
    <td valign="top"><b><a href="src-tauri/assets/potion.pxp">Starlight Potion</a></b> · 32 × 32<br/>The download contains the finished sprite. In the desktop app, choose <b>Agent → Try in new tab</b> in the top bar to watch it being drawn without an external model.</td>
  </tr>
</table>

Open Tidewatch and choose **View → Artwork inspection and color usage**. Switch to grayscale to see how the lighthouse stands out against the distant hills. Pick a color and choose **Locate on canvas** to find it. After the Starlight Potion demo, open **View → Compare and set baseline → Compare Agent edits** and drag the divider to compare the two images.

Samples and previews © 2026 PixelPen contributors, [CC BY 4.0](examples/LICENSE.md). The [drawing data](examples/live-drawing.json) is also available. Your own original artwork is free to use commercially.

---

## Check animation and export

- **Import artwork.** Use **File → Open or import** for PNG, GIF, Aseprite and PXP files. Choose **Import sprite sheet** to preview individual frames in grid or smart mode.
- **Adjust timing.** Click the default FPS on the timeline to set the duration of new frames. To retime existing animation, choose **Selected** or **All frames**. Use preview speed to review the animation faster or slower.
- **Export an animation clip.** Select frames on the timeline and create a tag with the desired direction and loop setting. Press `Ctrl+E`, choose GIF, APNG or WebP with merged layers, then choose **Frame range → By tag**. Scrub through the output order before exporting. This range applies only to the current export.
- **Check for foot sliding.** Set up sockets at the soles of the feet in the Engine inspector. In **Animation → Foot slide check**, choose a socket for one or both feet. Click the first contact frame and Shift-click the last to mark at least two consecutive frames. Enter horizontal speed in source pixels per second, positive to the right. Click a result to jump to the frame. Contact marks last until you close the tab.
- **Compare edits.** Choose **View → Compare and set baseline → Capture frame as visual diff baseline**. Open **Compare artwork** to switch between your pinned frame, the last save and the latest Agent edit. Use the slider, blend or difference view to inspect changes.
- **Review files.** Press `Ctrl+E`, select a target and frame range, then choose **Preview output** to check paths, dimensions and conflicts before exporting. For batch asset processing, rename inputs that share a base name. Choose a different folder if files already exist.

<a id="highlights"></a>
## Highlights

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>Pixel-First Drawing Engine</h3>
      <ul>
        <li><b>Fill and Magic Wand</b> let you hold to preview, drag sideways for tolerance and release to apply. Include diagonal neighbors, bridge gaps in same-color horizontal or vertical strokes, or grow and shrink a region. Sample visible layers to color a separate layer.</li>
        <li><b>Brush presets and freehand drawing</b> include seven built-in brushes, custom favorites, recent presets, per-tool memory, four stabilization levels, pen pressure curves and optional 1 px stroke cleanup.</li>
        <li><b>Complete Toolset</b>: Pencil (pixel-perfect &amp; pressure), Eraser, Custom Stamp Brushes (up to 16), Dither, Spray, Shade, Jumble, Flood Fill, Pixel Gradient, Line, Bézier Curve, Pixel Text, Shapes, Symmetry, and Isometric Grid.</li>
        <li><b>Selection and transforms</b> include rectangular and elliptical marquees, lasso, magic wand, moving outlines, drag-to-copy, canvas alignment, precise position and size controls, <b>RotSprite</b> rotation and batch transforms across layers and frames.</li>
        <li><b>Rich Layer Stack</b>: Raster, Group, Reference, and Tilemap layers with clipping masks, alpha lock, 12 blend modes (pixel-identical between TypeScript and Rust), and non-destructive Live Outline FX (Solid / SelOut).</li>
        <li><b>Color picking</b> includes a 7×7 pixel loupe, sampling from visible layers or the active raster layer, optional alpha retention, RGB / HSV controls, the last 12 colors and saved favorites.</li>
        <li><b>Ramps and palettes</b> let you pin a base color, generate hue shifts or blend foreground and background, then apply the ramp to shading, gradients or the palette. Also includes palette presets, grayscale value check (<code>V</code>), palette variants and LUT export.</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>Animation &amp; Motion Workflow</h3>
      <ul>
        <li><b>Dual-View Timeline</b>: Switch between Frame Strip and Cel Matrix with per-frame durations, linked cels, animation tags (Forward / Reverse / Ping-Pong, looping), and onion skinning.</li>
        <li><b>Motion Helpers</b>: Motion Paths (<code>A</code>), smear frames, secondary motion, and audio track sync for tight timing.</li>
        <li><b>Flexible Workspace</b>: Dark / Light / System themes with smooth transitions, 4-edge dockable control bar (top/bottom/left/right), command palette (<code>Ctrl+K</code>), slide-over Project Assets drawer (<code>Ctrl+Shift+B</code>), split viewport (<code>Shift+V</code>), focus mode (<code>F4</code>), history snapshots, and customizable shortcuts (<code>F1</code>).</li>
        <li><b>Crash-Safe Storage</b>: Atomic <code>.pxp</code> saves plus scheduled crash-recovery snapshots.</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>Tilemaps &amp; 2D PBR Lighting</h3>
      <ul>
        <li><b>Seamless Tiles</b>: Tiled wrap preview &amp; painting (<code>T</code>), pixel &amp; tile grids (<code>K</code> / <code>Shift+K</code>), Tilemap layers with rotate/flip brush, tileset extraction, and an interactive auto-tile sandbox.</li>
        <li><b>2D Material Maps</b>: Normal-ball picker and automatic normal generation alongside Normal (<code>_n</code>), Specular/Smoothness (<code>_s</code>), and Emission (<code>_e</code>) channels.</li>
        <li><b>Live Multi-Light Preview</b>: Real-time 2D multi-light PBR and emission bloom preview right inside the editor.</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>Game Metadata &amp; Paper-Doll</h3>
      <ul>
        <li><b>Engine Annotations</b>: Author per-frame pivots, 9-slice borders, hitboxes/hurtboxes, angled named sockets, and frame events visually over the canvas.</li>
        <li><b>Paper-Doll Rigs</b>: Turn layer groups into Slots, define equipment items and Outfit presets, and export cleanly with <code>bySlotItem</code> manifests.</li>
        <li><b>Sprite library</b> saves a selection, layer group or animation locally with <code>Ctrl+Shift+C</code>. Use <code>Ctrl+Shift+V</code> in another project to preview, drag and place the sprite on a new layer or open it as a separate project. Each frame keeps its offset and timing.</li>
        <li><b>Restore points</b> let you save named local versions with <code>Ctrl+Alt+R</code>. Search by name, compare frames and open an independent copy. Points survive saves and restarts. Copies have automatic sync disabled by default.</li>
        <li><b>Save multiple projects</b> with <code>Ctrl+Alt+S</code>. Changed files stay out of the batch until reviewed. Compare your work against the disk version, save a copy, reload or confirm an overwrite.</li>
        <li><b>Quick navigation</b> opens with <code>Ctrl+P</code>. Search layers and groups, animation tags, markers, events or projects. Enter <code>#128</code> to jump to frame 128. Use <code>Ctrl+K</code> to switch to commands.</li>
        <li><b>Action library</b> opens with <code>Ctrl+Shift+M</code>. Edit outlines, cleanup, auto-trim, normal maps and sync steps. The preview updates automatically. Run saved actions via <code>Ctrl+K</code>. Try the <a href="examples/sprite-tools.pxpack.json">sprite tools sample pack</a> or follow the <a href="docs/action-packs.md">pack format guide (Chinese)</a>.</li>
        <li><b>Project assets and batch sync</b> are available with <code>Ctrl+Shift+B</code>. Filter by path, preset, engine or sync status, star assets, review outputs across projects and retry failed projects. By default only changed automatic profiles run. Manual profiles are optional.</li>
        <li><b>Save-to-Sync</b> updates engine folders for profiles with auto-sync enabled when you press <code>Ctrl+S</code>. Press <code>Ctrl+Shift+E</code> to sync all profiles of the current project.</li>
      </ul>
    </td>
  </tr>
</table>

---

<a id="architecture"></a>
## Architecture

PixelPen pairs a responsive WebView2 canvas UI with a native Rust backend for atomic project I/O, atlas packing, multi-engine export, linting, macros, and headless CLI automation:

```mermaid
flowchart LR
    subgraph UI["Frontend · React 19 + TypeScript + WebView2"]
        Canvas["Pixel Canvas & Split Viewport"]
        Tools["Drawing / Selection / Timeline / Tiles / PBR"]
        Meta["Game Metadata & Paper-Doll Inspector"]
    end

    subgraph Core["Native Backend · Tauri 2 + Rust"]
        IO["PXP Validation · Atomic I/O · Recovery"]
        Importers["Importers (PNG / Aseprite / GIF / Smart Slice)"]
        Packer["Rust Atlas Packer & 12-Mode Compositor"]
        Exporters["14 Export Targets & Auto-Sync"]
        CLI["Headless CLI · Asset Lint · Batch Macros"]
    end

    subgraph Targets["Engines & Outputs"]
        Godot["Godot 4 (SpriteFrames / TileMapLayer)"]
        Unity["Unity 2D (Animator / SpriteData)"]
        Other["Unreal Paper2D / Tiled / LDtk / Aseprite"]
        Media["PNG Sheets & Sequences / GIF / APNG / WebP"]
    end

    UI <-->|"Tauri IPC & Binary Packets"| Core
    Exporters --> Godot
    Exporters --> Unity
    Exporters --> Other
    Exporters --> Media
    CLI --> Exporters
```

---

<a id="pipeline"></a>
## Import & Export Pipeline

### Supported Imports

| Format / Source | Details |
| --- | --- |
| **PixelPen Project (`.pxp`)** | Native v1 project format supporting up to `1024×1024` canvas, 64 layers, and 512 frames, with OS file association |
| **PNG & Sprite Sheets** | Single transparent PNGs, uniform grid slicing, and **auto-detected Smart Slice** |
| **Aseprite (`.ase` / `.aseprite`)** | Direct import of layers, frames, tags, and palettes, plus CLI batch conversion to `.pxp` |
| **Animated GIF (`.gif`)** | Automatic frame extraction with timing preservation and cel deduplication |
| **Audio Reference Track** | WAV / OGG / MP3 / FLAC / M4A / AAC / OPUS / AIFF / WebM for animation timing sync |

### 14 Export Targets

The native Rust atlas packer supports **trimming, frame deduplication, edge extrusion, padding, 1–8× integer scaling, multiple layouts (`packed`, `grid`, `stripH`, `stripV`), power-of-two/square constraints**, layer splitting (`merged`, `byTopLevelLayer`, `byTag`, `bySlotItem`), and palette modes (`diffuse`, `variants`, `lut`).

| Category | Target (`--target`) | Output |
| --- | --- | --- |
| **Godot 4** | `godot-spriteframes` | `.tres` SpriteFrames, atlas, `.meta.json`, optional PBR maps & paper-doll manifest |
| | `godot-tileset` / `godot-tilemap` | Native Godot `TileSet` resources and `TileMapLayer` `.tscn` scenes |
| **Unity 2D** | `unity-2d` | Atlas, `.pixelpen.json`, optional `_n` / `_e` / `_s` / `_lut` maps for automatic import |
| **Unreal** | `unreal-paper2d` | Paper2D-compatible sprite sheet and descriptor data |
| **Maps & Interchange** | `tiled-tsx` / `tiled-tmx` | Tiled tileset (`.tsx`) and tilemap (`.tmx`) files |
| | `ldtk-json` | LDtk-compatible level/tileset JSON |
| | `aseprite-json` | Aseprite JSON (`hash` or `array` format) |
| **General Media** | `png-sheet` / `png-sequence` | Packed sprite sheets or per-frame PNG sequences |
| | `gif` / `apng` / `webp` | Animated and lossless raster image exports |

Editable Tiled, Godot and LDtk maps include raster effects in the layer images. If a visible tile layer or group has live effects, the exporter identifies the affected layer. Disable the effects or choose **Omit tile and group effects** (`--omit-map-effects`) to keep the map editable. The separate `--allow-map-approximation` flag covers group opacity, blending and clipping only.

Godot SpriteFrames and Unity 2D expand finite repeats into frame indices that reuse the same atlas slices. Each atlas supports 131,072 playback frames across animations with finite repeats. Split by tag if the combined count exceeds this limit. Unity exports also check that adjacent keyframes retain distinct timestamps. For either limit, reduce the repeat count or explicitly allow one cycle for affected clips (`--allow-single-cycle`).

---

<a id="plugins"></a>
## Official Engine Plugins

The Godot and Unity plugins are MIT-licensed and can be used in proprietary commercial games. Keep the included copyright and permission notices when distributing either plugin or substantial portions of it.

| Engine | Location | Compatibility | Capabilities |
| --- | --- | --- | --- |
| **Godot** | [`plugins/godot/addons/pixelpen_runtime`](plugins/godot/addons/pixelpen_runtime/README.md) | Godot 4.3+ | `PixelPenMetadataPlayer` for per-frame pivots, collision shapes, sockets & frame events; `TileMapLayer` support, `PixelPenPaperDollRig`, PBR emission & LUT palette-swap shaders |
| **Unity** | [`plugins/unity/com.pixelpen.importer`](plugins/unity/com.pixelpen.importer/README.md) | Unity 2022.3 LTS / Unity 6 | `AssetPostprocessor` auto-setup (Point, uncompressed, PPU, multi-sprite slices, 9-slice, stable GUIDs), generated `.anim` clips & events, `PixelPenSpriteData`, paper-doll manifests & `PixelPen/Palette Swap` shader |

---

<a id="cli"></a>
## Headless CLI & Automation

Right-click a project tab and choose “Assign tab to Agent”. Send drawing instructions as they are generated with `pixelpen_live_stream`, or pipe model text deltas directly into `pixelpen --cli live-stream`. Progress stays on that tab while you work in another project. Open Help → AI Agent & MCP Hub to try drawing in a new tab or copy client settings and canvas context. Agents can inspect unsaved art, simulate edits on a copy and submit undoable edits with a revision check. Use `pixelpen_art_guide` for [pixel art direction](plugins/agent-skill/SKILL.md), including character proportions, expression, joint placement and lighting. The `style` topic covers pixel rendering, costume, cape and hem silhouettes, and shoe scale. Check selective outlines in silhouette, grayscale and native-size color.

Choose **Export skill ZIP** in the hub to take the art guide, eight topic references and [installation instructions](plugins/agent-skill/INSTALL.md) offline. Extract the `pixelpen-studio` folder and install it in a client that supports skills.

Timeline and layer thumbnails update as the Agent draws. A pencil beside the frame number marks the latest stroke. Click the frame locator in the timeline toolbar to jump to it. Turn on **Follow Agent frame** in Live preview to watch another frame while keeping your editing frame in place.

Each live drawing step saves a layered local draft before acknowledgement. Recover it after a crash from Recover workspace, or press Ctrl+S during drawing to save a separate copy. On finish, PixelPen updates a saved project only if it has no other unsaved edits and the file on disk is unchanged. Otherwise it keeps a recovery copy. Idle streams keep their progress. While sampling a color, `Esc` cancels sampling and the Agent keeps drawing. With no canvas gesture in progress, `Esc` discards the Agent draft on the current tab.

Check the `--cli` exit code first (`0` success, `1` execution failure, `2` invalid arguments). Add `--json-errors` to get JSON on standard output for argument errors and failures before export starts. By default, those errors go to standard error as text. See the [Agent integration guide (Chinese)](docs/ai-agent-integration.md) for example responses.

The PowerShell examples use the portable executable in the current directory. `Out-Host` displays the result. For automation, capture the output before parsing it.

```powershell
# 1. Export a single project with one-shot atlas flags
.\PixelPen.exe --cli export .\hero.pxp --target godot-spriteframes --out .\export --trim --dedup --extrude 1 | Out-Host

# 2. Run saved export profiles or incremental workspace batch sync
.\PixelPen.exe --cli export .\hero.pxp --all-profiles | Out-Host
.\PixelPen.exe --cli batch-export .\art --all-profiles --changed-only | Out-Host

# 3. Convert Aseprite to .pxp. Existing scripts can still use import-aseprite.
.\PixelPen.exe --cli import-image .\hero.aseprite --out .\hero.pxp | Out-Host

# 4. Validate assets against team rules (canvas size, atlas memory, palette, tags, hitboxes, sync freshness)
.\PixelPen.exe --cli validate .\art --rules .\asset-rules.json | Out-Host

# 5. Back up the target folder first. The CLI writes changes to PXP files and runs configured exports.
# Inspect project stats & memory or execute batch macros (outline, cleanup, auto-trim, normals, sync)
.\PixelPen.exe --cli inspect .\hero.pxp | Out-Host
.\PixelPen.exe --cli run-macro .\art --macro .\build-macro.json | Out-Host
```

---

<a id="shortcuts"></a>
## Keyboard Shortcuts

Press **`F1`** inside PixelPen at any time to browse and customize all keybindings.

<details>
<summary><b>Expand default keyboard shortcut reference</b></summary>

| Group | Action | Default Shortcut |
| --- | --- | --- |
| **Drawing** | Pencil / Eraser / Dither / Shade | `B` / `E` / `D` / `S` |
| | Fill / Pixel Gradient / Eyedropper | `G` / `Shift+G` / `I` |
| | Preview Fill or Magic Wand / Adjust tolerance / Cancel | Hold / Drag sideways / `Esc` |
| | Line / Bézier Curve | `L` / `Shift+L` |
| | Pixel Text | `Shift+T` |
| | Rectangle / Ellipse (hold `Shift` to constrain) | `U` / `O` |
| | Rectangle or ellipse marquee / Lasso / Magic Wand / Pan / Game Annotations | `M` / `Q` / `W` / `H` / `J` |
| | Temporary eraser / Adjust size or radius / Reset size | Hold `E` / `Alt+right drag` / Double-click the size or radius label |
| | Brush size / Capture stamp / Swap colors | `[` `]` / `Ctrl+B` / `X` |
| | Temporary picker / Pick foreground or background / Cancel sampling | Hold `Alt` / Drag and release the left or right button with the eyedropper / `Esc` |
| | Recent and favorite colors | Click to use, `Shift+Click` to set the background, right-click to toggle a favorite |
| **Selection & Edit** | Free transform / Commit or play / Cancel | `Ctrl+T` / `Enter` / `Esc` |
| | Add / Subtract / Intersect | Hold `Shift` / `Alt` / `Shift+Alt` when selecting |
| | Copy selected pixels / Nudge outline or floating pixels | `Ctrl+Drag` / Arrow keys move 1 px, hold `Shift` for 8 px |
| | Lock axis / Scale proportionally / Skew / Suspend snapping | `Shift+Drag` / `Shift+Drag handle` / `Ctrl+Drag edge` / Hold `Alt` while dragging |
| | Cut / Copy / Paste / Select all / Deselect / Invert | `Ctrl+X` / `Ctrl+C` / `Ctrl+V` / `Ctrl+A` / `Ctrl+D` / `Ctrl+Shift+I` |
| | Undo / Redo / Nudge 1px (`+Shift` 8px) | `Ctrl+Z` / `Ctrl+Y` or `Ctrl+Shift+Z` / `Arrows` |
| **Layers & Timeline** | New layer / Rename layer / Merge down / Clipping mask | `Ctrl+Shift+N` / `F2` / `Ctrl+M` / `Ctrl+Alt+G` |
| | Toggle / Extend layer selection / Group / Ungroup / Duplicate | `Ctrl+Click` / `Shift+Click` / `Ctrl+G` / `Ctrl+Shift+G` / `Ctrl+J` |
| | Move layers / Lock axis / Pick overlapping layer / Nudge | `N` / `Shift+Drag` / Right-click / Arrows (Shift for 8px) |
| | New frame / Previous / Next frame / Motion path | `Alt+N` / `,` / `.` / `A` |
| | Temporarily toggle onion skin | Hold `Shift+O` |
| | Scrub / Loop a range / Edit a frame marker | Drag the timeline ruler / Shift-drag / Double-click |
| **Viewport & Tiles** | Zoom / Fit view / Actual pixels / Temp pan | `Wheel` / `0` / `Ctrl+1` / `Space+Drag` or `Middle Drag` |
| | Pixel grid / Tile grid / Tiled wrap preview | `K` / `Shift+K` / `T` |
| | Grayscale value check / Split view / Focus mode | `V` / `Shift+V` / `F4` |
| | Rotate / Flip H / Flip V tile stamp | `R` / `F` / `Shift+F` |
| **File & Sync** | New / Open / Save / Save as / Close tab | `Ctrl+N` / `Ctrl+O` / `Ctrl+S` / `Ctrl+Shift+S` / `Ctrl+W` |
| | Capture sprite / Sprite library | `Ctrl+Shift+C` / `Ctrl+Shift+V` |
| | Restore points | `Ctrl+Alt+R` |
| | Save multiple projects / Next project / Previous project | `Ctrl+Alt+S` / `Ctrl+Tab` / `Ctrl+Shift+Tab` |
| | Quick navigation / Cycle search filters | `Ctrl+P` / `Tab` or `Shift+Tab` |
| | Action library | `Ctrl+Shift+M` |
| | Command palette / Export / Sync all profiles / Project assets drawer | `Ctrl+K` / `Ctrl+E` / `Ctrl+Shift+E` / `Ctrl+Shift+B` |

</details>

---

## Download

Download the latest release package for your platform from [GitHub Releases](https://github.com/Bytehaven-dev/PixelPen/releases):

- **Windows (x64)** Choose the **NSIS installer (`PixelPen_<version>_x64-setup.exe`)** (recommended) or the **portable executable (`PixelPen.exe`)**. Both require WebView2 Runtime. Make sure it is installed before going offline. The installer tries to download it if it is missing.
- **macOS (Apple Silicon / M1+)**: **Disk image (`PixelPen_<version>_aarch64.dmg`)**. Drag `PixelPen.app` into Applications to install.
  - Because this open-source build is not notarized with a paid Apple Developer certificate, if macOS Gatekeeper warns that the app is unverified or damaged on first launch, run once in Terminal:
    ```bash
    xattr -cr /Applications/PixelPen.app
    ```
- Manage updates anytime from **Help → Check for updates** or **Preferences** (Windows portable builds notify you and link to Releases).

---

<a id="build"></a>
## Build from Source

### Prerequisites

- **OS**: Windows 10 / 11 (x64) + WebView2 Runtime, or macOS 11+ (Apple Silicon / M1+)
- **Node.js**: 26 LTS (`v26.14+` recommended; `v24+` minimum)
- **Rust 1.94+** (Edition 2024). The locked Tauri plugins require at least 1.94. Windows builds also require the MSVC toolchain (`stable-x86_64-pc-windows-msvc`) and Visual Studio C++ Build Tools.

### Develop & Bundle

```powershell
# Clone repository
git clone https://github.com/Bytehaven-dev/PixelPen.git
cd PixelPen

# Install frontend dependencies
npm ci

# Run desktop app in dev mode
npm run tauri -- dev

# Build release binary and Windows NSIS installer
npm run tauri -- build --bundles nsis

# Build the app and disk image on an Apple Silicon Mac
npm run tauri -- build --bundles app,dmg
```

Build outputs are generated in `dist/` and `src-tauri/target/release/` (NSIS installer under `src-tauri/target/release/bundle/nsis/`).

> **Versioning and releases** Tauri reads the version from the root `package.json` and Vite injects it into the UI. After editing the version, run `npm run version:sync` to update the Cargo manifest and both lockfiles, then verify them with `npm run version:check`. Pushing the matching `v<version>` tag triggers the [release workflow](.github/workflows/release.yml). It tests and builds Windows x64 and macOS Apple Silicon releases, generates signatures and combines both platforms in `latest.json`. A rerun can only reuse an unpublished draft for the same commit.

### Tests & Cross-Runtime Verification

```powershell
# Frontend unit tests (drawing, selection, layers, timeline, tiles, normal, PBR, motion)
npm test

# Rust unit tests and CLI / exporter E2E integration tests
cargo test --manifest-path src-tauri/Cargo.toml --locked
```

The root `tests/` directory stays local. The commands above check individual files in `tests/fixtures/` and skip only cases missing a required fixture. With the complete local suite, run `node tests/blend-parity.mjs` to compare TypeScript and Rust blend results pixel by pixel.

---

## Project Structure

```text
PixelPen/
├── src/                    # React 19 + TypeScript editor UI and core pixel algorithms
│   ├── components/         # Timeline, Engine Metadata, Paper-Doll, Tile/Light, Split View panels
│   └── core/               # Drawing, selection, layers, motion, tiles, normal/PBR, palettes, i18n
├── src-tauri/              # Tauri 2 + Rust native desktop backend & pipeline engine
│   ├── src/                # Project I/O, blend modes, atlas packer, importers/exporters, CLI, lint & macros
│   ├── assets/             # Tidewatch, Forest Courier and Starlight Potion projects
│   └── tests/              # Native CLI and multi-engine exporter E2E tests
├── examples/               # Demo drawing, action presets and sample licensing
├── plugins/                # Art guide and game engine plugins
│   ├── agent-skill/        # Agent art guide and topic references
│   ├── godot/              # Godot 4.3+ Runtime addon
│   └── unity/              # Unity 2D Importer UPM package
├── public/                 # Static frontend assets & app icon
├── BRANDING.md             # PixelPen name and logo guidelines
├── LICENSES/               # Creative Commons terms and third-party notices
├── NOTICE                  # Component licenses and historical MIT notice
└── LICENSE                 # GNU GPL version 3 for the application
```

---

<a id="licensing"></a>
## Artwork and licensing

**You can use your original PixelPen artwork commercially.** Individuals and studios can take commissions, sell asset packs or ship sprites, animations, maps and atlases in paid, closed-source games. You retain your rights in your work. PixelPen requires no royalties, licensing fees, credit or disclosure of your artwork, `.pxp` files or game source code.

Creating or exporting work with the editor, CLI or an Agent does not by itself put the output under the GPL. Third-party assets, fonts, code and AI services remain subject to their own terms. PixelPen grants no rights to them.

| What you distribute | Terms |
| --- | --- |
| Application, including the editor, drawing and animation algorithms, CLI, Agent integration and MCP server | [GNU GPL version 3 only](LICENSE) (`GPL-3.0-only`). Commercial use, modification and resale are allowed. When distributing a modified version, license the covered work as a whole under GPLv3, preserve notices and identify the changes and dates. When distributing binaries, provide recipients with corresponding source or access to it as specified in section 6. |
| [Agent art guide and topic references](plugins/agent-skill/LICENSE.md) | [CC BY-SA 4.0](LICENSES/CC-BY-SA-4.0.txt). When sharing, give credit, link to the source and license, and indicate changes. License shared adaptations under the same or a permitted compatible license. |
| [Official samples and attribution examples](examples/LICENSE.md) covering Tidewatch, Forest Courier, Starlight Potion and Sprite Tools presets | [CC BY 4.0](LICENSES/CC-BY-4.0.txt). Commercial use and adaptation are allowed. When sharing, give credit, link to the source and license, and indicate changes. ShareAlike is not required. |
| [Godot plugin](plugins/godot/addons/pixelpen_runtime/LICENSE.md) and [Unity plugin](plugins/unity/com.pixelpen.importer/LICENSE.md) | Each has its own MIT license. You can ship either with a proprietary game. Include the applicable copyright and permission notices. |

For example, using the guide to draw an original character with an Agent or applying an outline preset to your own sprite requires no PixelPen credit. If you ship a recolored Forest Courier animation, include attribution, links and a description of your changes in the credits or accompanying documentation.

Find the corresponding source for official builds on the [release pages](https://github.com/Bytehaven-dev/PixelPen/releases). Earlier releases through v1.6.1 remain available under their original MIT license. See the [copyright and historical license notice](NOTICE) and [PixelPen brand guidelines](BRANDING.md).
