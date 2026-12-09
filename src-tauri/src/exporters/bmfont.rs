use std::fs;
use std::path::{Path, PathBuf};

use image::{Rgba, RgbaImage};
use serde::{Deserialize, Serialize};

use crate::atlas::{trim_rect, FrameRenderer};
use crate::project_io::{
    copy_request_body, decode_project_packet, run_file, FileResult,
};
use crate::schema::Project;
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

/// Exports frames `0..N-1` of `project` mapped to `options.charset` into standard AngelCode
/// BMFont `<font_name>.fnt` + lossless `<font_name>.png` in `output_dir`.
pub fn export_bmfont(
    project: &Project,
    output_dir: &Path,
    options: &BmfontExportOptions,
) -> FileResult<BmfontExportResult> {
    let chars: Vec<char> = options.charset.chars().collect();
    if chars.is_empty() {
        return Err("字符集不能为空。".into());
    }
    let count = chars.len().min(project.manifest.frames.len());
    if count == 0 {
        return Err("工程没有可导出的字形帧。".into());
    }

    let w = project.manifest.width;
    let h = project.manifest.height;
    let pad = options.padding.min(8);
    let spacing = options.letter_spacing.clamp(-4, 32);
    let space_adv = options.space_advance.clamp(1, w.saturating_mul(2).max(1));
    let renderer = FrameRenderer::new(project, None, None);

    struct RawGlyph {
        code: u32,
        frame: RgbaImage,
        src_x: u32,
        src_y: u32,
        gw: u32,
        gh: u32,
        xoffset: i32,
        yoffset: i32,
        xadvance: i32,
    }

    let mut glyphs = Vec::with_capacity(count);
    for (idx, &ch) in chars.iter().take(count).enumerate() {
        let img = renderer.diffuse(idx)?;
        let code = ch as u32;
        if let Some(bounds) = trim_rect(&img) {
            if options.auto_advance {
                glyphs.push(RawGlyph {
                    code,
                    frame: img,
                    src_x: bounds.x,
                    src_y: bounds.y,
                    gw: bounds.w,
                    gh: bounds.h,
                    xoffset: 0,
                    yoffset: bounds.y as i32,
                    xadvance: (bounds.w as i32 + spacing).max(1),
                });
            } else {
                glyphs.push(RawGlyph {
                    code,
                    frame: img,
                    src_x: 0,
                    src_y: 0,
                    gw: w,
                    gh: h,
                    xoffset: 0,
                    yoffset: 0,
                    xadvance: (w as i32 + spacing).max(1),
                });
            }
        } else {
            let adv = if ch == ' ' {
                space_adv as i32
            } else if options.auto_advance {
                (space_adv as i32 + spacing).max(1)
            } else {
                (w as i32 + spacing).max(1)
            };
            glyphs.push(RawGlyph {
                code,
                frame: img,
                src_x: 0,
                src_y: 0,
                gw: 0,
                gh: 0,
                xoffset: 0,
                yoffset: 0,
                xadvance: adv,
            });
        }
    }

    let cols = (glyphs.len() as f64).sqrt().ceil().max(1.0) as u32;
    let rows = (glyphs.len() as u32).div_ceil(cols).max(1);
    let cell_w = w + pad * 2;
    let cell_h = h + pad * 2;
    let atlas_w = (cols * cell_w).max(1);
    let atlas_h = (rows * cell_h).max(1);
    let mut atlas = RgbaImage::from_pixel(atlas_w, atlas_h, Rgba([0, 0, 0, 0]));

    let safe_name: String = options
        .font_name
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | ' ') {
                c
            } else {
                '_'
            }
        })
        .collect();
    let base_name = if safe_name.trim().is_empty() {
        "PixelPenFont".to_string()
    } else {
        safe_name.trim().to_string()
    };
    let png_name = format!("{base_name}.png");
    let fnt_name = format!("{base_name}.fnt");

    let mut lines = Vec::with_capacity(glyphs.len() + 4);
    lines.push(format!(
        "info face=\"{base_name}\" size={h} bold=0 italic=0 charset=\"\" unicode=1 stretchH=100 smooth=0 aa=1 padding={pad},{pad},{pad},{pad} spacing={},0 outline=0",
        spacing.max(0)
    ));
    lines.push(format!(
        "common lineHeight={h} base={h} scaleW={atlas_w} scaleH={atlas_h} pages=1 packed=0 alphaChnl=0 redChnl=4 greenChnl=4 blueChnl=4"
    ));
    lines.push(format!("page id=0 file=\"{png_name}\""));
    lines.push(format!("chars count={}", glyphs.len()));

    for (i, g) in glyphs.iter().enumerate() {
        let col = (i as u32) % cols;
        let row = (i as u32) / cols;
        let dst_x = col * cell_w + pad;
        let dst_y = row * cell_h + pad;
        for y in 0..g.gh {
            for x in 0..g.gw {
                let px = *g.frame.get_pixel(g.src_x + x, g.src_y + y);
                atlas.put_pixel(dst_x + x, dst_y + y, px);
            }
        }
        lines.push(format!(
            "char id={} x={} y={} width={} height={} xoffset={} yoffset={} xadvance={} page=0 chnl=15",
            g.code, dst_x, dst_y, g.gw, g.gh, g.xoffset, g.yoffset, g.xadvance
        ));
    }

    fs::create_dir_all(output_dir)?;
    let png_path = output_dir.join(&png_name);
    let fnt_path = output_dir.join(&fnt_name);
    atlas.save(&png_path)?;
    fs::write(&fnt_path, lines.join("\n") + "\n")?;

    Ok(BmfontExportResult {
        fnt_path: fnt_path.to_string_lossy().into_owned(),
        png_path: png_path.to_string_lossy().into_owned(),
        glyph_count: glyphs.len(),
        atlas_width: atlas_w,
        atlas_height: atlas_h,
    })
}

/// Tauri command accepting a `PXP1` project packet whose `destination` carries JSON `{ outputDir, options }`.
#[tauri::command]
pub(crate) async fn export_bmfont_packet(request: Request<'_>) -> Result<BmfontExportResult, String> {
    let bytes = copy_request_body(request)?;
    run_file(move || {
        #[derive(Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Payload {
            output_dir: PathBuf,
            options: BmfontExportOptions,
        }
        let (decoded, meta_opt) = decode_project_packet(&bytes)?;
        let meta_raw = meta_opt.ok_or("缺少 BMFont 导出配置。")?;
        let payload: Payload = serde_json::from_str(&meta_raw)?;
        let project = decoded.into_owned();
        export_bmfont(&project, &payload.output_dir, &payload.options)
    })
    .await
}
