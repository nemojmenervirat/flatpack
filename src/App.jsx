import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import MaterialsPanel from './MaterialsPanel.jsx';
import CutPlanPanel from './CutPlanPanel.jsx';
import Viewer, { PieceViewer } from './Viewer.jsx';
import { skirtingStrips, fitReport, pieceLocalBBox, placeBox } from './geometry.js';
import { cutList, cutListCsv } from './cutlist.js';
import { partRows, hardwareList, hardwareRows, hardwareCsv, priceEstimate } from './hardware.js';
import { interiorSpaces } from './spaces.js';
import { assemblySteps, stepInstructions } from './assembly.js';
import { apartments, apartmentById } from './apartments.js';

// Rooms are final exact polygons: the flat's rooms.json defines each room as a
// union of axis-aligned rects (pos = min corner [x, y] mm, size = [w, d])
// with walls, stubs and door passages already carved out. Nothing is
// subtracted at runtime — the sidebar groups, m² labels, overlay shapes, and
// outline dimensions all read these rects as-is.
const buildRoomDefs = (rooms) =>
  rooms.map((r) => ({
    name: r.name,
    zones: r.rects.map((rc, i) => ({ name: `${r.name} zone ${i + 1}`, pos: rc.pos, size: rc.size })),
  }));

// Monochrome stroke icons for the side strip — one visual language instead of
// mixed emoji / text glyphs. All 24-unit viewBox, currentColor stroke.
const ICONS = {
  collapse: <path d="M13 6l6 6-6 6M5 6l6 6-6 6" />,
  expand: <path d="M11 6l-6 6 6 6M19 6l-6 6 6 6" />,
  clearance: <path d="M4 8V4h4M16 4h4v4M20 16v4h-4M8 20H4v-4M9 9h6v6H9z" />,
  areas: (
    <>
      <path d="M4 4h16v16H4z" />
      <path d="M8 16l8-8M8 8l2.5 2.5M16 16l-2.5-2.5" />
    </>
  ),
  pieces: <path d="M6 11V5a2 2 0 012-2h8a2 2 0 012 2v6M4 13a2 2 0 012-2h12a2 2 0 012 2v3H4zM6 16v5M18 16v5" />,
  walk: (
    <>
      <circle cx="13" cy="4" r="1.8" />
      <path d="M9.5 21l2-6.5-2.5-1.5v-4l3.5-1.5 2.5 3 3 1M15.5 21l-2.5-6M8 12l-2.5 2" />
    </>
  ),
  tour: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M10 8.5l5.5 3.5-5.5 3.5z" />
    </>
  ),
  materials: <path d="M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z" />,
  cutplan: <path d="M3 5h18v14H3zM3 12h18M9 5v7M15 12v7" />,
  electricity: <path d="M13 2L4 14h7l-1 8 9-12h-7z" />,
  home: <path d="M3 11l9-8 9 8M5 10v10h5v-6h4v6h5V10" />,
  building: <path d="M3 21h18M5 21V4h9v17M14 9h5v12M8 8h2M8 12h2M8 16h2M16.5 13h.01M16.5 17h.01" />,
  plan: <path d="M3 3h18v18H3zM3 12h9M12 3v9M12 12v9M12 12h9M15 21v-4" />,
};

const Icon = ({ name }) => (
  <svg
    className="ico"
    viewBox="0 0 24 24"
    width="16"
    height="16"
    fill="none"
    stroke="currentColor"
    strokeWidth="1.7"
    strokeLinecap="round"
    strokeLinejoin="round"
    aria-hidden="true"
  >
    {ICONS[name]}
  </svg>
);

// One side-menu row: icon + label when the menu is expanded, icon only (with a
// fly-out tooltip) when collapsed — the CSS hides `.lbl` in the collapsed strip.
const MenuBtn = ({ icon, label, tip, className = '', onClick }) => (
  <button className={className} data-tip={tip} onClick={onClick}>
    <Icon name={icon} />
    <span className="lbl">{label}</span>
  </button>
);

const roomAt = (roomDefs, x, y) => {
  const room = roomDefs.find((r) =>
    r.zones.some(
      (z) => x >= z.pos[0] && x <= z.pos[0] + z.size[0] && y >= z.pos[1] && y <= z.pos[1] + z.size[1]
    )
  );
  return room ? room.name : 'Elsewhere';
};

// The 3D overlay is the room polygon eroded by AREA_PAD: a band along every
// boundary edge (extended past its ends to cover corners) is subtracted from the
// room rects, so the slab keeps an exact gap to walls with no seam pinholes.
// The m² values use the un-padded rects — padding is presentation only.
// Default inset of the room-area overlay from its boundary (mm): 0, the plates
// touch the plastered wall faces. An apartment can override it with "areaPad"
// in apartment.json.
const AREA_PAD = 0;
const AREA_EPS = 0.5;

// rectangle difference: b minus c, as up to 4 rects
const cutBox = (b, c) => {
  const [bx0, by0, bx1, by1] = b;
  const [cx0, cy0, cx1, cy1] = c;
  if (cx0 >= bx1 - AREA_EPS || cx1 <= bx0 + AREA_EPS || cy0 >= by1 - AREA_EPS || cy1 <= by0 + AREA_EPS)
    return [b];
  const out = [];
  if (cy1 < by1 - AREA_EPS) out.push([bx0, cy1, bx1, by1]);
  if (cy0 > by0 + AREA_EPS) out.push([bx0, by0, bx1, cy0]);
  const my0 = Math.max(by0, cy0);
  const my1 = Math.min(by1, cy1);
  if (cx0 > bx0 + AREA_EPS) out.push([bx0, my0, cx0, my1]);
  if (cx1 < bx1 - AREA_EPS) out.push([cx1, my0, bx1, my1]);
  return out;
};

const cutAll = (boxes, cutters) => {
  let out = boxes;
  for (const c of cutters) out = out.flatMap((b) => cutBox(b, c));
  return out;
};

// A boundary edge as its exclusion band: pad deep toward the room interior,
// extended pad past both ends so corner squares are covered too.
const edgeBand = (e, pad) => {
  const lo = e.from - pad;
  const hi = e.to + pad;
  if (e.axis === 'v')
    return e.inward === 1 ? [e.coord, lo, e.coord + pad, hi] : [e.coord - pad, lo, e.coord, hi];
  return e.inward === 1 ? [lo, e.coord, hi, e.coord + pad] : [lo, e.coord - pad, hi, e.coord];
};

// Outline edges of a set of non-overlapping rects (the room's NET shape, so
// notches cut by stub walls, shafts, and doorways are part of the boundary):
// for every rect side, subtract the intervals where another rect of the set
// continues (interior seams), then merge collinear touching pieces into
// single lines. Each line gets one length label on the overlay.
const roomEdges = (zones) => {
  const segs = [];
  for (const f of zones) {
    const [x0, y0] = f.pos;
    const [x1, y1] = [x0 + f.size[0], y0 + f.size[1]];
    const sides = [
      { axis: 'v', coord: x0, from: y0, to: y1, inward: 1 }, // west
      { axis: 'v', coord: x1, from: y0, to: y1, inward: -1 }, // east
      { axis: 'h', coord: y0, from: x0, to: x1, inward: 1 }, // south
      { axis: 'h', coord: y1, from: x0, to: x1, inward: -1 }, // north
    ];
    for (const s of sides) {
      let pieces = [[s.from, s.to]];
      for (const g of zones) {
        if (g === f) continue;
        const [gx0, gy0] = g.pos;
        const [gx1, gy1] = [gx0 + g.size[0], gy0 + g.size[1]];
        const touches =
          s.axis === 'v'
            ? Math.abs((s.inward === 1 ? gx1 : gx0) - s.coord) < AREA_EPS
            : Math.abs((s.inward === 1 ? gy1 : gy0) - s.coord) < AREA_EPS;
        if (!touches) continue;
        const c0 = s.axis === 'v' ? gy0 : gx0;
        const c1 = s.axis === 'v' ? gy1 : gx1;
        pieces = pieces.flatMap(([a, b]) => {
          const i0 = Math.max(a, c0);
          const i1 = Math.min(b, c1);
          if (i1 - i0 <= AREA_EPS) return [[a, b]];
          const rest = [];
          if (i0 - a > AREA_EPS) rest.push([a, i0]);
          if (b - i1 > AREA_EPS) rest.push([i1, b]);
          return rest;
        });
      }
      for (const [a, b] of pieces) segs.push({ axis: s.axis, coord: s.coord, from: a, to: b, inward: s.inward });
    }
  }
  const byLine = new Map();
  for (const s of segs) {
    const key = `${s.axis}|${s.coord}|${s.inward}`;
    if (!byLine.has(key)) byLine.set(key, []);
    byLine.get(key).push(s);
  }
  const edges = [];
  for (const list of byLine.values()) {
    list.sort((a, b) => a.from - b.from);
    let cur = { ...list[0] };
    for (const s of list.slice(1)) {
      if (s.from - cur.to < AREA_EPS) cur.to = Math.max(cur.to, s.to);
      else {
        edges.push(cur);
        cur = { ...s };
      }
    }
    edges.push(cur);
  }
  return edges;
};

const computeRoomAreas = (roomDefs, pad = AREA_PAD) => {
  const rows = roomDefs
    .filter((r) => r.zones.length > 0)
    .map(({ name, zones }) => {
      const edges = roomEdges(zones);
      const boxes = zones.map((z) => [z.pos[0], z.pos[1], z.pos[0] + z.size[0], z.pos[1] + z.size[1]]);
      const eroded = pad > 0 ? cutAll(boxes, edges.map((e) => edgeBand(e, pad))) : boxes;
      return {
        label: name,
        m2: zones.reduce((n, z) => n + z.size[0] * z.size[1], 0) / 1e6,
        rects: eroded.map((b, i) => ({
          name: `${name}#${i}`,
          pos: [b[0], b[1]],
          size: [b[2] - b[0], b[3] - b[1]],
        })),
        // label everything except micro-slivers
        edges: edges.filter((e) => e.to - e.from > 40),
        anchor: zones.reduce((a, b) => (a.size[0] * a.size[1] >= b.size[0] * b.size[1] ? a : b)),
      };
    });
  return { rows, total: rows.reduce((n, r) => n + r.m2, 0) };
};

const computePieceGroups = ({ scene, piecesById }, roomDefs) => {
  const byRoom = new Map();
  for (const pl of scene.placements) {
    const piece = piecesById[pl.piece];
    if (!piece) continue;
    const bb = placeBox(pieceLocalBBox(piece), pl);
    const room = roomAt(roomDefs, (bb.min[0] + bb.max[0]) / 2, (bb.min[1] + bb.max[1]) / 2);
    const counts = byRoom.get(room) || new Map();
    counts.set(pl.piece, (counts.get(pl.piece) || 0) + 1);
    byRoom.set(room, counts);
  }
  for (const id of Object.keys(piecesById))
    if (![...byRoom.values()].some((c) => c.has(id))) {
      const counts = byRoom.get('Unplaced') || new Map();
      counts.set(id, 0);
      byRoom.set('Unplaced', counts);
    }
  return [...roomDefs.map((r) => r.name), 'Elsewhere', 'Unplaced']
    .filter((label) => byRoom.has(label))
    .map((label) => ({
      label,
      items: [...byRoom.get(label)]
        .map(([id, count]) => ({ id, count, name: piecesById[id].name }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    }));
};

// Everything derived from one apartment's data, computed once per switch.
const deriveApartment = (apt) => {
  const roomDefs = buildRoomDefs(apt.rooms);
  const report = fitReport(apt.scene, apt.piecesById, apt.apartment);
  return {
    roomAreas: computeRoomAreas(roomDefs, apt.apartment.areaPad ?? AREA_PAD),
    pieceGroups: computePieceGroups(apt, roomDefs),
    report,
    skirting: skirtingStrips(apt.apartment, apt.rooms, report.placed),
  };
};

// view + toggles survive a refresh
const lsGet = (key, fallback) => {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : JSON.parse(v);
  } catch {
    return fallback;
  }
};
const lsSet = (key, value) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* private mode etc. — the app just won't remember */
  }
};

const m = (mm) => (mm >= 1000 ? `${(mm / 1000).toFixed(2)} m` : `${mm} mm`);

// Shop notation: how many edges to band on the length and on the width; the
// band thickness is its own column (metres only matter for the cost estimate).
const bandingText = (b) => (b.L + b.W === 0 ? '—' : `${b.L} L + ${b.W} W`);
const bandMmText = (b) => (b.L + b.W === 0 || b.tape == null ? '—' : `${b.tape}`);
const km = (v) => v.toFixed(2);

// Bought pieces aren't cut from boards — the parts only model how the thing
// looks. All that matters for shopping is the outer size and where it goes.
function BoughtPanel({ piece, scene }) {
  const bb = pieceLocalBBox(piece);
  const [w, d, h] = [0, 1, 2].map((i) => bb.max[i] - bb.min[i]);
  const placed = scene.placements.filter((pl) => pl.piece === piece.id).length;
  return (
    <div className="piece-panel">
      <h1>{piece.name}</h1>
      <p className="muted">bought as-is — nothing to cut or build</p>
      <section>
        <h2>Overall size</h2>
        <p className="size-line">
          {w} × {d} × {h} mm <span className="muted-inline">(width × depth × height)</span>
        </p>
      </section>
      <section>
        <h2>In the plan</h2>
        <p className="size-line">placed {placed}×</p>
      </section>
    </div>
  );
}

function PiecePanel({ piece, piecesById, hoverIndex, onHoverRow, assembly, asmStep, onAsmStep, spaces, hotSpace, onHoverSpace }) {
  const rows = useMemo(() => partRows(piece), [piece]);
  // keep the current assembly step in view while stepping or playing
  const stepRefs = useRef([]);
  useEffect(() => {
    if (asmStep == null) return;
    stepRefs.current[asmStep]?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }, [asmStep]);
  const hw = useMemo(() => hardwareList(piece), [piece]);
  const hwTable = useMemo(() => hardwareRows(piece), [piece]);
  const price = useMemo(() => priceEstimate(piece), [piece]);
  const bandTotal = rows.reduce((n, r) => n + r.banding.length * r.qty, 0);

  const copyCsv = () =>
    navigator.clipboard.writeText(cutListCsv(cutList({ placements: [{ piece: piece.id }] }, piecesById)));
  const copyHardwareCsv = () => navigator.clipboard.writeText(hardwareCsv(piece));

  // overall size of everything that is cut or bought, fronts included
  const bb = pieceLocalBBox(piece);
  const [ow, od, oh] = [0, 1, 2].map((i) => bb.max[i] - bb.min[i]);

  return (
    <div className="piece-panel">
      <h1>{piece.name}</h1>
      <p className="size-line overall">
        {ow} × {od} × {oh} mm <span className="muted-inline">(width × depth × height)</span>
      </p>

      <section>
        <h2>Parts</h2>
        <table className="parts">
          <thead>
            <tr>
              <th>Part</th>
              <th className="num">Cut (mm)</th>
              <th className="num">Thk</th>
              <th className="num">Qty</th>
              <th>Edge band</th>
              <th className="num">Band mm</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => (
              <tr
                key={i}
                className={hoverIndex != null && r.indices.includes(hoverIndex) ? 'hot' : ''}
                onMouseEnter={() => onHoverRow(new Set(r.indices))}
                onMouseLeave={() => onHoverRow(null)}
              >
                <td>{r.name}</td>
                <td className="num">
                  {r.length} × {r.width}
                </td>
                <td className="num">{r.thickness}</td>
                <td className="num">{r.qty}</td>
                <td className="nowrap">{bandingText(r.banding)}</td>
                <td className="num">{bandMmText(r.banding)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="row-between">
          <span className="muted">edge banding total: {m(bandTotal)}</span>
          <button onClick={copyCsv}>Copy cut list CSV</button>
        </div>
      </section>


      {(hw.hingesTotal > 0 || hw.drawers > 0 || hw.shelves > 0 || hw.rails.length > 0 || hw.hooks > 0 || hw.extras.length > 0) && (
        <section>
          <h2>Hardware</h2>
          <table className="parts hardware">
            <thead>
              <tr>
                <th className="num">Qty</th>
                <th>Item</th>
              </tr>
            </thead>
            <tbody>
              {hwTable.rows.map((r, i) => (
                <tr key={i}>
                  <td className="num">{r.qty}</td>
                  <td>
                    {r.name}
                    {(r.detail || r.product) && (
                      <div className="muted-inline">
                        {r.detail}
                        {r.detail && r.product ? ' · ' : ''}
                        {r.product}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="row-between">
            <span className="muted">screws and staples are in the price estimate</span>
            <button onClick={copyHardwareCsv}>Copy hardware CSV</button>
          </div>
        </section>
      )}

      {spaces?.length > 0 && (
        <section>
          <h2>Spaces</h2>
          <p className="muted">clear inside sizes · hover a row to see it in 3D</p>
          <table className="parts spaces">
            <thead>
              <tr>
                <th>Space</th>
                <th className="num">W × D × H (mm)</th>
              </tr>
            </thead>
            <tbody>
              {spaces.map((sp, i) => (
                <tr
                  key={i}
                  className={hotSpace === i ? 'hot' : ''}
                  onMouseEnter={() => onHoverSpace(i)}
                  onMouseLeave={() => onHoverSpace(null)}
                >
                  <td>
                    {sp.name}
                    {sp.note && <div className="muted-inline">{sp.note}</div>}
                  </td>
                  <td className="num nowrap">
                    {sp.clear[0]} × {sp.clear[1]} × {sp.clear[2]}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {assembly && (
      <section>
        <h2>Assembly</h2>
        <p className="muted">
          {assembly.steps.length} steps · click one to see it in 3D
          {asmStep != null && (
            <>
              {' '}
              · <a onClick={() => onAsmStep(null)}>show finished</a>
            </>
          )}
        </p>
        <ol className="asm-steps">
          {assembly.steps.map((st, i) => {
            const ins = stepInstructions(st, piece.parts, assembly.dirs);
            return (
              <li
                key={i}
                ref={(el) => (stepRefs.current[i] = el)}
                className={asmStep === i ? 'current' : asmStep != null && i < asmStep ? 'done' : ''}
                onClick={() => onAsmStep(i)}
                onMouseEnter={() => onHoverRow(new Set(st.parts))}
                onMouseLeave={() => onHoverRow(null)}
              >
                <div className="asm-title">{st.title}</div>
                {st.note && <div className="asm-note">{st.note}</div>}
                <div className="asm-lines">
                  {ins.boards.map((b, k) => (
                    <div key={`b${k}`}>
                      {b.qty} × {b.name} <span className="muted-inline">{b.cut}</span>
                    </div>
                  ))}
                  {ins.hardware.map((h, k) => (
                    <div key={`h${k}`}>
                      {h.drill ? `drill ${h.qty} × ${h.name}` : `+ ${h.qty} × ${h.name} ${h.from}`}
                    </div>
                  ))}
                </div>
              </li>
            );
          })}
        </ol>
      </section>
      )}

      {(price.boardRows.length > 0 || price.unpriced.length > 0) && (
        <section>
          <h2>Price estimate</h2>
          <table className="price">
            <thead>
              <tr>
                <th>Item</th>
                <th className="num">Qty</th>
                <th className="num">Unit</th>
                <th className="num">KM</th>
              </tr>
            </thead>
            <tbody>
              {[
                {
                  label: 'Boards',
                  rows: price.boardRows.map((r) =>
                    r.worktop
                      ? { name: r.material, sub: r.worktop, qty: `${r.meters.toFixed(2)} m`, unit: r.perM, cost: r.cost }
                      : {
                          name: r.material || r.part,
                          sub:
                            (r.material ? `${r.thickness} mm` : `${r.thickness} mm · ${r.reason}`) +
                            (r.tooBig ? ` · ⚠ ${r.tooBig} part${r.tooBig > 1 ? 's' : ''} too big for the board, not in the price` : ''),
                          qty:
                            r.count != null
                              ? `${r.count} × ${r.unit === 'board' ? `board ${r.format[0]} × ${r.format[1]}` : '½ board'} · ${r.m2.toFixed(2)} m² net`
                              : `${r.m2.toFixed(2)} m²`,
                          unit: r.perM2,
                          cost: r.cost,
                        }
                  ),
                },
                {
                  label: 'Edge tape',
                  rows: price.tapeRows.map((r) => ({ name: r.material, qty: `${r.meters.toFixed(1)} m`, unit: r.perM, cost: r.cost })),
                },
                {
                  label: 'Cutting',
                  rows: price.serviceRows
                    .filter((r) => r.kind === 'cutting')
                    .map((r) => ({ name: r.name, qty: `${r.meters.toFixed(1)} m`, unit: r.perM, cost: r.cost })),
                },
                {
                  label: 'Edge banding labour',
                  rows: price.serviceRows
                    .filter((r) => r.kind === 'banding')
                    .map((r) => ({ name: r.name, qty: `${r.meters.toFixed(1)} m`, unit: r.perM, cost: r.cost })),
                },
                {
                  label: 'Hardware',
                  rows: price.hardware.map((h) => ({
                    name: h.name,
                    sub: h.product || (h.price == null ? 'no price yet' : null),
                    qty: `${h.qty} pcs`,
                    unit: h.price,
                    cost: h.cost,
                  })),
                },
              ]
                .filter((g) => g.rows.length)
                .map((g) => (
                  <Fragment key={g.label}>
                    <tr className="group">
                      <td colSpan={4}>{g.label}</td>
                    </tr>
                    {g.rows.map((r, i) => (
                      <tr key={i} className={r.unit == null ? 'unpriced' : ''}>
                        <td>
                          {r.name}
                          {r.sub && <span className="sub"> · {r.sub}</span>}
                        </td>
                        <td className="num">{r.qty}</td>
                        <td className="num">{r.unit != null ? km(r.unit) : '—'}</td>
                        <td className="num">{km(r.cost)}</td>
                      </tr>
                    ))}
                  </Fragment>
                ))}
            </tbody>
          </table>
          <dl className="totals">
            <dt>materials</dt>
            <dd>{price.materialsTotal.toFixed(0)} KM</dd>
            <dt>services</dt>
            <dd>{price.servicesTotal.toFixed(0)} KM</dd>
            {price.hardwareTotal > 0 && (
              <>
                <dt>hardware</dt>
                <dd>{price.hardwareTotal.toFixed(0)} KM</dd>
              </>
            )}
            <dt className="total">total</dt>
            <dd className="total">{price.total.toFixed(0)} KM</dd>
          </dl>
          <p className="muted">boards are bought whole: the parts are nested in strips and the sheets that takes are charged, so offcuts are already in</p>
          {(price.boardRows.some((r) => r.perM2 == null) || price.hardware.some((h) => h.price == null)) && (
            <p className="muted">rows marked — have no price yet and count as 0</p>
          )}
        </section>
      )}
    </div>
  );
}

export default function App() {
  const [apartmentId, setApartmentId] = useState(() => {
    const id = lsGet('flatpack.apartment', apartments[0].id);
    return apartmentById[id] ? id : apartments[0].id;
  });
  const apt = apartmentById[apartmentId];
  const { apartment, scene, piecesById, tour: tourScript } = apt;
  const [view, setView] = useState(() => lsGet('flatpack.view', 'apartment'));
  const [showClearances, setShowClearances] = useState(() => lsGet('flatpack.showClearances', true));
  const [showAreas, setShowAreas] = useState(() => lsGet('flatpack.showAreas', false));
  const [showPieces, setShowPieces] = useState(() => lsGet('flatpack.showPieces', true));
  const [sideOpen, setSideOpen] = useState(() => lsGet('flatpack.sideOpen', true));
  const [cam, setCam] = useState(() => (lsGet('flatpack.cam', 'free') === 'plan' ? 'plan' : 'free')); // 'free' | 'plan'
  const [filter, setFilter] = useState('');
  const [highlight, setHighlight] = useState(null); // Set of part indices (table -> 3D)
  const [hoverIndex, setHoverIndex] = useState(null); // part index (3D -> table)
  const [home, setHome] = useState(0); // counts Overview clicks: each one resets the 3D camera
  const [walk, setWalk] = useState('off'); // 'off' | 'arm' | 'on'
  const [walkSpawn, setWalkSpawn] = useState(null); // { pos:[x,y], yaw } or null = entrance
  const [tourOn, setTourOn] = useState(false); // scripted tour playing inside walk mode
  const [tourCaption, setTourCaption] = useState(null); // current room label from the script
  const stopTour = useCallback(() => setTourOn(false), []);
  const [materialsOpen, setMaterialsOpen] = useState(false);
  const [cutPlanOpen, setCutPlanOpen] = useState(false); // the flat's cut plan: pieces + loose parts nested on boards
  const [asmStep, setAsmStep] = useState(null); // assembly step shown in the piece view, null = finished piece
  const [asmPlay, setAsmPlay] = useState(false);
  const [showSpaces, setShowSpaces] = useState(() => lsGet('flatpack.showSpaces', false)); // single-piece: label the storage spaces
  const [hotSpace, setHotSpace] = useState(null); // space row under the pointer
  const [hideAppliances, setHideAppliances] = useState(() => lsGet('flatpack.hideAppliances', false)); // single-piece: strip oven/sink/hob
  const [showElectricity, setShowElectricity] = useState(() => lsGet('flatpack.showElectricity', false)); // the electrical plan layer

  useEffect(() => lsSet('flatpack.apartment', apartmentId), [apartmentId]);
  useEffect(() => lsSet('flatpack.view', view), [view]);
  useEffect(() => lsSet('flatpack.showClearances', showClearances), [showClearances]);
  useEffect(() => lsSet('flatpack.hideAppliances', hideAppliances), [hideAppliances]);
  useEffect(() => lsSet('flatpack.showSpaces', showSpaces), [showSpaces]);
  useEffect(() => lsSet('flatpack.showAreas', showAreas), [showAreas]);
  useEffect(() => lsSet('flatpack.showPieces', showPieces), [showPieces]);
  useEffect(() => lsSet('flatpack.showElectricity', showElectricity), [showElectricity]);
  useEffect(() => lsSet('flatpack.sideOpen', sideOpen), [sideOpen]);
  useEffect(() => lsSet('flatpack.cam', cam), [cam]);

  const { report, roomAreas, pieceGroups, skirting } = useMemo(() => deriveApartment(apt), [apt]);

  // Whole apartment in the given camera ('plan' = 2D top-down, 'free' = 3D orbit),
  // leaving a piece view, walk mode or the materials browser if needed.
  const showApartment = (mode) => {
    setMaterialsOpen(false);
    setCutPlanOpen(false);
    setView('apartment');
    setWalk('off');
    setCam(mode);
  };

  // Switching flats: back to the whole-apartment view, out of walk mode, filter cleared.
  const switchApartment = (id) => {
    if (!apartmentById[id] || id === apartmentId) return;
    setApartmentId(id);
    setView('apartment');
    setWalk('off');
    setWalkSpawn(null);
    setFilter('');
    setHighlight(null);
    setHoverIndex(null);
  };

  // Which pieces name each decor, so the browser can flag what is already used.
  // The materials browser is apartment-agnostic, so this spans every flat.
  const materialUsage = useMemo(() => {
    const used = {};
    const add = (id, name) => {
      if (!id) return;
      (used[id] = used[id] || []).includes(name) || used[id].push(name);
    };
    for (const a of apartments) {
      const tag = apartments.length > 1 ? ` · ${a.name}` : '';
      for (const p of Object.values(a.piecesById)) {
        add(p.material, p.name + tag);
        for (const part of p.parts || []) add(part.material, p.name + tag);
      }
    }
    return used;
  }, []);

  const piece = view !== 'apartment' ? piecesById[view] : null;
  const spaces = useMemo(() => (piece?.buildable ? interiorSpaces(piece) : []), [piece]);
  useEffect(() => {
    if (view !== 'apartment' && !piecesById[view]) setView('apartment'); // stale localStorage
    if (view !== 'apartment') setWalk('off'); // walk mode only exists in the apartment view
    setAsmStep(null);
    setAsmPlay(false);
  }, [view, piecesById]);

  useEffect(() => {
    if (walk !== 'on') setTourOn(false); // the tour only lives inside walk mode
  }, [walk]);

  // Esc cancels the "click a floor point" arming (WalkControls handles Esc while walking)
  useEffect(() => {
    if (walk !== 'arm') return;
    const onKey = (e) => e.key === 'Escape' && setWalk('off');
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [walk]);

  const copyAllCsv = () => navigator.clipboard.writeText(cutListCsv(cutList(scene, piecesById)));

  // assembly steps of the open piece; playing advances one step every 2.8 s
  const assembly = useMemo(() => (piece?.parts?.length ? assemblySteps(piece) : null), [piece]);
  const asmCount = assembly?.steps.length || 0;
  const gotoStep = (i) => setAsmStep(i);
  useEffect(() => {
    if (!asmPlay || !assembly) return undefined;
    const t = setInterval(() => {
      setAsmStep((st) => {
        const next = st == null ? 0 : st + 1;
        if (next >= asmCount) {
          setAsmPlay(false);
          return asmCount - 1;
        }
        return next;
      });
    }, 2800);
    return () => clearInterval(t);
  }, [asmPlay, assembly, asmCount]);

  return (
    <div className="app">
      <div className={walk === 'arm' && !piece && !materialsOpen && !cutPlanOpen ? 'canvas-pane walk-arm' : 'canvas-pane'}>
        {materialsOpen ? (
          <MaterialsPanel usage={materialUsage} />
        ) : cutPlanOpen ? (
          <CutPlanPanel key={apt.id} apartment={apt} />
        ) : piece ? (
          <PieceViewer
            key={piece.id}
            piece={piece}
            highlight={highlight}
            onHoverPart={setHoverIndex}
            hideAppliances={hideAppliances}
            assembly={asmStep != null && assembly ? { ...assembly, step: asmStep } : null}
            spaces={spaces}
            showSpaces={showSpaces}
            hotSpace={hotSpace}
          />
        ) : (
          <Viewer
            key={apt.id}
            apartment={apartment}
            report={report}
            showClearances={showClearances}
            showAreas={showAreas}
            showPieces={showPieces}
            areas={roomAreas.rows}
            skirting={skirting}
            onSelectPiece={setView}
            cam={walk === 'off' ? cam : 'free'}
            home={home}
            walk={walk}
            walkSpawn={walkSpawn}
            onWalkEnter={(spawn) => {
              setWalkSpawn(spawn);
              setWalk('on');
            }}
            onWalkExit={() => setWalk('off')}
            tour={tourOn ? tourScript : null}
            onTourEnd={stopTour}
            onTourCaption={setTourCaption}
            showElectricity={showElectricity}
          />
        )}

        {!materialsOpen && !cutPlanOpen && !piece && walk === 'arm' && (
          <div className="walk-chip">
            <span>click a floor point to drop in</span>
            <button onClick={() => { setWalkSpawn(null); setWalk('on'); }}>start at entrance</button>
            <span className="muted-inline">esc cancels</span>
          </div>
        )}
        {!materialsOpen && !cutPlanOpen && !piece && walk === 'on' && !tourOn && (
          <div className="walk-chip">
            drag to look · scroll or WASD to move · click floor to glide · esc to exit
          </div>
        )}
        {!materialsOpen && !cutPlanOpen && !piece && walk === 'on' && tourOn && (
          <div className="walk-chip tour-chip">
            <span className="tour-cap">{tourCaption || 'Tour'}</span>
            <span className="muted-inline">drag or move to take over · esc exits</span>
            <button onClick={stopTour}>stop tour</button>
          </div>
        )}

        {!materialsOpen && !cutPlanOpen && piece && (
          <div className="piece-chip">
            {assembly && asmStep == null && (
              <button
                title="Build the piece step by step"
                onClick={() => {
                  setAsmStep(0);
                  setAsmPlay(true);
                }}
              >
                ▶ assembly
              </button>
            )}
            {assembly && asmStep != null && (
              <>
                <button disabled={asmStep === 0} onClick={() => { setAsmPlay(false); gotoStep(asmStep - 1); }}>
                  ◀
                </button>
                <span className="asm-cap">
                  {asmStep + 1}/{asmCount} · {assembly.steps[asmStep].title}
                </span>
                <button disabled={asmStep >= asmCount - 1} onClick={() => { setAsmPlay(false); gotoStep(asmStep + 1); }}>
                  ▶
                </button>
                <button
                  className={asmPlay ? 'on' : ''}
                  onClick={() => {
                    if (!asmPlay && asmStep >= asmCount - 1) gotoStep(0); // at the end: play again from the start
                    setAsmPlay((v) => !v);
                  }}
                >
                  {asmPlay ? 'pause' : 'play'}
                </button>
                <button onClick={() => { setAsmPlay(false); gotoStep(null); }}>exit</button>
              </>
            )}
            {spaces.length > 0 && (
              <button
                className={showSpaces ? 'on' : ''}
                title="Label the clear storage spaces: between shelves, under the rail, inside the drawers"
                disabled={asmStep != null}
                onClick={() => setShowSpaces((v) => !v)}
              >
                spaces
              </button>
            )}
            {piece.parts?.some((p) => p.appliance) && (
              <button
                className={hideAppliances ? 'on' : ''}
                title="Hide bought appliances (oven, sink, hob...) to see the carcass they drop into"
                onClick={() => setHideAppliances((v) => !v)}
              >
                {hideAppliances ? 'show appliances' : 'hide appliances'}
              </button>
            )}
          </div>
        )}

        {!materialsOpen && !cutPlanOpen && piece &&
          (piece.buildable ? (
            <PiecePanel
              piece={piece}
              piecesById={piecesById}
              hoverIndex={hoverIndex}
              onHoverRow={setHighlight}
              assembly={assembly}
              asmStep={asmStep}
              onAsmStep={(i) => {
                setAsmPlay(false);
                gotoStep(i);
              }}
              spaces={spaces}
              hotSpace={hotSpace}
              onHoverSpace={setHotSpace}
            />
          ) : (
            <BoughtPanel piece={piece} scene={scene} />
          ))}

        {!materialsOpen && !cutPlanOpen && !piece && report.issues.length > 0 && (
          <div className="issues-chip">
            <ul className="issues">
              {report.issues.map((issue, i) => (
                <li key={i} className={issue.level}>
                  {issue.level === 'collision' ? '✕' : '⚠'} {issue.text}
                </li>
              ))}
            </ul>
          </div>
        )}
        {!materialsOpen && !cutPlanOpen && !piece && (
          <button className="csv-chip" onClick={copyAllCsv} title="Copy the full cut list as CSV">
            ⧉ cut list
          </button>
        )}
        {!materialsOpen && !cutPlanOpen && !piece && showAreas && (
          <div className="total-chip">total {roomAreas.total.toFixed(1)} m²</div>
        )}
      </div>

      <nav className={sideOpen ? 'side' : 'side collapsed'}>
        <div className="side-head">
          <MenuBtn
            icon={sideOpen ? 'collapse' : 'expand'}
            label="Collapse"
            tip="Expand menu"
            onClick={() => setSideOpen((v) => !v)}
          />
          <span className="side-sep" />

          {/* global: the board registry is the same for every flat */}
          <MenuBtn
            icon="materials"
            label="Materials"
            tip={materialsOpen ? 'Back to the apartment' : 'Materials (Elgrad price list)'}
            className={materialsOpen ? 'active' : ''}
            onClick={() => {
              setCutPlanOpen(false);
              setMaterialsOpen((v) => !v);
            }}
          />
          <span className="side-sep" />

          {/* one flat: which one, how to look at it, what to overlay. Dimmed
              while the materials browser is open; any click here comes back. */}
          <div className={materialsOpen ? 'side-group dim' : 'side-group'}>
            {sideOpen ? (
              <label className="side-apt-row" title="Apartment">
                <Icon name="building" />
                <select className="side-apt" value={apartmentId} onChange={(e) => switchApartment(e.target.value)}>
                  {apartments.map((a) => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <MenuBtn icon="building" label={apt.name} tip={apt.name} onClick={() => setSideOpen(true)} />
            )}
            <MenuBtn
              icon="home"
              label="Overview"
              tip="Whole apartment in 3D (double-click the floor to walk there)"
              className={view === 'apartment' && !materialsOpen && !cutPlanOpen && cam === 'free' && walk === 'off' ? 'active' : ''}
              onClick={() => {
                showApartment('free');
                setHome((n) => n + 1);
              }}
            />
            <MenuBtn
              icon="plan"
              label="Floor plan"
              tip={cam === 'plan' ? 'Back to orbit view' : 'Floor plan (top-down)'}
              className={cam === 'plan' && walk === 'off' && view === 'apartment' && !materialsOpen && !cutPlanOpen ? 'active' : ''}
              onClick={() => showApartment(cam === 'plan' ? 'free' : 'plan')}
            />
            {tourScript && (
              <MenuBtn
                icon="tour"
                label="Guided tour"
                tip={tourOn ? 'Stop the tour' : 'Guided tour (auto walk)'}
                className={tourOn && !materialsOpen && !cutPlanOpen ? 'active' : ''}
                onClick={() => {
                  if (tourOn) return setTourOn(false);
                  setMaterialsOpen(false);
                  setCutPlanOpen(false);
                  setView('apartment');
                  setWalkSpawn(null);
                  setWalk('on');
                  setTourOn(true);
                }}
              />
            )}
            <span className="side-sep" />
            <MenuBtn
              icon="pieces"
              label="Pieces"
              tip={`Pieces: ${showPieces ? 'shown' : 'hidden'}`}
              className={showPieces ? 'toggle on' : 'toggle'}
              onClick={() => {
                setMaterialsOpen(false);
                setCutPlanOpen(false);
                setShowPieces((v) => !v);
              }}
            />
            <MenuBtn
              icon="electricity"
              label="Electricity"
              tip={`Electricity: ${showElectricity ? 'shown' : 'hidden'} (lights, switches, sockets from the plan)`}
              className={showElectricity ? 'toggle on' : 'toggle'}
              onClick={() => {
                setMaterialsOpen(false);
                setCutPlanOpen(false);
                setShowElectricity((v) => !v);
              }}
            />
            <MenuBtn
              icon="clearance"
              label="Clearance zones"
              tip={`Clearance zones: ${showClearances ? 'on' : 'off'}`}
              className={showClearances ? 'toggle on' : 'toggle'}
              onClick={() => {
                setMaterialsOpen(false);
                setCutPlanOpen(false);
                setShowClearances((v) => !v);
              }}
            />
            <MenuBtn
              icon="areas"
              label="Room areas"
              tip={`Room areas: ${showAreas ? 'on' : 'off'}`}
              className={showAreas ? 'toggle on' : 'toggle'}
              onClick={() => {
                setMaterialsOpen(false);
                setCutPlanOpen(false);
                setShowAreas((v) => !v);
              }}
            />
            <span className="side-sep" />
            {/* the flat's cut plan: several pieces + loose parts on boards */}
            <MenuBtn
              icon="cutplan"
              label="Cut plan"
              tip={cutPlanOpen ? 'Back to the apartment' : 'Cut plan: pieces and loose parts nested on boards'}
              className={cutPlanOpen ? 'active' : ''}
              onClick={() => {
                setMaterialsOpen(false);
                setCutPlanOpen((v) => !v);
              }}
            />
          </div>
        </div>
        {sideOpen && (
          <div className={materialsOpen ? 'side-body dim' : 'side-body'}>
            <input
              className="side-filter"
              type="search"
              placeholder="Filter pieces…"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
            <div className="side-list">
              {pieceGroups
                .map((g) => ({
                  ...g,
                  items: g.items.filter((it) => it.name.toLowerCase().includes(filter.toLowerCase().trim())),
                }))
                .filter((g) => g.items.length > 0)
                .map((g) => (
                  <div key={g.label}>
                    <h3>{g.label}</h3>
                    {g.items.map((it) => (
                      <button
                        key={it.id}
                        className={view === it.id ? 'piece-btn active' : 'piece-btn'}
                        title={it.name}
                        onClick={() => {
                          setMaterialsOpen(false);
                          setCutPlanOpen(false);
                          setView(it.id);
                        }}
                      >
                        <span className="nm">{it.name}</span>
                        {it.count > 1 && <span className="ct">×{it.count}</span>}
                        {!piecesById[it.id].buildable && <span className="tag">bought</span>}
                      </button>
                    ))}
                  </div>
                ))}
            </div>
          </div>
        )}
      </nav>
    </div>
  );
}
