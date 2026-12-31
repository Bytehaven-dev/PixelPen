//! Tile slot convention shared with the tile editor.
//! Blob16 uses N/E/S/W = 1/2/4/8. Blob47 uses clockwise N/NE/E/SE/S/SW/W/NW
//! = 1/2/4/8/16/32/64/128. A diagonal requires both adjacent cardinals.
//! Legal masks in ascending numeric order occupy slots in row-major order.
//! Blob16 is 4 × 4. Blob47 is 8 × 6 (12 × 4 is also accepted); slot 47 is spare.

use crate::project_io::{FileResult, Kind};
use std::fmt::Write;

use crate::atlas::{Size, TileSheet};
use crate::schema::AutoTileMode;

/// Peering properties and Wang IDs use the same clockwise positions.
pub const PEERS: [&str; 8] = [
    "top_side",
    "top_right_corner",
    "right_side",
    "bottom_right_corner",
    "bottom_side",
    "bottom_left_corner",
    "left_side",
    "top_left_corner",
];

pub struct TileTopology {
    pub mode: AutoTileMode,
    pub count: u32,
    /// Always expanded to the 8 clockwise peering positions.
    pub masks: Vec<u8>,
}

impl TileTopology {
    pub fn new(mode: AutoTileMode, columns: u32, rows: u32) -> FileResult<Self> {
        let masks = match mode {
            AutoTileMode::None => Vec::new(),
            AutoTileMode::Blob16 if (columns, rows) == (4, 4) => (0u8..16)
                .map(|mask| {
                    (0..4).fold(0, |expanded, index| {
                        expanded | ((mask >> index) & 1) << (index * 2)
                    })
                })
                .collect(),
            AutoTileMode::Blob47 if matches!((columns, rows), (8, 6) | (12, 4)) => {
                (0..=u8::MAX).filter(|&mask| legal_blob47(mask)).collect()
            }
            AutoTileMode::Blob16 => return Err(Kind::InvalidInput.error("Blob16 requires a 4 × 4 tile canvas.")),
            AutoTileMode::Blob47 => {
                return Err(Kind::InvalidInput.error("Blob47 requires an 8 × 6 or 12 × 4 tile canvas."))
            }
        };
        let count = if masks.is_empty() {
            columns * rows
        } else {
            masks.len() as u32
        };
        Ok(Self { mode, count, masks })
    }
}

fn legal_blob47(mask: u8) -> bool {
    [1u32, 3, 5, 7].into_iter().all(|diagonal| {
        if mask & (1 << diagonal) == 0 {
            return true;
        }
        let cardinals = (1 << (diagonal - 1)) | (1 << ((diagonal + 1) % 8));
        mask & cardinals == cardinals
    })
}

pub(super) fn validate_tile_grid_dims(
    cell: Size,
    sheet: Size,
    count: u32,
    columns: u32,
    margin: u32,
    spacing: u32,
) -> FileResult<()> {
    let expected_columns = (sheet.w - 2 * margin + spacing) / (cell.w + spacing);
    let expected_rows = (sheet.h - 2 * margin + spacing) / (cell.h + spacing);
    let rows = count.div_ceil(columns);
    if expected_columns != columns || expected_rows != rows {
        return Err(Kind::InvalidInput.error("Tiled 图集尺寸约束产生了额外格子，请使用自由尺寸或匹配的网格。 / This Tiled sheet's size constraint adds extra cells. Use free size or a compatible tile grid."));
    }
    Ok(())
}

pub(super) fn validate_tile_grid(tiles: &TileSheet) -> FileResult<()> {
    validate_tile_grid_dims(
        tiles.cell,
        Size {
            w: tiles.sheet.width(),
            h: tiles.sheet.height(),
        },
        tiles.count,
        tiles.columns,
        tiles.margin,
        tiles.spacing,
    )
}

pub fn serialize(
    base: &str,
    tiles: &TileSheet,
    topology: &TileTopology,
    has_lut: bool,
) -> FileResult<Vec<u8>> {
    validate_tile_grid(tiles)?;
    let Size { w, h } = tiles.cell;
    let image_width = tiles.sheet.width();
    let image_height = tiles.sheet.height();
    let base = xml_attribute(base);
    let mut xml = format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
        <tileset version=\"1.8\" name=\"{base}\" tilewidth=\"{w}\" tileheight=\"{h}\" \
        spacing=\"{}\" margin=\"{}\" tilecount=\"{}\" columns=\"{}\">\n\
        ",
        tiles.spacing, tiles.margin, tiles.count, tiles.columns,
    );
    if tiles
        .named_materials()
        .iter()
        .any(|(_, image)| image.is_some())
        || has_lut
    {
        xml.push_str("  <properties>\n");
        for ((suffix, map), property) in tiles.named_materials().into_iter().zip([
            "normalImage",
            "emissionImage",
            "specularImage",
        ]) {
            if map.is_some() {
                writeln!(xml, "    <property name=\"{property}\" type=\"file\" value=\"{base}_{suffix}.png\"/>").unwrap();
            }
        }
        if has_lut {
            writeln!(
                xml,
                "    <property name=\"lutImage\" type=\"file\" value=\"{base}_lut.png\"/>"
            )
            .unwrap();
        }
        xml.push_str("  </properties>\n");
    }
    writeln!(
        xml,
        "  <image source=\"{base}.png\" width=\"{image_width}\" height=\"{image_height}\"/>"
    )
    .unwrap();
    write_wang(&mut xml, topology.mode, topology.masks.iter().copied().enumerate());
    xml.push_str("</tileset>\n");
    Ok(xml.into_bytes())
}

pub(super) fn write_wang(xml: &mut String, mode: AutoTileMode, masks: impl Iterator<Item = (usize, u8)>) {
    let masks: Vec<_> = masks.collect();
    if let Some(&(first, _)) = masks.first() {
        let kind = if mode == AutoTileMode::Blob16 {
            "edge"
        } else {
            "mixed"
        };
        writeln!(
            xml,
            "  <wangsets>\n    <wangset name=\"Terrain\" type=\"{kind}\" tile=\"-1\">"
        )
        .unwrap();
        // A fully connected tile is a recognizable terrain preview swatch.
        writeln!(
            xml,
            "      <wangcolor name=\"Terrain\" color=\"#60945e\" tile=\"{}\" probability=\"1\"/>",
            masks.iter().find(|&&(_, mask)| mask == if mode == AutoTileMode::Blob16 { 0x55 } else { 0xff })
                .map_or(first, |&(slot, _)| slot)
        )
        .unwrap();
        for (slot, mask) in masks {
            let wan = (0..8)
                .map(|index| if mask & (1 << index) == 0 { "0" } else { "1" })
                .collect::<Vec<_>>()
                .join(",");
            writeln!(xml, "      <wangtile tileid=\"{slot}\" wangid=\"{wan}\"/>").unwrap();
        }
        xml.push_str("    </wangset>\n  </wangsets>\n");
    }
}

pub(super) fn xml_attribute(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&apos;"),
            c if c.is_control() && !matches!(c, '\t' | '\n' | '\r') => escaped.push('\u{fffd}'),
            '\t' => escaped.push_str("&#9;"),
            '\n' => escaped.push_str("&#10;"),
            '\r' => escaped.push_str("&#13;"),
            _ => escaped.push(c),
        }
    }
    escaped
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::atlas::pack_tiles;
    use crate::schema::{LayerSplit, PackingLayout, PackingOptions};
    use image::RgbaImage;

    #[test]
    fn maps_all_47_legal_wang_masks_without_gaps_or_duplicates() {
        let topology = TileTopology::new(AutoTileMode::Blob47, 8, 6).unwrap();
        assert_eq!(topology.count, 47);
        assert_eq!(topology.masks[0], 0);
        assert_eq!(topology.masks[1], 1);
        assert_eq!(topology.masks[2], 4);
        assert_eq!(topology.masks[46], 255);
        assert!(topology.masks.windows(2).all(|pair| pair[0] < pair[1]));
        let sides = TileTopology::new(AutoTileMode::Blob16, 4, 4).unwrap();
        assert_eq!(sides.masks[15], 0b01010101);
    }

    #[test]
    fn tsx_contains_image_geometry_and_standard_wang_sets() {
        let topology = TileTopology::new(AutoTileMode::Blob16, 4, 4).unwrap();
        let options = PackingOptions {
            layout: PackingLayout::Grid,
            pot: false,
            square: None,
            columns: None,
            trim: true,
            padding: 1,
            extrude: 1,
            dedup: true,
            layer_split: LayerSplit::Merged,
            scale: 1,
        };
        let tile = Size { w: 8, h: 8 };
        let input = RgbaImage::new(32, 32);
        let tiles = pack_tiles(&input, None, tile, topology.count, &options).unwrap();
        let tsx =
            String::from_utf8(serialize("草 & 石", &tiles, &topology, false).unwrap()).unwrap();
        assert!(tsx.contains("source=\"草 &amp; 石.png\""));
        assert!(tsx.contains("tilewidth=\"8\" tileheight=\"8\" spacing=\"3\" margin=\"1\" tilecount=\"16\" columns=\"4\""));
        assert!(tsx.contains("tileid=\"15\" wangid=\"1,0,1,0,1,0,1,0\""));
        assert_eq!(tsx.matches("<wangtile ").count(), 16);

        #[cfg(windows)]
        {
            use base64::{engine::general_purpose::STANDARD, Engine};
            let parsed = std::process::Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-Command", concat!(
                    "$ErrorActionPreference = 'Stop'; ",
                    "$raw = [Convert]::FromBase64String($env:PIXELPEN_TEST_TSX); ",
                    "$doc = [xml]([Text.Encoding]::UTF8.GetString($raw)); ",
                    "if ($doc.SelectNodes('/tileset/wangsets/wangset/wangtile').Count -ne 16) { exit 1 }; ",
                    "if ($doc.SelectSingleNode('/tileset/image').GetAttribute('source').Length -ne 9) { exit 2 }"
                )])
                .env("PIXELPEN_TEST_TSX", STANDARD.encode(tsx))
                .output().unwrap();
            assert!(
                parsed.status.success(),
                "status {:?}: {}",
                parsed.status.code(),
                String::from_utf8_lossy(&parsed.stderr)
            );
        }
    }
}
