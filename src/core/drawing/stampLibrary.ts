import { validSide } from "../canvasSize";
import { recordDiagnostic } from "../diagnostics";
import { AppError } from "../errors";
import { getLocale } from "../i18n";
import { resizeNearest } from "../selection/rotsprite";
import type { BrushTintMode, Pixels } from "../types";
import { validateStamp, type CapturedCustomBrush } from "./customBrush";

// Selection is UI state. Never store the origin in a project or in IndexedDB.
export type ActiveStamp = CapturedCustomBrush & { source?: { shelf: "personal" | "project"; id: string } };
export type StampInk = ActiveStamp & { spacing: number; tintMode: BrushTintMode };
export type StampEntry = StampInk & { id: string; name: string; version?: number };
export type StampInfo = Omit<StampEntry, "pixels"> & { thumbnail: CapturedCustomBrush };
type Versioned<T> = T & { version: number };

const label = (zh: string, en: string) => getLocale() === "en-US" ? en : zh;
const corrupt = () => new AppError("INPUT_CORRUPT", label("这枚印章的本地数据不完整或已损坏。", "This local stamp is incomplete or damaged."));

function openLibrary() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const open = indexedDB.open("pixelpen-stamps", 1);
    let blocked = false;
    open.onblocked = () => {
      blocked = true;
      reject(new AppError("LOCKED", label("印章库正被占用，请关闭其他窗口后重试。", "Close other windows using the stamp library and try again.")));
    };
    open.onupgradeneeded = () => {
      if (blocked) return open.transaction?.abort();
      // Insertion keys order saves across windows, even within the same millisecond.
      const info = open.result.createObjectStore("info", { autoIncrement: true });
      info.createIndex("id", "id", { unique: true });
      open.result.createObjectStore("pixels");
    };
    open.onerror = () => reject(open.error);
    open.onsuccess = () => blocked ? open.result.close() : resolve(open.result);
  });
}

function request<T>(read: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    read.onsuccess = () => resolve(read.result);
    read.onerror = () => reject(read.error);
  });
}

/** Only await IDB requests inside run. A successful put can still fail at commit. */
async function transaction<T>(operation: "list" | "read" | "write", run: (tx: IDBTransaction) => Promise<T>): Promise<T> {
  let db: IDBDatabase | undefined;
  try {
    db = await openLibrary();
    const tx = db.transaction(operation === "list" ? ["info"] : ["info", "pixels"], operation === "write" ? "readwrite" : "readonly");
    return await new Promise<T>((resolve, reject) => {
      tx.onabort = () => reject(tx.error);
      run(tx).then(value => {
        tx.oncomplete = () => resolve(value);
      }, error => {
        reject(error);
        if (!tx.error) tx.abort();
      });
    });
  } catch (cause) {
    if (cause instanceof AppError) throw cause;
    if (cause instanceof DOMException && cause.name === "QuotaExceededError") {
      throw new AppError("LIMIT_EXCEEDED", label("本地存储空间不足，请腾出空间后再保存印章。",
        "Free up local storage space before saving this stamp."), { cause });
    }
    throw new AppError("IO", label("无法访问本机印章库，请检查本地存储是否可用。",
      "Cannot access My Stamps. Check that local storage is available."), { cause });
  } finally {
    db?.close();
  }
}

function thumbnailSize(width: number, height: number, box = { w: 96, h: 96 }) {
  const scale = Math.min(1, box.w / width, box.h / height);
  return { w: Math.max(1, Math.round(width * scale)), h: Math.max(1, Math.round(height * scale)) };
}

function reduceStamp(image: CapturedCustomBrush, displayBox?: { w: number; h: number }): CapturedCustomBrush {
  const { w: width, h: height, pixels } = image;
  const { w, h } = thumbnailSize(width, height, displayBox);
  if (w === width && h === height) return image;
  const preview = resizeNearest({ pixels, width, height }, w, h).pixels;
  for (let i = 3; i < preview.length; i += 4) {
    // Leave normal previews at full thumbnail resolution for the browser to display.
    if (preview[i]) return displayBox ? image : { w, h, pixels: preview };
  }
  // Nearest sampling can miss every thin line. Keep the most opaque source pixel in each cell.
  for (let y = 0; y < height; y++) {
    const row = Math.floor((y + 0.5) * h / height) * w;
    for (let x = 0; x < width; x++) {
      const from = (y * width + x) * 4;
      if (!pixels[from + 3]) continue;
      const to = (row + Math.floor((x + 0.5) * w / width)) * 4;
      if (pixels[from + 3] > preview[to + 3]) preview.set(pixels.subarray(from, from + 4), to);
    }
  }
  return { w, h, pixels: preview };
}

export function stampThumbnail({ w, h, pixels }: CapturedCustomBrush, displayBox?: { w: number; h: number }) {
  const thumbnail = reduceStamp({ w, h, pixels });
  // A smaller pixelated canvas can lose the lines again when fitting the stored thumbnail.
  return displayBox ? reduceStamp(thumbnail, displayBox) : thumbnail;
}

function validName(name: string) {
  return typeof name === "string" && name.length <= 128 && !!name.trim();
}

// IndexedDB also accepts key ranges for get/delete. This API always targets one stamp.
function checkId(id: string) {
  if (typeof id !== "string" || !id.trim()) throw new AppError("INVALID_INPUT", label("印章标识无效。", "Invalid stamp ID."));
}

function validInfo(item: StampInfo) {
  if (!item || typeof item.id !== "string" || !item.id.trim() || !validName(item.name)
    || !validSide(item.w) || !validSide(item.h)) return false;
  const { w, h } = thumbnailSize(item.w, item.h);
  return item.thumbnail?.w === w && item.thumbnail.h === h
    && validateStamp(item.thumbnail, item.spacing, item.tintMode).ok;
}

export async function listPersonalStamps(): Promise<Versioned<StampInfo>[]> {
  // A replacement gets a new primary key. Read keys and values in the same snapshot, before filtering.
  const [rows, keys]: [StampInfo[], IDBValidKey[]] = await transaction("list", tx => {
    const info = tx.objectStore("info");
    return Promise.all([request(info.getAll()), request(info.getAllKeys())]);
  });
  const items = rows.flatMap((item, i) => {
    const version = keys[i];
    return typeof version === "number" && validInfo(item) ? [{ ...item, version }] : [];
  });
  if (items.length !== rows.length) recordDiagnostic("stamp.libraryInfo", corrupt(), null);
  return items.reverse();
}

export async function readPersonalStamp(id: string): Promise<Versioned<StampEntry> | undefined> {
  checkId(id);
  const [cursor, pixels]: [IDBCursorWithValue | null, Pixels | undefined] = await transaction("read", tx => Promise.all([
    request(tx.objectStore("info").index("id").openCursor(id)), request(tx.objectStore("pixels").get(id)),
  ]));
  if (!cursor && pixels === undefined) return;
  if (!cursor || typeof cursor.primaryKey !== "number" || !validInfo(cursor.value) || !pixels) throw corrupt();
  const { name, w, h, spacing, tintMode }: StampInfo = cursor.value;
  const entry = { id, name, w, h, spacing, tintMode, pixels, version: cursor.primaryKey };
  if (!validateStamp(entry, spacing, tintMode).ok) throw corrupt();
  return entry;
}

export async function savePersonalStamp(
  stamp: StampInk, name: string, replaceId?: string, expectedVersion?: number,
): Promise<Versioned<StampInfo>> {
  if (!stamp) throw new AppError("INVALID_INPUT", label("请先绘制或选择印章。", "Draw or select a stamp first."));
  if (replaceId !== undefined) checkId(replaceId);
  const checked = validateStamp(stamp, stamp.spacing, stamp.tintMode);
  if (!checked.ok) throw checked.error;
  if (!validName(name)) throw new AppError("INVALID_INPUT", label("请输入 1 到 128 个字符的印章名称。",
    "Enter a stamp name of 1 to 128 characters."));
  const id = replaceId === undefined ? crypto.randomUUID() : replaceId;
  const { w, h, spacing, tintMode } = stamp;
  // Snapshot exactly the supplied view before opening the database. The editor may keep drawing.
  const pixels = stamp.pixels.slice();
  const item = { id, name: name.trim(), w, h, spacing, tintMode, thumbnail: stampThumbnail({ w, h, pixels }) };
  return transaction("write", async tx => {
    const info = tx.objectStore("info"), data = tx.objectStore("pixels");
    if (replaceId !== undefined) {
      const key = await request(info.index("id").getKey(id));
      if (key === undefined) throw new AppError("NOT_FOUND", label("找不到原印章，请另存为新印章。",
        "The original stamp is missing. Save a new copy instead."));
      if (expectedVersion !== undefined && key !== expectedVersion) throw new AppError("FILE_CHANGED",
        label("这枚印章已在其他窗口更新，请另存副本或重新打开印章库。",
          "This stamp changed in another window. Save a copy or reopen the stamp library."));
      info.delete(key);
      data.put(pixels, id);
    } else {
      data.add(pixels, id);
    }
    const version = await request(info.add(item));
    if (typeof version !== "number") throw corrupt();
    return { ...item, version };
  });
}

export async function removePersonalStamp(id: string, expectedVersion?: number): Promise<void> {
  checkId(id);
  return transaction("write", async tx => {
    const info = tx.objectStore("info");
    const key = await request(info.index("id").getKey(id));
    if (expectedVersion !== undefined && key !== expectedVersion) {
      if (key === undefined) throw new AppError("NOT_FOUND", label("这枚印章已移除。", "This stamp has already been removed."));
      throw new AppError("FILE_CHANGED", label("这枚印章已在其他窗口更新，请重新查看后再移除。",
        "This stamp changed in another window. Review it before removing it."));
    }
    if (key !== undefined) info.delete(key);
    tx.objectStore("pixels").delete(id);
  });
}
