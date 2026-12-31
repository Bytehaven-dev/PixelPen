// Each exemption is [source path, function, rule, exact site ids, rationale].
// npm run errors:stats -- --list shows the current line, id, code and rationale.
// IDs fingerprint the try/catch, promise call, throw or Rust expression. Remove
// obsolete ids when repairing a site. Never regenerate this file from totals.

export const fallbacks = [
  ["src/core/diagnostics.ts", "field", "emptyCatch", ["5e7cac800dbef955"],
    "An arbitrary rejection may throw on property access. Skip that field to avoid recursive diagnostics."],
  ["src/core/diagnostics.ts", "recordDiagnostic", "emptyCatch", ["e7b455cd5191a5bf"],
    "The redacted entry is already in the ring buffer when a detached webview console fails."],
  ["src/core/session.ts", "readSession", "emptyCatch", ["ef6a82eaad4611f7"],
    "Discard malformed tab and viewport preferences. Recovery archives remain independently discoverable."],
  ["src/core/sheetSlicer.ts", "sheetAnimation", "emptyCatch", ["3880975b0c793394"],
    "Optional frame detection via ImageDecoder or PNG/WebP headers must not block an already decoded sheet. Keep the GIF signature fallback."],
];

// Only these fmt::Write calls target an in-memory String. File writers and
// arbitrary unwraps in the same function get no exemption.
export const writers = [
  ["src-tauri/src/exporters/godot.rs", "sprite_frames", "unwrap",
    ["26f0867cfc6ce63e", "0cce26099def4873", "34ab60db5d7ec79a", "5a3a4e66dd7e9d8f",
     "e81f3104736dc29a", "cc2a802ae19761b6", "fb18e827efbd7d03"],
    "text is the in-memory SpriteFrames resource."],
  ["src-tauri/src/exporters/godot.rs", "scene_text", "unwrap",
    ["ef8bd6dbdd164628", "bc05269696f54fd3", "1c6b97e0569253e4", "c29e0b5e64b34af3",
     "15735e0079d76ddd", "e71dbff0f62c0864", "9d0913598bdc1dd2", "8eba41664e74a12c"],
    "text buffers the scene, scripts and shaders."],
  ["src-tauri/src/exporters/godot.rs", "tileset", "unwrap",
    ["172fb1db026cf87c", "0ef56a69de7f70e3", "587a084c3b6109b3", "029df3a4952c8f64",
     "e5f11988a4be88c1", "24661d6d428aa0db", "b43f1af1a3a264b6", "44409bf2ac1634f3"],
    "text buffers the TileSet definition."],
  ["src-tauri/src/exporters/godot.rs", "texture", "unwrap",
    ["25814ea8f128211b", "d56b765fdc884675", "ef08a62935f3c458"],
    "text is an &mut String borrowed from the resource builder."],
  ["src-tauri/src/exporters/tiled.rs", "serialize", "unwrap",
    ["fe123db2acde06fc", "578ac3125dda4fb7", "dfd0e79fb242339d"],
    "xml buffers the imported texture paths and image dimensions."],
  ["src-tauri/src/exporters/tiled.rs", "write_wang", "unwrap",
    ["ca7cada33074326d", "a78a4ece6463b798", "166ab9642e3b0001"],
    "xml is an &mut String for the terrain section."],
  ["src-tauri/src/exporters/tilemap.rs", "tiled_map", "unwrap",
    ["f502ef743cc981e9", "4b049e3c0d9d6cec", "ca9b034f521049f4", "5a8f9bc29c35a5cf",
     "3dd119fe95fd08fa"],
    "output buffers layer XML, tile encoding errors propagate with ?."],
  ["src-tauri/src/exporters/tilemap.rs", "godot_scene", "unwrap",
    ["8a83321972d93ccd", "3bd5424106bff716", "53653764bde9e1c0", "5bc35e42737e3c18",
     "a4621e0062101724", "61501ef8fee0a85a", "002438b263301d82", "58eaf349a91a4ac4"],
    "scene buffers the Godot node tree."],
  ["src-tauri/src/exporters/tilemap.rs", "tiled_tileset", "unwrap",
    ["b5fe83349891ffdd", "717bbde834f19976", "019edf30cc4bb2af"],
    "output buffers tile metadata and polygons."],
  ["src-tauri/src/exporters/tilemap.rs", "godot_tileset", "unwrap",
    ["982827d1330c2133", "1c762a42c52c1e62", "5a99d46775eef2b7", "198d1eca6c773c0d",
     "439e60be2599199f", "0ffdd40884a66fb2", "2311e8a593bfbab3"],
    "output buffers terrain, properties and physics data."],
  ["src-tauri/src/exporters/unity/prefab.rs", "material_text", "unwrap",
    ["5e1997384102718d"],
    "normal_slot is a local String for the material template."],
  ["src-tauri/src/exporters/unity/prefab.rs", "build", "unwrap",
    ["37d93c7c63636ed6", "ccd3ac48a6642c56", "ecad43cf32b27bd6", "da95f16956522bce",
     "8dc98e551f6ae3f8", "17ee9c4df5f440bf"],
    "prefab_header returns a String for the clip and frame data."],
];

// Pre-existing Rust assertions are tracked separately from safe fallbacks.
// Retire these as each caller moves to a typed result.
export const legacy = [
  ["src-tauri/src/blend.rs", "blend_channel", "unreachable", ["243e1f0eee445015"],
    "Non-separable modes take the SetLum path before blending individual channels."],
  ["src-tauri/src/cli.rs", "execute_workflow", "unreachable", ["fff391119ea24593"],
    "The outer command dispatcher handles export, schema and help."],
  ["src-tauri/src/cli.rs", "parse_workflow", "unreachable", ["b16583d1cf3708a9"],
    "The verb is checked against the workflow commands before this match."],
  ["src-tauri/src/exporters/tilemap.rs", "godot_tileset", "expect", ["921a8e03f9067875"],
    "Tile properties already have JSON-compatible values and string keys."],
];
