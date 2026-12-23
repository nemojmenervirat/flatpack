import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useThree, useFrame } from '@react-three/fiber';
import { OrbitControls, OrthographicCamera, Html, Edges } from '@react-three/drei';
import { Vector3, MathUtils, CanvasTexture, RepeatWrapping, SRGBColorSpace, Shape, Path, ExtrudeGeometry, ShapeGeometry, BoxGeometry, CylinderGeometry, BufferGeometry, BufferAttribute, Color, MeshStandardMaterial, MeshLambertMaterial, BackSide } from 'three';
import { aabbOf, pieceLocalBBox, walkMove, walkObstacles, cameraMove, cameraObstacles, openYaw, doorsAhead, liesFlat, frontFrame } from './geometry.js';
import { TOUR, createTour, tickTour, endTour, resolveTarget, doorGeometry, entranceSpawn } from './tour.js';
import { partColor } from './materials.js';
import { bandedFaces } from './cutlist.js';
import { hingesPerDoor } from './hardware.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { hasShape, shapeKey, shapeMesh } from './shapes.js';

// A part hovered in the 3D view or in the parts table: its colour is tinted
// warm (which reads on white boards, already at full brightness) and a small
// glow is added (which reads on the dark ones).
const HOVER_TINT = '#ffd27a';
const HOVER_EMISSIVE = '#4a3508';

// Wall paint: RAL 9001 Cream (sRGB approximation of the RAL Classic swatch).
const WALL_PAINT = '#fdf4e3'; // default; apartment.wallColor or a wall's own color overrides

// Data space is mm, [x, y, z] with z up.
// Three.js is y-up, meters. Mapping: three.x = x, three.y = z, three.z = -y.
// (z must be NEGATED: three.z = +y flips handedness and mirrors the plan.)
const S = 1 / 1000;
// Bar handles and knobs are drawn in brushed grey unless the front names
// its own finish: "handleColor": "#1b1d20" (render-only, like "handle").
const HANDLE_METAL = '#9aa0a8';
const handleColor = (part) => part.handleColor || HANDLE_METAL;

const cm = (mm) => {
  const v = mm / 10;
  return Number.isInteger(v) ? String(v) : v.toFixed(1);
};

// Light shared by both views. No shadows and no tone mapping (`flat` on the
// Canvas), so a fully lit board shows its decor colour as the price list has
// it. Intensities are fractions of full brightness; three.js wants them x PI.
// Every wall direction gets a different sum, so the corners of a room read.
function Lights() {
  return (
    <>
      <hemisphereLight color="#ffffff" groundColor="#e3ddd2" intensity={0.7 * Math.PI} />
      <directionalLight position={[3, 7.5, 6]} intensity={0.33 * Math.PI} />
      <directionalLight position={[-8, 2, -3]} intensity={0.15 * Math.PI} />
    </>
  );
}

// What the windows show in first person: a gradient sphere around the flat,
// blue above, haze at the horizon, pale ground below.
function makeSkyTexture() {
  const c = document.createElement('canvas');
  c.width = 4;
  c.height = 512;
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 0, c.height);
  g.addColorStop(0, '#7fb2e0');
  g.addColorStop(0.35, '#a9cdea');
  g.addColorStop(0.495, '#e6f0f6');
  g.addColorStop(0.505, '#d9dcd3');
  g.addColorStop(1, '#b4baa9');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, c.width, c.height);
  const tex = new CanvasTexture(c);
  tex.colorSpace = SRGBColorSpace;
  return tex;
}
function Sky({ center }) {
  return (
    <mesh position={center} raycast={() => null}>
      <sphereGeometry args={[200, 32, 32]} />
      <meshBasicMaterial map={cachedTexture('sky', makeSkyTexture)} side={BackSide} depthWrite={false} />
    </mesh>
  );
}

// Soft dark patch on the floor under a placed piece, so it stands instead of
// floating. Painted once from the footprints of its low parts (so an L-shaped
// kitchen gets an L), then it is one transparent quad: no shadow maps.
const SHADOW = { margin: 160, blur: 110, mmPerPx: 10, levels: [{ below: 200, alpha: 0.42 }, { below: 900, alpha: 0.16 }] };
function makeContactShadow(partBoxes) {
  if (Math.max(...partBoxes.map((b) => b.max[2])) < 30) return null; // a rug lies flat
  const levels = SHADOW.levels.map((l) => ({ ...l, boxes: partBoxes.filter((b) => b.min[2] < l.below) })).filter((l) => l.boxes.length);
  if (!levels.length) return null; // hangs on a wall
  const all = levels.flatMap((l) => l.boxes);
  const lo = [0, 1].map((a) => Math.min(...all.map((b) => b.min[a])) - SHADOW.margin);
  const hi = [0, 1].map((a) => Math.max(...all.map((b) => b.max[a])) + SHADOW.margin);
  const px = (mm) => mm / SHADOW.mmPerPx;
  const canvas = () => {
    const c = document.createElement('canvas');
    c.width = Math.ceil(px(hi[0] - lo[0]));
    c.height = Math.ceil(px(hi[1] - lo[1]));
    return c;
  };
  const out = canvas();
  const ctx = out.getContext('2d');
  for (const l of levels) {
    // solid footprint first, then stamped once with blur: overlapping parts
    // must not darken each other
    const mask = canvas();
    const m = mask.getContext('2d');
    for (const b of l.boxes) m.fillRect(px(b.min[0] - lo[0]), px(hi[1] - b.max[1]), px(b.max[0] - b.min[0]), px(b.max[1] - b.min[1]));
    ctx.globalAlpha = l.alpha;
    // draw off-canvas, keep only the blurred shadow of the mask
    ctx.shadowColor = '#000';
    ctx.shadowBlur = px(SHADOW.blur);
    ctx.shadowOffsetX = out.width * 2;
    ctx.drawImage(mask, -out.width * 2, 0);
  }
  // on the floor, or on the rug the piece stands on
  const base = Math.min(...all.map((b) => b.min[2]));
  return { tex: new CanvasTexture(out), lo, hi, z: base < 30 ? Math.max(base, 0) : 0 };
}
function ContactShadow({ partBoxes }) {
  const shadow = useMemo(() => makeContactShadow(partBoxes), [partBoxes]);
  useEffect(() => () => shadow?.tex.dispose(), [shadow]);
  if (!shadow) return null;
  const { tex, lo, hi, z } = shadow;
  return (
    <mesh position={[((lo[0] + hi[0]) / 2) * S, (z + 2) * S, -((lo[1] + hi[1]) / 2) * S]} rotation={[-Math.PI / 2, 0, 0]} raycast={() => null}>
      <planeGeometry args={[(hi[0] - lo[0]) * S, (hi[1] - lo[1]) * S]} />
      <meshBasicMaterial map={tex} transparent depthWrite={false} polygonOffset polygonOffsetFactor={-2} polygonOffsetUnits={-2} />
    </mesh>
  );
}

// Procedural oak plank texture: the canvas covers WOOD_TILE_MM × WOOD_TILE_MM of
// floor, planks 200mm wide with staggered joints, per-plank tone jitter and grain.
// Deterministic PRNG so hot reloads don't reshuffle the floor.
const WOOD_TILE_MM = 2400;
function makeWoodTexture() {
  const px = 2048;
  const c = document.createElement('canvas');
  c.width = c.height = px;
  const ctx = c.getContext('2d');
  let seed = 42;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

  const rows = 10; // 10 planks of 240mm across the 2400mm tile
  const rowH = px / rows;
  for (let row = 0; row < rows; row++) {
    const y = row * rowH;
    let x = -rnd() * px * 0.6;
    while (x < px) {
      const len = px * (0.38 + rnd() * 0.45); // 900–2000mm boards
      // warm natural oak with tonal drift ALONG the board, not flat rectangles
      const t0 = 0.92 + rnd() * 0.12;
      const t1 = 0.92 + rnd() * 0.12;
      const tm = (t0 + t1) / 2 + (rnd() - 0.5) * 0.08;
      const oak = (t) => `rgb(${(216 * t) | 0},${(174 * t) | 0},${(126 * t) | 0})`;
      const grad = ctx.createLinearGradient(x, 0, x + len, 0);
      grad.addColorStop(0, oak(t0));
      grad.addColorStop(0.5, oak(tm));
      grad.addColorStop(1, oak(t1));
      ctx.fillStyle = grad;
      ctx.fillRect(x, y, len, rowH);

      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, len, rowH);
      ctx.clip();

      // pronounced straight grain along the board
      const streaks = 14 + ((rnd() * 6) | 0);
      for (let k = 0; k < streaks; k++) {
        const gy = y + ((k + 0.5) / streaks) * rowH + (rnd() - 0.5) * 8;
        const heavy = rnd() > 0.75;
        ctx.strokeStyle = `rgba(146,100,58,${heavy ? 0.16 + rnd() * 0.1 : 0.07 + rnd() * 0.07})`;
        ctx.lineWidth = heavy ? 1.6 : 1;
        ctx.beginPath();
        ctx.moveTo(x, gy);
        ctx.bezierCurveTo(x + len * 0.33, gy + (rnd() - 0.5) * 9, x + len * 0.66, gy + (rnd() - 0.5) * 9, x + len, gy + (rnd() - 0.5) * 5);
        ctx.stroke();
      }

      // cathedral figures: long nested arcs with real contrast
      const figs = 1 + (rnd() > 0.45 ? 1 : 0);
      for (let f = 0; f < figs; f++) {
        const cx = x + len * (0.25 + rnd() * 0.5);
        const cy = y + rowH * (0.3 + rnd() * 0.4);
        const rings = 5 + ((rnd() * 4) | 0);
        for (let i = 1; i <= rings; i++) {
          ctx.strokeStyle = `rgba(148,100,56,${0.14 + rnd() * 0.12})`;
          ctx.lineWidth = 1.2 + rnd() * 1.2;
          ctx.beginPath();
          ctx.ellipse(cx, cy, i * (len * 0.09), i * (rowH * 0.085), 0, 0, Math.PI * 2);
          ctx.stroke();
        }
      }

      // occasional knot with a hairline crack
      if (rnd() > 0.65) {
        const kx = x + len * (0.15 + rnd() * 0.7);
        const ky = y + rowH * (0.25 + rnd() * 0.5);
        ctx.fillStyle = 'rgba(96,66,38,0.9)';
        ctx.beginPath();
        ctx.ellipse(kx, ky, 5 + rnd() * 5, 4 + rnd() * 3, rnd(), 0, Math.PI * 2);
        ctx.fill();
        ctx.strokeStyle = 'rgba(120,82,46,0.6)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.ellipse(kx, ky, 12 + rnd() * 6, 8 + rnd() * 4, rnd(), 0, Math.PI * 2);
        ctx.stroke();
        ctx.strokeStyle = 'rgba(92,62,36,0.6)';
        ctx.lineWidth = 1.2;
        ctx.beginPath();
        ctx.moveTo(kx - 40 - rnd() * 80, ky + (rnd() - 0.5) * 12);
        ctx.lineTo(kx, ky);
        ctx.lineTo(kx + 40 + rnd() * 80, ky + (rnd() - 0.5) * 12);
        ctx.stroke();
      }
      ctx.restore();

      // butt joint (subtle)
      ctx.fillStyle = 'rgba(140,108,74,0.5)';
      ctx.fillRect(x + len - 1, y, 2, rowH);
      x += len;
    }
    // board edge seam
    ctx.fillStyle = 'rgba(140,108,74,0.45)';
    ctx.fillRect(0, y, px, 1.5);
  }

  const tex = new CanvasTexture(c);
  tex.wrapS = tex.wrapT = RepeatWrapping;
  tex.colorSpace = SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

// Procedural cement/limestone tile texture ("Cement Limestone 59×59"): the
// canvas covers a 4×4 grid of 590mm tiles with 3mm grout joints. Each tile
// gets a per-tile base tone, soft cloudy blotches and faint trowel sweeps
// like honed cement, plus fine speckle. World-aligned in FloorZone, so the
// grid is anchored to apartment coordinates, runs continuously across zones,
// and tiles are cut wherever a zone edge lands.
const CERAMIC_MM = 593; // 590 tile + 3 grout
const CERAMIC_GRID_MM = CERAMIC_MM * 4;
function makeTileTexture() {
  const px = 2048;
  const cell = px / 4;
  const joint = (3 * px) / CERAMIC_GRID_MM; // 3mm in canvas px
  const c = document.createElement('canvas');
  c.width = c.height = px;
  const ctx = c.getContext('2d');
  let seed = 7;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

  // grout fills the canvas; tiles are drawn inset so joints show between them
  ctx.fillStyle = 'rgb(139,132,120)';
  ctx.fillRect(0, 0, px, px);

  const grey = (t) => `rgb(${(181 * t) | 0},${(174 * t) | 0},${(162 * t) | 0})`;
  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 4; col++) {
      const x = col * cell + joint / 2;
      const y = row * cell + joint / 2;
      const w = cell - joint;
      ctx.fillStyle = grey(0.96 + rnd() * 0.07);
      ctx.fillRect(x, y, w, w);
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, w, w);
      ctx.clip();

      // large soft cloudy patches, lighter and darker
      const blobs = 6 + ((rnd() * 5) | 0);
      for (let b = 0; b < blobs; b++) {
        const bx = x + rnd() * w;
        const by = y + rnd() * w;
        const br = w * (0.18 + rnd() * 0.35);
        const g = ctx.createRadialGradient(bx, by, 0, bx, by, br);
        g.addColorStop(0, rnd() > 0.5 ? `rgba(207,201,191,${0.14 + rnd() * 0.1})` : `rgba(141,134,122,${0.1 + rnd() * 0.08})`);
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g;
        ctx.fillRect(x, y, w, w);
      }

      // faint broad trowel sweeps
      const sweeps = 4 + ((rnd() * 4) | 0);
      for (let s = 0; s < sweeps; s++) {
        ctx.strokeStyle =
          rnd() > 0.45
            ? `rgba(210,204,194,${0.05 + rnd() * 0.06})`
            : `rgba(135,128,116,${0.04 + rnd() * 0.05})`;
        ctx.lineWidth = 8 + rnd() * 22;
        const x0 = x + rnd() * w;
        const y0 = y + rnd() * w;
        ctx.beginPath();
        ctx.moveTo(x0, y0);
        ctx.bezierCurveTo(
          x0 + (rnd() - 0.5) * w, y0 + (rnd() - 0.5) * w,
          x0 + (rnd() - 0.5) * w, y0 + (rnd() - 0.5) * w,
          x + rnd() * w, y + rnd() * w
        );
        ctx.stroke();
      }

      // fine speckle / pits
      const dots = 70 + ((rnd() * 60) | 0);
      for (let d = 0; d < dots; d++) {
        ctx.fillStyle = rnd() > 0.5 ? `rgba(126,119,107,${0.1 + rnd() * 0.2})` : `rgba(214,208,198,${0.1 + rnd() * 0.2})`;
        ctx.fillRect(x + rnd() * w, y + rnd() * w, 1 + rnd() * 1.5, 1 + rnd() * 1.5);
      }

      // slightly darker rim so joints still read from far away
      ctx.strokeStyle = 'rgba(120,113,101,0.35)';
      ctx.lineWidth = 2;
      ctx.strokeRect(x + 1, y + 1, w - 2, w - 2);
      ctx.restore();
    }
  }

  const tex = new CanvasTexture(c);
  tex.wrapS = tex.wrapT = RepeatWrapping;
  tex.colorSpace = SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

// The procedural maps are 2048² canvases, so each is painted once, the first
// time a flat needs it, and kept: the viewer remounts on every trip to a piece.
const textureCache = new Map();
function cachedTexture(kind, make) {
  if (!textureCache.has(kind)) textureCache.set(kind, make());
  return textureCache.get(kind);
}

// One floor zone; texture:"wood" gets the plank map, texture:"tile" the
// 59×59 cement tile map, both scaled to mm and anchored to world coordinates.
// onClick is wired up by walk mode (drop-in / glide targets land on floors).
function FloorZone({ f, wood, tile, onClick, onDoubleClick }) {
  const box = aabbOf(f.pos, f.size);
  const tex = useMemo(() => {
    const src = f.texture === 'wood' ? wood : f.texture === 'tile' ? tile : null;
    if (!src) return null;
    const mm = f.texture === 'wood' ? WOOD_TILE_MM : CERAMIC_GRID_MM;
    const t = src.clone();
    t.repeat.set(f.size[0] / mm, f.size[1] / mm);
    // world-aligned offset so the pattern runs continuously across zones
    t.offset.set(f.pos[0] / mm, f.pos[1] / mm);
    t.needsUpdate = true;
    return t;
  }, [f, wood, tile]);
  if (!tex) return <Box box={box} color={f.color || '#57534c'} onClick={onClick} onDoubleClick={onDoubleClick} />;
  const size = [f.size[0] * S, f.size[2] * S, f.size[1] * S];
  const pos = [
    (f.pos[0] + f.size[0] / 2) * S,
    (f.pos[2] + f.size[2] / 2) * S,
    -(f.pos[1] + f.size[1] / 2) * S,
  ];
  return (
    <mesh position={pos} onClick={onClick} onDoubleClick={onDoubleClick}>
      <boxGeometry args={size} />
      <meshLambertMaterial map={tex} color="#ffffff" />
    </mesh>
  );
}

// Procedural calacatta-style marble wall tile texture: large-format 1200×600
// tiles in a stacked grid with tight light joints. Each tile gets a near-white
// warm ground, soft grey-blue and cream clouds, one dominant horizontal taupe
// vein band with a dark core and branches, and thin gold/grey hairline veins.
// Canvas covers WALLTILE_GRID_MM × WALLTILE_GRID_MM (2 columns × 4 rows).
const WALLTILE_GRID_MM = 2400;
function makeWallTileTexture() {
  const px = 2048;
  const c = document.createElement('canvas');
  c.width = c.height = px;
  const ctx = c.getContext('2d');
  let seed = 21;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);

  const tw = (1200 * px) / WALLTILE_GRID_MM; // 1024
  const th = (600 * px) / WALLTILE_GRID_MM;
  const joint = (3 * px) / WALLTILE_GRID_MM; // tight 3mm joints

  // grout fills the canvas; tiles are drawn inset
  ctx.fillStyle = 'rgb(224,221,215)';
  ctx.fillRect(0, 0, px, px);

  // a wandering stroked path from (x0,y0) heading roughly +x, jittering in y
  const vein = (x0, y0, len, amp, width, color) => {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    let vx = x0;
    let vy = y0;
    const steps = 6 + ((rnd() * 4) | 0);
    for (let s = 0; s < steps; s++) {
      const nx = vx + len / steps;
      const ny = vy + (rnd() - 0.5) * amp;
      ctx.quadraticCurveTo(vx + len / steps / 2, vy + (rnd() - 0.5) * amp, nx, ny);
      vx = nx;
      vy = ny;
    }
    ctx.stroke();
    return [vx, vy];
  };

  for (let row = 0; row < 4; row++) {
    for (let col = 0; col < 2; col++) {
      const x = col * tw + joint / 2;
      const y = row * th + joint / 2;
      const w = tw - joint;
      const h = th - joint;
      const t = 0.985 + rnd() * 0.02;
      ctx.fillStyle = `rgb(${(248 * t) | 0},${(245 * t) | 0},${(240 * t) | 0})`;
      ctx.fillRect(x, y, w, h);
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, y, w, h);
      ctx.clip();

      // soft grey-blue and warm cream clouds
      const blobs = 6 + ((rnd() * 5) | 0);
      for (let b = 0; b < blobs; b++) {
        const bx = x + rnd() * w;
        const by = y + rnd() * h;
        const br = w * (0.1 + rnd() * 0.22);
        const g = ctx.createRadialGradient(bx, by, 0, bx, by, br);
        g.addColorStop(0, rnd() > 0.5 ? `rgba(196,204,212,${0.08 + rnd() * 0.1})` : `rgba(240,228,210,${0.08 + rnd() * 0.1})`);
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g;
        ctx.fillRect(x, y, w, h);
      }

      // dominant horizontal vein band: soft halo, taupe body, broken dark core
      const vy0 = y + h * (0.35 + rnd() * 0.3);
      ctx.save();
      ctx.filter = 'blur(6px)';
      vein(x - 20, vy0, w + 40, h * 0.22, 26 + rnd() * 14, 'rgba(176,168,156,0.35)');
      ctx.filter = 'none';
      ctx.restore();
      vein(x - 20, vy0 + (rnd() - 0.5) * 12, w + 40, h * 0.18, 5 + rnd() * 4, 'rgba(150,140,126,0.5)');
      // broken core: short dark dashes riding the same band
      const chunks = 4 + ((rnd() * 3) | 0);
      for (let k = 0; k < chunks; k++) {
        const cx0 = x + (k / chunks) * w + rnd() * (w / chunks) * 0.4;
        vein(cx0, vy0 + (rnd() - 0.5) * h * 0.1, w / chunks * (0.4 + rnd() * 0.4), h * 0.08, 2 + rnd() * 2.5, `rgba(122,112,100,${0.4 + rnd() * 0.25})`);
      }
      // branches leaving the band diagonally
      const branches = 2 + ((rnd() * 3) | 0);
      for (let k = 0; k < branches; k++) {
        const bx0 = x + rnd() * w;
        vein(bx0, vy0 + (rnd() - 0.5) * h * 0.12, w * (0.15 + rnd() * 0.2), h * (0.25 + rnd() * 0.3), 1.2 + rnd() * 1.6, 'rgba(160,150,136,0.4)');
      }

      // thin gold and grey hairlines wandering across the tile
      const hairs = 5 + ((rnd() * 4) | 0);
      for (let k = 0; k < hairs; k++) {
        const gold = rnd() > 0.45;
        vein(
          x + rnd() * w * 0.6 - 20,
          y + rnd() * h,
          w * (0.3 + rnd() * 0.6),
          h * (0.15 + rnd() * 0.35),
          0.8 + rnd() * 1.2,
          gold ? `rgba(214,182,140,${0.25 + rnd() * 0.2})` : `rgba(184,190,198,${0.2 + rnd() * 0.18})`
        );
      }
      ctx.restore();
    }
  }

  const tex = new CanvasTexture(c);
  tex.wrapS = tex.wrapT = RepeatWrapping;
  tex.colorSpace = SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

// Tiled wainscot strip on a wall face (apartment.json "wallTiles"): a thin box
// carrying the travertine wall tile map on its faces. Repeat follows the
// strip's run length and height; offset anchors the grout grid to world
// coordinates (u from the strip's start along its run, v from its base height).
function WallTileZone({ f, tile }) {
  const tex = useMemo(() => {
    const run = Math.max(f.size[0], f.size[1]);
    const u0 = f.size[0] >= f.size[1] ? f.pos[0] : f.pos[1];
    const t = tile.clone();
    t.repeat.set(run / WALLTILE_GRID_MM, f.size[2] / WALLTILE_GRID_MM);
    t.offset.set(u0 / WALLTILE_GRID_MM, f.pos[2] / WALLTILE_GRID_MM);
    t.needsUpdate = true;
    return t;
  }, [f, tile]);
  const size = [f.size[0] * S, f.size[2] * S, f.size[1] * S];
  const pos = [
    (f.pos[0] + f.size[0] / 2) * S,
    (f.pos[2] + f.size[2] / 2) * S,
    -(f.pos[1] + f.size[1] / 2) * S,
  ];
  return (
    <mesh position={pos}>
      <boxGeometry args={size} />
      <meshLambertMaterial map={tex} color="#ffffff" />
    </mesh>
  );
}

// Floating label at the top center of a data-space box.
// No distanceFactor: the label keeps its natural CSS size at any zoom, under
// both cameras (with distanceFactor it scales with camera distance/zoom —
// huge when zoomed in, and ~576x under the fitted orthographic plan view).
function DimLabel({ box, text, name, className = '' }) {
  const pos = [
    ((box.min[0] + box.max[0]) / 2) * S,
    box.max[2] * S + 0.03,
    (-(box.min[1] + box.max[1]) / 2) * S,
  ];
  return (
    <Html position={pos} center zIndexRange={[10, 0]}>
      <div className={`dim ${className}`}>
        {name && <div className="dim-name">{name}</div>}
        {text}
      </div>
    </Html>
  );
}

// A storage space (spaces.js). Quiet by default: a thin outline and the clear
// height as a small number, which is what you read off a wardrobe. The row
// hovered in the panel (hot) gets a filled box and the full name and size.
// It never takes the pointer, so the boards behind stay hoverable.
function SpaceBox({ space, hot }) {
  const { pos, size, name, clear } = space;
  const center = [(pos[0] + size[0] / 2) * S, (pos[2] + size[2] / 2) * S, -(pos[1] + size[1] / 2) * S];
  return (
    <group>
      <mesh position={center} raycast={() => null}>
        <boxGeometry args={[size[0] * S, size[2] * S, size[1] * S]} />
        <meshStandardMaterial color="#8fd0ff" transparent opacity={hot ? 0.3 : 0} depthWrite={false} />
        <Edges color={hot ? '#bfe6ff' : '#5f8fb8'} />
      </mesh>
      <Html position={center} center zIndexRange={[10, 0]}>
        {hot ? (
          <div className="dim space hot">
            <div className="dim-name">{name}</div>
            {clear[0]} × {clear[1]} × {clear[2]}
          </div>
        ) : (
          <div className="dim space" title={`${name}: ${clear.join(' × ')}`}>
            {clear[2]}
          </div>
        )}
      </Html>
    </group>
  );
}

// Shared materials, one instance per look. Every mesh used to own its
// materials (a banded board six of them, one per face), so a flat with ~950
// parts pushed ~5000 distinct materials and ~5000 draw calls through three.js
// every frame -- the first-person stutter. Materials are cheap to share:
// three.js refreshes uniforms once per material, and the opaque render list
// sorts by material, so these also batch. Never disposed; the set is small.
// Matte things (walls, boards, fabric) are Lambert: no highlight smearing over
// a big wall, and cheaper per pixel. Only metal and plastic get a sheen.
const materialCache = new Map();
function sharedMaterial({
  color = '#ffffff',
  vertexColors = false,
  hovered = false,
  opacity = 1,
  metalness = 0,
  roughness = 1,
  map = null,
}) {
  const key = `${vertexColors ? 'vertex' : color}|${hovered ? 'h' : ''}|${opacity}|${metalness}|${roughness}|${map ? map.uuid : ''}`;
  let m = materialCache.get(key);
  if (!m) {
    const matte = metalness === 0 && roughness === 1;
    m = new (matte ? MeshLambertMaterial : MeshStandardMaterial)({
      color: hovered ? new Color(vertexColors ? '#ffffff' : color).multiply(new Color(HOVER_TINT)) : vertexColors ? '#ffffff' : color,
      vertexColors,
      emissive: hovered ? HOVER_EMISSIVE : '#000000',
      ...(matte ? {} : { metalness, roughness }),
      map,
      transparent: opacity < 1,
      opacity,
      depthWrite: opacity === 1,
    });
    materialCache.set(key, m);
  }
  return m;
}

function Box({ box, color = '#c9a36b', opacity = 1, hovered = false, ...handlers }) {
  const size = [
    (box.max[0] - box.min[0]) * S,
    (box.max[2] - box.min[2]) * S,
    (box.max[1] - box.min[1]) * S,
  ];
  const pos = [
    ((box.min[0] + box.max[0]) / 2) * S,
    ((box.min[2] + box.max[2]) / 2) * S,
    (-(box.min[1] + box.max[1]) / 2) * S,
  ];
  return (
    <mesh position={pos} material={sharedMaterial({ color, hovered, opacity })} {...handlers}>
      <boxGeometry args={size} />
    </mesh>
  );
}

// Fabric textures for parts flagged "fabric": true|"weave"|"quilt". Near-white
// maps so the part's color tints them; noise-like, so the differing UV scales
// of box faces and extruded shapes don't show. "weave" is a subtle cloth
// grain; "quilt" adds a tufted square grid (velvet waffle stitching).
// Created lazily once per kind.
const fabricTexCache = {};
function getFabricTexture(kind) {
  const k = kind === 'quilt' ? 'quilt' : 'weave';
  if (fabricTexCache[k]) return fabricTexCache[k];
  const px = k === 'quilt' ? 512 : 256;
  const c = document.createElement('canvas');
  c.width = c.height = px;
  const ctx = c.getContext('2d');
  let seed = 5;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  ctx.fillStyle = 'rgb(247,245,242)';
  ctx.fillRect(0, 0, px, px);
  // plain weave: threads passing over and under in a checkerboard, each a
  // touch lighter or darker. No long streaks - those read as wood grain.
  const th = 4;
  for (let y = 0; y < px; y += th) {
    for (let x = 0; x < px; x += th) {
      const across = (x / th + y / th) % 2 === 0;
      ctx.fillStyle = `rgba(112,104,94,${rnd() * 0.12})`;
      ctx.fillRect(x, y, th, th);
      ctx.fillStyle = 'rgba(96,88,78,0.1)'; // the gap beside the thread
      if (across) ctx.fillRect(x, y + th - 1, th, 1);
      else ctx.fillRect(x + th - 1, y, 1, th);
    }
  }
  if (k === 'quilt') {
    // tufted velvet: faint puffed cells, whisper-thin seams, and a small
    // dimple at every stitch point — kept low-contrast so it reads as
    // upholstery, not a tile grid.
    const cells = 4;
    const cw = px / cells;
    for (let row = 0; row < cells; row++) {
      for (let col = 0; col < cells; col++) {
        const x = col * cw;
        const y = row * cw;
        const g = ctx.createRadialGradient(x + cw / 2, y + cw / 2, cw * 0.1, x + cw / 2, y + cw / 2, cw * 0.72);
        g.addColorStop(0, 'rgba(255,255,255,0.06)');
        g.addColorStop(0.7, 'rgba(0,0,0,0)');
        g.addColorStop(1, 'rgba(88,80,70,0.07)');
        ctx.fillStyle = g;
        ctx.fillRect(x, y, cw, cw);
      }
    }
    ctx.strokeStyle = 'rgba(84,76,66,0.09)';
    ctx.lineWidth = 2;
    for (let i = 0; i <= cells; i++) {
      ctx.beginPath();
      ctx.moveTo(0, i * cw);
      ctx.lineTo(px, i * cw);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(i * cw, 0);
      ctx.lineTo(i * cw, px);
      ctx.stroke();
    }
    for (let row = 0; row <= cells; row++) {
      for (let col = 0; col <= cells; col++) {
        const x = col * cw; // 0 and px halves tile together across the repeat seam
        const y = row * cw;
        const r = cw * 0.09;
        const g = ctx.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, 'rgba(70,63,54,0.28)');
        g.addColorStop(0.6, 'rgba(70,63,54,0.10)');
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g;
        ctx.fillRect(x - r, y - r, r * 2, r * 2);
      }
    }
  }
  const tex = new CanvasTexture(c);
  tex.wrapS = tex.wrapT = RepeatWrapping;
  tex.repeat.set(k === 'quilt' ? 1.5 : 3, k === 'quilt' ? 1.5 : 3);
  tex.colorSpace = SRGBColorSpace;
  tex.anisotropy = 4;
  fabricTexCache[k] = tex;
  return tex;
}

// Wood grain for parts flagged "grain": near-white like the fabrics, so the
// part's colour tints it. One tile is 1800 mm along the grain, 450 across, in
// the 450 mm texture units of shapes.js and grainUv().
function makeGrainTexture() {
  const c = document.createElement('canvas');
  c.width = 1024;
  c.height = 512;
  const ctx = c.getContext('2d');
  let seed = 11;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
  ctx.fillStyle = 'rgb(250,247,243)';
  ctx.fillRect(0, 0, c.width, c.height);
  // whole periods along the tile, so it repeats without a seam
  const line = (y, amp, phase, width, alpha) => {
    ctx.strokeStyle = `rgba(70,42,20,${alpha})`;
    ctx.lineWidth = width;
    ctx.beginPath();
    for (let x = 0; x <= c.width; x += 16) {
      const w = (x / c.width) * Math.PI * 2;
      ctx.lineTo(x, y + amp * (Math.sin(w + phase) + 0.4 * Math.sin(3 * w + phase * 2)));
    }
    ctx.stroke();
  };
  for (let y = 0; y < c.height; ) {
    const phase = y / 90;
    line(y, 5, phase, 1 + rnd() * 1.5, 0.05 + rnd() * 0.12);
    if (rnd() > 0.8) line(y + 2, 5, phase, 5 + rnd() * 9, 0.05); // a darker growth band
    y += 3 + rnd() * 8;
  }
  for (let i = 0; i < 1400; i++) {
    ctx.fillStyle = `rgba(60,36,18,${0.05 + rnd() * 0.1})`; // pores
    ctx.fillRect(rnd() * c.width, rnd() * c.height, 6 + rnd() * 22, 1);
  }
  const tex = new CanvasTexture(c);
  tex.wrapS = tex.wrapT = RepeatWrapping;
  tex.repeat.set(0.25, 1);
  tex.colorSpace = SRGBColorSpace;
  tex.anisotropy = 8;
  return tex;
}

// Box texture coordinates in 450 mm units with u along the longest side, so
// the grain runs down the board on every face at its real scale.
function grainUv(geometry, size) {
  const dims = [size[0], size[2], size[1]]; // three.js x, y, z extents in mm
  const long = dims.indexOf(Math.max(...dims));
  const { position, normal, uv } = geometry.attributes;
  const at = (i, k) => (position.getComponent(i, k) / S + dims[k] / 2) / 450;
  for (let i = 0; i < position.count; i++) {
    const n = [0, 1, 2].findIndex((k) => Math.abs(normal.getComponent(i, k)) > 0.5);
    const [p, q] = [0, 1, 2].filter((k) => k !== n);
    if (q === long) uv.setXY(i, at(i, q), at(i, p));
    else uv.setXY(i, at(i, p), at(i, q));
  }
  return geometry;
}

// A rounded rectangle in the extrude plane (x = width, y = depth, already
// scaled, offset by ox/oy). r is one radius or four, in plan order
// (minX,minY) -> (maxX,minY) -> (maxX,maxY) -> (minX,maxY). Ctor is Shape for
// an outline, Path for a hole.
function roundedRect(Ctor, ox, oy, W, D, r) {
  const [a, b, c, d] = (Array.isArray(r) ? r : [r, r, r, r]).map((v) =>
    Math.max(0, Math.min(v, W / 2, D / 2))
  );
  const s = new Ctor();
  s.moveTo(ox + a, oy);
  s.lineTo(ox + W - b, oy);
  if (b) s.absarc(ox + W - b, oy + b, b, -Math.PI / 2, 0);
  s.lineTo(ox + W, oy + D - c);
  if (c) s.absarc(ox + W - c, oy + D - c, c, 0, Math.PI / 2);
  s.lineTo(ox + d, oy + D);
  if (d) s.absarc(ox + d, oy + D - d, d, Math.PI / 2, Math.PI);
  s.lineTo(ox, oy + a);
  if (a) s.absarc(ox + a, oy + a, a, Math.PI, Math.PI * 1.5);
  return s;
}

// Outline of a rectangle W x D (mm) minus one or more edge notches
// [x0, y0, x1, y1] (part-local mm): the notches split the rectangle into a
// grid of cells, the cells inside a notch are dropped, and the boundary of
// what is left is traced (cell edges shared by two kept cells cancel out).
// Returns a three.js Shape scaled by S. Notches must reach an edge - an
// interior rectangle is a "cutout", not a notch.
function notchedOutline(W, D, notches) {
  const uniq = (vals, max) => [...new Set(vals.filter((v) => v > 0 && v < max))].concat([0, max]).sort((a, b) => a - b);
  const xs = uniq(notches.flatMap((n) => [n[0], n[2]]), W);
  const ys = uniq(notches.flatMap((n) => [n[1], n[3]]), D);
  const inNotch = (cx, cy) => notches.some(([x0, y0, x1, y1]) => cx > x0 && cx < x1 && cy > y0 && cy < y1);
  const edges = new Map(); // undirected key -> directed [from, to]
  const addEdge = (p, q) => {
    const k = [p, q].map((v) => v.join(',')).sort().join('|');
    if (edges.has(k)) edges.delete(k); // shared by two kept cells: interior
    else edges.set(k, [p, q]);
  };
  for (let i = 0; i + 1 < xs.length; i++)
    for (let j = 0; j + 1 < ys.length; j++) {
      const [x0, x1, y0, y1] = [xs[i], xs[i + 1], ys[j], ys[j + 1]];
      if (inNotch((x0 + x1) / 2, (y0 + y1) / 2)) continue;
      addEdge([x0, y0], [x1, y0]);
      addEdge([x1, y0], [x1, y1]);
      addEdge([x1, y1], [x0, y1]);
      addEdge([x0, y1], [x0, y0]);
    }
  const byStart = new Map([...edges.values()].map(([p, q]) => [p.join(','), q]));
  const first = edges.values().next().value;
  const s = new Shape();
  if (!first) return s;
  let p = first[0];
  s.moveTo(p[0] * S, p[1] * S);
  for (let n = 0; n < byStart.size; n++) {
    const q = byStart.get(p.join(','));
    if (!q || (q[0] === first[0][0] && q[1] === first[0][1])) break;
    s.lineTo(q[0] * S, q[1] * S);
    p = q;
  }
  return s;
}

// A part with "round", "cutout" and/or "notch" renders its footprint as a
// rounded / notched rectangle, extruded to the part's height. notch: [x0, y0,
// x1, y1] (or a list of them) in PIECE-local mm, like cutout, removes that
// rectangle from the part's edge - an L-shaped worktop is still one cut part.
// round is ignored when a notch is present. round: r (mm) rounds all four
// corners; round: [r0, r1, r2, r3] gives each corner its own radius, in plan
// order (minX,minY) -> (maxX,minY) -> (maxX,maxY) -> (minX,maxY).
// cutout: [x0, y0, x1, y1] punches a rectangular hole straight through, in
// PIECE-local mm (not part-local) so a sink/hob opening is authored in the
// same numbers as the thing that drops into it; "cutoutRound" rounds its
// corners. Render-only sugar: geometry.js still sees the part's plain AABB,
// so fit checks stay conservative.
function LocalRounded({ part, color, hovered, opacity = 1, ...handlers }) {
  const geom = useMemo(() => {
    const [w, d, h] = part.size;
    // round is one radius or four — scale each, never the array itself (NaN).
    const r = part.round ?? 0;
    const rS = Array.isArray(r) ? r.map((v) => v * S) : r * S;
    const notches = part.notch ? (Array.isArray(part.notch[0]) ? part.notch : [part.notch]) : null;
    const s = notches
      ? notchedOutline(w, d, notches.map(([x0, y0, x1, y1]) => [x0 - part.pos[0], y0 - part.pos[1], x1 - part.pos[0], y1 - part.pos[1]]))
      : roundedRect(Shape, 0, 0, w * S, d * S, rS);
    if (part.cutout) {
      const [cx0, cy0, cx1, cy1] = part.cutout;
      s.holes.push(
        roundedRect(
          Path,
          (cx0 - part.pos[0]) * S,
          (cy0 - part.pos[1]) * S,
          (cx1 - cx0) * S,
          (cy1 - cy0) * S,
          Array.isArray(part.cutoutRound)
            ? part.cutoutRound.map((v) => v * S)
            : (part.cutoutRound ?? 0) * S
        )
      );
    }
    const g = new ExtrudeGeometry(s, { depth: h * S, bevelEnabled: false, curveSegments: 24 });
    g.rotateX(-Math.PI / 2); // shape plane (x,y) -> plan (x,-z), extrusion -> up
    return g;
  }, [part]);
  return (
    <mesh
      position={[part.pos[0] * S, part.pos[2] * S, -part.pos[1] * S]}
      geometry={geom}
      material={partMaterial(part, color, hovered, opacity)}
      {...handlers}
    />
  );
}

// ── Soft parts ─────────────────────────────────────────────────────────────
// A part with "soft" renders as a soft body filling its box, the way bedding
// looks rather than the way it is measured (render-only sugar like "round":
// geometry.js still sees the plain AABB):
//   "pillow" | "cushion" | "roll" | "mattress" — a superellipsoid, squarish in
//     plan and pinched along its thinnest axis ("pillow": a seam at the edge
//     and a flattened underside, so it lies on the bed instead of floating;
//     "roll": a round cross-section, "mattress": a box with softened edges);
//   "duvet" — a quilted cloth lying on the top of the box, with gentle folds,
//     that hangs over the sides and the foot by "hang" mm (default 150) once
//     past "over" mm of overhang (default 30; the head end stays flat).
// All geometry is in three.js metres relative to the part's min corner.
// "flat" squashes the half below the pinch (1 = symmetric).
const SOFT_SHAPES = {
  pillow: { polar: 1.1, plan: 0.3, flat: 0.2, cols: 72, rows: 36 },
  cushion: { polar: 1.0, plan: 0.35, flat: 0.25, cols: 64, rows: 32 },
  roll: { polar: 0.85, plan: 0.3, flat: 1, cols: 64, rows: 32 },
  mattress: { polar: 0.14, plan: 0.12, flat: 1, cols: 112, rows: 56 },
};
const spow = (v, e) => Math.sign(v) * Math.pow(Math.abs(v), e);

function superellipsoidGeometry(size, shape) {
  const { polar, plan, flat = 1, cols, rows } = shape;
  // the polar axis is the thinnest dimension: that is where the pinch goes
  const axis = size.indexOf(Math.min(...size));
  const [u, v] = [0, 1, 2].filter((a) => a !== axis);
  const half = size.map((d) => (d / 2) * S);
  const pos = [];
  const index = [];
  const pt = [0, 0, 0];
  for (let r = 0; r <= rows; r++) {
    const th = -Math.PI / 2 + (r / rows) * Math.PI;
    const ct = spow(Math.cos(th), polar);
    const st = spow(Math.sin(th), polar);
    // the lower half squashed by "flat", then the whole thing re-spread so it
    // still touches both faces of the box along the polar axis
    const sq = st >= 0 ? st : st * flat;
    const along = ((sq + flat) / (1 + flat)) * 2 - 1;
    for (let c = 0; c < cols; c++) {
      const ph = (c / cols) * Math.PI * 2;
      pt[u] = half[u] * ct * spow(Math.cos(ph), plan);
      pt[v] = half[v] * ct * spow(Math.sin(ph), plan);
      pt[axis] = half[axis] * along;
      // data (x, y, z) at the box centre -> three (x, z, -y)
      pos.push(half[0] + pt[0], half[2] + pt[2], -(half[1] + pt[1]));
    }
  }
  // the data -> three axis swap mirrors the winding for two of the three
  // polar axes; keep every face looking outward
  const flip = axis !== 1;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = r * cols + c;
      const b = r * cols + ((c + 1) % cols);
      const d = a + cols;
      const e = b + cols;
      if (flip) index.push(a, b, d, b, e, d);
      else index.push(a, d, b, b, d, e);
    }
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  g.setIndex(index);
  g.computeVertexNormals();
  return projectCloth(g, half);
}

// Cloth laid flat on each side of a soft body: every triangle takes its texture
// (in metres, from the middle of the body) straight from the side it faces.
// Vertices on the line between two sides are doubled, like a sewn seam; the
// normals are kept, so the shading stays smooth across it.
function projectCloth(g, half) {
  const P = g.attributes.position.array;
  const N = g.attributes.normal.array;
  const mid = [half[0], half[2], -half[1]];
  const pos = [];
  const nrm = [];
  const uv = [];
  const seen = new Map();
  const src = g.index.array;
  const index = [];
  for (let i = 0; i < src.length; i += 3) {
    const n = [0, 1, 2].map((k) => Math.abs(N[src[i] * 3 + k] + N[src[i + 1] * 3 + k] + N[src[i + 2] * 3 + k]));
    const side = n.indexOf(Math.max(...n));
    const [a, b] = side === 0 ? [2, 1] : side === 1 ? [0, 2] : [0, 1];
    for (let k = 0; k < 3; k++) {
      const v = src[i + k];
      const key = v * 3 + side;
      let id = seen.get(key);
      if (id === undefined) {
        id = pos.length / 3;
        seen.set(key, id);
        for (let c = 0; c < 3; c++) {
          pos.push(P[v * 3 + c]);
          nrm.push(N[v * 3 + c]);
        }
        uv.push(P[v * 3 + a] - mid[a], P[v * 3 + b] - mid[b]);
      }
      index.push(id);
    }
  }
  const out = new BufferGeometry();
  out.setAttribute('position', new BufferAttribute(new Float32Array(pos), 3));
  out.setAttribute('normal', new BufferAttribute(new Float32Array(nrm), 3));
  out.setAttribute('uv', new BufferAttribute(new Float32Array(uv), 2));
  out.setIndex(index);
  return out;
}

const smooth = (t) => (t <= 0 ? 0 : t >= 1 ? 1 : t * t * (3 - 2 * t));
function duvetGeometry(part) {
  const [W, D, H] = part.size; // mm; top of the cloth = H, it lies along y
  const over = part.over ?? 30;
  const hang = part.hang ?? 150;
  const thick = Math.min(H * 0.75, 70);
  const cols = 96;
  const rows = Math.max(48, Math.round((96 * D) / W));
  const n = (cols + 1) * (rows + 1);
  const top = new Float32Array(n * 3);
  const uv = new Float32Array(n * 2);
  // height (mm) of the top surface at a plan point: flat on the mattress with
  // soft folds, dropping over the shoulder past the overhang
  const height = (x, y) => {
    const dOut = Math.max(over - x, x - (W - over), over - y, 0);
    const drop = hang * smooth(dOut / over);
    const dIn = Math.min(x - over, W - over - x, y - over, D - y);
    const w = smooth(dIn / 160);
    const fx = (x / W) * Math.PI * 2;
    const fy = (y / D) * Math.PI * 2;
    const folds =
      Math.sin(fx * 1.3 + 0.7) * Math.sin(fy * 1.7 + 1.4) * 5 +
      Math.sin(fx * 0.6 + fy * 2.3 + 2.1) * 4 +
      Math.cos(fx * 0.9 - fy * 1.1 + 0.4) * 3;
    const crown = 10 * (1 - Math.pow((x - W / 2) / (W / 2), 2)) * w;
    return H - drop + (folds + crown) * w;
  };
  let k = 0;
  for (let r = 0; r <= rows; r++) {
    const y = (r / rows) * D;
    for (let c = 0; c <= cols; c++) {
      const x = (c / cols) * W;
      top[k * 3] = x * S;
      top[k * 3 + 1] = height(x, y) * S;
      top[k * 3 + 2] = -y * S;
      uv[k * 2] = (x / W) * 1.2;
      uv[k * 2 + 1] = (y / D) * 1.6;
      k++;
    }
  }
  // the underside: the top pushed down its normal by the cloth thickness
  const tmp = new BufferGeometry();
  tmp.setAttribute('position', new BufferAttribute(top, 3));
  const idxTop = [];
  for (let r = 0; r < rows; r++)
    for (let c = 0; c < cols; c++) {
      const a = r * (cols + 1) + c;
      idxTop.push(a, a + 1, a + cols + 1, a + 1, a + cols + 2, a + cols + 1);
    }
  tmp.setIndex(idxTop);
  tmp.computeVertexNormals();
  const nrm = tmp.attributes.normal.array;
  const pos = new Float32Array(n * 6);
  pos.set(top, 0);
  for (let i = 0; i < n; i++) {
    pos[(n + i) * 3] = top[i * 3] - nrm[i * 3] * thick * S;
    pos[(n + i) * 3 + 1] = top[i * 3 + 1] - nrm[i * 3 + 1] * thick * S;
    pos[(n + i) * 3 + 2] = top[i * 3 + 2] - nrm[i * 3 + 2] * thick * S;
  }
  const uv2 = new Float32Array(n * 4);
  uv2.set(uv, 0);
  uv2.set(uv, n * 2);
  const index = [...idxTop];
  for (let i = 0; i < idxTop.length; i += 3) index.push(idxTop[i] + n, idxTop[i + 2] + n, idxTop[i + 1] + n);
  // close the rim: walls between the two sheets along all four edges
  const rim = [];
  for (let c = 0; c <= cols; c++) rim.push(c); // y = 0 (foot)
  for (let r = 1; r <= rows; r++) rim.push(r * (cols + 1) + cols); // x = W
  for (let c = cols - 1; c >= 0; c--) rim.push(rows * (cols + 1) + c); // y = D (head)
  for (let r = rows - 1; r >= 1; r--) rim.push(r * (cols + 1)); // x = 0
  for (let i = 0; i < rim.length; i++) {
    const a = rim[i];
    const b = rim[(i + 1) % rim.length];
    index.push(a, a + n, b, b, a + n, b + n);
  }
  const g = new BufferGeometry();
  g.setAttribute('position', new BufferAttribute(pos, 3));
  g.setAttribute('uv', new BufferAttribute(uv2, 2));
  g.setIndex(index);
  g.computeVertexNormals();
  tmp.dispose();
  return g;
}

function LocalSoft({ part, color, hovered, opacity = 1, ...handlers }) {
  const geom = useMemo(
    () => (part.soft === 'duvet' ? duvetGeometry(part) : superellipsoidGeometry(part.size, SOFT_SHAPES[part.soft] || SOFT_SHAPES.pillow)),
    [part]
  );
  useEffect(() => () => geom.dispose(), [geom]);
  return (
    <mesh
      position={[part.pos[0] * S, part.pos[2] * S, -part.pos[1] * S]}
      geometry={geom}
      material={partMaterial(part, color, hovered, opacity)}
      {...handlers}
    />
  );
}

// A part with "disc": true renders as a cylinder along its thinnest axis
// (ties go to y, the front/back axis) — a porthole or dial face on a front,
// a drilled hole on a side. Radius comes from the other two sizes, length
// from the thin one. "disc": "x" | "y" | "z" pins the axis instead, for a
// cylinder longer than it is wide (a standing jar or bottle is "z").
// Render-only sugar like "round": geometry.js still sees the plain AABB.
const DISC_AXES = { x: 0, y: 1, z: 2 };
function LocalDisc({ part, color, hovered, opacity = 1, ...handlers }) {
  const [sx, sy, sz] = part.size;
  const axis = DISC_AXES[part.disc] ?? (sy <= sx && sy <= sz ? 1 : sx <= sz ? 0 : 2);
  const other = [0, 1, 2].filter((a) => a !== axis);
  const r = (Math.min(part.size[other[0]], part.size[other[1]]) / 2) * S;
  const pos = [
    (part.pos[0] + sx / 2) * S,
    (part.pos[2] + sz / 2) * S,
    -(part.pos[1] + sy / 2) * S,
  ];
  // cylinderGeometry stands along three.y (= data z); tip it onto data y or x
  const rotation = axis === 1 ? [Math.PI / 2, 0, 0] : axis === 0 ? [0, 0, Math.PI / 2] : [0, 0, 0];
  return (
    <mesh position={pos} rotation={rotation} material={partMaterial(part, color, hovered, opacity)} {...handlers}>
      <cylinderGeometry args={[r, r, part.size[axis] * S, 48]} />
    </mesh>
  );
}

// Whether part boxes draw their faint black edge outlines. On by default (the
// single-piece view reads better with them); the apartment view turns them off
// because at that scale the lines pile up and make every piece look busy.
const EdgesContext = createContext(true);
// Whether the parts are boards cut from sheets, whose untaped edges show raw
// chipboard. False for bought pieces: their parts only model the look.
const BoardsContext = createContext(true);

// Registry of everything that opens (doors, drawers, flaps, pull-outs, room
// doors) so the scripted tour can drive them: a Map of key -> record
// { key, kind, piece, pieceId, part, center:[x,y,z] mm, setOpen }. Null in
// the single-piece viewer, where nothing registers.
const OpenablesContext = createContext(null);
function useOpenable(meta, setOpen) {
  const reg = useContext(OpenablesContext);
  useEffect(() => {
    if (!reg || !meta) return undefined;
    reg.set(meta.key, { ...meta, setOpen });
    return () => reg.delete(meta.key);
  }, [reg, meta, setOpen]);
}

// An adjustable plastic furniture leg (the FE.9020 "nogice" in the hardware
// catalogue): round mounting plate, socket, column and the knurled adjuster
// foot, stacked inside the part's box. Any hardware part named leg* gets this.
function Leg({ part, color, hovered, ...handlers }) {
  const [sx, sy, h] = part.size;
  const cx = (part.pos[0] + sx / 2) * S;
  const cz = -(part.pos[1] + sy / 2) * S;
  const z0 = part.pos[2];
  const rMax = Math.min(sx, sy) / 2;
  const segs = [
    { r: rMax, z: h - 4, dz: 4 }, // mounting plate
    { r: Math.min(18, rMax), z: h - 24, dz: 20 }, // socket
    { r: Math.min(13, rMax), z: 14, dz: Math.max(h - 38, 1) }, // column
    { r: Math.min(23, rMax), z: 0, dz: 14 }, // adjuster foot
  ];
  return (
    <group {...handlers}>
      {segs.map((sg, i) => (
        <mesh key={i} position={[cx, (z0 + sg.z + sg.dz / 2) * S, cz]} material={sharedMaterial({ color, hovered, roughness: 0.6 })}>
          <cylinderGeometry args={[sg.r * S, sg.r * S, sg.dz * S, 32]} />
        </mesh>
      ))}
    </group>
  );
}

// A part box in piece-local coordinates (rendered inside the placement group).
// BoxGeometry material slots in three space: +x, -x, +y, -y, +z, -z. With
// three.y = data z and three.z = -data y that is, in piece-local face keys:
const FACE_SLOTS = ['+x', '-x', '+z', '-z', '-y', '+y'];
const RAW_EDGE = '#c9b58e'; // untaped chipboard edge

// One-material look of a non-board part (hardware, appliance, metal, fabric).
const partMaterial = (part, color, hovered, opacity) =>
  sharedMaterial({
    color,
    hovered,
    opacity,
    metalness: part.metal ? 0.5 : 0,
    roughness: part.metal ? 0.28 : 1,
    map: part.fabric ? getFabricTexture(part.fabric) : part.grain ? cachedTexture('grain', makeGrainTexture) : null,
  });

// Parts with a shape of their own (shapes.js: loft, pad, star, bar). The
// meshes are kept by value: six chairs share one seat.
const shapeCache = new Map();
function shapeGeometry(part) {
  const key = shapeKey(part);
  let g = shapeCache.get(key);
  if (!g) {
    const m = shapeMesh(part);
    const toThree = (list, k) => {
      const out = new Float32Array(list.length);
      for (let i = 0; i < list.length; i += 3) {
        out[i] = list[i] * k;
        out[i + 1] = list[i + 2] * k;
        out[i + 2] = -list[i + 1] * k;
      }
      return new BufferAttribute(out, 3);
    };
    g = new BufferGeometry();
    g.setAttribute('position', toThree(m.positions, S));
    g.setAttribute('normal', toThree(m.normals, 1));
    g.setAttribute('uv', new BufferAttribute(new Float32Array(m.uvs), 2));
    g.setIndex(m.indices);
    shapeCache.set(key, g);
  }
  return g;
}
function LocalShape({ part, color, hovered, opacity = 1, ...handlers }) {
  return (
    <mesh
      position={[part.pos[0] * S, part.pos[2] * S, -part.pos[1] * S]}
      geometry={shapeGeometry(part)}
      material={partMaterial(part, color, hovered, opacity)}
      {...handlers}
    />
  );
}

// A board as a single-draw box: the edge banding is painted per vertex (the
// decor colour on the wide faces and taped edges, raw chipboard on the rest)
// instead of six materials. BoxGeometry lays its 24 vertices out four per
// face in the FACE_SLOTS order, so face i owns vertices 4i..4i+3.
const vertexColor = new Color();
function bandedBoxGeometry(size, color, faces) {
  const g = new BoxGeometry(size[0] * S, size[2] * S, size[1] * S);
  const colors = new Float32Array(g.attributes.position.count * 3);
  FACE_SLOTS.forEach((key, i) => {
    vertexColor.set(faces.narrow.includes(key) && !faces.banded.includes(key) ? RAW_EDGE : color);
    for (let v = i * 4; v < i * 4 + 4; v++) vertexColor.toArray(colors, v * 3);
  });
  g.setAttribute('color', new BufferAttribute(colors, 3));
  return g;
}

function LocalBox({ part, color, hovered, opacity = 1, ...handlers }) {
  const showEdges = useContext(EdgesContext);
  const boards = useContext(BoardsContext);
  // boards show their edge banding: taped narrow faces in the decor colour,
  // untaped ones as raw chipboard (hardware, appliances, fabric: one material)
  const faces = useMemo(
    () => (!boards || part.hardware || part.appliance || part.metal || part.fabric || !part.name ? null : bandedFaces(part)),
    [part, boards]
  );
  // keyed by value, not by the part object: doors and drawers rebuild their
  // part descriptors on every render and must not re-upload geometry
  const geomKey = faces
    ? `${part.size.join()}|${color}|${faces.banded.join()}|${faces.narrow.join()}|${!!part.grain}`
    : part.grain
      ? `${part.size.join()}|grain`
      : null;
  const geom = useMemo(
    () => {
      if (!geomKey) return null;
      const g = faces ? bandedBoxGeometry(part.size, color, faces) : new BoxGeometry(part.size[0] * S, part.size[2] * S, part.size[1] * S);
      return part.grain ? grainUv(g, part.size) : g;
    },
    [geomKey] // eslint-disable-line react-hooks/exhaustive-deps
  );
  useEffect(() => () => geom?.dispose(), [geom]);
  if (part.hardware && part.name.startsWith('leg')) {
    return <Leg part={part} color={color} hovered={hovered} {...handlers} />;
  }
  if (hasShape(part)) {
    return <LocalShape part={part} color={color} hovered={hovered} opacity={opacity} {...handlers} />;
  }
  if (part.soft) {
    return <LocalSoft part={part} color={color} hovered={hovered} opacity={opacity} {...handlers} />;
  }
  if (part.disc) {
    return <LocalDisc part={part} color={color} hovered={hovered} opacity={opacity} {...handlers} />;
  }
  if (part.round || part.cutout || part.notch) {
    return <LocalRounded part={part} color={color} hovered={hovered} opacity={opacity} {...handlers} />;
  }
  const size = [part.size[0] * S, part.size[2] * S, part.size[1] * S];
  const pos = [
    (part.pos[0] + part.size[0] / 2) * S,
    (part.pos[2] + part.size[2] / 2) * S,
    -(part.pos[1] + part.size[1] / 2) * S,
  ];
  const material = faces
    ? sharedMaterial({ vertexColors: true, hovered, opacity, map: part.grain ? cachedTexture('grain', makeGrainTexture) : null })
    : partMaterial(part, color, hovered, opacity);
  return (
    <mesh position={pos} {...(geom ? { geometry: geom } : {})} material={material} {...handlers}>
      {!geom && <boxGeometry args={size} />}
      {showEdges && opacity === 1 && !part.fabric && (faces || !part.grain) && (
        <Edges>
          <lineBasicMaterial color="#000000" transparent opacity={0.22} />
        </Edges>
      )}
    </mesh>
  );
}

// Many small boxes and cylinders that never move against each other (a door leaf
// with its hardware, a casing) drawn as one mesh per material instead of one
// each. items: [{ part, color, opacity }]; only plain, "disc" and "grain" parts.
function MergedParts({ items, hovered }) {
  const key = JSON.stringify(items); // the callers rebuild the list every render
  const groups = useMemo(() => {
    const by = new Map();
    for (const { part, color, opacity = 1 } of items) {
      const k = `${color}|${opacity}|${!!part.metal}|${!!part.grain}`;
      if (!by.has(k)) by.set(k, { part, color, opacity, geoms: [] });
      const [sx, sy, sz] = part.size.map((v) => v * S);
      let g;
      if (part.disc) {
        const len = { x: sx, y: sy, z: sz }[part.disc];
        const r = Math.min(...['x', 'y', 'z'].filter((a) => a !== part.disc).map((a) => ({ x: sx, y: sy, z: sz })[a])) / 2;
        g = new CylinderGeometry(r, r, len, 20);
        if (part.disc === 'x') g.rotateZ(Math.PI / 2);
        if (part.disc === 'y') g.rotateX(Math.PI / 2);
      } else {
        g = new BoxGeometry(sx, sz, sy);
        if (part.grain) grainUv(g, part.size);
      }
      g.translate(part.pos[0] * S + sx / 2, part.pos[2] * S + sz / 2, -(part.pos[1] * S + sy / 2));
      by.get(k).geoms.push(g);
    }
    return [...by.values()].map(({ geoms, ...g }) => {
      const geometry = mergeGeometries(geoms);
      geoms.forEach((x) => x.dispose());
      return { ...g, geometry };
    });
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => groups.forEach((g) => g.geometry.dispose()), [groups]);
  return groups.map((g, i) => <mesh key={i} geometry={g.geometry} material={partMaterial(g.part, g.color, hovered, g.opacity)} />);
}

// Door leaf layouts per style, in "leaf plane" coordinates:
// u = along the width (0 at the hinge), z = up, t = thickness across the leaf,
// at = how far the piece's middle sits off the middle of the slab (+ = toward
// the side the door swings to; default 0). disc: 'u' | 'z' | 't' makes it a
// cylinder along that axis. RoomDoor maps them to boxes in the room.
const DOOR_WHITE = '#f2f1ed';
const DOOR_GLASS = '#d3e4ee';
const DOOR_METAL = '#b4b8bd';
const DOOR_LEAF_T = 44; // slab thickness; hardware is centred on the slab
const DOOR_GAP = 3; // between the leaf and the frame liner
const DOOR_FLOOR_GAP = 7;

const round = (u, z, r, t, at, extra) => ({ u: u - r, du: 2 * r, z: z - r, dz: 2 * r, t, at, disc: 't', color: DOOR_METAL, metal: true, ...extra });

// Lever handles on both faces of a slab T thick, spindle at (u, z): a rose, a
// neck and a round lever pointing at the hinge. plate = a long security plate
// instead of the rose.
function leverHandle(u, z, T, plate = false) {
  return [1, -1].flatMap((s) => {
    const face = T / 2;
    return [
      plate
        ? { u: u - 22, du: 44, z: z - 150, dz: 230, t: 9, at: s * (face + 4.5), color: DOOR_METAL, metal: true }
        : round(u, z, 26, 8, s * (face + 4)),
      round(u, z, 9, 46, s * (face + 23)),
      { u: u - 122, du: 131, z: z - 9, dz: 18, t: 18, at: s * (face + 46), disc: 'u', color: DOOR_METAL, metal: true },
    ];
  });
}
// Key rose with its slot, both faces.
const keyRose = (u, z, T, r = 26) =>
  [1, -1].flatMap((s) => [
    round(u, z, r, 8, s * (T / 2 + 4)),
    round(u, z + 4, 5, 1, s * (T / 2 + 8.2), { color: '#26282b', metal: false }),
    { u: u - 2, du: 4, z: z - 12, dz: 16, t: 1, at: s * (T / 2 + 8.2), color: '#26282b' },
  ]);
// Barrel hinges: knuckles standing on the swing side of the hinge edge.
const barrelHinges = (h, T, zs = [230, h / 2, h - 230]) =>
  zs.map((z) => ({ u: -8, du: 15, z: z - 45, dz: 90, t: 15, at: T / 2 + 4, disc: 'z', color: DOOR_METAL, metal: true }));

// Frame-and-panel leaf: stiles, rails at the given heights [z0, z1], and in
// each field between them a sunk panel (or glass) with a moulding around it.
function framedLeaf(w, h, stile, rails, field) {
  const T = DOOR_LEAF_T;
  const inner = w - 2 * stile;
  const out = [
    { u: 0, du: stile, z: 0, dz: h, t: T, color: DOOR_WHITE },
    { u: w - stile, du: stile, z: 0, dz: h, t: T, color: DOOR_WHITE },
    ...rails.map(([z0, z1]) => ({ u: stile, du: inner, z: z0, dz: z1 - z0, t: T, color: DOOR_WHITE })),
  ];
  for (let i = 0; i + 1 < rails.length; i++) {
    const z0 = rails[i][1];
    const dz = rails[i + 1][0] - z0;
    const m = 14; // moulding width
    const mould = { t: T - 14, color: '#e4e2dc' };
    out.push(
      { u: stile, du: inner, z: z0, dz, ...field(i) },
      { u: stile, du: m, z: z0, dz, ...mould },
      { u: w - stile - m, du: m, z: z0, dz, ...mould },
      { u: stile + m, du: inner - 2 * m, z: z0, dz: m, ...mould },
      { u: stile + m, du: inner - 2 * m, z: z0 + dz - m, dz: m, ...mould }
    );
  }
  return out;
}
const PANEL = { t: 16, color: '#eeece7' };
const GLASS = { t: 8, color: DOOR_GLASS, opacity: 0.32 };

// w x h is the leaf itself, already clear of the frame.
function doorLeafParts(style, w, h) {
  const T = DOOR_LEAF_T;
  const uh = w - 58; // spindle and key line, on the middle of the latch stile
  const zh = 1040;
  switch (style) {
    case 'entrance': {
      // security door: walnut slab with routed lines, a long plate, two locks,
      // a peephole
      const D = 54;
      return [
        { u: 0, du: w, z: 0, dz: h, t: D, color: '#7d5a3e', grain: true },
        ...[0.2, 0.4, 0.6, 0.8].map((k) => ({ u: 0, du: w, z: h * k - 3, dz: 6, t: D + 0.8, color: '#4f3826' })),
        ...leverHandle(uh, zh, D, true),
        ...[1, -1].flatMap((s) => [
          round(uh, zh - 95, 11, 16, s * (D / 2 + 8), { color: '#8a8e94' }), // cylinder in the plate
          round(uh, zh + 230, 26, 9, s * (D / 2 + 4.5)), // upper lock
          round(uh, zh + 230, 10, 14, s * (D / 2 + 7), { color: '#8a8e94' }),
          round(w / 2, 1500, 13, 5, s * (D / 2 + 2.5)), // peephole
          round(w / 2, 1500, 7, 1, s * (D / 2 + 5.2), { color: '#17181a', metal: false }),
        ]),
        ...barrelHinges(h, D),
      ];
    }
    case 'balcony': {
      // white PVC glass door: full-height glass, a handle on the room side
      const f = 90;
      return [
        ...framedLeaf(w, h, f, [[0, 120], [h - 120, h]], () => GLASS),
        ...[1, -1].flatMap((s) => [
          { u: w - f / 2 - 15, du: 30, z: 1005, dz: 70, t: 10, at: s * (T / 2 + 5), color: DOOR_WHITE },
          round(w - f / 2, 1040, 8, 36, s * (T / 2 + 20), { color: DOOR_WHITE, metal: false }),
          { u: w - f / 2 - 9, du: 18, z: 918, dz: 131, t: 14, at: s * (T / 2 + 38), color: DOOR_WHITE },
        ]),
        ...barrelHinges(h, T, [195, h - 195]).map((p) => ({ ...p, color: '#dcdedf', metal: false })),
      ];
    }
    case 'living':
      // like the inner door, but glazed above the lower panel
      return [
        ...framedLeaf(w, h, 116, [[0, 180], [560, 660], [h - 130, h]], (i) => (i ? GLASS : PANEL)),
        ...leverHandle(uh, zh, T),
        ...keyRose(uh, zh - 95, T),
        ...barrelHinges(h, T),
      ];
    default:
      // 'inner' — white two-panel door
      return [
        ...framedLeaf(w, h, 116, [[0, 180], [800, 920], [h - 130, h]], () => PANEL),
        ...leverHandle(uh, zh, T),
        ...keyRose(uh, zh - 95, T),
        ...barrelHinges(h, T),
      ];
  }
}

// PVC tilt-and-turn window in "leaf plane" coordinates (u along the width,
// z up, t = depth, centered in the wall). Openings ≤ WIN_SINGLE_MAX wide get
// one sash hinged on the right (handle on the left stile); wider ones get two
// sashes split by a center mullion, each hinged on its outer stile with the
// handles flanking the mullion. Sashes are clickable and swing 90° into the
// room (RoomWindow decides which side that is).
const WIN_SINGLE_MAX = 1201; // nominal 120cm cutoff; loggia7/bath are 1201 and single in reality
const WIN_FRAME = 70; // outer frame profile
const WIN_SASH = 80; // sash frame profile
const WIN_SASH_T = 96; // sash depth
const WIN_MULLION = 90;
const WIN_PVC = '#e3e4e6';
const WIN_SASH_PVC = '#f4f4f2';

// { frame: [parts], sashes: [{ hingeU, parts }] } — sash parts keep absolute u.
function windowParts(w, h) {
  const F = WIN_FRAME;
  const frame = [
    { u: 0, du: F, z: 0, dz: h, t: 84, color: WIN_PVC },
    { u: w - F, du: F, z: 0, dz: h, t: 84, color: WIN_PVC },
    { u: F, du: w - 2 * F, z: 0, dz: F, t: 84, color: WIN_PVC },
    { u: F, du: w - 2 * F, z: h - F, dz: F, t: 84, color: WIN_PVC },
  ];
  const sashes = [];
  // one sash spanning [u0, u0+sw] inside the outer frame; handleU = handle
  // center, the hinge is on the opposite stile
  const sash = (u0, sw, handleU) => {
    const Sf = WIN_SASH;
    const hingeU = handleU < u0 + sw / 2 ? u0 + sw : u0;
    sashes.push({
      hingeU,
      parts: [
        { u: u0, du: Sf, z: F, dz: h - 2 * F, t: WIN_SASH_T, color: WIN_SASH_PVC },
        { u: u0 + sw - Sf, du: Sf, z: F, dz: h - 2 * F, t: WIN_SASH_T, color: WIN_SASH_PVC },
        { u: u0 + Sf, du: sw - 2 * Sf, z: F, dz: Sf, t: WIN_SASH_T, color: WIN_SASH_PVC },
        { u: u0 + Sf, du: sw - 2 * Sf, z: h - F - Sf, dz: Sf, t: WIN_SASH_T, color: WIN_SASH_PVC },
        { u: u0 + Sf, du: sw - 2 * Sf, z: F + Sf, dz: h - 2 * F - 2 * Sf, t: 20, color: DOOR_GLASS, opacity: 0.35 },
        { u: handleU - 16, du: 32, z: h / 2 - 85, dz: 170, t: 120, color: '#d8dadc' },
      ],
    });
  };
  if (w <= WIN_SINGLE_MAX) {
    sash(F, w - 2 * F, F + WIN_SASH / 2); // handle on the left stile
  } else {
    const sw = (w - 2 * F - WIN_MULLION) / 2;
    frame.push({ u: F + sw, du: WIN_MULLION, z: F, dz: h - 2 * F, t: 84, color: WIN_PVC });
    sash(F, sw, F + sw - WIN_SASH / 2); // handles flank the mullion
    sash(F + sw + WIN_MULLION, sw, F + sw + WIN_MULLION + WIN_SASH / 2);
  }
  return { frame, sashes };
}

// Which way a window opens: the side of the wall facing the room. Default is
// the side toward the apartment floor's center; an opening may pin it with
// "inside": "+x" | "-x" | "+y" | "-y". Returns ±1 along the wall's normal axis
// (y for a wall running along x, x for one running along y).
function windowInside(opening, floor, horiz) {
  const axis = horiz ? 'y' : 'x';
  if (opening.inside) {
    if (opening.inside[1] !== axis) throw new Error(`${opening.name}: "inside" must be ±${axis}`);
    return opening.inside[0] === '-' ? -1 : 1;
  }
  const i = horiz ? 1 : 0;
  const fc = floor ? floor.pos[i] + floor.size[i] / 2 : 0;
  const oc = opening.pos[i] + opening.size[i] / 2;
  return fc >= oc ? 1 : -1;
}

// One clickable sash: pivots on a vertical axis at the inside edge of its
// hinge stile and swings 90° into the room with damping (same feel as doors).
function WindowSash({ sash, horiz, vIn, open, hovered, ...handlers }) {
  const ref = useRef();
  const dir = sash.parts[0].u + 1 > sash.hingeU ? 1 : -1; // sash extends from the hinge in ±u
  // rotation.y = +90° is CCW seen from above in data space; pick the sign that
  // carries the sash (direction dir along u) onto the inside normal (vIn along v)
  const cw = horiz ? dir * vIn : -dir * vIn;
  const target = open ? cw * MathUtils.degToRad(90) : 0;
  const vAxis = vIn * (WIN_SASH_T / 2);
  useFrame((_, dt) => {
    if (ref.current) {
      ref.current.rotation.y = MathUtils.damp(ref.current.rotation.y, target, 6, dt);
    }
  });
  return (
    <group
      ref={ref}
      position={horiz ? [sash.hingeU * S, 0, -vAxis * S] : [vAxis * S, 0, -sash.hingeU * S]}
      {...handlers}
    >
      {sash.parts.map((p, i) => {
        const u = p.u - sash.hingeU;
        const v = -p.t / 2 - vAxis;
        return (
          <LocalBox
            key={i}
            part={horiz ? { pos: [u, v, p.z], size: [p.du, p.t, p.dz] } : { pos: [v, u, p.z], size: [p.t, p.du, p.dz] }}
            color={p.color}
            opacity={p.opacity ?? 1}
            hovered={hovered}
          />
        );
      })}
    </group>
  );
}

// A window opening: static frame + clickable sash(es) + glass, centered in the
// wall thickness. Registered as an openable (key "opening:<name>") so the tour
// can open it like a door; one click/record toggles every sash.
function RoomWindow({ opening, floor, hovered, onPointerOver, onPointerOut }) {
  const [open, setOpen] = useState(false);
  const meta = useMemo(
    () => ({
      key: `opening:${opening.name}`,
      kind: 'window',
      piece: '',
      pieceId: '',
      part: opening.name,
      center: [0, 1, 2].map((a) => opening.pos[a] + opening.size[a] / 2),
    }),
    [opening]
  );
  useOpenable(meta, setOpen);
  const [sx, sy, sz] = opening.size;
  const horiz = sx >= sy;
  const w = horiz ? sx : sy;
  const { frame, sashes } = useMemo(() => windowParts(w, sz), [w, sz]);
  const vIn = windowInside(opening, floor, horiz);
  const ox = horiz ? opening.pos[0] : opening.pos[0] + sx / 2;
  const oy = horiz ? opening.pos[1] + sy / 2 : opening.pos[1];
  const handlers = {
    onClick: (e) => {
      e.stopPropagation();
      setOpen((o) => !o);
    },
    onPointerOver: (e) => {
      document.body.style.cursor = 'pointer';
      onPointerOver?.(e);
    },
    onPointerOut: (e) => {
      document.body.style.cursor = 'auto';
      onPointerOut?.(e);
    },
  };
  return (
    <group
      position={[ox * S, opening.pos[2] * S, -oy * S]}
      onPointerOver={onPointerOver}
      onPointerOut={onPointerOut}
    >
      {frame.map((p, i) => (
        <LocalBox
          key={i}
          part={
            horiz
              ? { pos: [p.u, -p.t / 2, p.z], size: [p.du, p.t, p.dz] }
              : { pos: [-p.t / 2, p.u, p.z], size: [p.t, p.du, p.dz] }
          }
          color={p.color}
          opacity={p.opacity ?? 1}
          hovered={hovered}
        />
      ))}
      {sashes.map((sash, i) => (
        <WindowSash key={`s${i}`} sash={sash} horiz={horiz} vIn={vIn} open={open} hovered={hovered} {...handlers} />
      ))}
    </group>
  );
}

// Frame around a door opening: a liner covering the reveal (the raw wall edge
// inside the opening, visible when the leaf is open) plus, for architrave
// styles, flat casing legs and a head on each wall face. Same leaf-plane
// coords as doorLeafParts, static (no swing).
const CASING_W = 70;
const CASING_T = 18;
const LINER_T = 20;
// side = +1 / -1: the wall face the leaf lies against; the stop it closes on
// lines the rest of the depth. The architraves have a raised outer band.
function doorCasingParts(horiz, away, w, h, wall, side, architrave = true) {
  const boxes = [];
  if (architrave) {
    const flat = 13; // thickness of the inner, lower part
    const band = 18; // width of the raised outer band
    for (const s of [-1, 1]) {
      const y = (t) => (s < 0 ? { y: -wall / 2 - t, dy: t } : { y: wall / 2, dy: t });
      boxes.push(
        { u: away - CASING_W + band, du: CASING_W - band, z: 0, dz: h + CASING_W - band, ...y(flat) },
        { u: away + w, du: CASING_W - band, z: 0, dz: h + CASING_W - band, ...y(flat) },
        { u: away, du: w, z: h, dz: CASING_W - band, ...y(flat) },
        { u: away - CASING_W, du: band, z: 0, dz: h + CASING_W, ...y(CASING_T) },
        { u: away + w + CASING_W - band, du: band, z: 0, dz: h + CASING_W, ...y(CASING_T) },
        { u: away - CASING_W + band, du: w + 2 * (CASING_W - band), z: h + CASING_W - band, dz: band, ...y(CASING_T) }
      );
    }
  }
  // reveal liner: two legs and a head lining the opening, full wall depth
  boxes.push(
    { u: away, du: LINER_T, z: 0, dz: h, y: -wall / 2, dy: wall },
    { u: away + w - LINER_T, du: LINER_T, z: 0, dz: h, y: -wall / 2, dy: wall },
    { u: away + LINER_T, du: w - 2 * LINER_T, z: h - LINER_T, dz: LINER_T, y: -wall / 2, dy: wall }
  );
  const stop = wall - DOOR_LEAF_T - 2;
  if (stop > 5) {
    const y = { y: side > 0 ? -wall / 2 : wall / 2 - stop, dy: stop };
    const k = 14; // how far the stop stands into the opening
    boxes.push(
      { u: away + LINER_T, du: k, z: 0, dz: h - LINER_T, ...y },
      { u: away + w - LINER_T - k, du: k, z: 0, dz: h - LINER_T, ...y },
      { u: away + LINER_T + k, du: w - 2 * (LINER_T + k), z: h - LINER_T - k, dz: k, ...y }
    );
  }
  return boxes.map((b) =>
    horiz
      ? { pos: [b.u, b.y, b.z], size: [b.du, b.dy ?? CASING_T, b.dz] }
      : { pos: [b.y, b.u, b.z], size: [b.dy ?? CASING_T, b.du, b.dz] }
  );
}

// A clickable door: pivots on a vertical hinge at its outer edge (the edge
// farther from the piece's center) and swings open/closed with damping.
// A clickable hinged door leaf. Fronts face local -y by default; a side-facing
// leaf ("face": "+x" etc.) is built in its canonical frame (frontFrame: facing
// -y, width along x, origin at the left end of the back plane) and the outer
// group turns the whole thing into place. attachments = parts riding on the
// door (bins, inner liner) that swing along.
function Door({ part, attachments = [], color, bbox, hovered, openable, showHandle = true, handleHot = false }) {
  const [open, setOpen] = useState(false);
  useOpenable(openable, setOpen);
  const ref = useRef();
  const f = useMemo(() => frontFrame(part, bbox), [part, bbox]);
  const { w, t, h, z0, hingeLeft, alpha, origin } = f;
  const hx = hingeLeft ? 0 : w; // hinge edge in the canonical frame (back plane is y = 0)
  const target = open ? (hingeLeft ? -1 : 1) * MathUtils.degToRad(90) : 0;

  useFrame((_, dt) => {
    if (ref.current) {
      ref.current.rotation.y = MathUtils.damp(ref.current.rotation.y, target, 6, dt);
    }
  });

  // Canonical leaf and riders, shifted so the hinge edge sits at the origin.
  const leaf = { ...part, pos: [-hx, -t, z0], size: [w, t, h] };
  const riders = attachments.map((a) => {
    const lb = f.toLocal(aabbOf(a.pos, a.size));
    return {
      ...a,
      pos: [lb.min[0] - hx, lb.min[1], lb.min[2]],
      size: [lb.max[0] - lb.min[0], lb.max[1] - lb.min[1], lb.max[2] - lb.min[2]],
    };
  });
  const handlers = {
    onClick: (e) => {
      e.stopPropagation();
      setOpen((o) => !o);
    },
    onPointerOver: () => (document.body.style.cursor = 'pointer'),
    onPointerOut: () => (document.body.style.cursor = 'auto'),
  };

  // Vertical bar handle on the free edge, at grab height: ~1050mm from the
  // floor where the leaf allows, else clamped toward the reachable edge (base
  // doors get it near their top, wall/upper doors near their bottom).
  // "handle": "knob" swaps it for a small round knob 55 mm in from the free
  // edge, low on a wall door (70 mm up from its bottom edge) and high on a
  // base door (70 mm under its top edge), centred on a short one.
  const knob = part.handle === 'knob';
  const handle = useMemo(() => {
    const zTop = z0 + h;
    if (knob) {
      const cx = hingeLeft ? w - 55 : -w + 55;
      const zc = h < 320 ? z0 + h / 2 : z0 >= 1000 ? z0 + 70 : zTop - 70;
      return {
        head: { name: 'knob', pos: [cx - 13, -(t + 24), zc - 13], size: [26, 14, 26], disc: true, metal: true },
        neck: { name: 'knob neck', pos: [cx - 5, -(t + 10), zc - 5], size: [10, 10, 10], disc: true, metal: true },
      };
    }
    const zc = h < 320 ? z0 + h / 2 : Math.min(Math.max(1050, z0 + 120), zTop - 120);
    const len = Math.min(160, h - 60);
    return {
      name: 'handle',
      pos: [hingeLeft ? w - 47 : -w + 35, -(t + 30), zc - len / 2],
      size: [12, 30, len],
      metal: true,
      bar: '-y',
    };
  }, [w, t, h, z0, hingeLeft, knob]);

  // "profile": "arch" — a routed groove on the leaf face tracing a tall
  // arch (semicircular top and bottom) 50 mm in from the edges, drawn as an
  // 8 mm ring in a darker shade of the decor just proud of the face. The
  // ends go fully round when the arch is at least twice as tall as wide;
  // on a wide short leaf the corner radius stops at a quarter of the height.
  // Render-only: the cut list still sees a plain 18 mm front.
  const profile = part.profile === 'arch';
  const profileGeom = useMemo(() => {
    if (!profile) return null;
    const inset = 50;
    const g = 8;
    const pw = w - 2 * inset;
    const ph = h - 2 * inset;
    if (pw < 4 * g || ph < 4 * g) return null;
    const r = Math.min(pw / 2, ph / 4);
    const x0 = (-hx + inset) * S;
    const y0 = (z0 + inset) * S;
    const shape = roundedRect(Shape, x0, y0, pw * S, ph * S, r * S);
    shape.holes.push(roundedRect(Path, x0 + g * S, y0 + g * S, (pw - 2 * g) * S, (ph - 2 * g) * S, Math.max(0, r - g) * S));
    return new ShapeGeometry(shape, 32);
  }, [profile, w, h, z0, hx]);
  useEffect(() => () => profileGeom?.dispose(), [profileGeom]);
  const grooveColor = useMemo(() => (profile ? `#${new Color(color).multiplyScalar(0.74).getHexString()}` : null), [profile, color]);

  // Euro hinges on the hinge edge, in three real parts. On the leaf: a 35 mm
  // cup bored 12 mm into its inner face (K 4.5 from the edge), the only part
  // that swings. On the carcass: a mounting plate screwed to the side's inner
  // face (18 in from the carcass front, 45 deep) and the arm clipped onto it,
  // reaching forward past the carcass front into the cup, where the links
  // pivot. Count scales with leaf height; centers 100mm in from top and
  // bottom. Local x: 0 at the hinge edge, sign toward the free edge. The
  // side's inner face sits 15 in from the hinge edge (3 reveal + 18 board),
  // so the plate is at 15..19 and the arm at 19..31.
  const hingeSets = useMemo(() => {
    const n = hingesPerDoor(h);
    const d = hingeLeft ? 1 : -1; // direction toward the free edge
    const ax = (x0, wx) => (d > 0 ? x0 : -x0 - wx); // box from x0, wx wide, mirrored for a right hinge
    return Array.from({ length: n }, (_, i) => {
      const zc = z0 + (n === 1 ? h / 2 : 100 + ((h - 200) * i) / (n - 1));
      return {
        cup: { name: 'hinge cup', pos: [ax(4.5, 35), -12, zc - 17.5], size: [35, 13, 35], disc: true, metal: true },
        arm: { name: 'hinge arm', pos: [hx + ax(19, 12), -10, zc - 7], size: [12, 73, 14], metal: true },
        plate: { name: 'hinge plate', pos: [hx + ax(15, 4), 18, zc - 24], size: [4, 45, 48], metal: true },
      };
    });
  }, [h, z0, hingeLeft, hx]);

  return (
    <group position={[origin[0] * S, 0, -origin[1] * S]} rotation={[0, MathUtils.degToRad(alpha), 0]}>
      <group ref={ref} position={[hx * S, 0, 0]}>
        <LocalBox part={leaf} color={color} hovered={hovered} {...handlers} />
        {hingeSets.map((hs, i) => (
          <LocalBox key={`h${i}`} part={hs.cup} color="#6f757c" hovered={hovered} {...handlers} />
        ))}
        {profileGeom && (
          <mesh
            position={[0, 0, (t + 0.4) * S]}
            geometry={profileGeom}
            material={sharedMaterial({ color: grooveColor, hovered })}
            {...handlers}
          />
        )}
        {showHandle && knob && <LocalBox part={handle.head} color={part.handleColor || '#2a2a2c'} hovered={hovered || handleHot} {...handlers} />}
        {showHandle && knob && <LocalBox part={handle.neck} color={part.handleColor || '#2a2a2c'} hovered={hovered || handleHot} {...handlers} />}
        {showHandle && !knob && <LocalBox part={handle} color={handleColor(part)} hovered={hovered || handleHot} {...handlers} />}
        {riders.map((a, i) => (
          <LocalBox
            key={i}
            part={a}
            color={a.color || color}
            opacity={a.opacity ?? 1}
            hovered={hovered}
            {...handlers}
          />
        ))}
      </group>
      {hingeSets.map((hs, i) => (
        <group key={`p${i}`}>
          <LocalBox part={hs.plate} color="#9aa0a8" hovered={hovered} {...handlers} />
          <LocalBox part={hs.arm} color="#9aa0a8" hovered={hovered} {...handlers} />
        </group>
      ))}
    </group>
  );
}

// A clickable bottom-hinged flap (dishwasher / oven front): pivots on its
// bottom edge at the carcass front plane and tilts forward to horizontal.
// Same canonical-frame treatment as Door, so a side-facing flap works too.
function Flap({ part, color, hovered, openable }) {
  const [open, setOpen] = useState(false);
  useOpenable(openable, setOpen);
  const ref = useRef();
  const f = useMemo(() => frontFrame(part), [part]);
  const { w, t, h, z0, alpha, origin } = f;
  const target = open ? MathUtils.degToRad(88) : 0;

  useFrame((_, dt) => {
    if (ref.current) {
      ref.current.rotation.x = MathUtils.damp(ref.current.rotation.x, target, 6, dt);
    }
  });

  const shifted = { ...part, pos: [0, -t, 0], size: [w, t, h] };
  // bar handle along the top edge: a furniture bar on a panel flap (dishwasher),
  // an almost full-width oven-style bar on an appliance flap
  const len = part.appliance ? w - 60 : Math.min(160, w - 60);
  const handle = { name: 'handle', pos: [w / 2 - len / 2, -(t + 30), h - 56], size: [len, 30, 12], metal: true, bar: '-y' };
  const handlers = {
    onClick: (e) => {
      e.stopPropagation();
      setOpen((o) => !o);
    },
    onPointerOver: () => (document.body.style.cursor = 'pointer'),
    onPointerOut: () => (document.body.style.cursor = 'auto'),
  };
  return (
    <group position={[origin[0] * S, 0, -origin[1] * S]} rotation={[0, MathUtils.degToRad(alpha), 0]}>
      <group ref={ref} position={[0, z0 * S, 0]}>
        <LocalBox part={shifted} color={color} hovered={hovered} {...handlers} />
        <LocalBox part={handle} color={handleColor(part)} hovered={hovered} {...handlers} />
      </group>
    </group>
  );
}

// Drawer fronts face -y by default; like doors, a front in a combined piece
// whose run faces another way sets "face". FACE_DIR is the pull direction in
// data space (x, y); DRAWER_AXES picks the axis along the front's width and
// the axis along the pull.
const FACE_DIR = { '-y': [0, -1], '+x': [1, 0], '+y': [0, 1], '-x': [-1, 0] };
const drawerFace = (p) => (FACE_DIR[p.face] ? p.face : '-y');
const drawerAxes = (face) => (face === '+x' || face === '-x' ? { w: 1, pull: 0 } : { w: 0, pull: 1 });

// Horizontal bar handle on a drawer front: centred, 50 mm under the top edge
// (centred on fronts under 120 high), protruding 30 mm along the front's
// face. Piece-local box, drawn by the viewer like door handles - not a part.
function barHandle(front) {
  const face = drawerFace(front);
  const { w, pull } = drawerAxes(face);
  const dir = FACE_DIR[face][pull];
  const len = Math.min(160, front.size[w] - 60);
  const h = front.size[2];
  const pos = [0, 0, front.pos[2] + (h < 120 ? h / 2 : h - 50) - 6];
  const size = [0, 0, 12];
  pos[w] = front.pos[w] + front.size[w] / 2 - len / 2;
  size[w] = len;
  pos[pull] = dir > 0 ? front.pos[pull] + front.size[pull] : front.pos[pull] - 30;
  size[pull] = 30;
  return { name: 'handle', pos, size, metal: true, bar: face };
}

// A clickable drawer: the front and its box slide out along the front
// direction (data-space FACE_DIR, converted to three.js: x -> x, y -> -z).
function Drawer({ pullMm, face = '-y', openable, children }) {
  const [open, setOpen] = useState(false);
  useOpenable(openable, setOpen);
  const ref = useRef();
  const t = useRef(0);
  const target = open ? pullMm * S : 0;
  const [dx, dy] = FACE_DIR[face] ?? FACE_DIR['-y'];

  useFrame((_, dt) => {
    if (ref.current) {
      t.current = MathUtils.damp(t.current, target, 6, dt);
      ref.current.position.set(dx * t.current, 0, -dy * t.current);
    }
  });

  return (
    <group
      ref={ref}
      onClick={(e) => {
        e.stopPropagation();
        setOpen((o) => !o);
      }}
      onPointerOver={() => (document.body.style.cursor = 'pointer')}
      onPointerOut={() => (document.body.style.cursor = 'auto')}
    >
      {children}
    </group>
  );
}

// Group drawer parts for animation: each 'drawer front' takes along the box
// parts (drawer bottom / box sides / box front / box back) whose center falls
// inside the front's width/height span and lies behind it (on the carcass
// side of the front, per its face). Returns the members per front index and
// the set of member indices (so the normal render loop skips them).
function drawerGroups(parts) {
  const isFront = (p) => p.name.startsWith('drawer front');
  const frontIdx = parts.map((p, i) => (isFront(p) ? i : -1)).filter((i) => i >= 0);
  const groups = new Map(frontIdx.map((i) => [i, []]));
  const consumed = new Set();
  parts.forEach((p, i) => {
    if (isFront(p) || !p.name.startsWith('drawer')) return;
    const c = [0, 1, 2].map((a) => p.pos[a] + p.size[a] / 2);
    const f = frontIdx.find((fi) => {
      const fp = parts[fi];
      const face = drawerFace(fp);
      const { w, pull } = drawerAxes(face);
      const inWidth = c[w] > fp.pos[w] && c[w] < fp.pos[w] + fp.size[w];
      const inHeight = c[2] > fp.pos[2] && c[2] < fp.pos[2] + fp.size[2];
      const dir = FACE_DIR[face][pull];
      const behind = dir > 0 ? c[pull] < fp.pos[pull] : c[pull] > fp.pos[pull] + fp.size[pull];
      return inWidth && inHeight && behind;
    });
    if (f !== undefined) {
      groups.get(f).push(i);
      consumed.add(i);
    }
  });
  // hardware riding in the box: the box's own screws and staples and the
  // drawer-side runner profiles — anything flagged hardware whose center lies
  // within 8 mm of the box members' bounding box (the carcass-side runner
  // profile sits just outside it and stays put)
  for (const [fi, members] of groups) {
    const boards = members.filter((m) => !parts[m].hardware);
    if (!boards.length) continue;
    const lo = [0, 1, 2].map((a) => Math.min(...boards.map((m) => parts[m].pos[a])) - 8);
    const hi = [0, 1, 2].map((a) => Math.max(...boards.map((m) => parts[m].pos[a] + parts[m].size[a])) + 8);
    parts.forEach((p, i) => {
      if (!p.hardware || consumed.has(i) || i === fi) return;
      const c = [0, 1, 2].map((a) => p.pos[a] + p.size[a] / 2);
      if ([0, 1, 2].every((a) => c[a] > lo[a] && c[a] < hi[a])) {
        members.push(i);
        consumed.add(i);
      }
    });
  }
  return { groups, consumed };
}

// Pull-out distance: 80% of the box depth along the front's pull axis (falls
// back to 400mm front-only).
const drawerPull = (parts, front, members) => {
  const { pull } = drawerAxes(drawerFace(front));
  return Math.round(0.8 * Math.max(400, ...members.map((i) => parts[i].size[pull])));
};

// Group door-mounted parts for animation, mirroring drawerGroups: parts named
// 'door bin *' (bins, inner door liners) attach to the door leaf (any other
// part named 'door*') whose x/z span contains their center, and swing with it.
function doorGroups(parts) {
  const isBin = (p) => p.name.startsWith('door bin');
  const isLeaf = (p) => p.name.startsWith('door') && !isBin(p);
  const leafIdx = parts.map((p, i) => (isLeaf(p) ? i : -1)).filter((i) => i >= 0);
  const groups = new Map(leafIdx.map((i) => [i, []]));
  const consumed = new Set();
  parts.forEach((p, i) => {
    if (!isBin(p)) return;
    const cx = p.pos[0] + p.size[0] / 2;
    const cz = p.pos[2] + p.size[2] / 2;
    const f = leafIdx.find((fi) => {
      const fp = parts[fi];
      return cx > fp.pos[0] && cx < fp.pos[0] + fp.size[0] && cz > fp.pos[2] && cz < fp.pos[2] + fp.size[2];
    });
    if (f !== undefined) {
      groups.get(f).push(i);
      consumed.add(i);
    }
  });
  // hardware riding in the box: the box's own screws and staples and the
  // drawer-side runner profiles — anything flagged hardware whose center lies
  // within 8 mm of the box members' bounding box (the carcass-side runner
  // profile sits just outside it and stays put)
  for (const [fi, members] of groups) {
    const boards = members.filter((m) => !parts[m].hardware);
    if (!boards.length) continue;
    const lo = [0, 1, 2].map((a) => Math.min(...boards.map((m) => parts[m].pos[a])) - 8);
    const hi = [0, 1, 2].map((a) => Math.max(...boards.map((m) => parts[m].pos[a] + parts[m].size[a])) + 8);
    parts.forEach((p, i) => {
      if (!p.hardware || consumed.has(i) || i === fi) return;
      const c = [0, 1, 2].map((a) => p.pos[a] + p.size[a] / 2);
      if ([0, 1, 2].every((a) => c[a] > lo[a] && c[a] < hi[a])) {
        members.push(i);
        consumed.add(i);
      }
    });
  }
  return { groups, consumed };
}

// A room door: the opening renders as a 40mm leaf that swings on its hinge.
// opening.hinge ('min'/'max') picks the pivot end, opening.swing (+1 CCW / -1 CW
// seen from above) picks the direction, both authored in apartment.json.
function RoomDoor({ opening, hovered, onPointerOver, onPointerOut }) {
  const [open, setOpen] = useState(false);
  const meta = useMemo(
    () => ({
      key: `opening:${opening.name}`,
      kind: 'roomdoor',
      piece: '',
      pieceId: '',
      part: opening.name,
      center: [0, 1, 2].map((a) => opening.pos[a] + opening.size[a] / 2),
    }),
    [opening]
  );
  useOpenable(meta, setOpen);
  const ref = useRef();
  const [sx, sy, sz] = opening.size;
  const horiz = sx >= sy;
  const w = horiz ? sx : sy;
  const hinge = opening.hinge || 'min';
  const swing = opening.swing || -1;
  const hx = horiz
    ? (hinge === 'max' ? opening.pos[0] + sx : opening.pos[0])
    : opening.pos[0] + sx / 2;
  const hy = horiz
    ? opening.pos[1] + sy / 2
    : (hinge === 'max' ? opening.pos[1] + sy : opening.pos[1]);
  const away = hinge === 'max' ? -w : 0;
  const target = open ? swing * MathUtils.degToRad(90) : 0;
  // The leaf hangs on the wall face it swings toward: closed it sits flush
  // with that face inside the opening, open it lies clear of the wall rather
  // than half buried in it (which a pivot on the wall's centre line would do).
  const wall = horiz ? sy : sx;
  const n = doorGeometry(opening).open; // unit vector across the wall, toward the swing side
  const [nx, ny] = n;
  const pivot = horiz ? [0, ny * (wall / 2)] : [nx * (wall / 2), 0];

  useFrame((_, dt) => {
    if (ref.current) {
      ref.current.rotation.y = MathUtils.damp(ref.current.rotation.y, target, 6, dt);
    }
  });

  const inset = LINER_T + DOOR_GAP; // the leaf hangs inside the frame liner
  const leafParts = doorLeafParts(opening.style, w - 2 * inset, sz - inset - DOOR_FLOOR_GAP).map((p) => ({ ...p, u: p.u + inset, z: p.z + DOOR_FLOOR_GAP }));
  const entrance = opening.style === 'entrance';
  const casing = doorCasingParts(
    horiz, away, w, sz, wall, nx || ny,
    opening.style !== 'balcony' // balcony: PVC liner only, no architraves
  );
  const casingColor = entrance ? '#4b4e54' : DOOR_WHITE; // steel frame vs white architrave
  return (
    <group position={[hx * S, opening.pos[2] * S, -hy * S]}>
      <MergedParts items={casing.map((part) => ({ part, color: casingColor }))} hovered={hovered} />
      <group
        ref={ref}
        position={[pivot[0] * S, 0, -pivot[1] * S]}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => !o);
        }}
        onPointerOver={(e) => {
          document.body.style.cursor = 'pointer';
          onPointerOver?.(e);
        }}
        onPointerOut={(e) => {
          document.body.style.cursor = 'auto';
          onPointerOut?.(e);
        }}
      >
        <MergedParts
          hovered={hovered}
          items={leafParts.map((p) => {
            // leaf-plane u has 0 at the hinge; with hinge='max' the leaf extends
            // in -u from the pivot, so mirror u to keep hardware on the right edge
            const u = hinge === 'max' ? w - p.u - p.du : p.u;
            return {
              part: {
                ...(horiz
                  ? { pos: [away + u, ny * ((p.at || 0) - DOOR_LEAF_T / 2) - p.t / 2, p.z], size: [p.du, p.t, p.dz] }
                  : { pos: [nx * ((p.at || 0) - DOOR_LEAF_T / 2) - p.t / 2, away + u, p.z], size: [p.t, p.du, p.dz] }),
                disc: p.disc && (p.disc === 'z' ? 'z' : (p.disc === 'u') === horiz ? 'x' : 'y'),
                metal: p.metal,
                grain: p.grain,
              },
              color: p.color,
              opacity: p.opacity ?? 1,
            };
          })}
        />
      </group>
    </group>
  );
}

// Memoised: hovering changes the root's state, and without this every part of
// every piece would reconcile on each pointer move. Handlers get the entry.
const Placement = memo(function Placement({ entry, collided, showClearances, hovered, onPointerOver, onPointerOut, onDoubleClick }) {
  const { piece, placement } = entry;
  const parts = piece.parts?.length
    ? piece.parts
    : [{ name: piece.name, pos: [0, 0, 0], size: piece.size, color: piece.color || '#8a93a6' }];
  const bb = pieceLocalBBox(piece);
  const rot = (((placement.rot || 0) % 360) + 360) % 360;
  const isFlap = (p) => p.name.startsWith('flap');
  const isPullout = (p) => p.name.startsWith('pullout');
  const { groups: drawers, consumed } = useMemo(() => drawerGroups(parts), [parts]);
  const { groups: doors, consumed: onDoors } = useMemo(() => doorGroups(parts), [parts]);
  // tour registry records for the animated fronts, keyed by placement + part index
  const openMeta = useMemo(
    () =>
      parts.map((p, i) => {
        const kind = doors.has(i) ? 'door' : isFlap(p) ? 'flap' : drawers.has(i) ? 'drawer' : isPullout(p) ? 'pullout' : null;
        if (!kind) return null;
        const b = entry.partBoxes[i];
        return {
          key: `${entry.id}:${i}`,
          kind,
          piece: entry.name,
          pieceId: piece.id,
          part: p.name,
          center: [0, 1, 2].map((a) => (b.min[a] + b.max[a]) / 2),
        };
      }),
    [parts, entry, piece, doors, drawers] // eslint-disable-line react-hooks/exhaustive-deps
  );

  return (
    <BoardsContext.Provider value={!!piece.buildable}>
    <group>
      <ContactShadow partBoxes={entry.partBoxes} />
      {/* clearances stay outside the hover group so empty air doesn't trigger the label */}
      <group
        position={[placement.pos[0] * S, placement.pos[2] * S, -placement.pos[1] * S]}
        rotation={[0, MathUtils.degToRad(rot), 0]}
        onPointerOver={(e) => onPointerOver(e, entry)}
        onPointerOut={(e) => onPointerOut(e, entry)}
        onDoubleClick={(e) => onDoubleClick(e, entry)}
      >
        {parts.map((p, i) => {
          if (consumed.has(i) || onDoors.has(i)) return null; // rendered inside its Drawer/Door
          if (doors.has(i)) {
            return (
              <Door
                key={i}
                part={p}
                attachments={doors.get(i).map((ai) => parts[ai])}
                color={partColor(p, piece)}
                bbox={bb}
                hovered={hovered}
                openable={openMeta[i]}
              />
            );
          }
          if (isFlap(p)) {
            return (
              <Flap key={i} part={p} color={partColor(p, piece)} hovered={hovered} openable={openMeta[i]} />
            );
          }
          if (drawers.has(i)) {
            return (
              <Drawer key={i} face={drawerFace(p)} pullMm={drawerPull(parts, p, drawers.get(i))} openable={openMeta[i]}>
                {[i, ...drawers.get(i)].map((pi) => (
                  <LocalBox
                    key={pi}
                    part={parts[pi]}
                    color={partColor(parts[pi], piece)}
                    opacity={parts[pi].opacity ?? 1}
                    hovered={hovered}
                  />
                ))}
                <LocalBox part={barHandle(p)} color={handleColor(p)} hovered={hovered} />
              </Drawer>
            );
          }
          if (isPullout(p)) {
            return (
              <Drawer key={i} face={drawerFace(p)} pullMm={Math.round(0.8 * p.size[drawerAxes(drawerFace(p)).pull])} openable={openMeta[i]}>
                <LocalBox part={p} color={partColor(p, piece)} opacity={p.opacity ?? 1} hovered={hovered} />
              </Drawer>
            );
          }
          return (
            <LocalBox
              key={i}
              part={p}
              color={partColor(p, piece)}
              opacity={p.opacity ?? 1}
              hovered={hovered}
            />
          );
        })}
      </group>
      {collided && <Box box={entry.bbox} color="#ff3b30" opacity={0.35} />}
      {showClearances &&
        entry.clearances.map((c, i) => (
          <Box key={`c${i}`} box={c.box} color="#ffcc00" opacity={0.15} />
        ))}
    </group>
    </BoardsContext.Provider>
  );
});

// ── Electricity layer ──────────────────────────────────────────────────────
// apartment.json "electricity" drawn as the fittings themselves: flush
// downlights, sconces, the LED strip, white switch and socket plates (one
// frame, a rocker or a round well per gang, a slotted TV/data module
// appended), small junction boxes for the feed points ("outlet": AC, LED,
// boiler), a slatted fan grille and the distribution board. Wall items sit on
// the wall face at pos and protrude in the "face" direction. Hovering a
// fitting shows its name, circuit and mounting height; the toolbar toggle
// shows and hides the whole layer.
const SHINE_DIR = { "-x": [-1, 0], "+x": [1, 0], "-y": [0, -1], "+y": [0, 1] }; // "face" → outward direction
const noRay = () => null;
const ELEC = {
  plate: '#f4f3ee', // white plastic frames
  edge: '#c3bfb6', // outline so a white plate reads on a white wall
  rocker: '#ebeae5',
  well: '#d8d5cd', // the socket recess
  pin: '#4a4a48',
  slot: '#2e2e2c',
  shell: '#f1efe9', // lamp bodies
  glow: '#fff1c9', // lit diffusers
  fan: '#e6e6e3',
  slat: '#9c9c99',
  board: '#e9e7e1',
  door: '#f5f4f0',
};
const GANG = 71; // EU frame pitch: one 81 mm frame, +71 mm per extra module
const glowCache = new Map();
function glowMaterial(color) {
  let m = glowCache.get(color);
  if (!m) {
    m = new MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.6, roughness: 0.4 });
    glowCache.set(color, m);
  }
  return m;
}
const plastic = (color) => sharedMaterial({ color, roughness: 0.55 });
const fmtHeight = (z) => `h=${(z / 1000).toFixed(z % 100 ? 2 : 1)} m`;

function ElecSymbol({ e }) {
  const [x, y, z] = e.pos;
  const type = e.type || 'ceiling';
  const [dx, dy] = SHINE_DIR[e.face] || SHINE_DIR['-y'];
  const alongX = dy !== 0; // the wall runs along x
  const [hovered, setHovered] = useState(false);
  useEffect(() => () => setHovered(false), []);
  // a point on the wall: `off` along the wall, `out` from its face, `dz` up
  const at = (off, out, dz = 0) => [
    (x + dx * out + (alongX ? off : 0)) * S,
    (z + dz) * S,
    -(y + dy * out + (alongX ? 0 : off)) * S,
  ];
  // a box on the wall face: w along the wall, h vertical, t out into the room,
  // its back `base` mm in front of the face
  const Plate = ({ w, h, t, color, off = 0, dz = 0, base = 0, edge = false, material }) => (
    <mesh position={at(off, base + t / 2, dz)} material={material || plastic(color)} raycast={noRay}>
      <boxGeometry args={[(alongX ? w : t) * S, h * S, (alongX ? t : w) * S]} />
      {edge && <Edges color={ELEC.edge} />}
    </mesh>
  );
  // a disc on the wall face, its axis along the face normal
  const Disc = ({ r, t, color, off = 0, dz = 0, base = 0, material }) => (
    <mesh
      position={at(off, base + t / 2, dz)}
      rotation={alongX ? [Math.PI / 2, 0, 0] : [0, 0, Math.PI / 2]}
      material={material || plastic(color)}
      raycast={noRay}
    >
      <cylinderGeometry args={[r * S, r * S, t * S, 24]} />
    </mesh>
  );
  const gangs = e.gangs || 1;
  let body = null;
  let labelPos;
  let hit; // invisible hover target: centre (mm, data space) + size [sx, sy, sz]
  if (type === 'ceiling') {
    // a flush downlight: white trim ring under the slab, warm diffuser inside
    body = (
      <group position={[x * S, z * S, -y * S]}>
        <mesh position={[0, -0.005, 0]} material={plastic(ELEC.shell)} raycast={noRay}>
          <cylinderGeometry args={[0.06, 0.06, 0.01, 32]} />
        </mesh>
        <mesh position={[0, -0.011, 0]} material={glowMaterial(ELEC.glow)} raycast={noRay}>
          <cylinderGeometry args={[0.042, 0.042, 0.004, 32]} />
        </mesh>
      </group>
    );
    labelPos = [x * S, (z - 30) * S, -y * S];
    hit = { c: [x, y, z - 10], s: [240, 240, 60] };
  } else if (type === 'strip') {
    const [sx, sy, sz] = e.size || [1000, 15, 8];
    body = (
      <mesh
        position={[(x + sx / 2) * S, (z + sz / 2) * S, -(y + sy / 2) * S]}
        material={glowMaterial(ELEC.glow)}
        raycast={noRay}
      >
        <boxGeometry args={[sx * S, sz * S, sy * S]} />
      </mesh>
    );
    labelPos = [(x + sx / 2) * S, (z - 60) * S, -(y + sy / 2) * S];
    hit = { c: [x + sx / 2, y + sy / 2, z + sz / 2], s: [sx + 40, sy + 60, sz + 60] };
  } else {
    const parts = [];
    let w = 81;
    let h = 81;
    let t = 10;
    if (type === 'wall') {
      // a sconce: white body with a warm diffuser on its front
      [w, h, t] = [120, 200, 80];
      parts.push(<Plate key="b" w={w} h={h} t={t} color={ELEC.shell} />);
      parts.push(<Plate key="g" w={100} h={176} t={3} base={t} material={glowMaterial(ELEC.glow)} />);
    } else if (type === 'switch') {
      w = 81 + GANG * (gangs - 1);
      parts.push(<Plate key="f" w={w} h={h} t={t} color={ELEC.plate} edge />);
      for (let i = 0; i < gangs; i++)
        parts.push(<Plate key={i} w={55} h={55} t={3} base={t} color={ELEC.rocker} off={(i - (gangs - 1) / 2) * GANG} edge />);
    } else if (type === 'socket') {
      const n = gangs + (e.data ? 1 : 0);
      w = 81 + GANG * (n - 1);
      parts.push(<Plate key="f" w={w} h={h} t={t} color={ELEC.plate} edge />);
      for (let i = 0; i < gangs; i++) {
        const off = (i - (n - 1) / 2) * GANG;
        // Schuko: round well with two pin holes
        parts.push(<Disc key={`w${i}`} r={23} t={1.5} base={t} color={ELEC.well} off={off} />);
        parts.push(<Disc key={`p${i}a`} r={2.5} t={1} base={t + 1.5} color={ELEC.pin} off={off - 9.5} />);
        parts.push(<Disc key={`p${i}b`} r={2.5} t={1} base={t + 1.5} color={ELEC.pin} off={off + 9.5} />);
      }
      if (e.data) {
        // TV / data module: a coax socket above an RJ45 slot
        const off = (gangs - (n - 1) / 2) * GANG;
        parts.push(<Disc key="tv" r={6} t={6} base={t} color={ELEC.pin} off={off} dz={14} />);
        parts.push(<Plate key="rj" w={16} h={13} t={1.5} base={t} color={ELEC.slot} off={off} dz={-14} />);
      }
    } else if (type === 'outlet') {
      // a bare feed point: a round junction box with its blank lid
      [w, h, t] = [70, 70, 22];
      parts.push(<Disc key="o" r={35} t={t} color={ELEC.plate} />);
    } else if (type === 'fan') {
      [w, h, t] = [150, 150, 28];
      parts.push(<Plate key="f" w={w} h={h} t={t} color={ELEC.fan} edge />);
      for (let i = 0; i < 5; i++) parts.push(<Plate key={i} w={126} h={5} t={2} base={t} color={ELEC.slat} dz={(i - 2) * 22} />);
    } else if (type === 'board') {
      [w, h, t] = [300, 500, 60];
      parts.push(<Plate key="c" w={w} h={h} t={t} color={ELEC.board} edge />);
      parts.push(<Plate key="d" w={280} h={480} t={4} base={t} color={ELEC.door} edge />);
      parts.push(<Plate key="h" w={8} h={40} t={8} base={t + 4} color={ELEC.pin} off={115} />);
    } else parts.push(<Plate key="x" w={w} h={h} t={t} color={ELEC.plate} edge />);
    body = <>{parts}</>;
    labelPos = at(0, t + 120, h / 2 + 60);
    const tt = t + 40;
    hit = { c: [x + (dx * tt) / 2, y + (dy * tt) / 2, z], s: [alongX ? w + 40 : tt, alongX ? tt : w + 40, h + 40] };
  }
  const text = [e.circuit, type !== 'ceiling' && type !== 'strip' ? fmtHeight(z) : null].filter(Boolean).join(' · ');
  return (
    <group>
      {body}
      <mesh
        position={[hit.c[0] * S, hit.c[2] * S, -hit.c[1] * S]}
        visible={false}
        onPointerOver={(ev) => { ev.stopPropagation(); setHovered(true); }}
        onPointerOut={() => setHovered(false)}
      >
        <boxGeometry args={[hit.s[0] * S, hit.s[2] * S, hit.s[1] * S]} />
      </mesh>
      {hovered && (
        <Html position={labelPos} center zIndexRange={[10, 0]}>
          <div className="dim elec">
            {e.label && <div className="dim-name">{e.label}</div>}
            <div className="dim-name">{e.name}</div>
            {text || e.name}
          </div>
        </Html>
      )}
    </group>
  );
}

function ElectricityLayer({ items }) {
  return (
    <group>
      {(items || []).map((e, i) => (
        <ElecSymbol key={`${e.name}-${i}`} e={e} />
      ))}
    </group>
  );
}

// hover record for a placed piece: its key, bbox and the W x D x H label
const pieceHoverInfo = (entry) => {
  const b = entry.bbox;
  return {
    key: `p-${entry.id}`,
    box: b,
    name: entry.name,
    text: `${cm(b.max[0] - b.min[0])} × ${cm(b.max[1] - b.min[1])} × ${cm(b.max[2] - b.min[2])}`,
    className: 'piece',
  };
};

// ── First-person walk mode ──────────────────────────────────────────────
// Trackpad-friendly: drag to look around (grab-the-world), click a floor
// point to glide there, WASD/arrows to walk (Shift runs), two-finger scroll
// moves along the view direction, Esc exits. The body is a 200mm-radius
// circle at fixed eye height; walkMove (geometry.js) slides it along walls
// and furniture, so doorways work and nothing solid can be crossed.
//
// With a `tour` script (the flat's tour.js) the runner in src/tour.js drives the
// body instead: it walks the route, opens and closes fronts through the
// openables registry and posts captions. Any manual input (drag, wheel, keys,
// floor click) hands control back; onTourEnd tells the app.
const WALK = { eye: 1650, radius: 200, zlo: 100, zhi: 1650, speed: 1400, run: 2800, glide: 2200 };
// Orbit camera framing from the floor slab: look at the slab centre from the
// south, height and distance scaled by the longer side (three.js metres).
const frameFor = (apartment) => {
  const f = apartment.floor;
  if (!f) return { position: [7.5, 11, 14], target: [7.5, 0.5, -4.6] };
  const cx = (f.pos[0] + f.size[0] / 2) * S;
  const cz = -(f.pos[1] + f.size[1] / 2) * S;
  const L = Math.max(f.size[0], f.size[1]) * S;
  return { position: [cx, 0.73 * L, cz + 1.24 * L], target: [cx, 0.5, cz] };
};

// entrance: { pos: [x, y], yaw } where walking starts when no spawn was clicked
function WalkControls({ spawn, entrance, boxes, glideRef, dragRef, onExit, tour, onTourEnd, openables, doors, resolve, onCaption }) {
  const camera = useThree((s) => s.camera);
  const gl = useThree((s) => s.gl);
  const pos = useRef(null); // data-space mm [x, y]
  const look = useRef({ yaw: 0, pitch: 0 });
  const keys = useRef({});
  const tourRef = useRef(null); // { state, ctx } while a tour runs
  // one step on foot: a closed room door in the way swings open by itself (the
  // front door is solid, see walkObstacles)
  const stepBy = (p, delta) => {
    for (const d of doorsAhead(p, delta, doors, 1100)) {
      const mid = [0, 1].map((a) => (d.box.min[a] + d.box.max[a]) / 2);
      if (!boxes.some((b) => [0, 1].every((a) => mid[a] > b.min[a] && mid[a] < b.max[a]))) openables.get(`opening:${d.name}`)?.setOpen(true);
    }
    return walkMove(p, delta, boxes, WALK.radius);
  };
  const stopTour = () => {
    if (!tourRef.current) return;
    tourRef.current = null;
    onTourEnd?.();
  };

  // Start the scripted tour when a script arrives; ending it (script cleared,
  // walk exited) closes everything the tour opened.
  useEffect(() => {
    if (!tour || !openables) return undefined;
    const ctx = {
      body: { pos: [...(pos.current || entrance.pos)], yaw: look.current.yaw, pitch: look.current.pitch },
      eye: WALK.eye,
      move: (p, d) => walkMove(p, d, boxes, TOUR.radius),
      openables: () => [...openables.values()],
      doors,
      setOpen: (r, v) => r.setOpen(v),
      resolve,
      say: (t) => onCaption?.(t),
      warn: (m) => console.warn(m),
    };
    const state = createTour(tour, { loop: true });
    tourRef.current = { state, ctx };
    return () => {
      endTour(state, ctx);
      tourRef.current = null;
      onCaption?.(null);
    };
  }, [tour, boxes, openables, doors, resolve, onCaption]);

  // Enter at the spawn point; put the orbit camera back exactly as it was.
  useEffect(() => {
    const saved = {
      pos: camera.position.clone(),
      quat: camera.quaternion.clone(),
      fov: camera.fov,
      order: camera.rotation.order,
    };
    const s = spawn || entrance;
    pos.current = [...s.pos];
    look.current = { yaw: s.yaw ?? Math.PI, pitch: 0 };
    camera.rotation.order = 'YXZ';
    camera.fov = 65;
    camera.updateProjectionMatrix();
    return () => {
      camera.rotation.order = saved.order;
      camera.fov = saved.fov;
      camera.position.copy(saved.pos);
      camera.quaternion.copy(saved.quat);
      camera.updateProjectionMatrix();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const el = gl.domElement;
    let drag = null;
    const down = (e) => {
      drag = [e.clientX, e.clientY];
      dragRef.current = 0;
    };
    const move = (e) => {
      if (!drag) return;
      const dx = e.clientX - drag[0];
      const dy = e.clientY - drag[1];
      drag = [e.clientX, e.clientY];
      dragRef.current += Math.abs(dx) + Math.abs(dy);
      if (dragRef.current > 4) stopTour();
      look.current.yaw += dx * 0.005;
      look.current.pitch = MathUtils.clamp(look.current.pitch + dy * 0.005, -1.45, 1.45);
    };
    const up = () => {
      drag = null;
    };
    const wheel = (e) => {
      e.preventDefault();
      if (!pos.current) return;
      stopTour();
      glideRef.current = null;
      const { yaw } = look.current;
      const d = MathUtils.clamp(-e.deltaY * 4, -250, 250);
      pos.current = stepBy(pos.current, [-Math.sin(yaw) * d, Math.cos(yaw) * d]);
    };
    const keydown = (e) => {
      if (e.key === 'Escape') return onExit();
      const tag = e.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key.startsWith('Arrow')) e.preventDefault();
      keys.current[e.key.toLowerCase()] = true;
    };
    const keyup = (e) => {
      keys.current[e.key.toLowerCase()] = false;
    };
    // switching windows with a key held down never delivers its keyup
    const blur = () => {
      keys.current = {};
      drag = null;
    };
    el.addEventListener('pointerdown', down);
    el.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('blur', blur);
    el.addEventListener('wheel', wheel, { passive: false });
    window.addEventListener('keydown', keydown);
    window.addEventListener('keyup', keyup);
    return () => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('blur', blur);
      el.removeEventListener('wheel', wheel);
      window.removeEventListener('keydown', keydown);
      window.removeEventListener('keyup', keyup);
    };
  }, [gl, boxes, glideRef, dragRef, onExit]); // eslint-disable-line react-hooks/exhaustive-deps

  useFrame((_, dtRaw) => {
    if (!pos.current) return;
    const dt = Math.min(dtRaw, 0.05); // clamp frame spikes so we can't tunnel
    const k = keys.current;
    const mx = (k.d || k.arrowright ? 1 : 0) - (k.a || k.arrowleft ? 1 : 0);
    const my = (k.w || k.arrowup ? 1 : 0) - (k.s || k.arrowdown ? 1 : 0);
    if (tourRef.current && (mx || my || glideRef.current)) stopTour(); // the user takes over
    if (tourRef.current) {
      const { state, ctx } = tourRef.current;
      const running = tickTour(state, ctx, dt);
      pos.current = ctx.body.pos;
      look.current.yaw = ctx.body.yaw;
      look.current.pitch = ctx.body.pitch;
      if (!running) stopTour();
      camera.position.set(pos.current[0] * S, WALK.eye * S, -pos.current[1] * S);
      camera.rotation.set(look.current.pitch, look.current.yaw, 0);
      return;
    }
    const { yaw, pitch } = look.current;
    const fwd = [-Math.sin(yaw), Math.cos(yaw)]; // data-space heading
    const right = [Math.cos(yaw), Math.sin(yaw)];
    if (mx || my) {
      glideRef.current = null; // keys override an active glide
      const sp = ((k.shift ? WALK.run : WALK.speed) * dt) / Math.hypot(mx, my);
      pos.current = stepBy(pos.current, [(fwd[0] * my + right[0] * mx) * sp, (fwd[1] * my + right[1] * mx) * sp]);
    } else if (glideRef.current) {
      const dx = glideRef.current[0] - pos.current[0];
      const dy = glideRef.current[1] - pos.current[1];
      const dist = Math.hypot(dx, dy);
      const step = Math.min(dist, WALK.glide * dt);
      const before = pos.current;
      // a click right underfoot: already there (and 0 / 0 would lose the camera)
      if (dist > 1) pos.current = stepBy(before, [(dx / dist) * step, (dy / dist) * step]);
      const moved = Math.hypot(pos.current[0] - before[0], pos.current[1] - before[1]);
      if (dist < 60 || moved < step * 0.25) glideRef.current = null; // arrived or stuck
    }
    camera.position.set(pos.current[0] * S, WALK.eye * S, -pos.current[1] * S);
    camera.rotation.set(pitch, yaw, 0);
  });

  return null;
}

// ── Overview camera ──────────────────────────────────────────────────────
// Orbit controls with a solid flat: zooming goes to whatever is under the
// pointer, dragging sideways pans along the floor, and the camera stops at
// (slides along) the floor, walls, windows and furniture instead of passing
// through. No damping: it stops when the mouse does. Zooming out against a wall climbs it, so there is always a way back
// up. The look-at point cannot leave the flat either.
const ORBIT = { radius: 150, minZ: 300, margin: 1000 }; // mm
function SolidOrbit({ frame, floor, boxes, home }) {
  const camera = useThree((s) => s.camera);
  const controls = useThree((s) => s.controls);
  const last = useRef(null); // { cam, target } after the previous frame
  useEffect(() => {
    last.current = null; // another flat, or back from walking: start from here
  }, [boxes, camera, controls]);

  // Overview clicked while already in it: back to the starting view
  const homeSeen = useRef(home);
  useEffect(() => {
    if (!controls || homeSeen.current === home) return;
    homeSeen.current = home;
    camera.position.set(...frame.position);
    controls.target.set(...frame.target);
    last.current = null;
  }, [home, frame, camera, controls]);

  // drei runs controls.update() just before this, in the same frame
  useFrame(() => {
    if (!controls?.target) return;
    const t = controls.target;
    if (last.current && last.current.cam.equals(camera.position) && last.current.target.equals(t)) return;
    if (floor) {
      const x = MathUtils.clamp(t.x, (floor.pos[0] - ORBIT.margin) * S, (floor.pos[0] + floor.size[0] + ORBIT.margin) * S);
      const z = MathUtils.clamp(t.z, -(floor.pos[1] + floor.size[1] + ORBIT.margin) * S, -(floor.pos[1] - ORBIT.margin) * S);
      camera.position.x += x - t.x;
      camera.position.z += z - t.z;
      t.set(x, t.y, z);
    }
    if (last.current) {
      const mm = (v) => [v.x / S, -v.z / S, v.y / S];
      const want = mm(camera.position);
      let got = cameraMove(mm(last.current.cam), want, boxes, ORBIT.radius, ORBIT.minZ);
      const out = camera.position.distanceTo(t) > last.current.cam.distanceTo(last.current.target) + 1e-4;
      const short = Math.hypot(...got.map((v, a) => v - want[a]));
      if (out && short > 1) got = cameraMove(got, [got[0], got[1], got[2] + short], boxes, ORBIT.radius, ORBIT.minZ);
      const off = new Vector3((got[0] - want[0]) * S, (got[2] - want[2]) * S, -(got[1] - want[1]) * S);
      if (off.lengthSq() > 1e-12) {
        camera.position.add(off);
        // panning or zooming in carries the look-at point along; the rest keeps it
        if (!out && !last.current.target.equals(t)) t.add(off.setY(0));
        camera.lookAt(t);
      }
    }
    last.current = { cam: camera.position.clone(), target: t.clone() };
  });

  return (
    <OrbitControls
      target={frame.target}
      makeDefault
      enableDamping={false}
      zoomToCursor
      screenSpacePanning={false}
      minDistance={0.5}
      maxDistance={60}
      maxPolarAngle={MathUtils.degToRad(87)}
    />
  );
}

// ── Floor-plan camera ───────────────────────────────────────────────────
// Orthographic top-down view, north (data +y) up on screen, auto-fit to the
// apartment floor with a small margin. Rotation is locked (pan/zoom stay
// live) so it remains a true plan; drei's makeDefault restore hands back the
// orbit camera untouched on exit.
const CAM_MARGIN = 1.08;
const CAM_DIST = 30; // camera height (m) — anywhere above the geometry

function PlanView({ apartment }) {
  const size = useThree((s) => s.size);
  const view = useMemo(() => {
    const f = apartment.floor;
    const [w, d] = [f.size[0] * S, f.size[1] * S];
    const cx = f.pos[0] * S + w / 2;
    const cz = -(f.pos[1] * S + d / 2); // three.z of the apartment center (z = -y)
    return { pos: [cx, CAM_DIST, cz], target: [cx, 0, cz], fit: [w, d] };
  }, [apartment]);
  const zoom = useMemo(
    () => Math.min(size.width / view.fit[0], size.height / view.fit[1]) / CAM_MARGIN,
    [size, view]
  );
  return (
    <>
      <OrthographicCamera
        makeDefault
        position={view.pos}
        up={[0, 0, -1]}
        zoom={zoom}
        near={0.1}
        far={100}
      />
      <OrbitControls makeDefault enableDamping={false} target={view.target} enableRotate={false} />
    </>
  );
}

// Arrow keys glide the view over the ground plane, relative to where the
// camera is looking. Shift = 4x step. Listens on window so the canvas
// doesn't need focus.
function ArrowKeyPan() {
  const camera = useThree((s) => s.camera);
  const controls = useThree((s) => s.controls);

  useEffect(() => {
    if (!controls) return;
    const onKey = (e) => {
      const tag = e.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      let dx = 0;
      let dz = 0;
      if (e.key === 'ArrowLeft') dx = -1;
      else if (e.key === 'ArrowRight') dx = 1;
      else if (e.key === 'ArrowUp') dz = 1;
      else if (e.key === 'ArrowDown') dz = -1;
      else return;
      e.preventDefault();

      const step = e.shiftKey ? 1.0 : 0.25; // meters
      const forward = new Vector3();
      camera.getWorldDirection(forward);
      forward.y = 0;
      if (forward.lengthSq() < 1e-6) {
        // looking straight down (plan view): pan in screen directions instead
        forward.setFromMatrixColumn(camera.matrix, 1); // camera-local up
        forward.y = 0;
      }
      forward.normalize();
      const right = new Vector3().setFromMatrixColumn(camera.matrix, 0); // camera-local right
      right.y = 0;
      right.normalize();
      const offset = right.multiplyScalar(dx * step).add(forward.multiplyScalar(dz * step));
      camera.position.add(offset);
      controls.target.add(offset);
      controls.update();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [camera, controls]);

  return null;
}

export default function Viewer({
  apartment,
  report,
  showClearances,
  showAreas,
  showPieces = true,
  areas,
  skirting = [], // skirting strips from skirtingStrips(): [{ name, box }]
  onSelectPiece,
  cam = 'free', // 'free' orbit | 'plan' top-down
  home = 0, // bump to send the overview camera back to its starting view
  walk = 'off', // 'off' | 'arm' (click floor to drop in) | 'on' (walking)
  walkSpawn = null,
  onWalkEnter,
  onWalkExit,
  tour = null, // scripted tour steps (the apartment's tour.js) to play while walking, or null
  onTourEnd,
  onTourCaption,
  showElectricity = false, // the electrical plan as symbols: lights, switches, sockets…
}) {
  const openingColor = { door: '#7fd17f', window: '#7fb8ff' };
  const floorUses = (kind) => (apartment.floors || []).some((f) => f.texture === kind);
  const woodTex = floorUses('wood') ? cachedTexture('wood', makeWoodTexture) : null;
  const tileTex = floorUses('tile') ? cachedTexture('tile', makeTileTexture) : null;
  const wallTileTex = apartment.wallTiles?.length ? cachedTexture('wallTile', makeWallTileTexture) : null;
  const walking = walk === 'on';

  // Everything solid at body height blocks walking: walls (lintels sit above
  // the head and drop out), the entrance door opening (a "closed front door"),
  // and every placed furniture part box.
  const walkBoxes = useMemo(() => walkObstacles(apartment, report.placed, WALK.zlo, WALK.zhi), [apartment, report]);
  const cameraBoxes = useMemo(() => cameraObstacles(apartment, report.placed), [apartment, report]);
  const entrance = useMemo(() => entranceSpawn(apartment), [apartment]);
  const frame = useMemo(() => frameFor(apartment), [apartment]);

  // Everything that opens registers here (see OpenablesContext) so the tour
  // can drive it; look targets by piece label / opening name resolve here too.
  const openables = useMemo(() => new Map(), []);
  const tourDoors = useMemo(
    () => (apartment.openings || []).filter((o) => o.type === 'door').map(doorGeometry),
    [apartment]
  );
  const resolveTourTarget = useMemo(
    () => (t) => resolveTarget(t, { placed: report.placed, openings: apartment.openings || [], eye: WALK.eye }),
    [report, apartment]
  );

  const glideRef = useRef(null); // data-space [x, y] glide target, or null
  const dragRef = useRef(0); // pointer travel since last pointerdown (px)

  // In arm mode OrbitControls still owns the pointer; track drag distance so
  // an orbit gesture that ends over a floor doesn't count as a drop-in click.
  useEffect(() => {
    if (walk !== 'arm') return;
    let last = null;
    const down = (e) => {
      last = [e.clientX, e.clientY];
      dragRef.current = 0;
    };
    const move = (e) => {
      if (!last) return;
      dragRef.current += Math.abs(e.clientX - last[0]) + Math.abs(e.clientY - last[1]);
      last = [e.clientX, e.clientY];
    };
    const up = () => {
      last = null;
    };
    window.addEventListener('pointerdown', down);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    return () => {
      window.removeEventListener('pointerdown', down);
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
  }, [walk]);

  const onFloorClick = (e) => {
    if (walk !== 'off' && dragRef.current > 8) return; // the end of a drag; a double-click is never one
    e.stopPropagation();
    const pt = [e.point.x / S, -e.point.z / S];
    if (walk !== 'on') {
      // drop in facing the way the orbit camera was looking
      const dir = new Vector3();
      e.camera.getWorldDirection(dir);
      onWalkEnter?.({ pos: pt, yaw: openYaw(pt, Math.atan2(-dir.x, -dir.z), [...walkBoxes, ...tourDoors.map((d) => d.box)]) });
    } else {
      glideRef.current = pt;
    }
  };

  // hover = { key, box, text, className } for the item under the pointer
  const [hover, setHover] = useState(null);
  const over = (info) => (e) => {
    if (walking) return; // no dimension labels in first person
    e.stopPropagation();
    setHover(info);
  };
  const out = (key) => () => setHover((h) => (h && h.key === key ? null : h));
  useEffect(() => {
    if (walking) setHover(null);
  }, [walking]);
  // stable piece handlers so the memoised Placements keep their props
  const walkingRef = useRef(walking);
  walkingRef.current = walking;
  const onPieceOver = useCallback((e, entry) => {
    if (walkingRef.current) return; // no dimension labels in first person
    e.stopPropagation();
    setHover(pieceHoverInfo(entry));
  }, []);
  const onPieceOut = useCallback((e, entry) => {
    const key = `p-${entry.id}`;
    setHover((h) => (h && h.key === key ? null : h));
  }, []);
  const onPieceSelect = useCallback(
    (e, entry) => {
      if (walkingRef.current) return; // double-click select would yank us out of the walk
      if (liesFlat(entry)) return; // a rug counts as floor: let the click through to it
      e.stopPropagation();
      onSelectPiece?.(entry.piece.id);
    },
    [onSelectPiece]
  );

  return (
    <Canvas
      flat
      camera={{ position: frame.position, fov: 45, near: 0.05 }}
      style={{ background: '#16181c' }}
    >
      <EdgesContext.Provider value={false}>
      <OpenablesContext.Provider value={openables}>
      <color attach="background" args={['#16181c']} />
      <Lights />
      {walking && <Sky center={[frame.target[0], WALK.eye * S, frame.target[2]]} />}

      {apartment.floor && (
        <Box box={aabbOf(apartment.floor.pos, apartment.floor.size)} color="#57534c" />
      )}
      {(apartment.floors || []).map((f, i) => (
        <FloorZone
          key={f.name + ':' + i}
          f={f}
          wood={woodTex}
          tile={tileTex}
          onClick={walk !== 'off' ? onFloorClick : undefined}
          onDoubleClick={walk === 'off' && cam === 'free' ? onFloorClick : undefined}
        />
      ))}
      {skirting.map((s) => (
        <Box key={s.name + s.box.min.join()} box={s.box} color={apartment.skirting?.color || apartment.wallColor || '#f4f1ea'} raycast={() => null} />
      ))}
      {(apartment.wallTiles || []).map((f) => (
        <WallTileZone key={f.name} f={f} tile={wallTileTex} />
      ))}
      {/* walking (and so the tour) only: a ceiling slab so looking up doesn't
          show the void; plaster white like the walls unless the flat sets
          "ceilingColor" (or "wallColor") */}
      {walking && apartment.floor && (
        // unlit: it faces away from every light and would come out brown
        <mesh
          position={[frame.target[0], (apartment.height || 2600) * S, frame.target[2]]}
          rotation={[Math.PI / 2, 0, 0]}
          raycast={() => null}
        >
          <planeGeometry args={[apartment.floor.size[0] * S, apartment.floor.size[1] * S]} />
          <meshBasicMaterial color={apartment.ceilingColor || apartment.wallColor || WALL_PAINT} />
        </mesh>
      )}
      {showElectricity && <ElectricityLayer items={apartment.electricity} />}
      {/* room-area overlay: a plan layer floating above the wall tops, so no
          wall or furniture ever hides it */}
      {showAreas &&
        (areas || []).map((room) => {
          const zTop = (apartment.height || 2600) + 150;
          return (
            <group key={room.label}>
              {room.rects.map((f) => (
                <Box
                  key={f.name}
                  box={aabbOf([f.pos[0], f.pos[1], zTop], [f.size[0], f.size[1], 4])}
                  color="#0b0d10"
                  raycast={() => null}
                />
              ))}
              <DimLabel
                box={aabbOf([room.anchor.pos[0], room.anchor.pos[1], zTop], [room.anchor.size[0], room.anchor.size[1], 4])}
                text={`${room.m2.toFixed(1)} m²`}
                name={room.label}
                className="area"
              />
              {(room.edges || []).map((e, i) => {
                const mid = (e.from + e.to) / 2;
                const off = e.coord + e.inward * 240;
                const [x, y] = e.axis === 'v' ? [off, mid] : [mid, off];
                return (
                  <DimLabel
                    key={`${room.label}-e${i}`}
                    box={aabbOf([x, y, zTop], [1, 1, 4])}
                    text={cm(e.to - e.from)}
                    className="area-side"
                  />
                );
              })}
            </group>
          );
        })}
      {apartment.walls.map((w) => {
        const box = aabbOf(w.pos, w.size);
        const info = {
          key: `w-${w.name}`,
          box,
          name: w.name,
          text: `${cm(Math.max(w.size[0], w.size[1]))} × ${cm(Math.min(w.size[0], w.size[1]))}`,
          className: '',
        };
        return (
          <Box
            key={w.name}
            box={box}
            color={w.color || apartment.wallColor || WALL_PAINT}
            hovered={hover?.key === info.key}
            onPointerOver={over(info)}
            onPointerOut={out(info.key)}
          />
        );
      })}
      {(apartment.openings || []).map((o) => {
        const box = aabbOf(o.pos, o.size);
        const info = {
          key: `o-${o.name}`,
          box,
          name: o.name,
          text: cm(Math.max(o.size[0], o.size[1])),
          className: o.type,
        };
        if (o.type === 'door') {
          return (
            <RoomDoor
              key={o.name}
              opening={o}
              hovered={hover?.key === info.key}
              onPointerOver={over(info)}
              onPointerOut={out(info.key)}
            />
          );
        }
        if (o.type === 'window') {
          return (
            <RoomWindow
              key={o.name}
              opening={o}
              floor={apartment.floor}
              hovered={hover?.key === info.key}
              onPointerOver={over(info)}
              onPointerOut={out(info.key)}
            />
          );
        }
        return (
          <Box
            key={o.name}
            box={box}
            color={openingColor[o.type] || '#cccccc'}
            opacity={0.3}
            onPointerOver={over(info)}
            onPointerOut={out(info.key)}
          />
        );
      })}

      {showPieces &&
        report.placed.map((entry) => (
          <Placement
            key={entry.id}
            entry={entry}
            collided={report.collidedIds.has(entry.id)}
            showClearances={showClearances && !walking /* yellow air in your face */}
            hovered={hover?.key === `p-${entry.id}`}
            onPointerOver={onPieceOver}
            onPointerOut={onPieceOut}
            onDoubleClick={onPieceSelect}
          />
        ))}

      {hover && !walking && (
        <DimLabel box={hover.box} text={hover.text} name={hover.name} className={hover.className} />
      )}

      {!walking && cam === 'free' && <SolidOrbit frame={frame} floor={apartment.floor} boxes={cameraBoxes} home={home} />}
      {!walking && cam !== 'free' && <PlanView apartment={apartment} />}
      {!walking && <ArrowKeyPan />}
      {walking && (
        <WalkControls
          spawn={walkSpawn}
          entrance={entrance}
          boxes={walkBoxes}
          glideRef={glideRef}
          dragRef={dragRef}
          onExit={onWalkExit}
          tour={tour}
          onTourEnd={onTourEnd}
          openables={openables}
          doors={tourDoors}
          resolve={resolveTourTarget}
          onCaption={onTourCaption}
        />
      )}
      </OpenablesContext.Provider>
      </EdgesContext.Provider>
    </Canvas>
  );
}

// Single-piece view: the piece alone at the origin on a grid, auto-framed.
// highlight = Set of part indices to light up (driven by the parts table);
// onHoverPart reports the hovered part index back so the table can follow.
// Remount (key it by piece id) when the piece changes so the camera reframes.
// Assembly mode: a part of the current step slides in from its approach
// direction (mm, data space) and settles with damping at `base` (0 for a
// part in place, a stage offset for one built outside the piece); parts of
// earlier steps mount already settled. The key on this group changes when a
// part's step becomes current or its stage is installed, so it remounts and
// starts from its travel offset.
// delay: seconds to wait (hidden) before sliding in — the screws of a step
// follow the board they go into. via: waypoints (mm offsets from base) the
// group passes on its way in, in order, so an installed sub-assembly can come
// round to the front before it slides in.
function Placing({ from, animate, base = [0, 0, 0], delay = 0, via = null, children }) {
  const ref = useRef();
  const waited = useRef(0);
  const leg = useRef(0); // which waypoint we are heading for
  const start = animate ? base.map((v, a) => v + from[a]) : base;
  const toThree = (p) => [p[0] * S, p[2] * S, -p[1] * S];
  const path = [...(animate && via ? via.map((v) => base.map((b, a) => b + v[a])) : []), base].map(toThree);
  useFrame((_, dt) => {
    const g = ref.current;
    if (!g) return;
    if (animate && waited.current < delay) {
      waited.current += dt;
      g.visible = false;
      return;
    }
    g.visible = true;
    const t = path[Math.min(leg.current, path.length - 1)];
    g.position.x = MathUtils.damp(g.position.x, t[0], 5, dt);
    g.position.y = MathUtils.damp(g.position.y, t[1], 5, dt);
    g.position.z = MathUtils.damp(g.position.z, t[2], 5, dt);
    if (leg.current < path.length - 1 && Math.hypot(g.position.x - t[0], g.position.y - t[1], g.position.z - t[2]) < 0.015) leg.current += 1;
  });
  return (
    <group ref={ref} position={[start[0] * S, start[2] * S, -start[1] * S]}>
      {children}
    </group>
  );
}

// On-screen camera buttons for the piece view: each command nudges the orbit
// camera around its target (zoom = move along the view line, rotate = turn
// around the vertical axis, tilt = change the polar angle) or resets it to
// the opening view. cmd = { id, type } changes on every press.
function ViewCommands({ cmd, home, target }) {
  const { camera, controls } = useThree();
  useEffect(() => {
    if (!cmd || !controls) return;
    const t = controls.target;
    const v = camera.position.clone().sub(t);
    const up = new Vector3(0, 1, 0);
    switch (cmd.type) {
      case 'in':
        v.multiplyScalar(0.8);
        break;
      case 'out':
        v.multiplyScalar(1.25);
        break;
      case 'left':
        v.applyAxisAngle(up, MathUtils.degToRad(15));
        break;
      case 'right':
        v.applyAxisAngle(up, -MathUtils.degToRad(15));
        break;
      case 'up':
      case 'down': {
        const axis = new Vector3().crossVectors(up, v).normalize();
        const polar = v.angleTo(up);
        const delta = MathUtils.degToRad(cmd.type === 'up' ? -10 : 10);
        const next = MathUtils.clamp(polar + delta, 0.05, Math.PI - 0.05);
        v.applyAxisAngle(axis, next - polar);
        break;
      }
      case 'home':
        t.set(target[0], target[1], target[2]);
        camera.position.set(home[0], home[1], home[2]);
        controls.update();
        return;
      default:
        return;
    }
    camera.position.copy(t).add(v);
    controls.update();
    // only a new press (cmd.id) may run this; home/target are stable memos
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cmd?.id, controls]);
  return null;
}

export function PieceViewer({ piece, highlight, onHoverPart, hideAppliances = false, assembly = null, spaces = [], showSpaces = false, hotSpace = null }) {
  const parts = piece.parts?.length
    ? piece.parts
    : [{ name: piece.name, pos: [0, 0, 0], size: piece.size, color: piece.color || '#8a93a6' }];
  const bb = pieceLocalBBox(piece);
  const isFlap = (p) => p.name.startsWith('flap');
  const isPullout = (p) => p.name.startsWith('pullout');
  // "Hide appliances" strips parts flagged appliance (oven, sink, hob...) so the
  // carcass they drop into can be inspected. Indices stay those of piece.parts
  // so table hover/highlight keep lining up.
  const hidden = (p) => hideAppliances && p.appliance;
  const { groups: drawers, consumed } = useMemo(() => drawerGroups(parts), [parts]);
  const { groups: doors, consumed: onDoors } = useMemo(() => doorGroups(parts), [parts]);

  const [hover, setHover] = useState(null); // part index under the pointer
  const setHovered = (i) => {
    setHover(i);
    onHoverPart?.(i);
  };

  // three-space center of the piece and a camera distance from its span —
  // memoized so OrbitControls' target prop keeps its identity across renders
  // (a fresh array would snap the target back on every hover or step)
  const { c, cam } = useMemo(() => {
    const c = [
      ((bb.min[0] + bb.max[0]) / 2) * S,
      ((bb.min[2] + bb.max[2]) / 2) * S,
      (-(bb.min[1] + bb.max[1]) / 2) * S,
    ];
    const span = Math.max(bb.max[0] - bb.min[0], bb.max[1] - bb.min[1], bb.max[2] - bb.min[2]) * S;
    return { c, cam: [c[0] + span * 0.9, c[1] + span * 0.75, c[2] + span * 1.3] };
  }, [bb.min[0], bb.min[1], bb.min[2], bb.max[0], bb.max[1], bb.max[2]]);

  const hoveredPart = hover != null ? parts[hover] : null;
  const [viewCmd, setViewCmd] = useState(null);
  const sendView = (type) => setViewCmd({ id: Date.now(), type });

  // assembly: which parts exist at the current step, and how far each travels in
  const asmHidden = (i) => assembly && assembly.stepOf[i] > assembly.step;
  const travel = (p, i) => {
    const d = assembly.dirs[i];
    const axis = d.findIndex((v) => v !== 0);
    const dist = p.hardware ? 60 + (axis >= 0 ? p.size[axis] : 0) : 350;
    return d.map((v) => v * dist);
  };
  // viewer-drawn handles go on at the assembly's handles step
  const handlesOn = !assembly || assembly.handlesStep == null || assembly.step >= assembly.handlesStep;
  const handlesHot = !!assembly && assembly.handlesStep != null && assembly.step === assembly.handlesStep;
  // a drawer is grouped (and opens) once its front and every box part is placed
  const frontOf = new Map();
  for (const [fi, members] of drawers) for (const m of members) frontOf.set(m, fi);
  const drawerDone = (fi) =>
    !assembly || [fi, ...drawers.get(fi)].every((m) => assembly.stepOf[m] <= assembly.step && !(assembly.stageOf?.[m] && assembly.stages[assembly.stageOf[m]].installStep > assembly.step));
  const placing = (p, i, el) => {
    if (!assembly) return el;
    const now = assembly.stepOf[i] === assembly.step;
    const stage = assembly.stageOf?.[i] ? assembly.stages[assembly.stageOf[i]] : null;
    if (stage) {
      // built outside the piece until its install step slides the whole group in
      const installing = assembly.step === stage.installStep;
      const outside = assembly.step < stage.installStep;
      return (
        <Placing
          key={`${i}-${now}-${outside}-${installing}`}
          base={outside ? stage.offset : [0, 0, 0]}
          from={installing ? stage.offset : travel(p, i)}
          via={installing ? stage.via : null}
          animate={now || installing}
          delay={now && !installing && p.hardware ? 0.7 : 0}
        >
          {el}
        </Placing>
      );
    }
    return (
      <Placing key={`${i}-${now}`} from={travel(p, i)} animate={now} delay={p.hardware ? 0.7 : 0}>
        {el}
      </Placing>
    );
  };

  return (
    <>
    <Canvas flat camera={{ position: cam, fov: 45 }} style={{ background: '#16181c' }}>
      <color attach="background" args={['#16181c']} />
      <Lights />
      <BoardsContext.Provider value={!!piece.buildable}>
      <ViewCommands cmd={viewCmd} home={cam} target={c} />

      {parts.map((p, i) => {
        // while assembling, drawer boxes are built part by part, so nothing is
        // grouped under its front (doors still carry their bins and hinges)
        if ((consumed.has(i) && drawerDone(frontOf.get(i))) || onDoors.has(i)) return null; // rendered inside its Drawer/Door
        if (hidden(p) || asmHidden(i)) return null;
        const lit =
          hover === i ||
          highlight?.has(i) ||
          (assembly != null &&
            (assembly.stepOf[i] === assembly.step ||
              (assembly.stageOf?.[i] && assembly.stages[assembly.stageOf[i]].installStep === assembly.step)));
        if (drawers.has(i) && drawerDone(i)) {
          return placing(p, i,
            <Drawer key={i} face={drawerFace(p)} pullMm={drawerPull(parts, p, drawers.get(i))}>
              {[i, ...drawers.get(i)].filter((pi) => !hidden(parts[pi])).map((pi) => (
                <group
                  key={pi}
                  onPointerOver={(e) => {
                    e.stopPropagation();
                    setHovered(pi);
                  }}
                  onPointerOut={() => setHovered(null)}
                >
                  <LocalBox
                    part={parts[pi]}
                    color={partColor(parts[pi], piece)}
                    opacity={parts[pi].opacity ?? 1}
                    hovered={hover === pi || highlight?.has(pi)}
                  />
                </group>
              ))}
              <LocalBox part={barHandle(p)} color={handleColor(p)} hovered={hover === i || highlight?.has(i)} />
            </Drawer>
          );
        }
        return placing(p, i,
          <group
            key={i}
            onPointerOver={(e) => {
              e.stopPropagation();
              setHovered(i);
            }}
            onPointerOut={() => setHovered(null)}
          >
            {doors.has(i) ? (
              <Door
                part={p}
                attachments={doors.get(i).map((ai) => parts[ai]).filter((a) => !hidden(a))}
                color={partColor(p, piece)}
                bbox={bb}
                hovered={lit}
                showHandle={handlesOn}
                handleHot={handlesHot}
              />
            ) : isFlap(p) ? (
              <Flap part={p} color={partColor(p, piece)} hovered={lit} />
            ) : isPullout(p) ? (
              <Drawer face={drawerFace(p)} pullMm={Math.round(0.8 * p.size[drawerAxes(drawerFace(p)).pull])}>
                <LocalBox part={p} color={partColor(p, piece)} opacity={p.opacity ?? 1} hovered={lit} />
              </Drawer>
            ) : drawers.has(i) ? (
              <group>
                <LocalBox part={p} color={partColor(p, piece)} opacity={p.opacity ?? 1} hovered={lit} />
                {handlesOn && <LocalBox part={barHandle(p)} color={handleColor(p)} hovered={lit || handlesHot} />}
              </group>
            ) : (
              <LocalBox part={p} color={partColor(p, piece)} opacity={p.opacity ?? 1} hovered={lit} />
            )}
          </group>
        );
      })}

      </BoardsContext.Provider>
      {!assembly &&
        spaces.map((sp, i) =>
          showSpaces || hotSpace === i ? <SpaceBox key={i} space={sp} hot={hotSpace === i} /> : null
        )}

      {hoveredPart && (
        <DimLabel
          box={aabbOf(hoveredPart.pos, hoveredPart.size)}
          name={hoveredPart.name}
          text={[...hoveredPart.size].sort((a, b) => b - a).join(' × ')}
          className="piece"
        />
      )}

      <OrbitControls target={c} makeDefault enableDamping={false} />
      <ArrowKeyPan />
    </Canvas>
    <div className="view-controls" title="Camera">
      <button onClick={() => sendView('in')} title="Zoom in">+</button>
      <button onClick={() => sendView('out')} title="Zoom out">−</button>
      <button onClick={() => sendView('left')} title="Rotate left">⟲</button>
      <button onClick={() => sendView('right')} title="Rotate right">⟳</button>
      <button onClick={() => sendView('up')} title="Tilt up">▲</button>
      <button onClick={() => sendView('down')} title="Tilt down">▼</button>
      <button onClick={() => sendView('home')} title="Reset view">⌂</button>
    </div>
    </>
  );
}
