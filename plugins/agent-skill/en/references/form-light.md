# Value, Edges and Ramps (English Summary)

Condensed English guide. For full detail see the Chinese edition `references/form-light.md`.

## Palette and composite frame budget
- Default to at most 32 visible colors per composite frame unless brief or palette says otherwise. Count distinct visible RGBA after compositing, including shadows and effects; ignore fully transparent pixels and the preview checker.
- Share ramps across layers. Adjust position, area and contrast of value blocks before adding colors.
- With a fixed palette, check where any new color came from.

## Value grouping for characters
- Group values into a few clear blocks first (light, mid, dark, accent). Keep the strongest contrast for the focal point: face, hands, identity features.
- In grayscale, check whether key junctions still read; if shapes merge, separate by value shift or restore an occlusion line.

## Pixel clusters and shaping
- Shape with pixel clusters: avoid orphan pixels and jagged one-pixel noise unless they are intentional sparkle, texture or particles.
- Check adjacent steps and dithering; dithering should follow form, not fill space.

## Outlines and edges
- Give each outline a purpose: outer silhouette, occlusion between parts, or separation from the background. Remove outlines that only wrap every piece.
- Look at both sides of a shared edge before editing a line: which block gets cut, which gap gets filled.

## Light direction and planes
- Follow the source's flat or lighting convention. With weak cues, a top-side light is a fair temporary default.
- Metal, cloth and skin each have their own light/dark width; turning planes follow the volume, cast shadows follow the receiving surface, contact shadow is short and concentrated.
- If dark edges wrap the outer frame at an even distance, regroup dark blocks by face orientation instead.

## Zoom in to clean, zoom out to decide
- Zoom in to place and clean edge pixels; zoom out to actual size to judge readability and values.
- Keep pixels outside the requested scope unchanged.
