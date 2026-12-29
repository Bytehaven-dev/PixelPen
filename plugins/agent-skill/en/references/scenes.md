# Scenes and Tiles (English Summary)

Condensed English guide. For full detail see the Chinese edition `references/scenes.md`.

## Tiles, tilesets and tilemaps
- Read characters and walkable paths first; the scene exists so the player reads where to go.
- Single-tile auto-tiling: check seams on every neighbor combination. Mixed tiles: check adjacency, repetition and misleading footholds.

## Diagnosing a seam
- Separate the cause before redrawing: wrong edge color, wrong tile offset, conflicting pattern phase or lighting mismatch.
- Fix the cause, then recheck the seam in context, not only the tile pair.

## Four scene questions as visible evidence
- Every scene should answer what the player is doing, where they can go, what is the goal and what blocks them — with visible evidence in the art.
- Use light pools, value contrast and color temperature to guide the eye along the intended route.
- Keep interface and menu states connected by clear state changes.

## Readability checks
- Check the scene at actual display size and in the real background; verify the main route and interaction points are readable.
- Only report what was actually checked.
