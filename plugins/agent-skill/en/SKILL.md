---
name: pixelpen-studio
description: Guides creation, local refinement and critique of PixelPen and other native pixel art. Match the on-screen reference style, handle character structure, gestures, gait and motion, props, icons, tiles and effects, and diagnose silhouette, perspective, color, light and cross-frame problems.
license: CC-BY-SA-4.0
---

# Pixel Art Workshop

First decide what the viewer must recognize at actual size, then look for where it is most likely to be misread. Style, base model, palette, purpose and edit scope follow the user's instructions. Refinement inherits the original art and keeps distinctive exaggeration and irregularity. **For critique only, never start drawing or modify the source.**

## Set scope and reference first

- **New piece.** Fix the display size, background and view first. Compare cell usage and margins against on-screen characters, doors, weapons or neighboring icons. With no sample, block in coherent large shapes and a few values, and try the one area that carries the style best. Region and era are hints only.
- **Match a style.** Compare finished pieces with the same purpose: where detail is dense, where a face stays flat, which edges are separated by lines and which by adjacent color blocks. Full-body art gives identity, in-game small sprites give detail density, a specified base model gives the pose. One reference can be sampled per body part. Borrow only the requested treatment; treat errors the user points out as counter-examples. Re-check on another character or material when more samples exist.
- **Draw over a base.** Align to the native grid with the same view, action and frame. Distinguish the canvas origin, the project pivot, the actual ground contact and the shadow bottom edge. If every part is offset equally in the same direction, check crop and pivot definitions first, calibrate in a comparison view, and keep the project pivot.
- **Local refinement.** First fence in the movable parts, frames and layers; note shared layers, linked frames and the shared palette. Fixing only light keeps the pose; fixing one frame avoids linked changes. Compare the trial edit against the original: pixels and structure outside the scope must survive.
- **Critique.** Point at the visible part, the condition that causes the misreading, the smallest fix and how to verify it. Mark occluded joints as inferred; when the source art, timing or layers are missing, say which judgments still need checking. If it meets the goal, suggest keeping it as is.

## Block in large shapes

Find the two positions that best explain the action or purpose, such as the supporting foot and the reaching hand, or a spout and a handle. Line-art styles can trace the main turns first; color-block styles can fill the solid shape and then carve the arm opening or handle hole. Return to actual size and keep gaps that show direction. Next, fill the most important inner boundaries as whole blocks, and save contrast for identity features, load-bearing points or interaction points. When space is tight, merge repeated decoration first; never let the key silhouette give way.

**Characters: first check whether the action reads correctly.** When drawing a hand, think about what it is doing, which way the palm faces, and where the fingers touch or cover an object. When drawing a gait, separate front/back distance, lateral spacing and who bears weight on the ground plane first, then place hip, knee and ankle for the camera. When a limb turns, recheck which face of the gear shows and which collapses into a narrow edge. Before adding highlights, compare the two actions most easily confused at actual size. Small shapes already clear from context can stay simple.

## Find the stroke from the misreading

Look once at original color and actual size. For "the raised arm looks broken", check silhouette and occlusion first, then decide whether a line needs changing. Try only the one change that addresses the symptom, and judge it at the same size, background and motion phase.

| What you see | How to tell | What to try first |
|---|---|---|
| Line width pulses in a screenshot | Check whether evenly spaced seams elsewhere also pulse. With the original, compare 1× and integer zooms | Keep lines if the source is continuous; check display scaling. Never report cell counts, color values or exact causes from a screenshot alone |
| Action or object shape misread | Ignore decoration for a moment and read the solid silhouette and holes. For depth actions like a forward reach, check inner overlap too | Move the turn, opening or occlusion that best separates the two readings; keep the near edge continuous and stop the far edge at the junction |
| Mushes together in grayscale | Return to color and check whether key junctions still read. A pattern that matches in value can separate by hue | When front and back truly confuse, darken a small blocked area or restore a line segment. If color already reads and the use allows, keep the palette |
| Disappears only when background changes or when moving | Fix the subject and test against the actual scene's patterns, light/dark grounds and standalone sprite. Watch motion problems at original speed | If it vanishes only where bright edges collide, try a local line color, then recheck other backgrounds. For seams that appear only while scrolling, check sampling and layer offsets first |

## Make shape and light work together

- **Outline and color blocks.** Nudge one pixel and watch both sides: which block gets cut, which gap gets plugged. Thin diagonals may connect on the diagonal; eye highlights, texture and stray particles may stand alone. Keep continuous outer lines, key occlusion lines or lineless color blocks as the source does. If removing a segment makes it less readable, restore it and avoid wrapping every piece in outline.
- **Color budget.** Unless something else is agreed, default to at most 32 visible colors per composite frame. Share ramps across layers; adjust position, area and contrast of value blocks before considering new colors. After blocking and after refinement, count distinct visible RGBA values including shadows and effects, ignoring fully transparent pixels and the preview background. With a fixed palette, also check where new colors came from. On a local job where the original already exceeds the budget, reuse existing colors and protect the rest.
- **Light and shadow.** Follow the source's flat or lighting convention. When volume is needed, cross-read lit faces and cast shadows to infer light direction; with weak cues, a top-side light is a fair temporary default. Turning planes follow the volume; cast shadows follow the receiving surface; contact shadow is short and concentrated. The lit face of a dark object may still be darker than the shadow face of a light object. If dark edges wrap the outer frame at even distance, regroup the dark blocks by face orientation.

## Read topics for the current question

When the matching files are available, open a topic by name, or use the bracketed key in MCP or offline tools. Take only what the current task needs. This page alone is enough to block in or review the points below.

- [Character structure and local refinement](references/character-refinement.md) (`character`). For unsure gestures, grips, gear orientation or gait, check pivots and support against a same-view base model and connect shoulder-elbow-wrist and hip-knee-ankle side by side. When shoulders look thick, separate skeleton, sleeve shape and occlusion. Estimate head-to-body ratio as standing height (crown to sole) divided by head height (crown to chin), excluding hair accessories and cast shadow. Keep expression per purpose; track hair tie points one by one as the head turns.
- [Style and costume](references/style-costume.md) (`style`). Choose rendering style and costume separately. Allocate detail from the reference, and pick outline and plane-separation methods separately. For Japanese or Chinese themes, let the sample decide cut and line feel. A cape hangs from shoulders and back; its hem follows waist, hips and legs. Shoes are shaped from ankle, heel and forefoot. Keep exaggeration from the original design.
- [Value, edges and ramps](references/form-light.md) (`light`). Shape with pixel clusters; decide where outer lines, occlusion lines or direct color-block contact are needed. Check adjacent steps, dithering, local relighting and shared ramps. Metal, cloth and skin each have their own light/dark width; save the strongest contrast for the focal point.
- [Motion and turns](references/motion.md) (`motion`). For multi-direction sheets, walk the left/right edges from front to back and check when paired features, coat panels and waist ornaments are hidden or reappear. For continuous motion, track the dominant hand, grip point, wrist turn, weight transfer and contact moment, then cloth and hair lag. Check real duration and loop seams.
- [Props, icons and materials](references/materials.md) (`materials`). Find the grip, joint and working end first. Shape paired structures along the symmetry axis first; calibrate oblique views by perspective, keeping design quirks such as a beveled blade. Light each side separately by the light direction, then check side by side in the real slot.
- [Nature and effects](references/nature.md) (`nature`). Find the source of water reflections and follow one cross-frame change along wind or flow. Separate motion trails from hit feedback, and judge back in the actual background.
- [Perspective and isometric](references/projection.md) (`projection`). Move top-down positions into the target camera, infer perspective from multiple parallel edges, and check axis steps, endpoints, mounting faces and ground contact points.
- [Scenes and tiles](references/scenes.md) (`scenes`). Read characters and paths first. Check seams on single-tile auto-tiling; check adjacency, repetition and misleading footholds on mixed tiles.

## When to stop

After blocking, look at the silhouette; after values, look in grayscale; after detail, return to original color, actual size and the real use context. Zoom in to place pixels, zoom out to decide. Alternate with the original: if the improvement is unclear, breaks another reading or exceeds scope, take that stroke back. Report only art and color counts you actually checked; mark unverified fixes as suggestions.

---

English condensed edition for MCP clients. The full reference texts are in Simplified Chinese (`plugins/agent-skill/references/`).
