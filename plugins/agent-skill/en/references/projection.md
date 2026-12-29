# Perspective and Isometric (English Summary)

Condensed English guide. For full detail see the Chinese edition `references/projection.md`.

## Identify the camera from a picture
- Infer camera type (side view, top-down, oblique top-down, isometric) from multiple parallel edges and how the ground plane is drawn.
- Move top-down positions into the target camera; check axis steps, endpoints, mounting faces and ground contact points.

## Isometric integer construction
- Build isometric pixels with integer steps (2:1 or consistent tile axes). Keep one consistent grid so the same object does not drift as it is tiled.
- When the same object drifts across a tile field, check the grid phase and step per tile before redrawing.

## Boxes, devices and surfaces
- From box to device: fix the box construction first, then add details aligned to the same axes.
- Mounting faces: check which face a part is attached to and whether it stays consistent when the camera moves.

## Text and movement along sloped planes
- Lettering and moving parts along slopes must follow the same axis steps as the surface.
- Verify by comparing against the grid overlay; keep pixels outside the requested scope unchanged.
