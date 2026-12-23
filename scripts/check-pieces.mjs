// Audit of every piece in a flat, placed or not, and of how they stand in it.
//
//   node scripts/check-pieces.mjs           # every apartment
//   node scripts/check-pieces.mjs l2-39     # just this one
//
// Errors (exit 1):
//  1. fit report collisions: piece vs piece, piece vs wall
//  2. a cut part that does not fit its board (the decor's own format, 5 mm
//     trimmed per edge; worktops 4100 x their depth)
//  3. boards of one piece overlapping each other (a worktop with a notch or
//     cutout is an L or a joint, so it is let through)
//  4. a material that is not in the registry
// Warnings: clearance blocked, neighbouring fronts with an odd gap, parts
// with no material or no price (they count as 0 KM in the estimate).

import { fitReport, aabbOf, overlaps } from '../src/geometry.js';
import { isRawHdf } from '../src/cutlist.js';
import { findMaterial, boardFormat } from '../src/materials.js';
import { priceEstimate } from '../src/hardware.js';
import { apartmentArgs, loadApartment } from './lib/apartments.mjs';

const TRIM = 10; // mm lost to trimming the factory edges, as in nesting.js
const FRONT_GAP = 6; // two 3 mm reveals; 4 mm between doors of one cabinet
const isFront = (p) => /^(door|drawer front|flap)/.test(p.name) && !p.name.startsWith('door bin');

function checkPiece(piece) {
  const errors = [];
  const warnings = [];
  const parts = piece.parts || [];
  for (const id of new Set([piece.material, ...parts.map((p) => p.material)]))
    if (id && !findMaterial(id)) errors.push(`material "${id}" is not in the registry`);
  if (!piece.buildable) return { errors, warnings };

  const cut = parts.filter((p) => !p.hardware && !p.appliance);
  for (const p of cut) {
    const [L, W] = [...p.size].sort((a, b) => b - a);
    const worktop = p.name.startsWith('worktop');
    const [bl, bw] = boardFormat(isRawHdf(p) ? null : p.material || piece.material, worktop ? W : null);
    const [maxL, maxW] = worktop ? [bl, bw] : [bl - TRIM, bw - TRIM];
    if (L > maxL || W > maxW) errors.push(`${p.name} ${L} x ${W} does not fit a ${bl} x ${bw} board (max ${maxL} x ${maxW})`);
  }

  const boxes = cut.map((p) => aabbOf(p.pos, p.size));
  for (let i = 0; i < cut.length; i++)
    for (let k = i + 1; k < cut.length; k++)
      if (!cut[i].notch && !cut[k].notch && !cut[i].cutout && !cut[k].cutout && overlaps(boxes[i], boxes[k]))
        errors.push(`${cut[i].name} [${cut[i].pos}] overlaps ${cut[k].name} [${cut[k].pos}]`);

  // fronts side by side in one plane: the next one to the right, if it is close
  for (const face of new Set(cut.filter(isFront).map((p) => p.face || '-y'))) {
    const [w, d] = face[1] === 'x' ? [1, 0] : [0, 1];
    const row = cut.filter((p) => isFront(p) && (p.face || '-y') === face);
    for (const a of row) {
      const end = a.pos[w] + a.size[w];
      const gaps = row
        .filter((b) => b.pos[d] === a.pos[d] && b.pos[w] >= end && Math.min(a.pos[2] + a.size[2], b.pos[2] + b.size[2]) - Math.max(a.pos[2], b.pos[2]) > 50)
        .map((b) => b.pos[w] - end);
      const gap = Math.min(...gaps);
      if (gap > FRONT_GAP && gap < 60) warnings.push(`${gap} mm gap right of ${a.name} [${a.pos}], fronts sit 4-6 apart`);
    }
  }

  const unpriced = priceEstimate(piece).unpriced;
  if (unpriced.length) {
    const why = [...new Set(unpriced.map((u) => u.reason))].join(', ');
    warnings.push(`${unpriced.reduce((n, u) => n + u.qty, 0)} parts without a price (${why})`);
  }
  return { errors, warnings };
}

let failures = 0;
for (const id of apartmentArgs()) {
  const { apartment, scene, piecesById } = await loadApartment(id);
  console.log(`\n== ${id} ==`);
  const out = { errors: [], warnings: [] };
  for (const issue of fitReport(scene, piecesById, apartment).issues) out[issue.level === 'collision' ? 'errors' : 'warnings'].push(issue.text);
  for (const piece of Object.values(piecesById)) {
    const r = checkPiece(piece);
    out.errors.push(...r.errors.map((t) => `${piece.id}: ${t}`));
    out.warnings.push(...r.warnings.map((t) => `${piece.id}: ${t}`));
  }
  for (const t of out.errors) console.log(`ERROR   ${t}`);
  for (const t of out.warnings) console.log(`warning ${t}`);
  console.log(`${Object.keys(piecesById).length} pieces, ${out.errors.length} errors, ${out.warnings.length} warnings`);
  failures += out.errors.length;
}
process.exit(failures ? 1 : 0);
