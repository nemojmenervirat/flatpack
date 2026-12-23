// Render-only shapes a part can take inside its box: tapered legs, upholstered
// pads, a five-star chair base, a bar handle. Pure arithmetic, no three.js:
// every builder returns { positions, normals, uvs, indices } in part-local mm,
// data space (z up), and Viewer.jsx turns that into a mesh. geometry.js never
// sees any of it - fit checks use the part's plain box, which the shape fills.
//
// On a part (sizes in mm, rectangles [x0, y0, x1, y1] from the part's corner):
//   "loft": { "bottom": rect, "top": rect, "round"?: true, "corner"?: r }
//       straight taper from one footprint to the other: a splayed chair leg
//   "pad": { "radius"?, "edge"?, "bend"?, "lean"? }
//       a slab across its thinnest axis with rounded corners (radius) and a
//       bullnose edge that starts `edge` in from the outline. bend pushes the
//       middle back by that much, lean tips the top back; both are taken out of
//       the box's thin size. Seats, chair backs, table tops.
//   "star": true    five arms on castors, for an office chair
//   "bar": "-y"     a round bar on two posts, standing off in that direction

const UV_MM = 450; // one texture unit, so grain and weave keep their scale

const mesh = () => ({ positions: [], normals: [], uvs: [], indices: [] });
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (v) => {
  const l = Math.hypot(...v) || 1;
  return v.map((x) => x / l);
};

function vertex(m, p, n, uv) {
  m.positions.push(...p);
  m.normals.push(...n);
  m.uvs.push(...uv);
  return m.positions.length / 3 - 1;
}

// Outline of a section, counter-clockwise: { at, c: centre, h: half size, r:
// corner radii per axis }. steps = segments per corner.
function outline({ c, h, r }, steps) {
  const pts = [];
  [[1, 1], [-1, 1], [-1, -1], [1, -1]].forEach(([sx, sy], q) => {
    for (let i = 0; i <= steps; i++) {
      const a = (q + i / steps) * (Math.PI / 2);
      const n = [Math.cos(a), Math.sin(a)];
      pts.push({ p: [c[0] + sx * (h[0] - r[0]) + n[0] * r[0], c[1] + sy * (h[1] - r[1]) + n[1] * r[1]], n });
    }
  });
  return pts;
}

// A closed solid between two sections, along w from origin o; u and v span the
// section plane (u x v = w).
function addLoft(m, s0, s1, { o = [0, 0, 0], u = [1, 0, 0], w = [0, 0, 1], steps = 6 } = {}) {
  const v = cross(w, u);
  const at = ([x, y], z) => [0, 1, 2].map((k) => o[k] + u[k] * x + v[k] * y + w[k] * z);
  const dir = ([x, y]) => [0, 1, 2].map((k) => u[k] * x + v[k] * y);
  const rings = [s0, s1].map((s) => ({ s, pts: outline(s, steps) }));
  const n = rings[0].pts.length;
  const len = Math.abs(s1.at - s0.at);
  const side = rings.map(({ s, pts }, k) => pts.map((q, i) => vertex(m, at(q.p, s.at), dir(q.n), [(k * len) / UV_MM, (i / n) * ((4 * (s0.h[0] + s0.h[1])) / UV_MM)])));
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    m.indices.push(side[0][i], side[0][j], side[1][j], side[0][i], side[1][j], side[1][i]);
  }
  rings.forEach(({ s, pts }, k) => {
    const nrm = w.map((x) => (k ? x : -x));
    const cap = pts.map((q) => vertex(m, at(q.p, s.at), nrm, [q.p[0] / UV_MM, q.p[1] / UV_MM]));
    for (let i = 1; i + 1 < n; i++) m.indices.push(cap[0], ...(k ? [cap[i], cap[i + 1]] : [cap[i + 1], cap[i]]));
  });
}

const disc = (r, at, c = [0, 0]) => ({ at, c, h: [r, r], r: [r, r] });

function loft([, , h], { bottom, top, round = false, corner = 4 }) {
  const m = mesh();
  const section = ([x0, y0, x1, y1], at) => {
    const half = [(x1 - x0) / 2, (y1 - y0) / 2];
    return { at, c: [(x0 + x1) / 2, (y0 + y1) / 2], h: half, r: half.map((v) => (round ? v : Math.min(corner, v))) };
  };
  addLoft(m, section(bottom, 0), section(top, h), { steps: round ? 6 : 2 });
  return m;
}

// Sample positions across a side of length L as fractions: dense in the edge
// band, fair over the corner radius, sparse in the flat middle.
function samples(L, edge, radius) {
  const d = [];
  for (let i = 0; i <= 4; i++) d.push(edge * (1 - Math.cos((i / 4) * (Math.PI / 2))));
  // even steps of angle around the corner, so a big radius stays round
  const arc = Math.max(7, Math.min(14, Math.round(radius / 20)));
  for (let i = 1; i <= arc; i++) d.push(radius * (1 - Math.cos((i / arc) * (Math.PI / 2))));
  d.sort((p, q) => p - q);
  for (let i = d.length - 1; i > 0; i--) if (d[i] - d[i - 1] < 0.6) d.splice(i, 1);
  const last = d[d.length - 1];
  const half = d.filter((x) => x < L / 2 - 0.01);
  for (let i = 1; i < 3 && last < L / 2; i++) half.push(last + ((L / 2 - last) * i) / 3);
  return [...half.map((x) => x / L), 0.5, ...half.map((x) => 1 - x / L).reverse()];
}

function pad(size, { radius = 0, edge = 10, bend = 0, lean = 0 }) {
  const m = mesh();
  const thin = size.indexOf(Math.min(...size));
  const [a, b] = [0, 1, 2].filter((k) => k !== thin); // width, height of the slab
  const [W, H, T] = [size[a], size[b], size[thin] - bend - lean];
  const r = Math.min(radius, W / 2 - 1, H / 2 - 1);
  const e = Math.min(edge, W / 2, H / 2);
  const flip = thin === 1; // (x, z, y) is a left-handed frame
  const cols = samples(W, e, r);
  const rows = samples(H, e, r);
  // how far a point is inside the rounded outline
  const inside = (x, y) => {
    const q = [Math.abs(x - W / 2) - (W / 2 - r), Math.abs(y - H / 2) - (H / 2 - r)];
    return r - Math.hypot(Math.max(q[0], 0), Math.max(q[1], 0)) - Math.min(Math.max(q[0], q[1]), 0);
  };
  const grain = W >= H ? (x, y) => [x / UV_MM, y / UV_MM] : (x, y) => [y / UV_MM, x / UV_MM];
  const grids = [1, -1].map((s) =>
    rows.map((fy) => {
      const y = fy * H;
      const dy = Math.min(y, H - y);
      const inset = dy < r ? r - Math.sqrt(Math.max(0, r * r - (r - dy) ** 2)) : 0;
      return cols.map((fx) => {
        const x = inset + fx * (W - 2 * inset);
        const k = 1 - Math.min(1, Math.max(0, inside(x, y)) / e);
        const p = [0, 0, 0];
        p[a] = x;
        p[b] = y;
        p[thin] = T / 2 + bend * (1 - ((2 * x) / W - 1) ** 2) + (lean * y) / H + (s * T * Math.sqrt(1 - k * k)) / 2;
        return vertex(m, p, [0, 0, 0], grain(x, y));
      });
    })
  );
  const P = (i) => m.positions.slice(i * 3, i * 3 + 3);
  const sum = (i, n) => n.forEach((v, k) => (m.normals[i * 3 + k] += v));
  grids.forEach((g, side) => {
    const swap = (side === 1) !== flip;
    for (let j = 0; j + 1 < rows.length; j++)
      for (let i = 0; i + 1 < cols.length; i++) {
        const q = [g[j][i], g[j][i + 1], g[j + 1][i + 1], g[j + 1][i]];
        if (swap) q.reverse();
        for (const t of [[q[0], q[1], q[2]], [q[0], q[2], q[3]]]) {
          const [A, B, C] = t.map(P);
          const n = cross(B.map((v, k) => v - A[k]), C.map((v, k) => v - A[k])); // area weighted
          t.forEach((v) => sum(v, n));
          m.indices.push(...t);
        }
      }
  });
  // front and back meet at the rim: one normal there, so the edge reads round
  for (let j = 0; j < rows.length; j++)
    for (let i = 0; i < cols.length; i++) {
      if (j && i && j < rows.length - 1 && i < cols.length - 1) continue;
      const [f, k] = [grids[0][j][i], grids[1][j][i]];
      const n = [0, 1, 2].map((c) => m.normals[f * 3 + c] + m.normals[k * 3 + c]);
      for (const v of [f, k]) n.forEach((x, c) => (m.normals[v * 3 + c] = x));
    }
  for (let i = 0; i < m.normals.length; i += 3) unit(m.normals.slice(i, i + 3)).forEach((v, k) => (m.normals[i + k] = v));
  return m;
}

function star([sx, sy, h]) {
  const m = mesh();
  const R = Math.min(sx, sy) / 2;
  const c = [sx / 2, sy / 2];
  const wheel = 25; // castor radius
  const up = [0, 0, 1];
  addLoft(m, disc(34, 2 * wheel), disc(28, h), { o: [c[0], c[1], 0] });
  for (let i = 0; i < 5; i++) {
    const a = Math.PI / 2 + (i * 2 * Math.PI) / 5;
    const out = [Math.cos(a), Math.sin(a), 0];
    const across = cross(up, out);
    const mid = (r, z) => [c[0] + out[0] * r, c[1] + out[1] * r, z];
    addLoft(m, { at: 15, c: [0, 0], h: [21, 14], r: [6, 6] }, { at: R - wheel + 8, c: [0, -4], h: [13, 7], r: [5, 5] }, { o: mid(0, h - 28), u: across, w: out, steps: 3 });
    addLoft(m, disc(7, 0), disc(7, h - 36 - wheel), { o: mid(R - wheel, wheel), steps: 3 });
    addLoft(m, disc(wheel, -20), disc(wheel, 20), { o: mid(R - wheel, wheel), u: out, w: across });
  }
  return m;
}

function bar(size, facing) {
  const m = mesh();
  const pull = 'xyz'.indexOf(facing[1]);
  const sign = facing[0] === '-' ? -1 : 1;
  const long = [0, 1, 2].filter((k) => k !== pull).reduce((p, k) => (size[k] > size[p] ? k : p));
  const cross3 = 3 - pull - long;
  const r = size[cross3] / 2;
  const axis = (k, s = 1) => [0, 1, 2].map((i) => (i === k ? s : 0));
  const base = sign < 0 ? size[pull] : 0; // where it meets the front
  const off = size[pull] - r;
  const o = [0, 0, 0];
  o[cross3] = r;
  o[pull] = base + sign * off;
  addLoft(m, disc(r, 0), disc(r, size[long]), { o, u: axis(cross3), w: axis(long), steps: 4 });
  for (const at of [Math.min(20, size[long] / 4), size[long] - Math.min(20, size[long] / 4)]) {
    const p = [0, 0, 0];
    p[cross3] = r;
    p[long] = at;
    p[pull] = base;
    addLoft(m, disc(r * 0.8, 0), disc(r * 0.8, off), { o: p, u: axis(cross3), w: axis(pull, sign), steps: 3 });
  }
  return m;
}

export const hasShape = (part) => !!(part.loft || part.pad || part.star || part.bar);
export const shapeKey = (part) => JSON.stringify([part.size, part.loft, part.pad, part.star, part.bar]);
export function shapeMesh(part) {
  if (part.loft) return loft(part.size, part.loft);
  if (part.pad) return pad(part.size, part.pad === true ? {} : part.pad);
  if (part.star) return star(part.size);
  return bar(part.size, part.bar);
}
