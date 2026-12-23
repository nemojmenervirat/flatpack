// All dimensions in mm.
// Convention: sizes are [width, depth, height] = [x, y, z]; z is UP.
// Positions are the min corner of a box. The viewer converts to three.js
// coordinates (y-up) at render time — everything here stays in data space.
//
// Rotations are limited to 0/90/180/270 degrees around the vertical axis,
// counterclockwise viewed from above, pivoting on the piece's local origin.
// Because of that, every box stays axis-aligned and all placement math is
// simple AABB (min/max corner) arithmetic.

const EPS = 0.5; // mm — touching faces don't count as overlap

export function aabbOf(pos, size) {
  return {
    min: [pos[0], pos[1], pos[2]],
    max: [pos[0] + size[0], pos[1] + size[1], pos[2] + size[2]],
  };
}

function rotXY([x, y], rot) {
  switch (((rot % 360) + 360) % 360) {
    case 90:
      return [-y, x];
    case 180:
      return [-x, -y];
    case 270:
      return [y, -x];
    default:
      return [x, y];
  }
}

// World-space AABB of a piece-local box under a placement {pos, rot}.
export function placeBox(local, placement) {
  const rot = placement.rot || 0;
  const [ax, ay] = rotXY([local.min[0], local.min[1]], rot);
  const [bx, by] = rotXY([local.max[0], local.max[1]], rot);
  const [px, py, pz] = placement.pos;
  return {
    min: [Math.min(ax, bx) + px, Math.min(ay, by) + py, local.min[2] + pz],
    max: [Math.max(ax, bx) + px, Math.max(ay, by) + py, local.max[2] + pz],
  };
}

// Frame of a door / flap front. Fronts face local -y by default; a part may set
// "face": "+x" | "-x" | "+y" for a side-facing front (an L-shaped kitchen has
// runs whose fronts open toward different walls). Everything downstream works
// in the front's canonical frame - facing -y, width along x, origin at the left
// end (seen from the front) of the back plane - and turns it by `alpha` (CCW
// degrees) about `origin` to land in piece space:
//   w, t, h, z0   width along the face, thickness, height, bottom z
//   hingeLeft     explicit "hinge": "left" | "right" (seen from the front) wins,
//                 else the edge farther from the piece bbox centre
//   toLocal(box)  a piece-local AABB expressed in the canonical frame
export const FACE_ANGLE = { '-y': 0, '+x': 90, '+y': 180, '-x': 270 };
export function frontFrame(part, bbox) {
  const face = FACE_ANGLE[part.face] !== undefined ? part.face : '-y';
  const alpha = FACE_ANGLE[face];
  const [p0, p1, z0] = part.pos;
  const [s0, s1, h] = part.size;
  const sideways = alpha === 90 || alpha === 270;
  const w = sideways ? s1 : s0;
  const t = sideways ? s0 : s1;
  const origin = {
    '-y': [p0, p1 + s1],
    '+x': [p0, p1],
    '+y': [p0 + s0, p1],
    '-x': [p0 + s0, p1 + s1],
  }[face];
  const toLocalPt = ([x, y]) => rotXY([x - origin[0], y - origin[1]], -alpha);
  const toLocal = (box) => {
    const a = toLocalPt(box.min);
    const b = toLocalPt(box.max);
    return {
      min: [Math.min(a[0], b[0]), Math.min(a[1], b[1]), box.min[2]],
      max: [Math.max(a[0], b[0]), Math.max(a[1], b[1]), box.max[2]],
    };
  };
  let hingeLeft = true;
  if (part.hinge) hingeLeft = part.hinge === 'left';
  else if (bbox) {
    const c = toLocalPt([(bbox.min[0] + bbox.max[0]) / 2, (bbox.min[1] + bbox.max[1]) / 2]);
    hingeLeft = w / 2 < c[0];
  }
  return { face, alpha, origin, w, t, h, z0, hingeLeft, toLocal, toLocalPt };
}

// Local bounding box of a piece: union of its parts, or its plain size.
export function pieceLocalBBox(piece) {
  if (piece.parts && piece.parts.length) {
    const boxes = piece.parts.map((p) => aabbOf(p.pos, p.size));
    return {
      min: [0, 1, 2].map((i) => Math.min(...boxes.map((b) => b.min[i]))),
      max: [0, 1, 2].map((i) => Math.max(...boxes.map((b) => b.max[i]))),
    };
  }
  return aabbOf([0, 0, 0], piece.size);
}

// Clearance zones as piece-local boxes adjacent to the bbox.
// "front" is the -y side (where drawer fronts / doors face), "back" is +y,
// "left" is -x, "right" is +x. Values are mm of free space required. A piece
// whose fronts don't all share one bbox side (an L-shaped kitchen) lists
// explicit boxes instead: "zones": [{ "name", "pos", "size" }] in local mm.
export function clearanceLocalBoxes(piece) {
  const c = piece.clearance || {};
  const bb = pieceLocalBBox(piece);
  const out = [];
  for (const z of c.zones || []) {
    const b = aabbOf(z.pos, z.size);
    out.push({ side: z.name || 'zone', min: b.min, max: b.max });
  }
  if (c.front)
    out.push({
      side: 'front',
      min: [bb.min[0], bb.min[1] - c.front, bb.min[2]],
      max: [bb.max[0], bb.min[1], bb.max[2]],
    });
  if (c.back)
    out.push({
      side: 'back',
      min: [bb.min[0], bb.max[1], bb.min[2]],
      max: [bb.max[0], bb.max[1] + c.back, bb.max[2]],
    });
  if (c.left)
    out.push({
      side: 'left',
      min: [bb.min[0] - c.left, bb.min[1], bb.min[2]],
      max: [bb.min[0], bb.max[1], bb.max[2]],
    });
  if (c.right)
    out.push({
      side: 'right',
      min: [bb.max[0], bb.min[1], bb.min[2]],
      max: [bb.max[0] + c.right, bb.max[1], bb.max[2]],
    });
  return out;
}

// Everything solid at body height that blocks a first-person walk: walls
// (lintels above the head drop out), the entrance door opening (a "closed
// front door") and every placed furniture part box. Inner room doors are not
// obstacles - the walker (or the tour) passes through them.
// Skirting boards ("lajsne"): apartment.skirting = { height, thickness, color? }
// puts a strip along every wall face that bounds a room (rooms.json rects),
// broken at door openings (the walls are already split there) and cut away
// along the whole footprint of any placed piece that stands against that wall
// down at floor level — behind a wardrobe the skirting is removed, not notched
// around. placed = fitReport().placed. Pure; returns [{ name, box }] in mm.
export function skirtingStrips(apartment, rooms, placed = []) {
  const sk = apartment?.skirting;
  const list = rooms?.rooms || rooms;
  if (!sk || !Array.isArray(list)) return [];
  const H = sk.height ?? 100;
  const T = sk.thickness ?? 12;
  const walls = (apartment.walls || []).filter((w) => w.pos[2] <= 0).map((w) => aabbOf(w.pos, w.size));
  const out = [];
  for (const room of list) {
    for (const r of room.rects || []) {
      const [x0, y0] = r.pos;
      const [x1, y1] = [x0 + r.size[0], y0 + r.size[1]];
      const edges = [
        { name: 'south', along: 0, lo: x0, hi: x1, strip: (a, b) => ({ min: [a, y0, 0], max: [b, y0 + T, H] }), outside: { min: [x0, y0 - 1, 0], max: [x1, y0, H] } },
        { name: 'north', along: 0, lo: x0, hi: x1, strip: (a, b) => ({ min: [a, y1 - T, 0], max: [b, y1, H] }), outside: { min: [x0, y1, 0], max: [x1, y1 + 1, H] } },
        { name: 'west', along: 1, lo: y0, hi: y1, strip: (a, b) => ({ min: [x0, a, 0], max: [x0 + T, b, H] }), outside: { min: [x0 - 1, y0, 0], max: [x0, y1, H] } },
        { name: 'east', along: 1, lo: y0, hi: y1, strip: (a, b) => ({ min: [x1 - T, a, 0], max: [x1, b, H] }), outside: { min: [x1, y0, 0], max: [x1 + 1, y1, H] } },
      ];
      for (const e of edges) {
        // where a wall stands right outside this edge
        let spans = walls
          .filter((w) => overlaps(w, e.outside))
          .map((w) => [Math.max(e.lo, w.min[e.along]), Math.min(e.hi, w.max[e.along])])
          .filter(([a, b]) => b - a > 0);
        // minus every piece whose parts reach into the strip
        const full = e.strip(e.lo, e.hi);
        for (const p of placed) {
          if (!p.partBoxes.some((pb) => overlaps(pb, full))) continue;
          const [c, d] = [p.bbox.min[e.along], p.bbox.max[e.along]];
          spans = spans.flatMap(([a, b]) => {
            if (d <= a || c >= b) return [[a, b]];
            const keep = [];
            if (c > a) keep.push([a, c]);
            if (d < b) keep.push([d, b]);
            return keep;
          });
        }
        for (const [a, b] of spans) if (b - a >= T) out.push({ name: `skirting ${room.name} ${e.name}`, box: e.strip(a, b) });
      }
    }
  }
  return out;
}

export function walkObstacles(apartment, placed, zlo, zhi) {
  const atBody = (b) => b.min[2] < zhi && b.max[2] > zlo;
  return [
    ...apartment.walls.map((w) => aabbOf(w.pos, w.size)),
    ...(apartment.openings || [])
      .filter((o) => o.style === 'entrance')
      .map((o) => aabbOf(o.pos, o.size)),
    ...placed.flatMap((p) => p.partBoxes),
  ].filter(atBody);
}

// First-person walk collision: slide a circular body (radius mm) in the XY
// plane from pos by delta against world AABBs (pre-filtered to body height by
// the caller). Tries the full move, then each axis alone, so the body slides
// along obstacles instead of sticking to them. Circle-vs-box is approximated
// by expanding each box by the radius (square corners — fine at 200mm scale).
// A body already inside an expanded box (the slimmer tour body squeezed through
// a gap, then the user took over) may move out of it, never deeper in.
export function walkMove(pos, delta, boxes, radius) {
  return slide(pos, delta, boxes, radius);
}

// One collision step for a point body of any dimension: the full move, else
// the axes one after the other, keeping those that are free.
function slide(from, delta, boxes, radius) {
  // how deep p sits inside a box grown by radius (<= 0: outside)
  const depth = (b, p) => Math.min(...p.map((v, a) => Math.min(v - b.min[a], b.max[a] - v) + radius));
  const to = from.map((v, a) => v + delta[a]);
  const near = boxes.filter((b) => from.every((v, a) => Math.max(v, to[a]) > b.min[a] - radius && Math.min(v, to[a]) < b.max[a] + radius));
  const start = near.map((b) => Math.max(0, depth(b, from)));
  const free = (p) => near.every((b, i) => depth(b, p) <= start[i] + 1e-6);
  if (free(to)) return to;
  let p = [...from];
  for (let a = 0; a < from.length; a++) {
    const q = [...p];
    q[a] = to[a];
    if (free(q)) p = q;
  }
  return p;
}

// Everything the overview camera must not enter: walls, windows and furniture.
// Doorways stay open, so it can go from room to room.
export function cameraObstacles(apartment, placed) {
  return [
    ...apartment.walls.map((w) => aabbOf(w.pos, w.size)),
    ...(apartment.openings || []).filter((o) => o.type === 'window' || o.style === 'entrance').map((o) => aabbOf(o.pos, o.size)),
    ...placed.flatMap((p) => p.partBoxes),
  ];
}

// Moves the camera (mm, z up) toward `to` in short steps, so a fast zoom cannot
// jump over a thin wall; it slides along what it meets and stays above minZ.
export function cameraMove(from, to, boxes, radius, minZ) {
  const goal = [to[0], to[1], Math.max(to[2], minZ)];
  const lo = goal.map((v, a) => Math.min(v, from[a]) - radius);
  const hi = goal.map((v, a) => Math.max(v, from[a]) + radius);
  const near = boxes.filter((b) => [0, 1, 2].every((a) => b.max[a] > lo[a] && b.min[a] < hi[a]));
  if (!near.length) return goal;
  const n = Math.max(1, Math.ceil(Math.hypot(...goal.map((v, a) => v - from[a])) / (radius * 0.8)));
  const step = goal.map((v, a) => (v - from[a]) / n);
  let p = from;
  for (let i = 0; i < n; i++) p = slide(p, step, near, radius);
  return p;
}

// The doors (doorGeometry records) a walker at pos heading along delta is about
// to go through, within reach mm.
export function doorsAhead(pos, delta, doors, reach) {
  const len = Math.hypot(...delta);
  if (!len) return [];
  return doors.filter(({ box }) => {
    for (let d = 0; d <= reach; d += 50) {
      const [x, y] = [pos[0] + (delta[0] / len) * d, pos[1] + (delta[1] / len) * d];
      if (x > box.min[0] && x < box.max[0] && y > box.min[1] && y < box.max[1]) return true;
    }
    return false;
  });
}

// Where to look when dropped at pos: straight on if there is room ahead, else
// the most open of the eight directions. Heading = [-sin yaw, cos yaw].
export function openYaw(pos, yaw, boxes, enough = 2000) {
  const clear = (a) => {
    for (let d = 100; d <= 8000; d += 100) {
      const [x, y] = [pos[0] - Math.sin(a) * d, pos[1] + Math.cos(a) * d];
      if (boxes.some((b) => x > b.min[0] && x < b.max[0] && y > b.min[1] && y < b.max[1])) return d;
    }
    return 8000;
  };
  if (clear(yaw) >= enough) return yaw;
  const all = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => yaw + (i * Math.PI) / 4);
  return all.reduce((best, a) => (clear(a) > clear(best) ? a : best));
}

export function overlaps(a, b) {
  return [0, 1, 2].every(
    (i) => a.min[i] < b.max[i] - EPS && b.min[i] < a.max[i] - EPS
  );
}

// A rug: you stand on it and doors pass over it, so it is floor, not furniture.
export const liesFlat = (placed) => placed.bbox.max[2] < 30;

// Full fit report for a scene: resolved placements + list of issues.
// collision = two solid things intersect. warning = something sits inside
// a clearance zone (it fits, but you can't open/use it).
// Collisions are broad-phase bbox first, then confirmed against the actual
// part boxes — so a piece may sit inside another piece's L-notch (a desk
// chair in the knee space) without a false positive.
export function fitReport(scene, piecesById, apartment) {
  const placed = scene.placements.map((pl, i) => {
    const piece = piecesById[pl.piece];
    if (!piece) throw new Error(`Unknown piece id in scene: ${pl.piece}`);
    const bbox = placeBox(pieceLocalBBox(piece), pl);
    return {
      id: i,
      name: pl.label || piece.name,
      placement: pl,
      piece,
      bbox,
      partBoxes: piece.parts?.length
        ? piece.parts.map((p) => placeBox(aabbOf(p.pos, p.size), pl))
        : [bbox],
      // a placement may override the piece's clearance (e.g. wall side differs)
      clearances: clearanceLocalBoxes(
        pl.clearance ? { ...piece, clearance: pl.clearance } : piece
      ).map((c) => ({
        side: c.side,
        box: placeBox(c, pl),
      })),
    };
  });

  const walls = (apartment.walls || []).map((w) => ({
    name: w.name,
    box: aabbOf(w.pos, w.size),
  }));

  const issues = [];
  const collidedIds = new Set();

  const hitsParts = (box, entry) =>
    overlaps(box, entry.bbox) && entry.partBoxes.some((pb) => overlaps(box, pb));

  for (let i = 0; i < placed.length; i++) {
    const a = placed[i];
    for (let j = i + 1; j < placed.length; j++) {
      const b = placed[j];
      if (
        overlaps(a.bbox, b.bbox) &&
        a.partBoxes.some((pa) => hitsParts(pa, b))
      ) {
        issues.push({ level: 'collision', text: `${a.name} overlaps ${b.name}` });
        collidedIds.add(a.id);
        collidedIds.add(b.id);
      }
    }
    for (const w of walls) {
      if (hitsParts(w.box, a)) {
        issues.push({ level: 'collision', text: `${a.name} overlaps wall (${w.name})` });
        collidedIds.add(a.id);
      }
    }
    for (const c of a.clearances) {
      for (const b of placed) {
        if (b !== a && !liesFlat(b) && hitsParts(c.box, b)) {
          issues.push({
            level: 'warning',
            text: `${b.name} blocks ${a.name}'s ${c.side} clearance`,
          });
        }
      }
      for (const w of walls) {
        if (overlaps(c.box, w.box)) {
          issues.push({
            level: 'warning',
            text: `wall (${w.name}) blocks ${a.name}'s ${c.side} clearance`,
          });
        }
      }
    }
  }

  return { placed, issues, collidedIds };
}
