# CLAUDE.md — flatpack

Personal furniture/apartment planner. Furniture and rooms are defined as JSON, rendered
in 3D (react-three-fiber), with computed fit checks and cut lists. Several apartments
can live side by side (one folder each). In the sidebar only Materials is global; the
dropdown and everything under it belong to one flat. See README.md
for the full picture. **Milan doesn't design in 3D — the JSON is the source of truth; the 3D
view is read-only.** When he asks for a new piece or a change, edit the JSON.

## Conventions (do not break these)

- Units: **mm** everywhere.
- Sizes `[width, depth, height]` = `[x, y, z]`, **z up**. Positions = min corner of the box.
- Data space is z-up; three.js is y-up. Conversion happens **only** in `Viewer.jsx`
  (`three.x = x, three.y = z, three.z = -y` — the minus keeps handedness; `+y` would
  mirror the plan). Never leak three.js coordinates into data or geometry code.
- Rotations: only 0/90/180/270 around vertical, CCW from above, pivot at local origin.
  All boxes stay axis-aligned; all placement math is AABB min/max arithmetic in
  `geometry.js`. Don't introduce arbitrary angles without a plan.
- Piece "front" (doors/drawer fronts) faces **−y** locally. Fronts sit at negative y
  (they overlay the carcass). A door/flap in a combined piece whose run faces another
  way sets `"face": "+x" | "-x" | "+y"` (`frontFrame()` in geometry.js); a door may pin
  its swing with `"hinge": "left" | "right"` (seen from the front). A drawer front may
  also set `"face"`; its box parts are grouped by the front's width/height span and must
  sit behind it (`drawerGroups()` in Viewer.jsx), and it slides out along that face.
  **Carcass parts of such a run (sides, bottom, top, shelves, rails, fillers, worktop)
  need the same `"face"`**: `banding()` uses it to pick the edge that gets the tape.
- Part thickness = smallest dimension; the other two are the cut size (`cutlist.js`).
- Render-only footprint sugar on a part (geometry.js still sees the plain box): `round`
  (corner radii), `cutout` (a hole, piece-local `[x0,y0,x1,y1]`), `notch` (an edge
  notch, same format — an L-shaped worktop stays one cut part), `disc` (a cylinder
  along the thinnest axis, or `"disc": "x" | "y" | "z"` to pin it: standing jars), `soft`
  (bedding: `"pillow" | "cushion" | "roll" | "mattress" | "duvet"`, a soft body
  filling the box; `fabric: "weave" | "quilt"` textures it), `grain: true` (wood grain
  along the longest side), and the shapes in `src/shapes.js`, all filling the part's box:
  `loft` (tapered leg between a `bottom` and a `top` rectangle), `pad` (rounded slab:
  seat, chair back, table top), `star` (office-chair base), `bar` (round bar handle on two posts). On a door
  leaf: `"profile": "arch"` (routed arch groove on the face) and `"handle": "knob"`
  (round knob instead of the bar handle; counted as a knob in the hardware list).
  Any front may set `"handleColor": "#hex"` for its bar or knob (default brushed grey).
- Boards are 2800 × 2070: no cut part longer than 2790 or wider than 2060 (worktops:
  4100 × 600). Runs are built from separate cabinets, never one long carcass — see
  "Kitchen build rules" in README.md before touching kitchen.json.

## Files

- `src/geometry.js` — AABB math, placement, clearances, fit report. Pure functions, no three.js.
- `src/shapes.js` — meshes for the render-only shapes (`loft`, `pad`, `star`, `bar`). Pure
  arithmetic in mm, z up, no three.js; `LocalShape` in Viewer.jsx draws them.
- `src/cutlist.js` — cut list derivation + CSV export. Pure functions.
- `src/Viewer.jsx` — the only file that knows three.js exists. Lighting is `Lights()`
  with no tone mapping (`flat`), so decors show their registry colour; floor shadows
  are one painted quad per piece (`ContactShadow`), never shadow maps. Flat colour-per-box
  look only: a "realistic" mode (shadows, textures, path tracer) was tried and
  removed because it lagged Milan's machine — don't bring it back unasked.
- `src/App.jsx` — layout, panels.
- `src/tour.js` — scripted first-person tour runner (pure: step kinds, selectors,
  look math, `entranceSpawn()`). Each flat's `tour.js` is its route (waypoints in mm,
  what to open where). After moving a piece or editing a route run
  `node scripts/check-tour.mjs <id>` — it replays the tour against the real obstacle
  boxes and fails on stuck steps. `node scripts/check-areas.mjs <id>` audits rooms.json.
- `src/apartments.js` — the registry. Globs `src/data/apartments/*/` (one folder per
  flat, folder name = id); **nothing is registered by hand**.
- `src/data/apartments/<id>/` — `apartment.json` + `scene.json` (required),
  `rooms.json`, `tour.js` (optional), `pieces/` = every piece the flat places,
  built or bought. **There is no shared catalogue**: each flat owns its own copy of
  a piece (two flats may both have a `dining-chair.json`), so restyling one flat
  never changes another. Ids are unique within a flat.
  `apartment.json` may carry `"electricity"`: the electrical plan as points
  (lights, switches, sockets… — types in README.md), drawn as fittings by the
  ⚡ toggle.
  The current flat is `l2-39`.
- New furniture = new JSON file in the flat's `pieces/`; file name = piece `id`. To
  reuse a piece from another flat, copy the file over.
- `src/data/hardware.json` = bought hardware by part name (product + KM per piece)
  for parts flagged `"hardware": true`. Global, like materials.json.
- `src/materials.js` + `src/data/materials.json` — the real-board registry (Elgrad
  price list + swatch colours). **Generated — never hand-edit materials.json**;
  rebuild with `node scripts/build-materials.mjs`. A piece or part can carry
  `"material": "<decor id>"` instead of a `color`; `partColor()` resolves it.
- `src/MaterialsPanel.jsx` — the ▩ browser for that registry.
- `src/cutplan.js` + `src/CutPlanPanel.jsx` — the ⌗ Cut plan view: several pieces of the flat (placed or
  not) plus loose parts typed in ("3x546x480") as one cut list, nested on boards per
  material (`nesting.js`), drawn board by board. `scripts/cut-plan.mjs` is the same from the
  shell (`--part`), writing a CSV and an SVG per board.
- `scripts/check-pieces.mjs` — audit of every piece: collisions, parts too big for their
  decor's board, overlapping boards, unknown materials, odd front gaps. Run it (or
  `npm run check` for all audits) after editing any piece or scene.
- `scripts/parse-cjenovnik.mjs` — price-list PDF → raw table (word coordinates, not
  `pdftotext -layout`, which drops cells).
- `scripts/lib/apartments.mjs` — node twin of the registry for scripts and ad-hoc
  checks: `listApartments()`, `loadApartment(id)` → apartment, rooms, scene,
  piecesById, tour.

## Rules

- **Do not use the claude-in-chrome browser tools in this project for now.** Verify
  changes with node scripts / `vite build` instead; Milan checks the app himself.

- Plain JavaScript, not TypeScript. Keep dependencies minimal (react, three, fiber, drei —
  nothing heavy without asking).
- Keep `geometry.js` and `cutlist.js` pure (no rendering, no DOM) — they should stay
  trivially testable.
- Never `git commit` or `git push` unless explicitly told to.
- When generating a new piece JSON: parts must not overlap the carcass geometry
  incorrectly, fronts at negative y, include a sensible `clearance`, and verify the
  cut list numbers add up against the outer size.
