import { getEffectivePivot, getPivotInPixels, getSocketAtFrame } from "../metadata/index";
import type { PixelDocument } from "../types";

export type Foot = "left" | "right";
export type ContactTrack = { socketId: string; frames: readonly string[] };
export type FootCheck = Record<Foot, ContactTrack> & { speed: number; tolerance: number };
export type ContactSample = {
  index: number;
  start: number;
  dx: number;
  dy: number;
  distance: number;
  exceeds: boolean;
};

export function emptyFootCheck(): FootCheck {
  return { left: { socketId: "", frames: [] }, right: { socketId: "", frames: [] }, speed: 0, tolerance: 1 };
}

/** Discard removed identities before another edit can reuse their IDs. Keep reordered contacts. */
export function validateFootCheck(doc: PixelDocument, check: FootCheck): FootCheck {
  const ids = new Set(doc.frames.map(frame => frame.id));
  function validate(track: ContactTrack): ContactTrack {
    if (!track.socketId && !track.frames.length) return track;
    if (!doc.metadata.sockets.some(socket => socket.id === track.socketId)) return { socketId: "", frames: [] };
    const frames = track.frames.filter(id => ids.has(id));
    return frames.length === track.frames.length ? track : { ...track, frames };
  }
  const left = validate(check.left), right = validate(check.right);
  return left === check.left && right === check.right ? check : { ...check, left, right };
}

/** Ground space at frame start = socket - per-frame pivot + signed root travel.
 * Each contact interval has its own origin. Gaps (including missing keys) never bridge a step. */
export function measureContacts(doc: PixelDocument, track: ContactTrack, speed: number, tolerance: number) {
  const socket = doc.metadata.sockets.find(s => s.id === track.socketId);
  const contacts = new Set(track.frames);
  const samples: ContactSample[] = [], missing: number[] = [];
  let start: { index: number; x: number; y: number; time: number } | undefined;
  let elapsed = 0;
  for (const [index, frame] of doc.frames.entries()) {
    const time = elapsed;
    elapsed += frame.durationMs;
    if (!contacts.has(frame.id)) { start = undefined; continue; }
    const pose = socket && getSocketAtFrame(socket, index);
    if (!pose) { missing.push(index); start = undefined; continue; }
    const pivot = getPivotInPixels(getEffectivePivot(doc.metadata, index), doc.width, doc.height);
    const x = pose.x - pivot.x, y = pose.y - pivot.y;
    start ??= { index, time, x, y };
    const dx = x - start.x + speed * (time - start.time) / 1000;
    const dy = y - start.y;
    const distance = Math.hypot(dx, dy);
    samples.push({ index, start: start.index, dx, dy, distance, exceeds: distance > tolerance + 1e-8 });
  }
  return { samples, missing };
}
