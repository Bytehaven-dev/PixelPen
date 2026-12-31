import {
  ClampToEdgeWrapping, DataTexture, LinearFilter, LinearMipmapLinearFilter, MeshStandardMaterial,
  NearestFilter, NearestMipmapLinearFilter, RepeatWrapping, SRGBColorSpace, Vector2,
} from "three";
import type { Material3DMaps } from "./types";
import { atlasMipmaps } from "./mipmaps";

export type ModelFilter = "nearest" | "mipmap" | "smooth";

export function modelMaterial(maps: Material3DMaps, atlasSize: number, filter: ModelFilter, preview = false) {
  const { width, height } = maps;
  let hasAlpha = false;
  function texture(key: "base" | "normal" | "orm" | "emission") {
    const pixels = maps[key];
    const data = new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength).slice();
    if (key === "base") {
      for (let i = 0; i < data.length; i += 4) {
        const alpha = data[i + 3] / 255;
        if (alpha === 1) continue;
        hasAlpha = true;
        // Keep unpainted surfaces visible and pickable in the editor only.
        if (preview) {
          const gray = ((Math.floor(i / 4 / width / 4) + Math.floor(i / 4 % width / 4)) % 2) ? 112 : 127;
          for (let c = 0; c < 3; c++) data[i + c] = data[i + c] * alpha + gray * (1 - alpha);
          data[i + 3] = 255;
        }
      }
    }
    const tex = new DataTexture(data, width, height);
    tex.name = key;
    const srgb = key === "base" || key === "emission";
    if (srgb) tex.colorSpace = SRGBColorSpace;
    tex.wrapS = tex.wrapT = atlasSize ? ClampToEdgeWrapping : RepeatWrapping;
    const smooth = filter === "smooth" && !atlasSize;
    tex.magFilter = smooth ? LinearFilter : NearestFilter;
    // GLB has no way to store a per-cell maximum LOD. Export atlases as point-filtered.
    const mip = filter !== "nearest" && (!atlasSize || (preview && !(atlasSize % 2)));
    tex.minFilter = !mip ? NearestFilter : smooth ? LinearMipmapLinearFilter : NearestMipmapLinearFilter;
    tex.anisotropy = smooth ? 4 : 1;
    tex.generateMipmaps = mip && !atlasSize;
    if (mip && atlasSize) tex.mipmaps = atlasMipmaps(data, width, height, atlasSize, srgb);
    tex.needsUpdate = true;
    return tex;
  }
  const map = texture("base"), normalMap = texture("normal"), orm = texture("orm"), emissiveMap = texture("emission");
  const material = new MeshStandardMaterial({
    map, normalMap, normalScale: new Vector2(1, -1), roughnessMap: orm, metalnessMap: orm,
    aoMap: orm, roughness: 1, metalness: 1, emissiveMap, emissive: 0xffffff, transparent: hasAlpha && !preview,
  });
  material.name = "PixelPen";
  return { material, dispose() {
    for (const tex of [map, normalMap, orm, emissiveMap]) tex.dispose();
    material.dispose();
  } };
}
