// Layouts: every way of ordering / arranging the pixels, expressed as a WLED ledmap
// (map[logical index] = physical index, -1 = gap). L0 "Native" is deliberately no ledmap at all.
import { mod, DEG, clamp, median } from './util.js';

export const LAYOUT_IDS = ['L0', 'L1', 'L2', 'L3', 'L4', 'L5', 'L6'];

/** Viewer-relative coordinates. viewerAngle: where the viewer stands (0 = view-0 camera side). */
export function viewerCoords(p, viewerAngleDeg) {
  const s = Math.sin(viewerAngleDeg * DEG);
  const c = Math.cos(viewerAngleDeg * DEG);
  return { vx: p.x * c - p.z * s, vz: p.x * s + p.z * c };
}

export function orderNative(pixels) {
  return pixels.map((p) => p.i);
}

export function orderHeight(pixels) {
  return [...pixels].sort((a, b) => a.height - b.height || a.angle - b.angle || a.i - b.i).map((p) => p.i);
}

export function orderAngle(pixels, startAngle = 0) {
  const key = (p) => mod(p.angle - startAngle, 360);
  return [...pixels].sort((a, b) => key(a) - key(b) || a.height - b.height || a.i - b.i).map((p) => p.i);
}

/** Turns of an even spiral whose pitch is about twice the spacing between string neighbours. */
export function autoTurns(pixels) {
  if (pixels.length < 3) return 3;
  const d = [];
  for (let i = 0; i + 1 < pixels.length; i++) {
    const a = pixels[i]; const b = pixels[i + 1];
    d.push(Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z));
  }
  const spacing = median(d) || 0.05;
  const heightM = Math.max(...pixels.map((p) => p.y)) || 1;
  return clamp(Math.round(heightM / (2 * spacing)), 3, 30);
}

/** Position 0..1 along an even spiral with `turns` turns from the bottom to the top. */
export function spiralCoord(height, angleDeg, turns, startAngle = 0) {
  const a = mod(angleDeg - startAngle, 360) / 360;
  const k = Math.round(height * turns - a);
  return clamp((k + a + 0.5) / (turns + 1), 0, 1);
}

export function orderSpiral(pixels, turns, startAngle = 0) {
  const T = turns || autoTurns(pixels);
  const key = new Map(pixels.map((p) => [p.i, spiralCoord(p.height, p.angle, T, startAngle)]));
  return [...pixels].sort((a, b) => key.get(a.i) - key.get(b.i) || a.height - b.height || a.i - b.i).map((p) => p.i);
}

/**
 * Put candidates ({i, fx, fy} in cell units, in priority order) into a w x h grid. A taken cell sends the
 * pixel to the nearest free cell, searched in growing rings (as WLED-Mapper places LEDs), so a crowded spot
 * nudges a pixel to the closest gap instead of dropping it. Only a full grid drops pixels.
 */
function placeInGrid(cands, w, h, { wrapX = false } = {}) {
  const map = new Array(w * h).fill(-1);
  const moved = []; const dropped = [];
  let placed = 0; let maxShift = 0;
  const maxR = Math.max(w, h);
  for (const c of cands) {
    let gx = Math.floor(c.fx);
    gx = wrapX ? mod(gx, w) : clamp(gx, 0, w - 1);
    const gy = clamp(Math.floor(c.fy), 0, h - 1);
    if (map[gy * w + gx] < 0) { map[gy * w + gx] = c.i; placed++; continue; }
    let best = -1; let bd = Infinity;
    for (let r = 1; r <= maxR; r++) {
      if (best >= 0 && (r - 1) * (r - 1) >= bd) break; // nothing on this ring can be closer
      for (let dy = -r; dy <= r; dy++) {
        const y = gy + dy;
        if (y < 0 || y >= h) continue;
        const edgeRow = dy === -r || dy === r;
        for (let dx = -r; dx <= r; dx += edgeRow ? 1 : 2 * r) {
          let x = gx + dx;
          if (wrapX) x = mod(x, w); else if (x < 0 || x >= w) continue;
          if (map[y * w + x] >= 0) continue;
          const ddx = gx + dx + 0.5 - c.fx;
          const ddy = y + 0.5 - c.fy;
          const dd = ddx * ddx + ddy * ddy;
          if (dd < bd) { bd = dd; best = y * w + x; }
        }
      }
    }
    if (best >= 0) { map[best] = c.i; moved.push(c.i); placed++; maxShift = Math.max(maxShift, Math.sqrt(bd)); } else dropped.push(c.i);
  }
  return { map, placed, moved, dropped, maxShift: +maxShift.toFixed(1) };
}

/**
 * A size for the 2D layouts, fitted the way WLED-Mapper does it: about 3 cells per LED that shows from the
 * front, in the tree's proportions (few collisions, no wasted cells; a smaller matrix also runs faster in
 * WLED). Front 2D and Cylinder 2D share it so one WLED matrix setting serves both, so it also leaves at
 * least 2 cells per LED for the cylinder, which holds every LED.
 */
export function suggestGridSize(pixels, { viewerAngle = 0, backMode = 'hide', cellsPerLed = 3.2, min = 8, max = 64 } = {}) {
  if (!pixels.length) return { w: 16, h: 32, front: 0, aspect: 0.5 };
  const front = backMode === 'mirror' ? pixels.length : pixels.filter((p) => viewerCoords(p, viewerAngle).vz >= 0).length;
  const R = spanRadius(pixels);
  const ys = pixels.map((p) => p.y);
  const H = Math.max(1e-6, Math.max(...ys) - Math.min(...ys));
  const aspect = clamp((2 * R) / H, 0.2, 5);
  const cells = Math.max(front * cellsPerLed, pixels.length * 2, 64);
  let w = clamp(Math.round(Math.sqrt(cells * aspect)), min, max);
  let h = clamp(Math.round(w / aspect), min, max);
  while (w * h < pixels.length && (w < max || h < max)) { if (w / h < aspect && w < max) w++; else if (h < max) h++; else w++; }
  return { w, h, front, aspect: +aspect.toFixed(2) };
}

/**
 * Half-width of the tree for the 2D layouts: the 98th percentile of the pixels' distance from the trunk, so
 * one stray pixel far out does not squeeze the whole tree into the middle columns (it goes to the edge).
 */
export function spanRadius(pixels) {
  const r = Float64Array.from(pixels.map((p) => p.radius || 0)).sort();
  return Math.max(1e-6, r.length ? r[Math.min(r.length - 1, Math.floor(0.98 * (r.length - 1) + 0.5))] : 1);
}

/** Fit camera points into a front-facing grid, keeping the image aspect ratio and physical LED indices. */
export function scanFrontGrid(scan, n, { w, h, minConfidence }) {
  const seen = new Map();
  for (const point of scan.points) {
    const { i, x, y, conf } = point;
    if (point.skipped || !(conf >= minConfidence) || !Number.isInteger(i) || i < 0 || i >= n) continue;
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x >= scan.w || y < 0 || y >= scan.h) continue;
    if (!seen.has(i) || conf > seen.get(i).conf) seen.set(i, point);
  }
  if (seen.size < 6) return null;
  const points = [...seen.values()].sort((a, b) => b.conf - a.conf);
  const xs = points.map((p) => p.x);
  const ys = points.map((p) => p.y);
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  const width = Math.max(...xs) - left;
  const height = Math.max(...ys) - top;
  const scale = Math.min((w - 1) / Math.max(1, width), (h - 1) / Math.max(1, height));
  const candidates = points.map((p) => ({
    i: p.i, fx: w / 2 + (p.x - left - width / 2) * scale, fy: h / 2 + (p.y - top - height / 2) * scale,
  }));
  return { ...placeInGrid(candidates, w, h), omitted: n - points.length };
}

/** L4: project onto the plane facing the viewer. Row 0 is the top of the tree. */
export function frontGrid(pixels, { w = 32, h = 64, viewerAngle = 0, backMode = 'hide' } = {}) {
  const R = spanRadius(pixels);
  const front = []; const back = [];
  for (const p of pixels) {
    const { vx, vz } = viewerCoords(p, viewerAngle);
    const c = { i: p.i, fx: ((vx / R + 1) / 2) * w, fy: (1 - p.height) * h, vz };
    (vz >= 0 ? front : back).push(c);
  }
  front.sort((a, b) => b.vz - a.vz); // closest to the viewer wins a contested cell
  back.sort((a, b) => b.vz - a.vz);
  const cands = backMode === 'mirror' ? [...front, ...back] : front;
  const res = placeInGrid(cands, w, h);
  return { ...res, w, h, hidden: backMode === 'mirror' ? [] : back.map((c) => c.i) };
}

/** Seam angle with the fewest pixels near it, searched around the preferred direction. */
export function bestSeam(pixels, preferred, range = 50, window = 8) {
  let best = preferred; let bestCount = Infinity;
  for (let off = 0; off <= range; off += 2) {
    for (const sgn of off === 0 ? [1] : [1, -1]) {
      const a = mod(preferred + sgn * off, 360);
      let count = 0;
      for (const p of pixels) {
        const d = Math.abs(mod(p.angle - a + 180, 360) - 180);
        if (d < window) count++;
      }
      if (count < bestCount) { bestCount = count; best = a; }
    }
  }
  return best;
}

/** L5: unwrap the tree surface, columns = angle (starting at the seam), rows = height. */
export function cylinderGrid(pixels, { w = 32, h = 64, seamAngle = 180 } = {}) {
  const cands = pixels.map((p) => ({
    i: p.i,
    fx: (mod(p.angle - seamAngle, 360) / 360) * w,
    fy: (1 - p.height) * h,
    conf: p.conf ?? 0,
  }));
  cands.sort((a, b) => b.conf - a.conf || a.i - b.i);
  return { ...placeInGrid(cands, w, h, { wrapX: true }), w, h, seamAngle };
}

/** Bonus: two orderings at once. Even string positions follow orderA, odd positions follow orderB. */
export function mixMap(pixels, orderA, orderB) {
  const evens = orderA.filter((i) => i % 2 === 0);
  const odds = orderB.filter((i) => i % 2 === 1);
  return { map: [...evens, ...odds], split: evens.length };
}

export function inverseMap(map, physCount) {
  const inv = new Int32Array(physCount).fill(-1);
  for (let j = 0; j < map.length; j++) if (map[j] >= 0 && map[j] < physCount) inv[map[j]] = j;
  return inv;
}

/** Check a ledmap the way WLED would consume it. */
export function validateLedmap(map, physCount, { expectLength, allowGaps = false } = {}) {
  const errors = [];
  if (!Array.isArray(map)) return { ok: false, errors: ['map is not an array'], missing: [] };
  if (expectLength != null && map.length !== expectLength) errors.push(`length ${map.length}, expected ${expectLength}`);
  const seen = new Uint8Array(physCount);
  for (let j = 0; j < map.length; j++) {
    const v = map[j];
    if (!Number.isInteger(v)) { errors.push(`entry ${j} is not an integer`); break; }
    if (v === -1) { if (!allowGaps) { errors.push(`gap at ${j} in a 1D map`); break; } continue; }
    if (v < 0 || v >= physCount) { errors.push(`entry ${j} = ${v} is outside 0..${physCount - 1}`); break; }
    if (seen[v]) { errors.push(`physical pixel ${v} appears twice`); break; }
    seen[v] = 1;
  }
  const missing = [];
  for (let i = 0; i < physCount; i++) if (!seen[i]) missing.push(i);
  if (!allowGaps && missing.length) errors.push(`${missing.length} physical pixels are not in the map`);
  return { ok: errors.length === 0, errors, missing };
}

/** Exact WLED file content. Compact on purpose: newer firmware scans for the literal "map":[ */
export function ledmapJson(layout, { includeDims = false } = {}) {
  const obj = { n: layout.fileName || `TM ${layout.name}` };
  if (includeDims && layout.kind === '2d') { obj.width = layout.w; obj.height = layout.h; }
  obj.map = layout.map;
  return JSON.stringify(obj);
}

export function ledmapFileName(slot) {
  return slot === 0 ? 'ledmap.json' : `ledmap${slot}.json`;
}

/**
 * Build every layout. opts: { baseSlot, gridW, gridH, cylW, cylH, viewerAngle, seamAngle,
 * backMode, spiralTurns, mixA, mixB }
 */
export function buildLayouts(pixels, opts = {}) {
  const n = pixels.length;
  const base = opts.baseSlot ?? 1;
  const viewerAngle = opts.viewerAngle ?? 0;
  const back = mod(viewerAngle + 180, 360);
  const seamAngle = opts.seamAngle == null ? bestSeam(pixels, back) : mod(opts.seamAngle, 360);
  const turns = opts.spiralTurns || autoTurns(pixels);
  const orders = {
    native: orderNative(pixels),
    height: orderHeight(pixels),
    angle: orderAngle(pixels, seamAngle),
    spiral: orderSpiral(pixels, turns, seamAngle),
  };
  const fg = frontGrid(pixels, { w: opts.gridW ?? 32, h: opts.gridH ?? 64, viewerAngle, backMode: opts.backMode || 'hide' });
  const cg = cylinderGrid(pixels, { w: opts.cylW ?? 32, h: opts.cylH ?? 64, seamAngle });
  const mix = mixMap(pixels, orders[opts.mixA || 'native'], orders[opts.mixB || 'height']);
  const stats1d = { placed: n, dropped: [], moved: [] };
  const layouts = [
    { id: 'L0', key: 'native', name: 'Native', kind: '1d', slot: null, map: null, count: n, stats: stats1d,
      desc: 'Original string order. No ledmap at all, so WLED behaves exactly as it does today.' },
    { id: 'L1', key: 'height', name: 'Height', kind: '1d', slot: base, map: orders.height, count: n, stats: stats1d,
      desc: '1D effects run from the bottom of the tree to the top.' },
    { id: 'L2', key: 'angle', name: 'Angle', kind: '1d', slot: base + 1, map: orders.angle, count: n, stats: stats1d,
      params: { startAngle: seamAngle }, desc: '1D effects run around the circumference.' },
    { id: 'L3', key: 'spiral', name: 'Spiral', kind: '1d', slot: base + 2, map: orders.spiral, count: n, stats: stats1d,
      params: { turns, startAngle: seamAngle }, desc: `1D effects climb an even ${turns}-turn spiral, however the string was actually wound.` },
    { id: 'L4', key: 'front', name: 'Front 2D', kind: '2d', slot: base + 3, map: fg.map, w: fg.w, h: fg.h, count: fg.w * fg.h,
      stats: { placed: fg.placed, dropped: fg.dropped, moved: fg.moved, maxShift: fg.maxShift, hidden: fg.hidden },
      params: { viewerAngle, backMode: opts.backMode || 'hide' },
      desc: 'Viewer-facing picture plane. Needs a 2D matrix of this size configured in WLED.' },
    { id: 'L5', key: 'cylinder', name: 'Cylinder 2D', kind: '2d', slot: base + 4, map: cg.map, w: cg.w, h: cg.h, count: cg.w * cg.h,
      stats: { placed: cg.placed, dropped: cg.dropped, moved: cg.moved, maxShift: cg.maxShift },
      params: { seamAngle }, desc: 'Angle x height unwrap, seam at the back. Needs a 2D matrix of this size configured in WLED.' },
    { id: 'L6', key: 'mix', name: 'Mix (interleave)', kind: '1d', slot: base + 5, map: mix.map, count: n, stats: stats1d,
      params: { a: opts.mixA || 'native', b: opts.mixB || 'height', split: mix.split },
      desc: `Two orderings at once: logical 0..${mix.split - 1} = every other pixel in ${opts.mixA || 'native'} order, ${mix.split}..${n - 1} = the rest in ${opts.mixB || 'height'} order. Two segments give two simultaneous effects without streaming.` },
  ];
  for (const l of layouts) {
    if (!l.map) continue;
    l.fileName = `TM ${l.name}`.slice(0, 31);
    l.file = ledmapFileName(l.slot);
    const v = validateLedmap(l.map, n, { expectLength: l.count, allowGaps: l.kind === '2d' });
    l.valid = v.ok; l.errors = v.errors;
    l.stats.fill = +(l.stats.placed / l.count).toFixed(3);
  }
  return { layouts, orders, turns, seamAngle, viewerAngle };
}
