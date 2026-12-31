import { Image } from "@tauri-apps/api/image";
import { readImage, writeImage } from "@tauri-apps/plugin-clipboard-manager";
import { save } from "@tauri-apps/plugin-dialog";
import { AppError, toAppError, type Result } from "./core/errors";
import { getLocale, t } from "./core/i18n";
import { PROJECT_EXTENSION } from "./core/types";
import type { Pixels } from "./core/types";
import type { DocTab } from "./core/workspace";

export const basename = (path: string) => path.split(/[\\/]/).at(-1) ?? path;
export const tabTitle = (item: DocTab) => item.path ? basename(item.path) : item.doc.name;
export const stem = (path: string) => basename(path).replace(/\.[^.]+$/, "");

export async function chooseSave(name: string, extension: string, title: string, previousPath: string | null): Promise<Result<string | null>> {
  const english = getLocale() === "en-US";
  const safe = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_").replace(/[. ]+$/, "") || t("document.untitled");
  const directory = previousPath?.slice(0, previousPath.length - basename(previousPath).length) ?? "";
  let path: string | null;
  try {
    path = await save({ title, defaultPath: directory + safe + "." + extension, filters: [{
      name: extension === PROJECT_EXTENSION
        ? (english ? "PixelPen project" : "PixelPen 工程")
        : extension.toUpperCase() + (english ? " image" : " 图像"),
      extensions: [extension],
    }] });
  } catch (cause) {
    const error = toAppError(cause, "IO");
    return error.kind === "cancelled" ? { ok: true, value: null } : { ok: false, error };
  }
  if (!path) return { ok: true, value: null };
  if (!path.toLowerCase().endsWith("." + extension.toLowerCase())) {
    return { ok: false, error: new AppError("INVALID_INPUT",
      english ? `Save the file with the .${extension} extension.` : `请使用 .${extension} 扩展名保存文件。`) };
  }
  return { ok: true, value: path };
}

export async function writePixels(pixels: Pixels, width: number, height: number) {
  const image = await Image.new(new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength), width, height);
  try {
    await writeImage(image);
  } finally {
    await image.close();
  }
}

export async function readPixels() {
  const image = await readImage();
  try {
    const { width, height } = await image.size();
    return { width, height, pixels: new Uint8ClampedArray(await image.rgba()) };
  } finally {
    await image.close();
  }
}
