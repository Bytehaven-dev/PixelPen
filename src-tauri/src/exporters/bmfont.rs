use std::path::{Path, PathBuf};

use image::RgbaImage;
use serde::{Deserialize, Serialize};

use crate::atlas::{trim_rect, FrameRenderer, MAX_ATLAS_SIDE};
use crate::project_io::{
    copy_request_body, decode_project_packet, run_file, CommandError, FileResult, Kind,
};
use crate::schema::Project;
use crate::sync::{plan_pair, publish_pair, PlannedOutput};
use tauri::ipc::Request;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BmfontExportOptions {
    pub font_name: String,
    pub charset: String,
    #[serde(default = "default_true")]
    pub auto_advance: bool,
    #[serde(default = "default_one_i32")]
    pub letter_spacing: i32,
    #[serde(default = "default_space")]
    pub space_advance: u32,
    #[serde(default = "default_one_u32")]
    pub padding: u32,
    #[serde(default)]
    pub overwrite: bool,
}

fn default_true() -> bool {
    true
}

fn default_one_i32() -> i32 {
    1
}

fn default_one_u32() -> u32 {
    1
}

fn default_space() -> u32 {
    4
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BmfontExportResult {
    pub fnt_path: String,
    pub png_path: String,
    pub glyph_count: usize,
    pub atlas_width: u32,
    pub atlas_height: u32,
}

pub(crate) fn font_names(font_name: &str) -> (String, String, String) {
    let safe_name: String = font_name
        .trim()
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || matches!(c, '-' | '_' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let base_name = crate::sync::safe_component(&safe_name, "PixelPenFont");
    let png_name = format!("{base_name}.png");
    let fnt_name = format!("{base_name}.fnt");

    (base_name, png_name, fnt_name)
}

#[tauri::command]
pub(crate) async fn preview_bmfont_output(output_dir: PathBuf, font_name: String) -> Result<Vec<PlannedOutput>, CommandError> {
    run_file(move || {
        let (_, png, fnt) = font_names(&font_name);
        Ok(plan_pair(&output_dir, [&png, &fnt], true)?)
    }).await
}

/// Exports frames `0..N-1` of `project` mapped to `options.charset` into standard AngelCode
/// BMFont `<font_name>.fnt` + lossless `<font_name>.png` in `output_dir`.
pub fn export_bmfont(
    project: &Project,
    output_dir: &Path,
    options: &BmfontExportOptions,
) -> FileResult<BmfontExportResult> {
    let (_, png, fnt) = font_names(&options.font_name);
    let approved = plan_pair(output_dir, [&png, &fnt], options.overwrite)?;
    export_reviewed(project, output_dir, options, approved)
}

fn export_reviewed<P: AsRef<[u8]>>(
    project: &Project<P>,
    output_dir: &Path,
    options: &BmfontExportOptions,
    approved: Vec<PlannedOutput>,
) -> FileResult<BmfontExportResult> {
    if let Some(view) = project.manifest.sprite_view() {
        return render_font(&project.with_manifest(view), output_dir, options, approved);
    }
    render_font(project, output_dir, options, approved)
}

fn render_font<P: AsRef<[u8]>, T: AsRef<[u32]>>(
    project: &Project<P, T>,
    output_dir: &Path,
    options: &BmfontExportOptions,
    approved: Vec<PlannedOutput>,
) -> FileResult<BmfontExportResult> {
    let (base_name, png_name, fnt_name) = font_names(&options.font_name);
    if options.charset.is_empty() {
        return Err(Kind::InvalidInput.error("字符集不能为空。"));
    }
    let chars: Vec<char> = options.charset.chars().take(project.manifest.frames.len()).collect();
    let count = chars.len();
    if count == 0 {
        return Err(Kind::InvalidInput.error("工程没有可导出的字形帧。"));
    }
    let mut mapped = std::collections::HashMap::new();
    for (index, &ch) in chars.iter().enumerate() {
        if let Some(first) = mapped.insert(ch, index) {
            return Err(Kind::InvalidInput.error(format!(
                "字符重复 / Duplicate glyph U+{:04X} · 帧 / Frames {} & {}",
                ch as u32, first + 1, index + 1
            )));
        }
    }

    let w = project.manifest.width;
    let h = project.manifest.height;
    let pad = options.padding.min(8);
    let spacing = options.letter_spacing.clamp(-4, 32);
    let space_adv = options.space_advance.clamp(1, w.saturating_mul(2).max(1));
    // Match the dialog's one-page limit before composing even the first glyph.
    // Only the atlas and one composited frame are live at a time.
    let cols = (count as f64).sqrt().ceil() as u32;
    let rows = (count as u32).div_ceil(cols);
    let atlas_w = u64::from(cols) * (u64::from(w) + u64::from(pad) * 2);
    let atlas_h = u64::from(rows) * (u64::from(h) + u64::from(pad) * 2);
    const MAX_WORKING_BYTES: u64 = 128 * 1024 * 1024;
    if atlas_w > u64::from(MAX_ATLAS_SIDE) || atlas_h > u64::from(MAX_ATLAS_SIDE)
        || (atlas_w * atlas_h + u64::from(w) * u64::from(h)) * 4 > MAX_WORKING_BYTES
    {
        return Err(Kind::Limit.error(format!(
            "位图字体图集 {atlas_w}×{atlas_h} 超出上限 {MAX_ATLAS_SIDE}×{MAX_ATLAS_SIDE}，请减少字符数、边距或画布尺寸。 / BMFont atlas exceeds {MAX_ATLAS_SIDE}×{MAX_ATLAS_SIDE}. Use fewer glyphs, less padding or a smaller canvas."
        )));
    }
    let (atlas_w, atlas_h) = (atlas_w as u32, atlas_h as u32);
    let (cell_w, cell_h) = (w + pad * 2, h + pad * 2);
    let mut atlas = RgbaImage::new(atlas_w, atlas_h);
    let renderer = FrameRenderer::new(project, None, None);
    let mut lines = Vec::with_capacity(count + 4);
    lines.push(format!(
        "info face=\"{base_name}\" size={h} bold=0 italic=0 charset=\"\" unicode=1 stretchH=100 smooth=0 aa=1 padding={pad},{pad},{pad},{pad} spacing={},0 outline=0",
        spacing.max(0)
    ));
    lines.push(format!(
        "common lineHeight={h} base={h} scaleW={atlas_w} scaleH={atlas_h} pages=1 packed=0 alphaChnl=0 redChnl=4 greenChnl=4 blueChnl=4"
    ));
    lines.push(format!("page id=0 file=\"{png_name}\""));
    lines.push(format!("chars count={count}"));

    for (i, &ch) in chars.iter().enumerate() {
        let img = renderer.diffuse(i)?;
        let (src_x, src_y, gw, gh, advance) = match trim_rect(&img) {
            Some(rect) if options.auto_advance => (
                rect.x, rect.y, rect.w, rect.h, (rect.w as i32 + spacing).max(1),
            ),
            Some(_) => (0, 0, w, h, (w as i32 + spacing).max(1)),
            None => {
                let adv = if ch == ' ' {
                    space_adv as i32
                } else {
                    let width = if options.auto_advance { space_adv } else { w };
                    (width as i32 + spacing).max(1)
                };
                (0, 0, 0, 0, adv)
            }
        };
        let dst_x = i as u32 % cols * cell_w + pad;
        let dst_y = i as u32 / cols * cell_h + pad;
        for y in 0..gh {
            let src = (((src_y + y) * w + src_x) * 4) as usize;
            let dst = (((dst_y + y) * atlas_w + dst_x) * 4) as usize;
            let bytes = gw as usize * 4;
            atlas.as_mut()[dst..dst + bytes].copy_from_slice(&img.as_raw()[src..src + bytes]);
        }
        lines.push(format!(
            "char id={} x={dst_x} y={dst_y} width={gw} height={gh} xoffset=0 yoffset={src_y} xadvance={advance} page=0 chnl=15",
            ch as u32
        ));
    }

    let png_path = output_dir.join(&png_name);
    let fnt_path = output_dir.join(&fnt_name);
    let descriptor = lines.join("\n") + "\n";
    publish_pair(output_dir, (&png_name, &atlas), (&fnt_name, descriptor.as_bytes()), approved)?;

    Ok(BmfontExportResult {
        fnt_path: fnt_path.to_string_lossy().into_owned(),
        png_path: png_path.to_string_lossy().into_owned(),
        glyph_count: count,
        atlas_width: atlas_w,
        atlas_height: atlas_h,
    })
}

/// Tauri command accepting a `PXP1` project packet whose `destination` carries JSON `{ outputDir, options, approved }`.
#[tauri::command]
pub(crate) async fn export_bmfont_packet(request: Request<'_>) -> Result<BmfontExportResult, CommandError> {
    let bytes = copy_request_body(request)?;
    run_file(move || {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Payload {
            output_dir: PathBuf,
            options: BmfontExportOptions,
            approved: Vec<PlannedOutput>,
        }
        let (decoded, meta_opt) = decode_project_packet(&bytes)?;
        let meta_raw = meta_opt.ok_or_else(|| Kind::InvalidInput.error("缺少 BMFont 导出配置。"))?;
        let payload: Payload = serde_json::from_str(&meta_raw)?;
        export_reviewed(&decoded, &payload.output_dir, &payload.options, payload.approved)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::exporters::test_support::project;
    use std::fs;

    fn options() -> BmfontExportOptions {
        serde_json::from_value(serde_json::json!({"fontName":"Demo!","charset":"A"})).unwrap()
    }

    #[test]
    fn bmfont_checks_duplicate_code_points_only_within_mapped_frames() {
        let temp = tempfile::tempdir().unwrap();
        let doc = project();
        let mut opts = options();
        opts.charset = "𠮷A𠮷".into();
        let error = export_bmfont(&doc, temp.path(), &opts).unwrap_err().to_string();
        assert!(error.contains("U+20BB7") && error.contains("1 & 3"));
        assert_eq!(fs::read_dir(temp.path()).unwrap().count(), 0);
        opts.charset = "A𠮷BCDEA".into();
        let out = export_bmfont(&doc, temp.path(), &opts).unwrap();
        assert_eq!(out.glyph_count, 6);
        assert_eq!(fs::read_to_string(out.fnt_path).unwrap().matches("char id=65 ").count(), 1);
    }

    #[test]
    fn file_protection_bmfont_approval_must_match_both_final_names_and_versions() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("font");
        let doc = project();
        let mut options = options();
        let plan = plan_pair(&folder, ["Demo_.png", "Demo_.fnt"], true).unwrap();
        assert!(!folder.exists());
        export_reviewed(&doc, &folder, &options, plan).unwrap();
        let png = folder.join("Demo_.png");
        let fnt = folder.join("Demo_.fnt");
        let previous = fs::read(&png).unwrap();
        options.charset = "ABCDEF".into();
        assert!(export_bmfont(&doc, &folder, &options).is_err());
        let plan = plan_pair(&folder, ["Demo_.png", "Demo_.fnt"], true).unwrap();
        fs::write(&fnt, b"external change").unwrap();
        assert!(export_reviewed(&doc, &folder, &options, plan).is_err());
        assert_eq!(fs::read(&png).unwrap(), previous);
        assert_eq!(fs::read(&fnt).unwrap(), b"external change");
        options.overwrite = true;
        export_bmfont(&doc, &folder, &options).unwrap();
        assert_eq!(image::image_dimensions(&png).unwrap(), (150,100));
        assert!(fs::read_to_string(&fnt).unwrap().contains("scaleW=150 scaleH=100"));
        assert_eq!(fs::read_dir(&folder).unwrap().count(), 2);
    }

    #[test]
    fn file_protection_cli_and_mcp_bmfont_require_deliberate_overwrite() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path();
        let path = folder.join("input.pxp");
        crate::project_io::write_project(&path, &project()).unwrap();
        let cli = |overwrite: bool| {
            let mut args = vec!["--cli".into(), "export-bmfont".into(), path.as_os_str().to_owned(),
                "--out".into(), folder.as_os_str().to_owned(), "--name".into(), "font".into(),
                "--charset".into(), "A".into()];
            if overwrite { args.push("--overwrite".into()); }
            crate::cli::run(args, &mut Vec::new(), &mut Vec::new())
        };
        let mcp = |overwrite: bool| {
            let request = serde_json::json!({
                "jsonrpc":"2.0", "id":1, "method":"tools/call",
                "params":{"name":"pixelpen_export_bmfont","arguments":{
                    "path":path, "outputDir":folder, "fontName":"font", "charset":"ABCDEF", "overwrite":overwrite
                }}
            });
            crate::mcp::handle_jsonrpc_message(&request).unwrap()["result"]["isError"].as_bool().unwrap()
        };
        let image = folder.join("font.png");
        assert_eq!(cli(false), 0);
        assert_eq!(cli(false), 1);
        assert!(mcp(false));
        assert_eq!(image::image_dimensions(&image).unwrap(), (50,50));
        assert!(!mcp(true));
        assert_eq!(image::image_dimensions(&image).unwrap(), (150,100));
        assert_eq!(cli(true), 0);
        assert_eq!(image::image_dimensions(&image).unwrap(), (50,50));
    }

    #[cfg(windows)]
    #[test]
    fn file_protection_bmfont_readonly_and_locked_descriptor_preserve_old_pair() {
        use std::os::windows::fs::OpenOptionsExt;
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path();
        let doc = project();
        let mut options = options();
        export_bmfont(&doc, folder, &options).unwrap();
        let png = folder.join("Demo_.png");
        let fnt = folder.join("Demo_.fnt");
        let read = || (fs::read(&png).unwrap(), fs::read(&fnt).unwrap());
        let original = read();
        options.charset = "ABCDEF".into();
        options.overwrite = true;
        let permissions = fs::metadata(&fnt).unwrap().permissions();
        let mut locked = permissions.clone();
        locked.set_readonly(true);
        fs::set_permissions(&fnt, locked).unwrap();
        let result = export_bmfont(&doc, folder, &options);
        fs::set_permissions(&fnt, permissions).unwrap();
        assert!(result.is_err());
        assert_eq!(original, read());
        let _guard = fs::File::options().read(true).share_mode(1).open(&fnt).unwrap();
        let err = export_bmfont(&doc, folder, &options).unwrap_err();
        assert!(err.to_string().contains("Could not publish"), "{err}");
        assert_eq!(original, read());
        assert_eq!(fs::read_dir(folder).unwrap().count(), 2);
    }
}
