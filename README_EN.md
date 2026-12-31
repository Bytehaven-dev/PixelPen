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

[Download](https://github.com/Bytehaven-dev/PixelPen/releases/latest) · [Changelog](CHANGELOG.md) · [Samples](#samples) · [Highlights](#highlights) · [Architecture](#architecture) · [Import & Export](#pipeline) · [Engine Plugins](#plugins) · [Headless CLI](#cli) · [Shortcuts](#shortcuts) · [Build from Source](#build) · [Artwork & licensing](#licensing)

</div>

---

**PixelPen** is a lightweight, offline-first pixel art desktop studio built with **Tauri 2 + Rust + React 19**. It unifies pixel drawing, frame animation, tilemap authoring, 2D PBR lighting maps, game-engine metadata (pivots, 9-slice, hitboxes, sockets, frame events), paper-doll outfit rigging, and multi-engine export into one cohesive workflow. Once you save an export profile with sync enabled, `Ctrl+S` updates the assets in your Godot or Unity project as you save your work. The interface supports Simplified Chinese and English.

<a id="samples"></a>
## Sample projects

Try painting ocean tiles, animating a character or watching an Agent draw a potion. Click a preview or title below, download the `.pxp` project and drop it into PixelPen to edit it.

Select a sample on the home screen to open an editable copy. If recent projects are shown, choose **Samples** first. While editing, click the PixelPen logo to return home or press `Ctrl+K` and search for a sample by name. Your current project stays open in its tab.

<table>
  <tr>
    <td align="center" width="50%"><a href="src-tauri/assets/harbor.pxp"><img src="docs/samples/harbor.gif" width="400" alt="Tidewatch at sunset with a moving pennant, waves and a sailboat" /></a></td>
    <td align="center" width="25%"><a href="src-tauri/assets/fox.pxp"><img src="docs/samples/fox.gif" width="160" alt="Forest Courier fox animation with six frames" /></a></td>
    <td align="center" width="25%"><a href="src-tauri/assets/potion.pxp"><img src="docs/samples/potion.gif" width="144" alt="Starlight Potion under a moving light with and without an emissive star" /></a></td>
  </tr>
  <tr>
    <td valign="top"><b><a href="src-tauri/assets/harbor.pxp">Tidewatch</a></b> · 160 × 96 · 8 frames<br/>Choose the moonlit palette skin (月下归航), show the lighthouse beam (航标灯束) and play the waves.</td>
    <td valign="top"><b><a href="src-tauri/assets/fox.pxp">Forest Courier</a></b> · 48 × 48 · 6 frames<br/>Try the cherry, iris and amber scarf palettes across the six-frame loop.</td>
    <td valign="top"><b><a href="src-tauri/assets/potion.pxp">Starlight Potion</a></b> · 32 × 32 · 1 frame<br/>Enable lighting preview, choose Dungeon torch, drag the light and toggle the emission channel to reveal the 17-pixel star. Use <b>Agent → Built-in demo</b> to see the original drawing steps.</td>
  </tr>
</table>

On first launch, choose **Take a tour** to explore the editor with a copy of **Forest Courier**. Or choose **Recolor a fox** to change the scarf, play the animation and export a frame as a transparent PNG.

Choose **Draw a heart** to start with a blank 11×11 canvas. The blue square on the reference suggests the next pixel. Close the outline and fill it with the bucket. You can reopen the tour and both exercises from **Help**.

Open Tidewatch and choose **View → Artwork inspection and color usage**. Switch to grayscale to see how the lighthouse stands out against the distant hills. Pick a color and choose **Locate on canvas** to find it. After the Starlight Potion demo, open **View → Compare and set baseline → Compare Agent edits** and drag the divider to compare the two images.

Samples and previews © 2026 PixelPen contributors, [CC BY 4.0](examples/LICENSE.md). The [drawing data](examples/live-drawing.json) is also available. Your own original artwork is free to use commercially.

---

## Check animation and export

- Use **File → Open or import** for PNG, GIF, Aseprite and PXP files. If an Aseprite file has visible pixels outside the canvas, review the affected layers and frames before cropping or cancelling. Choose **Import sprite sheet** to preview individual frames in grid or smart mode.
- **Adjust timing.** Click the default FPS on the timeline to set the duration of new frames. To retime existing animation, choose **Selected** or **All frames**. Use preview speed to review the animation faster or slower.
- **Sample a color while using skins.** Try switching scarves in the fox sample. The eyedropper defaults to **Source** so new palette pixels change with the skin. Choose **Display** to sample the visible color directly.
- **Find a layer and recolor it.** Hold `C` and click the canvas to pick a layer. Release to return to your previous tool. In **Replace** mode the shading tool swaps foreground pixels to the background color while preserving alpha. Right-click to reverse the swap.
- **Export one PNG.** Select a frame. Choose **File → Export current frame as PNG** or press `Ctrl+K` and search for PNG. Check the frame, skin and folder. Choose Original, 4× or 8× for a transparent PNG. Preview zoom is independent of the export size.
- **Check animation loops.** Turn on **Wrap around** in onion skin settings to compare the first and last frames. A preview loop takes precedence over the current tag, then the whole animation. Right-click a single frame header and choose **Split frame** to edit the halves independently while keeping the same total duration. Events stay on the original frame.
- **Edit a sequence.** In the matrix, **Clear selected cels** and `Delete` clear the selected editable cells. Deleting frames affects all layers. Pause a preview loop to create a tag from that range.
- **Export an animation clip.** Press `Ctrl+E` and select GIF, APNG or WebP with merged layers. Use the timeline playback range, or select **Frame range → By tag** to preserve direction and loop settings. Scrub through the output order before exporting. The range applies only to the current export.
- **Check for foot sliding.** Set up sockets at the soles of the feet in the Engine inspector. In **Animation → Foot slide check**, choose a socket for one or both feet. Click the first contact frame and Shift-click the last to mark at least two consecutive frames. Enter horizontal speed in source pixels per second, positive to the right. Click a result to jump to the frame. Contact marks last until you close the tab.
- **Compare edits.** Choose **View → Compare and set baseline → Capture frame as visual diff baseline**. Open **Compare artwork** to switch between your pinned frame, the last save and the latest Agent edit. Use the slider, blend or difference view to inspect changes.
- **Resume work.** If you postpone recovery, return to **Pending recovery** on Home. When closing the latest recovered copy, choose **Close and keep snapshot** to resume later. Permanently discarding the group removes its recovery versions and leaves the saved project intact.
- Press `Ctrl+E`, select a target and frame range, then choose **Output files** to check paths, dimensions and conflicts before exporting.
- **Batch process assets** shows the current file and progress. After repairing the source files, choose **Retry failed only** to reuse the original settings and skip successful files. Resolve duplicate names or choose a different output folder if needed.
- In **Artwork inspection**, choose **Translucent** or **Off palette**, then **Next issue frame**. After the scan, step through matches or pick a frame from the list.

<a id="highlights"></a>
## Highlights

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>Pixel-First Drawing Engine</h3>
      <ul>
        <li><b>Fill and Magic Wand</b> let you hold to preview, drag sideways for tolerance and release to apply. Include diagonal neighbors, bridge gaps in same-color horizontal or vertical strokes, or grow and shrink a region. Sample visible layers to color a separate layer.</li>
        <li><b>Brush presets and freehand drawing</b> include seven built-in brushes, custom favorites, recent presets, per-tool memory, four stabilization levels, pen pressure curves and optional 1 px stroke cleanup.</li>
        <li><b>Stamp brushes</b>　Press <kbd>Ctrl+B</kbd> to turn a selection into a stamp. With no selection, drag a rectangle and release to start stamping. With the Stamp tool active, click <b>Stamp library</b> on the toolbar to pick, draw or edit a stamp. <b>My stamps</b> are available across projects on this device. <b>Project</b> stores up to 16 stamps in the file.</li>
        <li><b>Drawing tools</b> include a pixel-perfect Pencil, a Brush with adjustable hardness and opacity, and an Eraser with adjustable hardness and strength. Also available are Dither, Spray, Shade, Jumble, Flood Fill, Pixel Gradient, Line, Bézier Curve, Pixel Text, Shapes, Symmetry, and Isometric Grid.</li>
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
        <li><b>Workspace</b>　Dock the tool controls on any edge, compare two views (<kbd>Shift+V</kbd>) or enter focus mode (<kbd>F4</kbd>). Choose a light or dark theme or follow your system. Menus and panels respect the system’s reduced motion setting.</li>
        <li><b>Quick access</b>　Search commands (<kbd>Ctrl+K</kbd>), browse project assets (<kbd>Ctrl+Shift+B</kbd>), review history snapshots or customize shortcuts (<kbd>F1</kbd>).</li>
        <li><b>Crash-Safe Storage</b>: Atomic <code>.pxp</code> saves plus scheduled crash-recovery snapshots.</li>
      </ul>
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h3>Tilemaps &amp; 2D PBR Lighting</h3>
      <ul>
        <li><b>Seamless Tiles</b> include wrap preview and painting (<code>T</code>), pixel and tile grids (<code>K</code> / <code>Shift+K</code>), brush rotation and flipping, tileset extraction and an interactive auto-tile sandbox. Check a 16- or 47-tile atlas for missing combinations and fully transparent tiles. Choose <b>This cell</b> to edit pixels on the map without affecting other copies.</li>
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
        <li><b>Sync on save</b> enables automatic updates. Choose <b>Save profile and export</b>, then press <code>Ctrl+S</code> to save the project and sync its assets. Press <code>Ctrl+Shift+E</code> to sync all profiles manually. One-off skins and frame ranges apply only to the current export. Use a different filename to preserve that output.</li>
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
| **PixelPen Project (`.pxp`)** | Native `.pxp` project format supporting up to `1024×1024` canvas, 64 layers, and 512 frames, with OS file association |
| **PNG & Sprite Sheets** | Single transparent PNGs, uniform grid slicing, and **auto-detected Smart Slice** |
| **Aseprite (`.ase` / `.aseprite`)** | Direct import of layers, frames, tags, and palettes, plus CLI batch conversion to `.pxp` |
| **Animated GIF (`.gif`)** | Automatic frame extraction with timing preservation and cel deduplication |
| **Audio Reference Track** | WAV / OGG / MP3 / FLAC / M4A / AAC / OPUS / AIFF / WebM for animation timing sync |

Select or drop several same-size PNGs and import them as one animation. Reorder frames, keep empty transparent frames and edit individual durations before import. You can also open them in separate tabs.

Project saves record the material, draw-order and engine preset data used by the current project. Before replacing an existing file, PixelPen lists any required format changes and offers **Save a copy**.

### Paint materials for 3D models

In **Layers**, expand the base color row marked **PBR** to edit its six subchannels. Selecting or searching for a channel reveals it. Collapsing the list keeps all seven raster layers intact. You can clear their pixels, but the material needs all seven layers.

1. Press `Ctrl+N` and choose **3D material** for one repeating surface or **3D atlas** for a fixed grid. The tile size must divide both canvas dimensions.
2. Paint base color and height in the **Material** sidebar. Drag **Relief** to preview the surface as you adjust it. Press `Esc` to cancel the drag or `Ctrl+Z` once after releasing to undo the entire adjustment. To touch up an edge, choose **Refine from height** and paint on the canvas or model. This copies the current frame into the painted normal layer and sets the project’s **Normal source** to **Painted**. Switch back to **From height** at any time. Both maps are retained. Browsing channels leaves the output source unchanged.
3. To refresh one brick, select it and choose **Update selection**. This preserves other painted normals and the current normal source. Choose **Painted** as the source to include your edits in exports.
4. Drag to orbit or Shift-drag to move the light. Use **Inspect channels** to view individual maps, disable normals or hold roughness at 0.5 while tracking down seams. Return to **Full material** to check the result. Pick a point to locate its texel or paint directly on visible faces. For an atlas, pick a tile and apply it to a face. Check which faces share a texel before painting.
5. Save the material layers to `.pxp` with `Ctrl+S`. Use the model view's download button to save a GLB copy with UV edits. Imports support uncompressed static GLB with UV0 up to 64 MB and 100,000 triangles. The copy bakes transforms into geometry and uses the current material.
6. In the desktop app press `Ctrl+E` to export a Godot 4 `ORMMaterial3D` resource, a Unity URP Lit `.mat` inside Assets, or four PNG maps. Re-export updates textures while preserving recognized material files and their hand-tuned properties.

Switch to **2D sprite lighting** in the same project to work on sprites. Normal generation, sprite exports and synced image presets use the base color and visible artwork. Browsing 3D data maps leaves that image intact. Turning off the 2D normal track brings back the original image. Select **Normals** or **Overlay** in the display menu to inspect existing strokes without enabling the track.

### 14 Export Targets

The native Rust atlas packer supports **trimming, frame deduplication, edge extrusion, padding, 1–8× integer scaling, multiple layouts (`packed`, `grid`, `stripH`, `stripV`), power-of-two/square constraints**, layer splitting (`merged`, `byTopLevelLayer`, `byTag`, `bySlotItem`), and palette modes (`diffuse`, `variants`, `lut`).

| Category | Target (`--target`) | Output |
| --- | --- | --- |
| **Godot 4** | `godot-spriteframes` | `.tres` SpriteFrames, atlas, `.meta.json`, optional PBR maps and paper-doll manifest. Includes a `_pbr.tscn` scene when emission is enabled |
| | `godot-tileset` / `godot-tilemap` | Native Godot `TileSet` resources and `TileMapLayer` `.tscn` scenes |
| **Unity 2D** | `unity-2d` | Atlas, `.pixelpen.json`, optional maps and LUT. Emission or URP 2D lighting adds a ready-to-use `_pbr.prefab` with optional frame metadata support |
| **Unreal** | `unreal-paper2d` | Paper2D-compatible sprite sheet and descriptor data |
| **Maps & Interchange** | `tiled-tsx` / `tiled-tmx` | Tiled tileset (`.tsx`) and tilemap (`.tmx`) files |
| | `ldtk-json` | LDtk-compatible level/tileset JSON |
| | `aseprite-json` | Aseprite JSON (`hash` or `array` format) |
| **General Media** | `png-sheet` / `png-sequence` | Packed sprite sheets or per-frame PNG sequences |
| | `gif` / `apng` / `webp` | Animated and lossless raster image exports |

### Paint normals for a 2D sprite

Press `Ctrl+K` and search for **Edit normals**, or open **Lighting → Normal**. Choose **Paint** to start with a faint reference image. Use Direction, Flat, Raise, Dent or Smooth on the toolbar. Hold `Alt` and click to sample a direction. Switch between Original, Normals, Overlay and Lighting to check your work. Browsing layers preserves the edit target. Select **Base** to return to color painting.

Choose **Try lighting** to preview a generated map. Adjust the profile, bevel width and bump strength, then drag the sun to check the edges. Raise the alpha threshold to exclude faint shadows from the silhouette. The default of 1 includes every nontransparent pixel.

- **Current frame** can fill empty pixels while keeping hand-painted normals, or replace the frame.
- **All frames** can fill missing frames. **Replace all** overwrites existing normals, including manual edits. Cancel a batch while it runs, or undo it with one `Ctrl+Z` after it finishes.
- The direction wheel shows the color the brush writes. Mirroring, rotating and drawing with symmetry also transform normal vectors. Paint **None** in the specular channel to remove highlights locally. Erasing restores the default highlight.

All 2D normal maps in a project share one Y convention. Older files default to +Y. For a project authored in DirectX coordinates, enable **Source normals use −Y (DirectX)** and save. This sets the interpretation and generation direction while preserving the existing bytes. Generic images keep the source encoding. Godot and Unity export +Y, and Unreal exports −Y.

### Set lighting in the export dialog

Press `Ctrl+E` on desktop and choose an output under **Lighting & materials**. You can leave the lighting sidebar closed. The dialog starts with the project settings. Overrides last until the dialog closes and leave the project, saved profiles and sync settings unchanged.

Under **PBR maps**, the optional **Godot specular format** writes intensity into RGB and smoothness into alpha. **URP 2D lit prefab** supports normals, skins and emission together. Use the 2D Renderer and enable normals on Light 2D in Unity. The `_s` map is available for custom shaders. Engines calculate highlights and light falloff differently. Bake the lighting to keep the editor's appearance.

- **Base only** exports the artwork without material maps.
- **PBR maps** keeps the base colors and adds separate normal `_n`, specular `_s` and emission `_e` maps. Enable saved channels directly here. With no maps, the dialog generates normals from the silhouette. You can also pick a specular material and choose which source colors emit light. Gaps in existing animation tracks are preserved. Click a channel above the preview to inspect its map without changing the output.
- **Bake lighting** renders visible layers with the preview skin, lights, bloom and CRT. Keep the canvas lighting or choose a preset. Use **Edit maps** for temporary materials. Export a single PNG, sprite sheet, PNG sequence, GIF, APNG or WebP. Prefer APNG or WebP for animation with translucent glow and precise frame timing.

Map generation and lighting bakes support canvases up to 1024 × 1024. Baked images are flattened and have no separate material files. Use a different filename for a one-off export if a synced profile could overwrite it on the next save.

**For Godot**, choose **Godot SpriteFrames** and enable **Emission** under **PBR maps**. Leave **Godot resource folder** empty, keep the exported files together in your project and drag `{name}_pbr.tscn` into a scene. The animation and emission work on their own. Normal and specular maps respond to Light2D. Enable the updated [PixelPen Runtime](plugins/godot/addons/pixelpen_runtime/README.md) to load frame pivots, events, sockets and collision boxes automatically from the matching `.meta.json` in the same scene. Existing manual bindings take precedence.

**For Unity**, choose **Unity 2D** and enable **Emission** under **PBR maps**. Copy the entire export folder into `Assets`, including the `.meta` files, C# player, material and shader. After compilation, drag `{name}_pbr.prefab` into your scene for animation and emission. Install the updated [PixelPen 2D Importer](plugins/unity/com.pixelpen.importer/README.md) through Package Manager to connect the same prefab to frame pivots, events, sockets and collision boxes automatically at runtime. The package also generates slices and animation clips for Animator.

### Maps and engine animations

Editable Tiled, Godot and LDtk maps include raster effects in the layer images. If a visible tile layer or group has live effects, the exporter identifies the affected layer. Disable the effects or choose **Omit tile and group effects** (`--omit-map-effects`) to keep the map editable. The separate `--allow-map-approximation` flag covers group opacity, blending and clipping only.

Godot SpriteFrames and Unity 2D expand finite repeats into frame indices that reuse the same atlas slices. Each atlas supports 131,072 playback frames across animations with finite repeats. Split by tag if the combined count exceeds this limit. Unity exports also check that adjacent keyframes retain distinct timestamps. For either limit, reduce the repeat count or explicitly allow one cycle for affected clips (`--allow-single-cycle`).

---

<a id="plugins"></a>
## Official Engine Plugins

If you change playback speed or frame order in Godot's SpriteFrames resource, automatic sync keeps the affected preset's files intact and can still update independent presets. Review the output list in the export window to replace your edits. Older outputs without a record of the generated content also require review if the contents differ.

Unity preserves manually edited animation events on reimport. Check the timing of footsteps and attacks after changing a clip's duration. To restore the exported events, select the generated clip and choose **Assets → PixelPen → Use Manifest Events**.

The Godot and Unity plugins are MIT-licensed and can be used in proprietary commercial games. Keep the included copyright and permission notices when distributing either plugin or substantial portions of it.

| Engine | Location | Compatibility | Capabilities |
| --- | --- | --- | --- |
| **Godot** | [`plugins/godot/addons/pixelpen_runtime`](plugins/godot/addons/pixelpen_runtime/README.md) | Godot 4.3+ | `PixelPenMetadataPlayer` for per-frame pivots, collision shapes, sockets & frame events; `TileMapLayer` support, `PixelPenPaperDollRig`, PBR emission & LUT palette-swap shaders |
| **Unity** | [`plugins/unity/com.pixelpen.importer`](plugins/unity/com.pixelpen.importer/README.md) | Unity 2022.3 LTS / Unity 6 | `AssetPostprocessor` auto-setup (Point, uncompressed, PPU, multi-sprite slices, 9-slice, stable GUIDs), generated `.anim` clips & events, `PixelPenSpriteData`, paper-doll manifests & `PixelPen/Palette Swap` shader |

---

<a id="cli"></a>
## Headless CLI & Automation

Open **Agent → Client setup** to configure MCP for local Codex, Antigravity, or supported versions of DeepSeek Harness. Select Desktop or Web for DSH. After an upgrade, review and confirm any path changes. Reconnect, send the verification prompt to the assistant, and keep issuing drawing requests in your preferred client.

With no projects open, ask the assistant to draw a 64×64 chest with a six-frame opening animation. It can use `pixelpen_live_create` to start an unsaved tab in this window. Choose a path when you first save. With projects open, specify the target tab or explicitly ask for a new project. Connecting and checking status leave the workspace unchanged.

For a local revision, choose a layer and frames, select the area and choose **Edit → Limit Agent to selection and copy instructions**. In a multi-brush review, switch between **Composite** and **Selected brush**. **Draft layer** shows the entire layer, and **Brush changes** highlights the selected brush’s contribution. Choose which brushes to keep and apply the draft. One `Ctrl+Z` undoes the whole edit.

Right-click a project tab and choose “Assign tab to Agent”. Send drawing instructions as they are generated with `pixelpen_live_stream`, or pipe model text deltas directly into `pixelpen --cli live-stream`. Progress stays on that tab while you work in another project. Choose **Agent → Client setup → Copy read-only check**. Ask your assistant to report the project, frame, layer and revision. For a locked tab, copied instructions request a read-only review. Agents can inspect unsaved art, simulate edits on a copy and submit undoable edits with a revision check.

**Built-in art guidance**  A successful `pixelpen_live_status` call includes the entire [art overview](plugins/agent-skill/en/SKILL.md) in `artGuide.guide`. Use `{"lang":"en"}` for English. No local skill installation is required. For figure refinement, the assistant can call `pixelpen_art_guide` with `{"lang":"en","topics":["character","style","light"],"includeOverview":false}` to get the three references without repeating the overview. See the [Agent integration guide](docs/ai-agent-integration.md).

Choose **Export skill ZIP** in the hub to take the art guide, eight topic references and [installation instructions](plugins/agent-skill/INSTALL.md) offline. Extract the `pixelpen-studio` folder and install it in a client that supports skills.

Timeline and layer thumbnails update as the Agent draws. A pencil beside the frame number marks the latest stroke. Click the frame locator in the timeline toolbar to jump to it. Turn on **Follow Agent frame** in Live preview to watch another frame while keeping your editing frame in place.

Each live drawing step saves a layered draft locally before acknowledgement. Press `Ctrl+S` during drawing to save a separate copy. On finish, PixelPen writes changes to a saved project only if it has no other unsaved edits and the file on disk is unchanged. Otherwise it keeps a recovery copy.

Enable **Confirm Agent writes** under **Agent → Drawing**. Approve individual steps or choose **One scoped stream**. Check the tab, revision, layer, frames and selection once. At the end, compare the original, draft and changes before applying, keeping or discarding the draft. Switching tabs keeps the drawing in progress.

The table covers live streams with saved progress. With no canvas gesture in progress, `Esc` stops drawing on the current tab. While sampling a color, `Esc` cancels sampling and the Agent keeps drawing.

| Confirm Agent writes | CLI or MCP `cancel`, or `Esc` on the canvas | After 3 minutes idle |
|---|---|---|
| Off (default) | Discard this draft and keep the original | Apply changes to the tab and save a recovery copy. The file on disk stays unchanged. |
| On | Keep a separate draft and leave the tab unchanged | Keep a separate draft and leave the tab unchanged |

Right-click the drawing tab to choose **Stop and keep draft** or **Discard draft and keep original**. Open **Pending recovery** on Home or **Recover workspace** after a crash. Select the **Agent draft** and click **Recover selected** to open an unsaved copy. To keep drawing, choose **Continue from this draft**. Give the Agent the instructions for the new tab and approve a fresh stream. **Discard selected… → Confirm discard** permanently deletes all recovery versions in the checked groups. Saved files stay intact.

Agents can address base color, height, painted normals, roughness, metallic, ambient occlusion and emission layers in a 3D material project. Choose painted normals as the normal source to use them in the 3D preview and exports.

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
| **Drawing** | Pencil group (press again for Brush, then Stamp if loaded) / Eraser / Dither / Shade | `B` / `E` / `D` / `S` |
| | Fill / Pixel Gradient / Eyedropper | `G` / `Shift+G` / `I` |
| | Preview Fill or Magic Wand / Adjust tolerance / Cancel | Hold / Drag sideways / `Esc` |
| | Line / Bézier Curve | `L` / `Shift+L` |
| | Pixel Text | `Shift+T` |
| | Rectangle / Ellipse (hold `Shift` to constrain) | `U` / `O` |
| | Rectangle or ellipse marquee / Lasso / Magic Wand / Pan / Game Annotations | `M` / `Q` / `W` / `H` / `J` |
| | Temporary eraser / Adjust size or radius / Reset size | Hold `E` / `Alt+right drag` / Double-click the size or radius label |
| | Brush size / Capture a stamp or use the current selection / Swap colors | `[` `]` / `Ctrl+B` / `X` |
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

Choose the package for your platform on the [latest release page](https://github.com/Bytehaven-dev/PixelPen/releases/latest).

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

> **Versioning and releases** Tauri reads the version from the root `package.json` and Vite injects it into the UI. After editing the version, run `npm run version:sync` to update the Cargo manifest and both lockfiles, then verify them with `npm run version:check`. Pushing the matching `v<version>` tag triggers the [release workflow](.github/workflows/release.yml). It tests, builds and signs Windows x64 and macOS Apple Silicon releases in parallel. Once both platforms pass verification, the Windows runner generates `latest.json` and `SHA256SUMS.txt` and publishes the release.
>
> If publication is interrupted, choose **Re-run all jobs** in GitHub Actions so both platforms are verified in the same attempt. A rerun reuses the draft for the same commit and skips edits when its title and body match. If the draft lost its tag (`untagged-*`), the workflow restores it only for a single GitHub Actions draft with the expected commit, title, and body. Conflicts stop the run and leave the drafts intact for review.

### Tests & Cross-Runtime Verification

```powershell
# Frontend and tooling tests, using the same suite as CI
npm test

# Agent drawing and timeline previews only
npm run test:agent

# Rust unit tests and CLI / exporter E2E integration tests
cargo test --manifest-path src-tauri/Cargo.toml --locked
```

`npm test` and `npm run test:ci` collect `*.test.mjs` under `src/` and `scripts/`. Put self-contained regression cases next to the modules they cover. TypeScript and Rust share [four blend and slicing fixtures](tests/fixtures/). Rust generates minimal legacy projects to check that renaming them does not bypass format checks. It also checks any original archives available locally.

**Local regressions**　If you have the local scripts, run `npm run test:local` for the Node suites under the root `tests/` directory or `npm run test:all` for both repository and local Node suites. `npm run test:agent:local` includes additional approval, recovery and playback cases.

**Full automated regression**　With the local `tests/` scripts and a Rust toolchain installed, run `npm run test:regression`. This runs Rust and both Node suites with native slot ordering and pixel comparisons enabled. Each run generates fresh playback and material inputs. Builds share `src-tauri/target/` by default, or the directory specified by `CARGO_TARGET_DIR`. Run browser and engine checks separately.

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
├── NOTICE                  # Component and module license notices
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

Find the corresponding source for official builds on the [release pages](https://github.com/Bytehaven-dev/PixelPen/releases). See the [component and module license notices](NOTICE) and [PixelPen brand guidelines](BRANDING.md).
