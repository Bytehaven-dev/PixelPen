fn main() {
    println!("cargo:rerun-if-changed=icons/icon.ico");
    // The shared pixel fixtures live in the locally ignored root tests/ directory.
    let fixtures = std::path::Path::new("../tests/fixtures");
    println!("cargo:rerun-if-changed={}", fixtures.display());
    for (flag, files) in [
        ("local_blend", &["blend-fixtures.json"][..]),
        ("local_blend_v4", &["blend-v4-fixtures.json"][..]),
        ("local_blend_grid", &["blend-grid.json"][..]),
        ("local_smart_slice", &["smart-slice.json"][..]),
        ("local_legacy", &["fox-v1.pxloom", "fox-3.0-v2.pxloom"][..]),
    ] {
        println!("cargo:rustc-check-cfg=cfg({flag})");
        if files.iter().all(|name| fixtures.join(name).is_file()) {
            println!("cargo:rustc-cfg={flag}");
        }
    }
    tauri_build::build();
}
