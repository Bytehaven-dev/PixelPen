import type { AgentBrush, BrushSpec } from "../core/agentBrushes";

export function brushDisplayName(brush: BrushSpec, roster: readonly BrushSpec[], layer: string, frame: string) {
  if (brush.name?.trim()) return brush.name.trim();
  const peers = roster.filter(b => b.layer === brush.layer && b.id !== brush.id);
  const parts = [layer];
  if (peers.some(b => b.frame !== brush.frame)) parts.push(frame);
  if (brush.bounds && peers.some(b => b.frame === brush.frame)) parts.push(`(${brush.bounds.x}, ${brush.bounds.y})`);
  return parts.join(" · ");
}

// Keep the complete registration order for numbering, including stopped and off-frame brushes.
// Resolve palette collisions by sorted ID so list order never changes a brush's color.
const colors = ["#1662b3", "#a3420d", "#287049", "#8548a8", "#af315a", "#146e79", "#855e09", "#4c54b1"];

export function brushMarkers(brushes: readonly AgentBrush[]) {
  const markers = new Map<string, { number: number; color: string }>();
  const used = new Set<number>();
  for (const id of brushes.map(brush => brush.id).sort()) {
    let hash = 0;
    for (const character of id) hash = (Math.imul(hash, 31) + character.charCodeAt(0)) >>> 0;
    let slot = hash % colors.length;
    while (used.has(slot) && used.size < colors.length) slot = (slot + 1) % colors.length;
    used.add(slot);
    markers.set(id, { number: brushes.findIndex(brush => brush.id === id) + 1, color: colors[slot] });
  }
  return markers;
}

type Position = { x: number; y: number; dx: number; dy: number; size: number };

// Keep the nib anchored to the actual pixel while trying each free quadrant.
export function placeBrushTips(brushes: readonly AgentBrush[], zoom: number, width: number, height: number) {
  const positions = new Map<string, Position>();
  const size = Math.min(width, height) < 64 ? 10 : 19;
  for (const { id, tip, stopped } of brushes) {
    if (!tip || stopped) continue;
    const x = (tip.x + 0.5) * zoom, y = (tip.y + 0.5) * zoom;
    for (const [dx, dy] of [[1, -1], [-1, -1], [1, 1], [-1, 1]]) {
      const right = x + dx * size, bottom = y + dy * size;
      if (right < 0 || right > width || bottom < 0 || bottom > height) continue;
      const collision = [...positions.values()].some(other =>
        Math.abs(x - other.x + (dx - other.dx) * size / 2) < size &&
        Math.abs(y - other.y + (dy - other.dy) * size / 2) < size);
      if (collision) continue;
      positions.set(id, { x, y, dx, dy, size });
      break;
    }
  }
  return positions;
}
