import { getLocale } from "./i18n";

// Legacy drawing validators still expose RangeError.message to standalone callers.
// Match their exact text for translation only. The optional aliases let technical
// messages share actionable copy. No code, severity or recovery decision depends on text.
const messages = {
  "brush.size": ["笔刷大小须为 1 到 32 之间的整数。", "Brush size must be an integer between 1 and 32."],
  "brush.maxSize": ["笔刷最大尺寸须为 1 到 32 之间的整数。", "The maximum brush size must be an integer between 1 and 32."],
  "brush.maxDither": ["最大抖动密度须在 0 到 1 之间。", "The maximum dither density must be between 0 and 1."],
  "brush.pressure": ["请检查笔压输入。", "Check the pen pressure input.", "Pressure must be finite."],
  "brush.tint": ["请先为着色笔刷选择前景色。", "A tinted brush needs a foreground color."],
  "brush.spacing": ["笔刷间距不能小于 1 像素。", "Brush spacing must be at least one pixel."],
  "brush.spacingPixels": ["笔刷间距须在 1 到 64 像素之间。", "Brush spacing requires 1–64 pixels."],
  "brush.spacingPercent": ["笔刷间距百分比须大于 0。", "Brush spacing percent must be positive."],
  "brush.sprayRadius": ["喷枪和扰动画笔的半径须为 2 到 32 之间的整数。", "Spray and Jumble radius must be an integer from 2 to 32."],
  "brush.sprayDensity": ["喷枪密度须在 0.05 到 1 之间。", "Spray density must be between 0.05 and 1."],
  "brush.jumbleDensity": ["扰动密度须在 0 到 1 之间。", "Jumble density must be between 0 and 1."],
  "draw.pixelPoint": ["请使用整数像素坐标。", "A pixel point requires integer coordinates.", "位移必须是有限像素坐标。"],
  "draw.bezierPoints": ["贝塞尔曲线需要 3 或 4 个控制点。", "A Bézier curve needs 3 or 4 points."],
  "draw.bezierBounds": ["贝塞尔曲线控制点超出支持的坐标范围。", "Bézier controls exceed the supported pixel coordinates."],
  "draw.gradientBounds": ["渐变控制点超出支持的坐标范围。", "Gradient handles exceed the supported pixel coordinates."],
  "draw.gradient": ["请选择色阶，并将渐变中点设在 0.01 到 0.99 之间。", "A gradient requires a color ramp and a midpoint between 0.01 and 0.99."],
  "draw.colorTolerance": ["颜色容差须在 0 到 255 之间。", "Color tolerance must be between 0 and 255."],
  "draw.mergedSample": ["无法获取合成图像，请检查可见图层后重试。", "Cannot sample the merged image. Check the visible layers and try again.",
    "Merged sampling requires a composited RGBA buffer."],
  "draw.gap": ["间隙须在 0 到 3 像素之间。", "Gap must be 0–3 pixels."],
  "draw.offset": ["偏移量须在 −4 到 4 像素之间。", "Offset must be −4 to 4 pixels."],
  "draw.ditherPattern": ["自定义抖动图案须为非空矩形。", "A custom dither pattern requires a nonempty rectangular matrix."],
  "draw.ditherCoverage": ["抖动覆盖率须在 0 到 1 之间。", "Dither coverage must be between 0 and 1."],
  "draw.grid": ["等距网格需要正偶数的单格宽度和有效的原点坐标。", "The isometric grid requires an even positive tile width and a finite origin."],
  "draw.gridBounds": ["请检查网格位置，宽高不能为负数。", "Grid bounds must be finite and nonnegative in size."],
  "draw.gridRange": ["网格超出了支持的坐标范围。", "Grid bounds exceed the supported coordinate range."],
  "draw.pixelText": ["请使用内置字体、1 到 4 倍缩放和整数间距。", "Pixel text requires a built-in font, a scale of 1–4 and integer spacing."],
  "draw.seed": ["随机种子必须为整数。", "The random seed must be an integer."],
  "draw.ramp": ["色阶颜色须使用 RGB 或 RGBA 十六进制色值。", "Ramp colors require RGB or RGBA hex values."],
  "draw.shading": ["明暗步长须在 0 到 1 之间，色相变化须在 0 到 180 度之间。", "Shading steps require a value in 0..1 and a hue in 0..180 degrees."],
  "draw.symmetry": ["请将对称轴对齐像素边缘或中心。", "Symmetry axes require integer edges or half-integer pixel centers."],
  "draw.radial": ["请选择有效的中心点，将旋转对称设为 4、6、8 或 12 等分。", "Radial symmetry requires 4, 6, 8 or 12 segments and a finite center."],
  "draw.rasterSize": ["图像宽高须为正整数。", "Raster dimensions must be positive integers."],
  "draw.pixelData": ["像素数据与图像尺寸不符，请检查原图或恢复副本。", "The pixel data does not match the image dimensions. Check the original image or a recovery copy.",
    "The RGBA buffer length does not match the raster dimensions.", "The source RGBA dimensions do not match.",
    "Invalid RGBA dimensions", "The shading visit buffer length does not match the canvas dimensions."],
  "draw.missingData": ["图层像素数据缺失，请检查恢复副本或最近的存档。", "Layer pixels are missing. Check a recovery copy or the latest saved version.",
    "Invalid raster cel", "图层 Cel 像素缺失。", "Missing frame source", "洋葱皮合成需要完整的画布数据。"],
  "selection.offset": ["批量平移的偏移量须为整数。", "Batch translation offsets must be integers."],
  "selection.quarterTurns": ["旋转角度须为 90 度的整数倍。", "Rotate in whole 90-degree steps.",
    "Batch rotation requires an integer number of quarter turns.", "The quarter-turn count must be an integer."],
  "selection.lasso": ["套索简化容差不能为负数。", "Lasso simplification tolerance must be finite and nonnegative."],
  "selection.point": ["请使用有效的选区坐标。", "Check the selection coordinates.", "Lasso samples must have finite coordinates.", "Polygon vertices must be finite."],
  "selection.bounds": ["选区边界须使用整数坐标，宽高不能为负数。", "A selection rectangle requires integer bounds and nonnegative dimensions."],
  "selection.data": ["选区数据与图像不符，请重新框选后再试。", "The selection no longer matches the image. Select the area again.",
    "The selection buffer length does not match its integer bounds.", "Coverage length must match the raster.",
    "Floating coverage length must match its bounds.", "A floating result requires its coverage plane."],
  "selection.rotation": ["请输入有效的旋转角度。", "The rotation angle must be finite."],
  "selection.shear": ["请检查错切参数和中心点。", "The shear factors and pivot must be finite."],
  "selection.shearRange": ["错切后超出了支持的坐标范围。", "The shear exceeds the supported raster coordinates."],
  "filter.parameters": ["请先设置滤镜参数。", "Set the filter options first.", "Missing filter parameters"],
  "filter.hsv": ["请检查色相，将饱和度和明度的变化量设在 −1 到 1 之间。", "HSV adjustment requires a finite hue and saturation/value deltas in -1..1."],
  "filter.brightness": ["亮度须在 −255 到 255 之间，对比度须在 −1 到 1 之间。", "Brightness must be in -255..255 and contrast in -1..1."],
  "filter.crop": ["裁剪范围须使用整数坐标，宽高不能为负数。", "Crop requires integer bounds with nonnegative dimensions."],
  "filter.padding": ["自动裁剪的留白须为非负整数。", "Auto-trim padding must be a nonnegative integer."],
  "filter.offset": ["画布偏移量须为整数。", "Canvas offsets must be integers."],
  "filter.outline": ["描边步长须在 0 到 1 之间，色相变化须在 0 到 180 度之间。", "Outline steps require a value in 0..1 and a hue in 0..180 degrees."],
  "filter.palette": ["请为色板提供有效的 RGBA 颜色。", "Choose valid RGBA colors for the palette.", "Palette colors must contain four byte channels."],
  "filter.pixelation": ["自动取色数量须在 1 到 64 之间，抖动强度须在 0 到 1 之间。", "Pixelation requires 1–64 automated colors and a dither strength between 0 and 1."],
  "motion.smear": ["拉丝位移必须是有限像素坐标。", "Choose valid pixel offsets for the smear."],
  "motion.rotation": ["拉丝旋转参数无效。", "Check the rotation settings for the smear."],
  "motion.wave": ["波浪参数无效。", "Check the wave settings."],
  "motion.stretch": ["挤压拉伸参数无效。", "Check the squash and stretch settings."],
  "motion.shake": ["受击震动参数无效。", "Check the hit shake settings."],
  "motion.limit": ["生成的图像超过工程像素上限，请减少帧数或缩小尺寸。", "The generated images exceed the project's pixel limit. Reduce the frame count or dimensions.",
    "生成的 Cel 超出工程像素预算。"],
  "model.dimensions": ["宽高须为 1 到 512 之间的整数。", "Enter whole numbers from 1 to 512 for both dimensions."],
  "model.limits": ["每个工程最多支持 48 个图层和 256 帧。", "A project supports up to 48 layers and 256 frames."],
  "model.pixels": ["工程总像素数已达上限。", "The project has reached its pixel limit."],
  "model.color": ["请输入 #RRGGBB 或 #RRGGBBAA 色值。", "Enter a color as #RRGGBB or #RRGGBBAA."],
  "model.attachment": ["附件画布超出栅格预览尺寸。", "The attachment canvas is too large for the raster preview."],
  "model.tileData": ["瓦片图层的瓦片库无效。", "The tile layer has an invalid tileset."],
  "model.tilePixels": ["工程瓦片像素缺失。", "Tile pixels are missing. Check a recovery copy or the latest saved version."],
  "model.agentDraft": ["Agent 草稿增量无效。", "The Agent draft update is invalid."],
  "model.settings": ["设置无效，请检查偏好设置。", "Invalid settings"],
  "model.sample": ["无法打开示例工程。", "Sample unavailable"],
  "model.number": ["数值必须有限。", "Expected a finite number.", "数值必须有限。 / Expected a finite number."],
  "model.integer": ["整数超出 64 位范围。", "Integer outside the 64-bit range.", "整数超出 64 位范围。 / Integer outside the 64-bit range."],
  "model.runtime": ["当前运行环境无法无损读取大整数，请升级运行环境。", "Update the runtime to read large integers without precision loss.",
    "当前运行环境无法无损读取大整数，请升级运行环境。 / Update the runtime to read large integers without precision loss."],
} as const satisfies Record<string, readonly [zh: string, en: string, ...legacy: string[]]>;

const legacy = new Map<string, readonly string[]>();
for (const row of Object.values(messages)) {
  for (const text of row) legacy.set(text, row);
}

export function editorErrorMessage(key: string | undefined, message: string) {
  const row = key && Object.hasOwn(messages, key) ? messages[key as keyof typeof messages] : legacy.get(message);
  const en = getLocale() === "en-US";
  if (row) return row[en ? 1 : 0];
  if (/^Missing raster buffer for Cel .+\.$/.test(message)) return messages["draw.missingData"][en ? 1 : 0];
  const distance = /^Selection distance must be an integer from 0 to (\d+)\.$/.exec(message);
  if (distance) return en ? message : `选区距离须为 0 到 ${distance[1]} 之间的整数。`;
}
