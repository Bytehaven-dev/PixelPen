# Character Structure and Local Refinement (English Summary)

Condensed English guide. For full detail see the Chinese edition `references/character-refinement.md`.

## Recover the pose from the base draft
- Align to the same view, action and frame on the native grid. Keep the project pivot; calibrate in a comparison view rather than moving the pivot.
- When every part is shifted equally in the same direction, check crop and pivot definitions before drawing anything.

## When a pose reads as a different action
- Read the solid silhouette first: which limb overlaps which, where the gaps are, and which side carries weight.
- Try only the turn, opening or occlusion that separates the two readings. Keep the near edge continuous; stop the far edge at the junction.

## Hands, grip and gear orientation
- Think about what the hand is doing, where the palm faces, and where fingers contact or cover the object.
- When the wrist turns, recheck which face of the held gear becomes visible and which collapses to a narrow edge.
- Keep finger groups merged when context already reads; separate only the group that shows grip or contact.

## From ground placement to gait
- On the ground plane, first fix front/back distance, lateral spacing and the supporting foot for the camera.
- Then place hip, knee and ankle so the leg lengths and bend directions stay consistent across frames.
- Check weight shift and foot contact moment; a foot that slides or flips breaks the walk even if positions look right.

## Proportions and head size
- Estimate head-to-body ratio as standing height (crown to sole) divided by head height (crown to chin), excluding hair ornaments and cast shadow.
- When the head looks large, decide whether the problem is skull size, hair mass or face feature scale before editing.

## Expression and hair
- Start expression from what the character is doing, not from a generic mood.
- Layer hair with few colors: separate mass, light side and shadow side; track hair tie points one by one as the head turns.

## Joint placement and common local fixes
- Shoulder/back looks thick: separate skeleton, sleeve shape and occlusion.
- Arm missing inside a wide sleeve: restore a connected shoulder-elbow-wrist read with one edge or value step.
- Cape, hem and sleeve stuck together: separate with occlusion lines or value steps at the overlaps that matter.
- Shoe reads front/back wrong: fix toe and heel silhouette first.
- Floating weight: check the support line from the supporting foot through hip and shoulders.
- Flattened three-quarter face: recheck far-side cheek and jaw contour, then feature spacing.

## Before finishing
- Compare against the same-view base, check light direction consistency per side, and confirm pixels outside the requested scope are unchanged.
