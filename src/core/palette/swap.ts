import type { PaletteVariant, PixelDocument } from "../types";
import type { Result } from "../errors";
import { asRangeError, projectError } from "../projectErrors";
import { invalid } from "../validation";
import { formatColor, parseColor, readColor, tryParseColor, writeColor } from "./color";
import type { PackedRGBA32, RgbaImage } from "./color";

export function findPaletteVariant(
  doc: Pick<PixelDocument, "paletteVariants">, variantId: string | null | undefined,
): PaletteVariant | undefined {
  return variantId == null ? undefined : doc.paletteVariants.find((variant) => variant.id === variantId);
}

/** The first occurrence of a base color owns the slot. Missing variant colors fall back to the base. */
export function buildPaletteSwap(
  palette: readonly string[], variant: Pick<PaletteVariant, "colors">,
): Map<PackedRGBA32, PackedRGBA32> {
  const colors = new Map<PackedRGBA32, PackedRGBA32>();
  palette.forEach((color, index) => {
    const base = parseColor(color);
    if (!colors.has(base)) colors.set(base, parseColor(variant.colors[index] ?? color));
  });
  return colors;
}

export function upsertPaletteVariant(doc: PixelDocument, variant: PaletteVariant): PixelDocument {
  const result = tryUpsertPaletteVariant(doc, variant);
  if (!result.ok) throw asRangeError(result.error);
  return result.value;
}

export function tryUpsertPaletteVariant(doc: PixelDocument, variant: PaletteVariant): Result<PixelDocument> {
  if (typeof variant.id !== "string" || !variant.id.trim()) return { ok: false, error: projectError("INVALID_INPUT",
    "配色变体须有 ID。", "A palette variant needs an ID.") };
  const colors: string[] = [];
  for (const [i, base] of doc.palette.entries()) {
    const color = tryParseColor(variant.colors[i] ?? base);
    if (color === undefined) return invalid("INVALID_INPUT", "palette.hex", "colors", {}, i + 1);
    colors.push(formatColor(color));
  }
  const next = { ...variant, colors };
  const paletteVariants = doc.paletteVariants.slice();
  const index = paletteVariants.findIndex((item) => item.id === variant.id);
  const previous = paletteVariants[index];
  if (previous && previous.name === variant.name && previous.colors.length === colors.length &&
    colors.every((color, i) => parseColor(previous.colors[i]) === parseColor(color))) return { ok: true, value: doc };
  if (index < 0) paletteVariants.push(next);
  else paletteVariants[index] = next;
  return { ok: true, value: { ...doc, paletteVariants } };
}

export function removePaletteVariant(doc: PixelDocument, variantId: string): PixelDocument {
  return { ...doc, paletteVariants: doc.paletteVariants.filter((variant) => variant.id !== variantId) };
}

export type ShaderLut = {
  indexImage: RgbaImage;
  lutImage: RgbaImage;
  /** Row zero is the base palette. The rest are variant IDs in input order. */
  rows: (string | null)[];
  godotShader: string;
  unityShader: string;
};

/**
 * Encode matching RGBA as [slot, 0, 0, original alpha].
 * Report the first off-palette visible pixel instead of changing its color at export.
 */
export function generateShaderLut(
  image: RgbaImage, palette: readonly string[], variants: readonly PaletteVariant[] = [],
): ShaderLut {
  const result = tryGenerateShaderLut(image, palette, variants);
  if (!result.ok) throw asRangeError(result.error);
  return result.value;
}

export function tryGenerateShaderLut(
  image: RgbaImage, palette: readonly string[], variants: readonly PaletteVariant[] = [],
): Result<ShaderLut> {
  const { width, height, pixels } = image;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0
    || pixels.length !== width * height * 4) {
    return { ok: false, error: projectError("INVALID_INPUT", "索引图的 RGBA 像素尺寸无效。", "Invalid RGBA index image dimensions.") };
  }
  if (palette.length === 0 || palette.length > 256) return { ok: false,
    error: projectError(palette.length ? "LIMIT_EXCEEDED" : "INVALID_INPUT",
      "Shader LUT 须包含 1 到 256 种主色。", "A shader LUT needs 1 to 256 base colors.") };
  const base: PackedRGBA32[] = [];
  const indices = new Map<PackedRGBA32, number>();
  for (const [i, hex] of palette.entries()) {
    const color = tryParseColor(hex);
    if (color === undefined) return invalid("INVALID_INPUT", "palette.hex", "colors", {}, i + 1);
    base.push(color);
    if (!indices.has(color)) indices.set(color, i);
  }
  const encoded = new Uint8ClampedArray(pixels.length);
  for (let i = 0; i < pixels.length; i += 4) {
    if (pixels[i + 3] === 0) continue;
    const color = readColor(pixels, i);
    const slot = indices.get(color);
    if (slot === undefined) {
      const x = (i / 4) % width;
      const y = Math.floor(i / 4 / width);
      return { ok: false, error: projectError("INVALID_INPUT",
        `像素 (${x}, ${y}) 的色值 ${formatColor(color)} 不在主调色板中。`,
        `Pixel (${x}, ${y}) uses ${formatColor(color)}, which is missing from the base palette.`) };
    }
    encoded[i] = slot;
    encoded[i + 3] = pixels[i + 3];
  }

  const lut = new Uint8ClampedArray(base.length * (variants.length + 1) * 4);
  base.forEach((color, i) => writeColor(lut, i * 4, color));
  for (const [row, variant] of variants.entries()) {
    for (const [i, color] of base.entries()) {
      const target = variant.colors[i];
      const rgba = target === undefined ? color : tryParseColor(target);
      if (rgba === undefined) return invalid("INVALID_INPUT", "palette.hex", "colors", {}, i + 1);
      writeColor(lut, ((row + 1) * base.length + i) * 4, rgba);
    }
  }
  return { ok: true, value: {
    indexImage: { width, height, pixels: encoded },
    lutImage: { width: base.length, height: variants.length + 1, pixels: lut },
    rows: [null, ...variants.map((variant) => variant.id)],
    godotShader: GODOT_LUT_SHADER,
    unityShader: UNITY_URP_2D_LUT_SHADER,
  } };
}

export const GODOT_LUT_SHADER = `shader_type canvas_item;
render_mode unshaded;

// Assign the index PNG to the Sprite2D and to index_texture.
// Import both PNGs lossless with mipmaps disabled and alpha premultiplication off.
uniform sampler2D index_texture : filter_nearest, repeat_disable;
uniform sampler2D lut_texture : source_color, filter_nearest, repeat_disable;
uniform int skin_index = 0;
varying vec4 tint;

void vertex() {
    tint = COLOR;
}

void fragment() {
    vec4 coded = texture(index_texture, UV);
    ivec2 size = textureSize(lut_texture, 0);
    int slot = clamp(int(floor(coded.r * 255.0 + 0.5)), 0, size.x - 1);
    int row = clamp(skin_index, 0, size.y - 1);
    vec4 skin = texelFetch(lut_texture, ivec2(slot, row), 0);
    float base_alpha = texelFetch(lut_texture, ivec2(slot, 0), 0).a;
    // Preserve coverage and allow the selected palette slot to change alpha.
    skin.a = coded.a * skin.a / max(base_alpha, 1.0 / 255.0);
    COLOR = skin * tint;
}
`;

export const UNITY_URP_2D_LUT_SHADER = `// Use with a SpriteRenderer in URP 2D.
// Index PNG: Sprite, sRGB off, input alpha. LUT PNG: Default, sRGB on, input alpha.
// Disable Alpha Is Transparency on both to keep color data in transparent texels.
// Both PNGs: Point filter, Clamp, no mipmaps, no compression or resizing.
Shader "PixelPen/URP 2D Palette Swap"
{
    Properties
    {
        [PerRendererData] _MainTex ("Index Sprite", 2D) = "white" {}
        _PaletteLut ("Palette LUT", 2D) = "white" {}
        _SkinIndex ("Skin Index", Float) = 0
        _Color ("Tint", Color) = (1, 1, 1, 1)
        [HideInInspector] _RendererColor ("Renderer Color", Color) = (1, 1, 1, 1)
    }

    SubShader
    {
        Tags { "RenderPipeline" = "UniversalPipeline" "Queue" = "Transparent" "RenderType" = "Transparent" }
        Cull Off
        ZWrite Off
        Blend SrcAlpha OneMinusSrcAlpha, One OneMinusSrcAlpha

        Pass
        {
            Tags { "LightMode" = "Universal2D" }
            HLSLPROGRAM
            #pragma vertex Vert
            #pragma fragment Frag
            #pragma multi_compile_instancing
            #include "Packages/com.unity.render-pipelines.universal/ShaderLibrary/Core.hlsl"
            #include "Packages/com.unity.render-pipelines.universal/Shaders/2D/Include/Core2D.hlsl"

            TEXTURE2D(_MainTex);
            SAMPLER(sampler_MainTex);
            TEXTURE2D(_PaletteLut);
            SAMPLER(sampler_PaletteLut);

            CBUFFER_START(UnityPerMaterial)
                float4 _PaletteLut_TexelSize;
                float4 _Color;
                float4 _RendererColor;
                float _SkinIndex;
            CBUFFER_END

            struct Attributes
            {
                float3 positionOS : POSITION;
                float2 uv : TEXCOORD0;
                half4 color : COLOR;
                UNITY_VERTEX_INPUT_INSTANCE_ID
            };
            struct Varyings
            {
                float4 positionCS : SV_POSITION;
                float2 uv : TEXCOORD0;
                half4 tint : COLOR;
            };

            Varyings Vert(Attributes input)
            {
                UNITY_SETUP_INSTANCE_ID(input);
                Varyings output;
                float3 positionOS = input.positionOS;
                half4 tint = input.color * _Color;
                // Unity 6 Core2D uses unity_SpriteProps. Older URP 2D exposes unity_SpriteFlip for instancing.
                #if defined(UNITY_SKINNED_VERTEX_INPUTS)
                    SetUpSpriteInstanceProperties();
                    positionOS = UnityFlipSprite(positionOS, unity_SpriteProps.xy);
                    tint *= unity_SpriteColor;
                #else
                    tint *= _RendererColor;
                    #if defined(UNITY_INSTANCING_ENABLED)
                        positionOS = UnityFlipSprite(positionOS, unity_SpriteFlip);
                        tint *= unity_SpriteColor;
                    #endif
                #endif
                output.positionCS = TransformObjectToHClip(positionOS);
                output.uv = input.uv;
                output.tint = tint;
                return output;
            }

            half4 Frag(Varyings input) : SV_Target
            {
                float4 coded = SAMPLE_TEXTURE2D(_MainTex, sampler_MainTex, input.uv);
                float slot = clamp(floor(coded.r * 255.0 + 0.5), 0.0, _PaletteLut_TexelSize.z - 1.0);
                float row = clamp(floor(_SkinIndex + 0.5), 0.0, _PaletteLut_TexelSize.w - 1.0);
                float u = (slot + 0.5) * _PaletteLut_TexelSize.x;
                // The exported PNG starts with row zero at the top. Unity texture UV starts at the bottom.
                float v = 1.0 - (row + 0.5) * _PaletteLut_TexelSize.y;
                float4 skin = SAMPLE_TEXTURE2D(_PaletteLut, sampler_PaletteLut, float2(u, v));
                float baseAlpha = SAMPLE_TEXTURE2D(
                    _PaletteLut, sampler_PaletteLut, float2(u, 1.0 - 0.5 * _PaletteLut_TexelSize.y)
                ).a;
                skin.a = coded.a * skin.a / max(baseAlpha, 1.0 / 255.0);
                return skin * input.tint;
            }
            ENDHLSL
        }
    }
}
`;
