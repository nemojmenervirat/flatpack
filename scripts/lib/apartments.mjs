// Node-side twin of src/apartments.js: list the apartments under
// src/data/apartments and load one the way the app does (every piece in the
// flat's own pieces/, placed or not). Piece files are named by id.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dataDir = join(dirname(fileURLToPath(import.meta.url)), '../../src/data');
const json = (p) => JSON.parse(readFileSync(p, 'utf8'));

export function listApartments() {
  const root = join(dataDir, 'apartments');
  return readdirSync(root)
    .filter((d) => existsSync(join(root, d, 'apartment.json')))
    .sort();
}

export async function loadApartment(id) {
  const dir = join(dataDir, 'apartments', id);
  const apartment = json(join(dir, 'apartment.json'));
  const rooms = existsSync(join(dir, 'rooms.json')) ? json(join(dir, 'rooms.json')).rooms : [];
  const scene = json(join(dir, 'scene.json'));
  const piecesById = {};
  const pieces = join(dir, 'pieces');
  for (const f of existsSync(pieces) ? readdirSync(pieces).filter((f) => f.endsWith('.json')) : []) {
    const piece = json(join(pieces, f));
    if (piece.id + '.json' !== f) throw new Error(`${id}: pieces/${f} has id "${piece.id}" - file name and id must match`);
    piecesById[piece.id] = piece;
  }
  for (const pl of scene.placements)
    if (!piecesById[pl.piece]) throw new Error(`${id}: scene places unknown piece ${pl.piece}`);
  const tourPath = join(dir, 'tour.js');
  const tour = existsSync(tourPath) ? (await import(pathToFileURL(tourPath).href)).tour : null;
  return { id, dir, apartment, rooms, scene, piecesById, tour };
}

// CLI convention: positional args (anything not starting with --) name the
// apartments to check; none means every apartment.
export function apartmentArgs(argv = process.argv.slice(2)) {
  const all = listApartments();
  const ids = argv.filter((a) => !a.startsWith('--'));
  for (const id of ids)
    if (!all.includes(id)) {
      console.error(`unknown apartment "${id}" - have: ${all.join(', ')}`);
      process.exit(2);
    }
  return ids.length ? ids : all;
}
