// WLED palettes: parse what /json/pal + /json/palx return and turn them into lookup tables.
// WLED blends a 16-entry palette cyclically (entry 15 blends back into entry 0); we mimic that
// so colours look the way they do in WLED's own effects.
import { clamp, mulberry32 } from './util.js';

/** Used when the controller cannot be asked (offline preview, unit tests). */
export const FALLBACK_PALETTES = [
  { id: 0, name: 'Default', def: [[0, 155, 0, 213], [32, 218, 0, 146], [64, 244, 85, 0], [112, 213, 213, 0], [144, 239, 102, 0], [176, 225, 0, 134], [208, 163, 0, 207], [240, 0, 50, 252]] },
  { id: 2, name: '* Color 1', def: ['c1'] },
  { id: 3, name: '* Colors 1&2', def: ['c1', 'c1', 'c2', 'c2'] },
  { id: 4, name: '* Color Gradient', def: ['c3', 'c2', 'c1'] },
  { id: 5, name: '* Colors Only', def: ['c1', 'c1', 'c1', 'c1', 'c1', 'c2', 'c2', 'c2', 'c2', 'c2', 'c3', 'c3', 'c3', 'c3', 'c3', 'c1'] },
  { id: 6, name: 'Party', def: [[0, 155, 0, 213], [32, 218, 0, 146], [64, 244, 85, 0], [112, 213, 213, 0], [144, 239, 102, 0], [176, 225, 0, 134], [208, 163, 0, 207], [240, 0, 50, 252]] },
  { id: 9, name: 'Ocean', def: [[0, 25, 25, 112], [48, 0, 0, 205], [96, 46, 139, 87], [144, 95, 158, 160], [192, 127, 255, 212], [240, 135, 206, 250]] },
  { id: 10, name: 'Forest', def: [[0, 0, 100, 0], [64, 85, 107, 47], [112, 34, 139, 34], [160, 124, 252, 0], [208, 50, 205, 50], [240, 102, 205, 170]] },
  { id: 11, name: 'Rainbow', def: [[0, 255, 0, 0], [32, 171, 85, 0], [64, 171, 171, 0], [96, 0, 255, 0], [128, 0, 171, 85], [160, 0, 0, 255], [192, 85, 0, 171], [224, 171, 0, 85], [255, 255, 0, 0]] },
  { id: 35, name: 'Fire', def: [[0, 0, 0, 0], [46, 77, 0, 0], [96, 177, 0, 0], [108, 196, 38, 9], [119, 215, 76, 19], [146, 235, 115, 29], [174, 255, 153, 41], [188, 255, 178, 41], [202, 255, 204, 41], [218, 255, 230, 41], [234, 255, 255, 41], [244, 255, 255, 143], [255, 255, 255, 255]] },
  { id: 36, name: 'Icefire', def: [[0, 0, 0, 0], [59, 0, 51, 117], [119, 0, 102, 255], [149, 38, 153, 255], [180, 86, 204, 255], [217, 167, 230, 255], [255, 255, 255, 255]] },
  { id: 48, name: 'C9', def: [[0, 184, 4, 0], [60, 184, 4, 0], [65, 144, 44, 2], [125, 144, 44, 2], [130, 4, 96, 2], [190, 4, 96, 2], [195, 7, 7, 88], [255, 7, 7, 88]] },
];

/** Christmas palettes made by this app (WLED does not have them); offered next to WLED's own. */
export const XMAS_PALETTES = [
  { id: 901, name: 'Xmas Classic', def: [[0, 220, 0, 0], [64, 255, 150, 0], [128, 0, 160, 30], [192, 255, 235, 200], [255, 220, 0, 0]] },
  { id: 902, name: 'Xmas Red & Green', def: [[0, 210, 0, 0], [80, 210, 0, 0], [128, 0, 170, 25], [208, 0, 170, 25], [255, 210, 0, 0]] },
  { id: 903, name: 'Xmas Candy Cane', def: [[0, 255, 0, 0], [100, 255, 0, 0], [128, 255, 255, 255], [228, 255, 255, 255], [255, 255, 0, 0]] },
  { id: 904, name: 'Xmas Gold', def: [[0, 255, 110, 0], [96, 255, 190, 50], [160, 255, 240, 200], [255, 255, 110, 0]] },
  { id: 905, name: 'Xmas Icy', def: [[0, 170, 215, 255], [100, 30, 70, 255], [180, 255, 255, 255], [255, 170, 215, 255]] },
  { id: 906, name: 'Xmas Aurora', def: [[0, 0, 210, 70], [80, 0, 130, 130], [160, 130, 0, 210], [255, 0, 210, 70]] },
];

/** Combine the name list and the palx pages into [{id, name, def}]. */
export function parsePalettes(names, palx) {
  const out = [];
  for (let id = 0; id < (names || []).length; id++) {
    const def = palx ? palx[String(id)] ?? palx[id] : null;
    if (!Array.isArray(def) || !def.length) continue;
    out.push({ id, name: names[id], def });
  }
  return out;
}

function gradientAt(stops, pos) {
  if (pos <= stops[0][0]) return [stops[0][1], stops[0][2], stops[0][3]];
  for (let i = 1; i < stops.length; i++) {
    if (pos <= stops[i][0]) {
      const a = stops[i - 1];
      const b = stops[i];
      const span = Math.max(1e-6, b[0] - a[0]);
      const t = (pos - a[0]) / span;
      return [a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t, a[3] + (b[3] - a[3]) * t];
    }
  }
  const l = stops[stops.length - 1];
  return [l[1], l[2], l[3]];
}

/**
 * Build a 256-entry RGB lookup table (Float32Array of 768 values in 0..1).
 * def: gradient stops [[pos,r,g,b],...] or tokens ['c1','c2','c3','r'].
 * colors: [[r,g,b],[r,g,b],[r,g,b]] (0..255) used for the c1..c3 tokens.
 */
export function buildLut(def, colors = [[255, 160, 0], [0, 0, 0], [0, 0, 0]], seed = 1) {
  let stops;
  if (!Array.isArray(def) || !def.length) def = FALLBACK_PALETTES[0].def;
  if (typeof def[0] === 'string') {
    const rnd = mulberry32(seed * 7919 + 13);
    const n = def.length;
    stops = def.map((tok, i) => {
      let c;
      if (tok === 'c1') c = colors[0];
      else if (tok === 'c2') c = colors[1];
      else if (tok === 'c3') c = colors[2];
      else c = [rnd() * 255, rnd() * 255, rnd() * 255];
      c = c || [0, 0, 0];
      return [n === 1 ? 0 : (i * 255) / (n - 1), c[0], c[1], c[2]];
    });
  } else {
    stops = def.map((s) => [s[0], s[1], s[2], s[3]]).sort((a, b) => a[0] - b[0]);
  }
  // 16 entries like CRGBPalette16, then cyclic linear blend.
  const entries = [];
  for (let i = 0; i < 16; i++) entries.push(gradientAt(stops, stops.length === 1 ? 0 : i * 17));
  const lut = new Float32Array(768);
  for (let i = 0; i < 256; i++) {
    const e = i >> 4;
    const f = (i & 15) / 16;
    const a = entries[e];
    const b = entries[(e + 1) & 15];
    lut[i * 3] = (a[0] + (b[0] - a[0]) * f) / 255;
    lut[i * 3 + 1] = (a[1] + (b[1] - a[1]) * f) / 255;
    lut[i * 3 + 2] = (a[2] + (b[2] - a[2]) * f) / 255;
  }
  return lut;
}

/** Sample cyclically: t in any range, 1.0 = one trip through the palette. Interpolates LUT entries. */
export function samplePal(lut, t, out, o = 0, scale = 1) {
  let p = (t - Math.floor(t)) * 256;
  const i0 = p | 0;
  const f = p - i0;
  const a = (i0 & 255) * 3;
  const b = ((i0 + 1) & 255) * 3;
  out[o] = (lut[a] + (lut[b] - lut[a]) * f) * scale;
  out[o + 1] = (lut[a + 1] + (lut[b + 1] - lut[a + 1]) * f) * scale;
  out[o + 2] = (lut[a + 2] + (lut[b + 2] - lut[a + 2]) * f) * scale;
}

/** Sample without wrapping (0 = first colour, 1 = last entry). Good for heat maps. */
export function samplePalClamped(lut, t, out, o = 0, scale = 1) {
  const i = Math.round(clamp(t) * 239) * 3; // stay below the wrap-around blend zone
  out[o] = lut[i] * scale;
  out[o + 1] = lut[i + 1] * scale;
  out[o + 2] = lut[i + 2] * scale;
}

export function findPalette(palettes, ref) {
  if (!palettes?.length) return FALLBACK_PALETTES[0];
  if (typeof ref === 'number') return palettes.find((p) => p.id === ref) || palettes[0];
  const name = String(ref || '').toLowerCase();
  return palettes.find((p) => p.name.toLowerCase() === name) || palettes.find((p) => String(p.id) === name) || palettes[0];
}
