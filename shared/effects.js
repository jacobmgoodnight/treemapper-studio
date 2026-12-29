// Effect library for the realtime engine. Every effect is a function of the pixel's mapped data
// (string index, height, angle, 3D position, viewer-relative position) and time.
// The same module renders the 3D preview in the browser and the DDP stream on the server.
// These are our own implementations; where one imitates a WLED effect it carries a similar name.
import { clamp, frac, mod, smoothstep, mulberry32, TAU, DEG } from './util.js';
import { samplePal, samplePalClamped } from './palette.js';
import { autoTurns, spiralCoord } from './layouts.js';
import { textColumns, decodeImage, SPRITE_NAMES } from './font.js';
import { decodePaint, decodeBrushes, renderPaint, projectPainting } from './interactive.js';
import { unpackPicture } from './picture.js';

export const ORDERS = ['native', 'height', 'angle', 'spiral'];
export const DOMAINS = ['front', 'cylinder'];

/** Per-pixel arrays, normalised so the tree is 1 unit tall. */
export function prepareGeometry(pixels, heightM, opts = {}) {
  const n = pixels.length;
  const H = heightM || Math.max(...pixels.map((p) => p.y), 1e-6);
  const G = {
    n, H,
    idx: new Float32Array(n), h: new Float32Array(n), ang: new Float32Array(n), rad: new Float32Array(n),
    x: new Float32Array(n), y: new Float32Array(n), z: new Float32Array(n), spiral: new Float32Array(n),
    uncertain: new Uint8Array(n), maxR: 1e-3, turns: opts.spiralTurns || autoTurns(pixels),
  };
  for (const p of pixels) G.maxR = Math.max(G.maxR, p.radius / H);
  pixels.forEach((p, k) => {
    G.idx[k] = n > 1 ? p.i / (n - 1) : 0;
    G.h[k] = p.height;
    G.ang[k] = p.angle / 360;
    G.x[k] = p.x / H; G.y[k] = p.y / H; G.z[k] = p.z / H;
    G.rad[k] = p.radius / H / G.maxR;
    G.spiral[k] = spiralCoord(p.height, p.angle, G.turns);
    G.uncertain[k] = p.status === 'interp' || p.status === 'fixed' ? 1 : 0;
  });
  return G;
}

/** Viewer-relative arrays: vx across (-1..1, + = viewer's right), vz depth (-1..1, + = toward the viewer). */
export function viewerFrame(G, viewerAngleDeg, V) {
  const n = G.n;
  if (!V || V.vx.length !== n) V = { vx: new Float32Array(n), vz: new Float32Array(n), fu: new Float32Array(n), angle: 0 };
  const s = Math.sin(viewerAngleDeg * DEG);
  const c = Math.cos(viewerAngleDeg * DEG);
  for (let i = 0; i < n; i++) {
    V.vx[i] = (G.x[i] * c - G.z[i] * s) / G.maxR;
    V.vz[i] = (G.x[i] * s + G.z[i] * c) / G.maxR;
    V.fu[i] = V.vx[i] * 0.5 + 0.5;
  }
  V.angle = viewerAngleDeg;
  return V;
}

/** Radius of the tree's surface (where the bulbs are) at height h (0..1), in tree heights. Cached on G. */
function surfaceRadius(G) {
  if (!G._surf) {
    const bins = Array.from({ length: 10 }, () => []);
    for (let i = 0; i < G.n; i++) bins[clamp(Math.floor(G.h[i] * 10), 0, 9)].push(Math.hypot(G.x[i], G.z[i]));
    const s = bins.map((a, k) => (a.length ? a.sort((p, q) => p - q)[Math.floor(a.length * 0.6)] : G.maxR * (1 - k / 10) * 0.7));
    G._surf = (y) => s[clamp(Math.floor(y * 10), 0, 9)];
  }
  return G._surf;
}

/** Deterministic 0..1 noise from an integer. */
function hash01(a) {
  let t = Math.imul(a ^ (a >>> 15), 0x2c1b3c6d);
  t ^= t + Math.imul(t ^ (t >>> 7), 0x297a2d39);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/**
 * Advent candles lit on a date: one more each Sunday of Advent (the 4 Sundays before Christmas Day).
 * Outside Advent (before it, or from Christmas Day on) all four are lit.
 */
export function adventLit(date) {
  const y = date.getFullYear();
  const w = new Date(y, 11, 25).getDay();
  const adv4 = new Date(y, 11, 25 - (w === 0 ? 7 : w));
  const adv1 = new Date(y, 11, adv4.getDate() - 21);
  const today = new Date(y, date.getMonth(), date.getDate());
  if (today < adv1 || today >= new Date(y, 11, 25)) return 4;
  return 1 + Math.floor((today - adv1) / (7 * 86400000));
}

/** Shortest distance between two angles given as turns (0..1), in turns (0..0.5). */
const turnDist = (a, b) => { const d = frac(a - b); return d > 0.5 ? 1 - d : d; };

const coord1d = (f, order) => (order === 'height' ? f.G.h : order === 'angle' ? f.G.ang : order === 'spiral' ? f.G.spiral : f.G.idx);

const ORDER = { k: 'order', label: 'Runs along', type: 'select', options: ORDERS, def: 'native' };
const DOMAIN = { k: 'domain', label: 'Canvas', type: 'select', options: DOMAINS, def: 'front' };
const R = (k, label, min, max, step, def) => ({ k, label, type: 'range', min, max, step, def });
const CHK = (k, label, def) => ({ k, label, type: 'check', def });

function setRgb(o, p, c, s = 1) { o[p] = c[0] * s; o[p + 1] = c[1] * s; o[p + 2] = c[2] * s; }

/** Bilinear sample of a w*h grid (row 0 = bottom). */
function sampleGrid(g, w, h, gx, gy, wrap) {
  gy = clamp(gy, 0, h - 1.001);
  let x0 = Math.floor(gx - 0.5);
  const fx = gx - 0.5 - x0;
  let x1 = x0 + 1;
  if (wrap) { x0 = mod(x0, w); x1 = mod(x1, w); } else { x0 = clamp(x0, 0, w - 1); x1 = clamp(x1, 0, w - 1); }
  const y0 = Math.floor(gy);
  const fy = gy - y0;
  const y1 = Math.min(h - 1, y0 + 1);
  const a = g[y0 * w + x0] + (g[y0 * w + x1] - g[y0 * w + x0]) * fx;
  const b = g[y1 * w + x0] + (g[y1 * w + x1] - g[y1 * w + x0]) * fx;
  return a + (b - a) * fy;
}

export const EFFECTS = {
  solid: {
    name: 'Solid', group: 'Basic', params: [],
    render(f, o) { for (let i = 0; i < f.n; i++) setRgb(o, i * 3, f.col[0]); },
  },

  rainbow: {
    name: 'Rainbow', group: 'Wrap-around', pal: 'Rainbow',
    params: [ORDER, R('density', 'Repeats', 0.25, 8, 0.25, 1)],
    render(f, o) {
      const c = coord1d(f, f.p.order);
      const t = f.t * 0.12;
      for (let i = 0; i < f.n; i++) samplePal(f.lut, c[i] * f.p.density - t, o, i * 3);
    },
  },

  palette: {
    name: 'Palette', group: 'Wrap-around', pal: 'Party',
    params: [ORDER, R('density', 'Repeats', 0.25, 8, 0.25, 2)],
    render(f, o) {
      const c = coord1d(f, f.p.order);
      const t = f.t * 0.07;
      for (let i = 0; i < f.n; i++) samplePal(f.lut, c[i] * f.p.density - t, o, i * 3);
    },
  },

  colorloop: {
    name: 'Colorloop', group: 'Wrap-around', pal: 'Rainbow', params: [],
    render(f, o) {
      samplePal(f.lut, f.t * 0.06, f.tmp, 0);
      for (let i = 0; i < f.n; i++) setRgb(o, i * 3, f.tmp);
    },
  },

  chase: {
    name: 'Chase', group: 'Wrap-around', pal: 'Rainbow',
    params: [ORDER, R('count', 'Blocks', 1, 12, 1, 3), R('width', 'Width', 0.05, 0.95, 0.05, 0.3)],
    render(f, o) {
      const c = coord1d(f, f.p.order);
      for (let i = 0; i < f.n; i++) {
        const ph = frac(c[i] * f.p.count - f.t * 0.25);
        if (ph < f.p.width) samplePal(f.lut, c[i], o, i * 3); else setRgb(o, i * 3, f.col[1]);
      }
    },
  },

  comet: {
    name: 'Comet', group: 'Wrap-around', pal: 'Rainbow',
    params: [ORDER, R('count', 'Comets', 1, 8, 1, 2), R('tail', 'Tail', 0.1, 1, 0.05, 0.5)],
    render(f, o) {
      const c = coord1d(f, f.p.order);
      const pw = 2 + 14 * (1 - f.p.tail);
      for (let i = 0; i < f.n; i++) {
        const ph = frac(c[i] * f.p.count - f.t * 0.3);
        samplePal(f.lut, c[i] + f.t * 0.02, o, i * 3, Math.pow(ph, pw));
        if (ph > 0.965) { o[i * 3] = 1; o[i * 3 + 1] = 1; o[i * 3 + 2] = 1; }
      }
    },
  },

  theater: {
    name: 'Theater', group: 'Wrap-around', pal: 'Rainbow',
    params: [ORDER, R('gap', 'Spacing', 2, 8, 1, 3)],
    render(f, o) {
      const c = coord1d(f, f.p.order);
      const step = Math.floor(f.t * 6);
      for (let i = 0; i < f.n; i++) {
        const pos = Math.round(c[i] * (f.n - 1));
        if (mod(pos - step, f.p.gap) === 0) samplePal(f.lut, c[i], o, i * 3); else setRgb(o, i * 3, f.col[1]);
      }
    },
  },

  lighthouse: {
    name: 'Lighthouse', group: 'Wrap-around', pal: '* Color 1',
    colors: [[255, 220, 150], [0, 0, 20], [0, 0, 0]],
    params: [R('beams', 'Beams', 1, 6, 1, 2), R('width', 'Beam width', 0.05, 1, 0.05, 0.35), R('twist', 'Twist with height', -3, 3, 0.25, 0)],
    render(f, o) {
      const { ang, h } = f.G;
      for (let i = 0; i < f.n; i++) {
        const a = ang[i] - f.t * 0.15 + f.p.twist * h[i];
        const x = frac(a * f.p.beams);
        const d = Math.min(x, 1 - x) * 2;
        const b = d < f.p.width ? (1 - d / f.p.width) ** 2 : 0;
        samplePal(f.lut, Math.floor(frac(a) * f.p.beams) / f.p.beams, f.tmp, 0);
        const bg = f.col[1];
        o[i * 3] = bg[0] + (f.tmp[0] - bg[0]) * b;
        o[i * 3 + 1] = bg[1] + (f.tmp[1] - bg[1]) * b;
        o[i * 3 + 2] = bg[2] + (f.tmp[2] - bg[2]) * b;
      }
    },
  },

  barber: {
    name: 'Barber Pole', group: 'Wrap-around', pal: 'Party',
    colors: [[255, 0, 0], [255, 255, 255], [0, 0, 0]],
    params: [R('stripes', 'Stripes', 1, 8, 1, 3), R('twist', 'Twist', 0, 8, 0.25, 3), R('duty', 'Stripe width', 0.1, 0.9, 0.05, 0.5), CHK('usePal', 'Colour stripes from palette', false)],
    render(f, o) {
      const { ang, h } = f.G;
      for (let i = 0; i < f.n; i++) {
        const v = ang[i] * f.p.stripes + h[i] * f.p.twist - f.t * 0.2;
        const s = frac(v);
        const w = Math.max(clamp((f.p.duty - s) / 0.05 + 0.5), clamp((s - 0.975) / 0.05));
        let A = f.col[0];
        if (f.p.usePal) { samplePal(f.lut, Math.floor(v) / f.p.stripes, f.tmp, 0); A = f.tmp; }
        const B = f.col[1];
        o[i * 3] = B[0] + (A[0] - B[0]) * w;
        o[i * 3 + 1] = B[1] + (A[1] - B[1]) * w;
        o[i * 3 + 2] = B[2] + (A[2] - B[2]) * w;
      }
    },
  },

  sparkle: {
    name: 'Sparkle', group: 'Basic', pal: 'Rainbow',
    params: [R('density', 'Density', 0.02, 1, 0.02, 0.25), R('decay', 'Fade', 0.2, 4, 0.1, 1.5), CHK('white', 'White sparks', true)],
    render(f, o) {
      const st = f.st;
      if (!st.b || st.b.length !== f.n) { st.b = new Float32Array(f.n); st.h = new Float32Array(f.n); }
      const k = Math.exp(-f.dt * f.p.decay * 3);
      const spawn = Math.floor(f.n * f.p.density * f.dt * 4 + f.rnd());
      for (let i = 0; i < f.n; i++) st.b[i] *= k;
      for (let s = 0; s < spawn; s++) { const i = Math.floor(f.rnd() * f.n); st.b[i] = 1; st.h[i] = f.rnd(); }
      for (let i = 0; i < f.n; i++) {
        const b = st.b[i] * st.b[i];
        if (f.p.white) { o[i * 3] = b; o[i * 3 + 1] = b; o[i * 3 + 2] = b; } else samplePal(f.lut, st.h[i], o, i * 3, b);
      }
    },
  },

  text: {
    name: 'Scrolling Text', group: 'Viewer-facing', pal: 'Rainbow',
    params: [{ k: 'text', label: 'Text', type: 'text', def: 'MERRY CHRISTMAS ' }, R('size', 'Letter height', 0.1, 1, 0.02, 0.4), R('y', 'Position (height)', 0, 1, 0.02, 0.4), CHK('usePal', 'Colour from palette', true)],
    render(f, o) {
      const st = f.st;
      if (st.text !== f.p.text) { st.text = f.p.text; st.cols = textColumns((f.p.text || ' ') + '  '); }
      const cols = st.cols;
      const total = cols.length || 1;
      const cell = f.p.size / 7;
      const top = f.p.y + f.p.size / 2;
      const scroll = f.t * 8;
      const { h, maxR } = f.G;
      for (let i = 0; i < f.n; i++) {
        const p = i * 3;
        o[p] = 0; o[p + 1] = 0; o[p + 2] = 0;
        const row = Math.floor((top - h[i]) / cell);
        if (row < 0 || row > 6) continue;
        const cc = mod(Math.floor((f.V.vx[i] * maxR) / cell + scroll), total);
        if ((cols[cc] >> row) & 1) {
          if (f.p.usePal) samplePal(f.lut, cc / total, o, p); else setRgb(o, p, f.col[0]);
        }
      }
    },
  },

  image: {
    name: 'Image', group: 'Viewer-facing',
    params: [{ k: 'image', label: 'Picture', type: 'image', options: SPRITE_NAMES, def: 'star' }, R('size', 'Size', 0.1, 1, 0.02, 0.5), R('y', 'Position (height)', 0, 1, 0.02, 0.5), R('scroll', 'Scroll', -4, 4, 0.25, 0), CHK('tile', 'Repeat', false)],
    render(f, o) {
      const st = f.st;
      const key = typeof f.p.image === 'string' ? f.p.image : `${f.p.image?.w}x${f.p.image?.h}:${f.p.image?.data?.length}`;
      if (st.key !== key) { st.key = key; st.img = decodeImage(f.p.image); }
      const img = st.img;
      const cell = f.p.size / img.h;
      const top = f.p.y + f.p.size / 2;
      const shift = f.p.scroll * f.t * img.w * 0.25;
      const period = f.p.tile ? img.w : img.w * 2 + 2;
      const { h, maxR } = f.G;
      for (let i = 0; i < f.n; i++) {
        const p = i * 3;
        o[p] = 0; o[p + 1] = 0; o[p + 2] = 0;
        const row = Math.floor((top - h[i]) / cell);
        if (row < 0 || row >= img.h) continue;
        let col = Math.floor((f.V.vx[i] * maxR) / cell + img.w / 2 + shift);
        if (f.p.tile || f.p.scroll !== 0) col = mod(col, period);
        if (col < 0 || col >= img.w) continue;
        const q = row * img.w + col;
        if (!img.alpha[q]) continue;
        o[p] = img.rgb[q * 3] / 255; o[p + 1] = img.rgb[q * 3 + 1] / 255; o[p + 2] = img.rgb[q * 3 + 2] / 255;
      }
    },
  },

  wave: {
    name: 'Plane Wave', group: 'Viewer-facing', pal: 'Ocean',
    params: [{ k: 'dir', label: 'Direction', type: 'select', options: ['toward', 'away', 'across', 'up', 'diagonal'], def: 'toward' }, R('bands', 'Bands', 0.5, 6, 0.25, 1.5), R('sharp', 'Contrast', 0, 8, 0.5, 2)],
    render(f, o) {
      const { h } = f.G;
      const { vx, vz } = f.V;
      const dir = f.p.dir;
      for (let i = 0; i < f.n; i++) {
        let q;
        if (dir === 'away') q = -vz[i];
        else if (dir === 'across') q = vx[i];
        else if (dir === 'up') q = h[i] * 2 - 1;
        else if (dir === 'diagonal') q = (vx[i] + h[i] * 2 - 1) / 1.4;
        else q = vz[i];
        const ph = q * f.p.bands * 0.5 - f.t * 0.25;
        const b = f.p.sharp > 0 ? Math.pow(0.5 + 0.5 * Math.cos(TAU * ph), f.p.sharp) : 1;
        samplePal(f.lut, ph, o, i * 3, b);
      }
    },
  },

  plasma: {
    name: 'Plasma', group: 'Viewer-facing', pal: 'Party',
    params: [DOMAIN, R('scale', 'Detail', 0.5, 4, 0.1, 1.5)],
    render(f, o) {
      const { h, ang } = f.G;
      const s = f.p.scale;
      const t = f.t;
      const cyl = f.p.domain === 'cylinder';
      for (let i = 0; i < f.n; i++) {
        const b = h[i] * 2 - 1;
        let v;
        if (cyl) {
          const th = TAU * ang[i]; // whole multiples of the angle keep it seamless around the tree
          v = Math.sin(th + b * s * 2 + t) + Math.sin(2 * th - t * 0.8 + b * s) + Math.sin(b * s * 3.1 - t * 0.7) + Math.sin(3 * th + Math.sin(t * 0.3) * 2 + b * s * 1.3);
        } else {
          const a = f.V.vx[i];
          v = Math.sin(a * s * 2.3 + t) + Math.sin(b * s * 3.1 - t * 0.8) + Math.sin((a + b) * s * 1.7 + t * 0.6) + Math.sin(Math.hypot(a, b) * s * 3.7 - t * 1.2);
        }
        samplePal(f.lut, v * 0.125 + 0.5 + t * 0.02, o, i * 3);
      }
    },
  },

  fire: {
    name: 'Fire 2012', group: 'Viewer-facing', pal: 'Fire',
    params: [DOMAIN, R('cooling', 'Cooling', 0.1, 1, 0.05, 0.45), R('sparking', 'Spark rate', 0.1, 1, 0.05, 0.6)],
    render(f, o) {
      const st = f.st;
      const cyl = f.p.domain === 'cylinder';
      if (st.domain !== f.p.domain) {
        st.domain = f.p.domain; st.gw = cyl ? 24 : 14; st.gh = 32;
        st.heat = new Float32Array(st.gw * st.gh); st.acc = 0;
      }
      const { gw, gh, heat } = st;
      st.acc += f.dt;
      let steps = 0;
      while (st.acc >= 1 / 30 && steps++ < 4) {
        st.acc -= 1 / 30;
        for (let x = 0; x < gw; x++) {
          for (let y = 0; y < gh; y++) heat[y * gw + x] = Math.max(0, heat[y * gw + x] - f.rnd() * f.p.cooling * 0.11);
          for (let y = gh - 1; y >= 2; y--) heat[y * gw + x] = (heat[(y - 1) * gw + x] + 2 * heat[(y - 2) * gw + x]) / 3;
          if (f.rnd() < f.p.sparking) {
            const y = Math.floor(f.rnd() * 3);
            heat[y * gw + x] = Math.min(1, heat[y * gw + x] + 0.55 + f.rnd() * 0.45);
          }
        }
      }
      if (st.acc > 0.2) st.acc = 0;
      const { h, ang } = f.G;
      for (let i = 0; i < f.n; i++) {
        const gx = (cyl ? ang[i] : f.V.fu[i]) * gw;
        samplePalClamped(f.lut, sampleGrid(heat, gw, gh, gx, h[i] * (gh - 1) * 0.92, cyl), o, i * 3);
      }
    },
  },

  matrix: {
    name: 'Matrix', group: 'Viewer-facing', pal: '* Color 1',
    colors: [[0, 255, 70], [200, 255, 210], [0, 0, 0]],
    params: [DOMAIN, R('rate', 'Spawning rate', 0.05, 1, 0.05, 0.35), R('trail', 'Trail', 0.5, 0.98, 0.01, 0.86)],
    render(f, o) {
      const st = f.st;
      const cyl = f.p.domain === 'cylinder';
      if (st.domain !== f.p.domain) {
        st.domain = f.p.domain; st.gw = cyl ? 20 : 12; st.gh = 28;
        st.b = new Float32Array(st.gw * st.gh); st.hd = new Uint8Array(st.gw * st.gh); st.drops = []; st.acc = 0;
      }
      const { gw, gh } = st;
      st.acc += f.dt;
      let steps = 0;
      while (st.acc >= 1 / 14 && steps++ < 4) {
        st.acc -= 1 / 14;
        st.hd.fill(0);
        for (let i = 0; i < st.b.length; i++) st.b[i] *= f.p.trail;
        st.drops = st.drops.filter((d) => --d.y >= 0);
        for (let x = 0; x < gw; x++) if (f.rnd() < f.p.rate * 0.12) st.drops.push({ x, y: gh - 1 });
        for (const d of st.drops) { st.b[d.y * gw + d.x] = 1; st.hd[d.y * gw + d.x] = 1; }
      }
      if (st.acc > 0.3) st.acc = 0;
      const { h, ang } = f.G;
      for (let i = 0; i < f.n; i++) {
        let gx = Math.floor((cyl ? ang[i] : f.V.fu[i]) * gw);
        gx = cyl ? mod(gx, gw) : clamp(gx, 0, gw - 1);
        const cell = clamp(Math.floor(h[i] * gh), 0, gh - 1) * gw + gx;
        if (st.hd[cell]) setRgb(o, i * 3, f.col[1]); else setRgb(o, i * 3, f.col[0], st.b[cell] * st.b[cell]);
      }
    },
  },

  spheres: {
    name: 'Expanding Spheres', group: '3D', pal: 'Rainbow',
    params: [R('rate', 'Spheres per second', 0.2, 4, 0.1, 1), R('thickness', 'Shell thickness', 0.03, 0.4, 0.01, 0.12), { k: 'origin', label: 'Origin', type: 'select', options: ['random', 'center', 'top', 'bottom'], def: 'random' }],
    render(f, o) {
      const st = f.st;
      if (!st.list) { st.list = []; st.spawn = 1; }
      const maxR = 1.3;
      for (const s of st.list) s.r += f.dt * 0.55;
      st.list = st.list.filter((s) => s.r < maxR);
      st.spawn += f.dt * f.p.rate;
      while (st.spawn >= 1 && st.list.length < 10) {
        st.spawn -= 1;
        let y = 0.5; let x = 0; let z = 0;
        if (f.p.origin === 'top') y = 1;
        else if (f.p.origin === 'bottom') y = 0;
        else if (f.p.origin === 'random') {
          y = f.rnd();
          const rr = f.G.maxR * (1 - y) * f.rnd();
          const th = f.rnd() * TAU;
          x = rr * Math.sin(th); z = rr * Math.cos(th);
        }
        st.list.push({ x, y, z, r: 0, hue: f.rnd() });
      }
      if (st.spawn > 2) st.spawn = 0;
      const { x, y, z } = f.G;
      const th = f.p.thickness;
      for (let i = 0; i < f.n; i++) {
        let r = 0; let g = 0; let b = 0;
        for (const s of st.list) {
          const ad = Math.abs(Math.hypot(x[i] - s.x, y[i] - s.y, z[i] - s.z) - s.r);
          if (ad >= th) continue;
          const w = (1 - ad / th) ** 2 * (1 - s.r / maxR);
          samplePal(f.lut, s.hue + s.r * 0.2, f.tmp, 0, w);
          r += f.tmp[0]; g += f.tmp[1]; b += f.tmp[2];
        }
        o[i * 3] = Math.min(1, r); o[i * 3 + 1] = Math.min(1, g); o[i * 3 + 2] = Math.min(1, b);
      }
    },
  },

  sweep: {
    name: 'Sweeping Planes', group: '3D', pal: 'Rainbow',
    params: [{ k: 'axis', label: 'Direction', type: 'select', options: ['tumble', 'x', 'y', 'z', 'viewer'], def: 'tumble' }, R('thickness', 'Thickness', 0.03, 0.5, 0.01, 0.14), CHK('bounce', 'Bounce back', false)],
    render(f, o) {
      const cycle = f.t * 0.35;
      const pass = Math.floor(cycle);
      const ph = cycle - pass;
      const s = f.p.bounce && pass % 2 ? 1 - ph : ph;
      const pos = -1.15 + 2.3 * s;
      let nx = 0; let ny = 0; let nz = 0;
      switch (f.p.axis) {
        case 'x': nx = 1; break;
        case 'y': ny = 1; break;
        case 'z': nz = 1; break;
        case 'viewer': nx = Math.sin(f.V.angle * DEG); nz = Math.cos(f.V.angle * DEG); break;
        default: {
          const r = mulberry32(pass * 977 + 11);
          nx = r() * 2 - 1; ny = r() * 2 - 1; nz = r() * 2 - 1;
        }
      }
      const norm = Math.abs(nx) + Math.abs(ny) + Math.abs(nz) || 1;
      nx /= norm; ny /= norm; nz /= norm;
      const { x, h, z, maxR } = f.G;
      for (let i = 0; i < f.n; i++) {
        const q = (x[i] / maxR) * nx + (h[i] * 2 - 1) * ny + (z[i] / maxR) * nz;
        const d = Math.abs(q - pos);
        const b = d < f.p.thickness ? (1 - d / f.p.thickness) ** 2 : 0;
        samplePal(f.lut, pass * 0.17 + q * 0.1, o, i * 3, b);
      }
    },
  },

  cones: {
    name: 'Rotating Cones', group: '3D', pal: 'Rainbow',
    params: [R('count', 'Cones', 1, 4, 1, 2), R('angle', 'Cone angle', 8, 80, 1, 40), R('tilt', 'Tilt from vertical', 0, 90, 1, 55), CHK('double', 'Double-ended', false)],
    render(f, o) {
      // Worked out in "tree space" (widest radius = 1, height = 2). In metres a real tree is so much
      // taller than it is wide that almost every pixel points straight up or down from the centre, and
      // a tilted cone found almost nothing to light.
      const { x, h, z, maxR } = f.G;
      const edge = Math.cos(f.p.angle * DEG);
      const st = Math.sin(f.p.tilt * DEG);
      const ct = Math.cos(f.p.tilt * DEG);
      const count = Math.round(f.p.count);
      const axes = [];
      for (let j = 0; j < count; j++) {
        const phi = f.t * 0.6 + (TAU * j) / count;
        axes.push([st * Math.sin(phi), ct, st * Math.cos(phi)]);
      }
      for (let i = 0; i < f.n; i++) {
        const vx = x[i] / maxR; const vz = z[i] / maxR;
        const vy = (h[i] - 0.45) * 2;
        const len = Math.hypot(vx, vy, vz) || 1e-6;
        let r = 0; let g = 0; let b = 0;
        for (let j = 0; j < count; j++) {
          let ca = (vx * axes[j][0] + vy * axes[j][1] + vz * axes[j][2]) / len;
          if (f.p.double) ca = Math.abs(ca);
          const w = smoothstep(edge - 0.08, edge + 0.04, ca);
          if (w <= 0) continue;
          samplePal(f.lut, j / count + f.t * 0.02, f.tmp, 0, w);
          r += f.tmp[0]; g += f.tmp[1]; b += f.tmp[2];
        }
        o[i * 3] = Math.min(1, r); o[i * 3 + 1] = Math.min(1, g); o[i * 3 + 2] = Math.min(1, b);
      }
    },
  },

  fireworks: {
    name: 'Fireworks', group: '3D', pal: 'Rainbow',
    params: [R('rate', 'Rockets per second', 0.2, 3, 0.1, 0.8), R('size', 'Burst size', 0.1, 0.6, 0.02, 0.32), R('trail', 'Rocket trail', 0, 1, 0.05, 0.5), CHK('glitter', 'Glitter as bursts fade', true)],
    render(f, o) {
      // Rockets climb the outside of the tree (where the bulbs are) and burst into a shell of colour
      // that grows, sags and fades. Distances are in tree heights, so bursts look round on the tree.
      const st = f.st;
      const G = f.G;
      if (st.G !== G) { st.G = G; st.list = []; st.spawn = 0.7; st.seq = 1; }
      const surf = surfaceRadius(G);
      const hash = hash01;
      const life = 1.8;
      st.spawn += f.dt * f.p.rate;
      while (st.spawn >= 1 && st.list.length < 8) {
        st.spawn -= 1;
        st.list.push({ rocket: true, th: f.rnd() * TAU, y: 0, top: 0.35 + f.rnd() * 0.5, v: 0.75 + f.rnd() * 0.35, hue: f.rnd(), seed: st.seq++ });
      }
      if (st.spawn > 2) st.spawn = 0;
      for (const s of st.list) {
        if (s.rocket) {
          s.y += f.dt * s.v;
          if (s.y >= s.top) { s.rocket = false; s.age = 0; const r = surf(s.top); s.cx = r * Math.sin(s.th); s.cy = s.top; s.cz = r * Math.cos(s.th); }
        } else s.age += f.dt;
      }
      st.list = st.list.filter((s) => s.rocket || s.age < life);
      const { x, h, z } = G;
      const trailLen = 0.04 + 0.26 * f.p.trail;
      for (let i = 0; i < f.n; i++) {
        let r = 0; let g = 0; let b = 0;
        for (const s of st.list) {
          if (s.rocket) {
            const rr = surf(s.y);
            const hd = Math.hypot(x[i] - rr * Math.sin(s.th), h[i] - s.y, z[i] - rr * Math.cos(s.th));
            let w = hd < 0.13 ? 1 - hd / 0.13 : 0; // bulbs are ~9% of the height apart: a smaller head would vanish between them
            const dh = s.y - h[i];
            if (dh > 0 && dh < trailLen) {
              const rp = surf(h[i]);
              const off = Math.hypot(x[i] - rp * Math.sin(s.th), z[i] - rp * Math.cos(s.th));
              if (off < 0.09) w = Math.max(w, 0.45 * (1 - dh / trailLen) * (1 - off / 0.09));
            }
            if (w > 0) { r += w; g += w * 0.75; b += w * 0.4; }
            continue;
          }
          const R0 = f.p.size * (1 - Math.exp(-s.age * 3.5));
          const cy = s.cy - 0.06 * s.age * s.age;
          const d = Math.hypot(x[i] - s.cx, h[i] - cy, z[i] - s.cz);
          const th = 0.08 + R0 * 0.45;
          const ad = Math.abs(d - R0);
          if (ad >= th) continue;
          let w = (1 - ad / th) * (1 - s.age / life) ** 1.2;
          if (f.p.glitter && s.age > 0.35 && hash(i * 7919 + s.seed * 104729 + Math.floor(s.age * 16)) < 0.4) w *= 0.3;
          samplePal(f.lut, s.hue + d * 0.4, f.tmp, 0, w);
          const flash = s.age < 0.15 ? (1 - s.age / 0.15) * w : 0;
          r += f.tmp[0] + flash; g += f.tmp[1] + flash; b += f.tmp[2] + flash;
        }
        o[i * 3] = Math.min(1, r); o[i * 3 + 1] = Math.min(1, g); o[i * 3 + 2] = Math.min(1, b);
      }
    },
  },

  orbits: {
    name: 'Orbiting Comets', group: '3D', pal: 'Rainbow',
    params: [R('count', 'Comets', 1, 8, 1, 4), R('tail', 'Tail length', 0.05, 1, 0.05, 0.5), R('width', 'Width', 0.03, 0.2, 0.01, 0.11), R('tilt', 'Tilt', 0, 0.4, 0.02, 0.18)],
    render(f, o) {
      // Each comet circles the tree on its own tilted ring over the bulbs (the ring's height changes with
      // the angle round the tree); the tail trails behind the head along the ring. Neighbours orbit the
      // opposite way.
      const { ang, h } = f.G;
      const count = Math.round(f.p.count);
      const rings = [];
      for (let j = 0; j < count; j++) {
        const r1 = hash01(j * 7 + 1); const r2 = hash01(j * 7 + 2); const r3 = hash01(j * 7 + 3);
        const dir = j % 2 ? -1 : 1;
        rings.push({ yc: 0.12 + 0.76 * ((j + 0.5) / count), amp: f.p.tilt * (0.4 + 0.6 * r1), ph: r2, head: frac(f.t * (0.18 + 0.14 * r3) * dir + r1), dir, hue: j / count });
      }
      const w = f.p.width;
      const tl = Math.max(0.02, f.p.tail);
      const bg = f.col[1];
      for (let i = 0; i < f.n; i++) {
        let r = bg[0]; let g = bg[1]; let b = bg[2];
        for (const c of rings) {
          const dy = Math.abs(h[i] - (c.yc + c.amp * Math.sin(TAU * (ang[i] - c.ph))));
          if (dy >= w) continue;
          const lag = frac((c.head - ang[i]) * c.dir); // 0 at the head, growing behind it
          const k = Math.min(1, (1 - dy / w) * Math.exp(-lag / tl) * (lag < 0.03 ? 1.6 : 1));
          if (k < 0.01) continue;
          samplePal(f.lut, c.hue + lag * 0.15, f.tmp, 0, k);
          r += f.tmp[0]; g += f.tmp[1]; b += f.tmp[2];
        }
        o[i * 3] = Math.min(1, r); o[i * 3 + 1] = Math.min(1, g); o[i * 3 + 2] = Math.min(1, b);
      }
    },
  },

  helix: {
    name: 'Double Helix', group: '3D', pal: 'Rainbow',
    params: [R('twist', 'Twist (turns, bottom to top)', 0.25, 4, 0.25, 1.5), R('width', 'Strand width', 0.05, 0.45, 0.01, 0.2), R('strands', 'Strands per spiral', 1, 3, 1, 1), CHK('counter', 'Spirals turn opposite ways', true)],
    render(f, o) {
      // Two spirals: one winds and turns one way, the other the opposite way, so they cross.
      const { ang, h } = f.G;
      const n = Math.round(f.p.strands);
      const w = f.p.width;
      const spin = f.t * 0.12;
      for (let i = 0; i < f.n; i++) {
        const y = h[i] * f.p.twist;
        const d1 = turnDist((ang[i] + y - spin) * n, 0);
        const d2 = turnDist(f.p.counter ? (ang[i] - y + spin) * n : (ang[i] + y - spin) * n + 0.5, 0);
        const b1 = d1 < w ? (1 - d1 / w) ** 1.5 : 0;
        const b2 = d2 < w ? (1 - d2 / w) ** 1.5 : 0;
        let r = 0; let g = 0; let b = 0;
        if (b1 > 0) { samplePal(f.lut, f.t * 0.03, f.tmp, 0, b1); r += f.tmp[0]; g += f.tmp[1]; b += f.tmp[2]; }
        if (b2 > 0) { samplePal(f.lut, 0.5 + f.t * 0.03, f.tmp, 0, b2); r += f.tmp[0]; g += f.tmp[1]; b += f.tmp[2]; }
        o[i * 3] = Math.min(1, r); o[i * 3 + 1] = Math.min(1, g); o[i * 3 + 2] = Math.min(1, b);
      }
    },
  },

  tumble: {
    name: 'Rainbow Tumble', group: '3D', pal: 'Rainbow',
    params: [R('density', 'Rainbows across the tree', 0.25, 3, 0.05, 0.7), R('roll', 'Roll speed', 0, 2, 0.05, 1)],
    render(f, o) {
      // A rainbow laid across the tree along a direction that slowly rolls over in 3D.
      const { x, h, z, maxR } = f.G;
      const a = f.t * 0.11 * f.p.roll + 0.6;
      const b = f.t * 0.17 * f.p.roll;
      const nx = Math.sin(a) * Math.cos(b); const ny = Math.cos(a); const nz = Math.sin(a) * Math.sin(b);
      const shift = f.t * 0.05;
      for (let i = 0; i < f.n; i++) {
        const q = (x[i] / maxR) * nx + (h[i] * 2 - 1) * ny + (z[i] / maxR) * nz;
        samplePal(f.lut, q * 0.5 * f.p.density - shift, o, i * 3);
      }
    },
  },

  snow: {
    name: 'Snowfall', group: '3D', pal: '* Color 1',
    colors: [[215, 230, 255], [0, 0, 10], [0, 0, 0]],
    params: [R('rate', 'Flakes per second', 0.5, 12, 0.5, 3), R('fall', 'Fall speed', 0.05, 0.6, 0.01, 0.16), R('trail', 'Trail', 0, 1, 0.05, 0.35), R('drift', 'Swirl', 0, 1, 0.05, 0.3)],
    render(f, o) {
      // Flakes fall over the outside of the tree, each leaving a short fading trail above it.
      const st = f.st; const G = f.G;
      if (st.G !== G) { st.G = G; st.list = []; st.spawn = 0; }
      const surf = surfaceRadius(G);
      st.spawn += f.dt * f.p.rate;
      while (st.spawn >= 1 && st.list.length < 40) { st.spawn -= 1; st.list.push({ th: f.rnd(), y: 1.03, v: f.p.fall * (0.7 + 0.6 * f.rnd()), sw: f.rnd() - 0.5 }); }
      if (st.spawn > 3) st.spawn = 0;
      for (const s of st.list) { s.y -= f.dt * s.v; s.th = frac(s.th + f.dt * s.sw * f.p.drift * 0.2); }
      st.list = st.list.filter((s) => s.y > -0.05);
      for (const s of st.list) { const rr = surf(clamp(s.y)); s.px = rr * Math.sin(TAU * s.th); s.pz = rr * Math.cos(TAU * s.th); }
      const { x, h, z } = G;
      const trail = 0.02 + 0.2 * f.p.trail;
      const bg = f.col[1]; const c = f.col[0];
      for (let i = 0; i < f.n; i++) {
        let w = 0;
        for (const s of st.list) {
          const above = h[i] - s.y; // > 0: the bulb is above the flake, in its trail
          if (above < -0.1 || above > trail + 0.1) continue;
          const off = Math.hypot(x[i] - s.px, z[i] - s.pz);
          if (off > 0.075) continue;
          const head = Math.hypot(off, above);
          let k = head < 0.065 ? 1 - head / 0.065 : 0; // about one bulb: the tree is only ~0.07 tree heights wide
          if (above > 0 && above < trail) k = Math.max(k, 0.45 * (1 - above / trail) * (1 - off / 0.075));
          if (k > w) w = k;
        }
        o[i * 3] = bg[0] + (c[0] - bg[0]) * w; o[i * 3 + 1] = bg[1] + (c[1] - bg[1]) * w; o[i * 3 + 2] = bg[2] + (c[2] - bg[2]) * w;
      }
    },
  },

  starpulse: {
    name: 'Ripples from the Star', group: '3D', pal: 'Rainbow',
    params: [R('rate', 'Ripples per second', 0.2, 2, 0.05, 0.9), R('width', 'Ripple width', 0.03, 0.3, 0.01, 0.11), R('speed', 'Ripple speed', 0.1, 1, 0.02, 0.4), CHK('star', 'Glowing star on top', true)],
    render(f, o) {
      // Rings of colour leave the top of the tree and spread down over it; the star flashes as each one leaves.
      const { x, h, z } = f.G;
      const T = f.t * f.p.rate;
      const k0 = Math.floor(T);
      const w = f.p.width;
      const pulse = Math.exp(-((T - k0) / f.p.rate) * 5);
      for (let i = 0; i < f.n; i++) {
        const d = Math.hypot(x[i], h[i] - 1, z[i]); // distance from the top, in tree heights
        let r = 0; let g = 0; let b = 0;
        for (let k = k0; k > k0 - 10; k--) {
          const R0 = ((T - k) / f.p.rate) * f.p.speed;
          if (R0 > 1.25) break;
          const ad = Math.abs(d - R0);
          if (ad >= w) continue;
          samplePal(f.lut, k * 0.137, f.tmp, 0, (1 - ad / w) * Math.sqrt(1 - R0 / 1.25));
          r += f.tmp[0]; g += f.tmp[1]; b += f.tmp[2];
        }
        if (f.p.star && h[i] > 0.87) {
          const s = smoothstep(0.87, 0.93, h[i]) * (0.55 + 0.45 * pulse);
          r = Math.max(r, s); g = Math.max(g, s * 0.72); b = Math.max(b, s * 0.25);
        }
        o[i * 3] = Math.min(1, r); o[i * 3 + 1] = Math.min(1, g); o[i * 3 + 2] = Math.min(1, b);
      }
    },
  },

  aurora: {
    name: 'Aurora Curtains', group: '3D', pal: 'Xmas Aurora',
    params: [R('folds', 'Curtain folds', 1, 6, 1, 3), R('rays', 'Shimmer', 0, 1, 0.05, 0.5), R('drift', 'Drift', 0, 2, 0.05, 1)],
    render(f, o) {
      // Soft curtains hanging from the top, folding and drifting round the tree, with fine vertical rays.
      const { ang, h } = f.G;
      const t = f.t * f.p.drift;
      for (let i = 0; i < f.n; i++) {
        const a = TAU * ang[i];
        const fold = Math.sin(a * f.p.folds + 1.3 * Math.sin(t * 0.31 + a * 2) + t * 0.4);
        let b = (0.5 + 0.5 * fold) ** 1.4;
        b *= 1 - f.p.rays * 0.6 * (0.5 + 0.5 * Math.sin(a * 23 + t * 2.3 + h[i] * 3));
        b *= smoothstep(0.02, 0.45, h[i]) * (0.55 + 0.45 * h[i]);
        samplePal(f.lut, 0.9 + h[i] * 0.3 + 0.12 * Math.sin(TAU * ang[i] + t * 0.2), o, i * 3, b); // mostly green, purple at the top
      }
    },
  },

  ribbon: {
    name: 'Twisting Ribbon', group: '3D', pal: '* Color 1',
    colors: [[255, 170, 30], [0, 45, 8], [200, 0, 0]],
    params: [R('twist', 'Turns, bottom to top', 0.5, 5, 0.25, 2), R('width', 'Ribbon width', 0.05, 0.4, 0.01, 0.16), R('wave', 'Ripple', 0, 0.2, 0.01, 0.07), CHK('trim', 'Coloured edges (colour 3)', true)],
    render(f, o) {
      // One wide ribbon wrapping the tree and rippling, over a dim background (colour 2).
      const { ang, h } = f.G;
      const w = f.p.width;
      const [A, B, C] = f.col;
      for (let i = 0; i < f.n; i++) {
        const v = ang[i] + h[i] * f.p.twist - f.t * 0.1 + f.p.wave * Math.sin(TAU * (h[i] * 2 - f.t * 0.3));
        const d = turnDist(v, 0);
        let c = B; let k = 1;
        if (d < w) {
          const core = f.p.trim ? w * 0.62 : w;
          if (d < core) { c = A; k = 0.75 + 0.25 * Math.cos((d / core) * Math.PI * 0.5) + 0.25 * Math.max(0, Math.sin(TAU * (v * 3 - f.t * 0.5))) ** 8; } else c = C;
        }
        setRgb(o, i * 3, c, Math.min(1, k));
      }
    },
  },

  lava: {
    name: 'Lava Lamp', group: '3D', pal: 'Xmas Classic',
    params: [R('blobs', 'Blobs', 2, 10, 1, 6), R('size', 'Blob size', 0.1, 0.6, 0.02, 0.28), R('rise', 'Rise speed', 0, 1, 0.02, 0.25), R('glow', 'Background glow', 0, 0.4, 0.01, 0.08)],
    render(f, o) {
      // Soft blobs floating up through the tree (and round it), merging where they meet.
      const { x, h, z, maxR } = f.G;
      const n = Math.round(f.p.blobs);
      const B = [];
      for (let j = 0; j < n; j++) {
        const r1 = hash01(j * 11 + 1); const r2 = hash01(j * 11 + 2); const r3 = hash01(j * 11 + 3);
        const y = frac(r1 + f.t * f.p.rise * (0.04 + 0.05 * r2));
        const th = TAU * (r3 + f.t * 0.03 * (r2 - 0.5) + 0.15 * Math.sin(f.t * 0.2 + j));
        const rr = 0.25 + 0.55 * r2 * (1 - y * 0.6);
        B.push({ x: rr * Math.sin(th), y: y * 2 - 1, z: rr * Math.cos(th), hue: j / n, edge: Math.min(y, 1 - y) });
      }
      const s2 = f.p.size * f.p.size;
      for (let i = 0; i < f.n; i++) {
        const px = x[i] / maxR; const py = h[i] * 2 - 1; const pz = z[i] / maxR;
        let field = 0; let best = 0; let bestHue = 0;
        for (const b of B) {
          const fade = smoothstep(0, 0.12, b.edge);
          const v = (s2 / ((px - b.x) ** 2 + (py - b.y) ** 2 + (pz - b.z) ** 2 + 1e-4)) * fade;
          field += v;
          if (v > best) { best = v; bestHue = b.hue; }
        }
        const k = smoothstep(0.6, 1.3, field);
        samplePal(f.lut, bestHue, o, i * 3, Math.max(f.p.glow, k));
      }
    },
  },

  vortex: {
    name: 'Vortex', group: '3D', pal: 'Xmas Red & Green',
    params: [R('arms', 'Arms', 1, 6, 1, 3), R('twist', 'Twist at the top', 0, 8, 0.25, 4), R('spin', 'Spin', -2, 2, 0.05, 1), R('sharp', 'Contrast', 0, 6, 0.5, 2)],
    render(f, o) {
      // Spiral arms spinning round the tree, winding tighter towards the top, brighter as they rise.
      const { ang, h } = f.G;
      const arms = Math.round(f.p.arms);
      for (let i = 0; i < f.n; i++) {
        const v = ang[i] * arms + h[i] * h[i] * f.p.twist - f.t * 0.35 * f.p.spin;
        const b = (0.5 + 0.5 * Math.cos(TAU * v)) ** f.p.sharp * (0.35 + 0.65 * h[i]);
        samplePal(f.lut, Math.floor(frac(v / arms) * arms) / arms + h[i] * 0.2, o, i * 3, b);
      }
    },
  },

  heartbeat: {
    name: 'Heartbeat', group: '3D', pal: '* Color 1',
    colors: [[255, 0, 20], [10, 0, 1], [0, 0, 0]],
    params: [R('bpm', 'Beats per minute', 30, 140, 1, 60), R('width', 'Pulse width', 0.03, 0.4, 0.01, 0.14), R('reach', 'Reach', 0.3, 1.5, 0.05, 1)],
    render(f, o) {
      // A double beat ("lub-dub") from the middle of the tree; each beat sends a ring outwards and the
      // whole tree glows a little with it.
      const { x, h, z, maxR } = f.G;
      const period = 60 / f.p.bpm;
      const beats = [0, 0.28];
      const w = f.p.width;
      const t0 = f.t - Math.floor(f.t / period) * period;
      let glow = 0;
      for (const b of beats) { const a = t0 - b; if (a >= 0) glow = Math.max(glow, Math.exp(-a * 7)); }
      const [A, B] = f.col;
      for (let i = 0; i < f.n; i++) {
        const d = Math.hypot(x[i] / maxR, (h[i] - 0.45) * 2, z[i] / maxR);
        let k = 0;
        for (let back = 0; back < 3; back++) {
          for (const b of beats) {
            const age = t0 - b + back * period;
            if (age < 0) continue;
            const R0 = age * 1.4 * f.p.reach;
            const ad = Math.abs(d - R0);
            if (ad < w) k = Math.max(k, (1 - ad / w) * Math.exp(-age * 1.6) * (b ? 0.7 : 1));
          }
        }
        const v = Math.max(k, 0.06 + 0.22 * glow * Math.max(0, 1 - d / 1.6));
        o[i * 3] = Math.min(1, B[0] + A[0] * v);
        o[i * 3 + 1] = Math.min(1, B[1] + A[1] * v);
        o[i * 3 + 2] = Math.min(1, B[2] + A[2] * v);
      }
    },
  },

  pictures: {
    name: 'Christmas Pictures', group: 'Viewer-facing',
    params: [R('hold', 'Seconds per picture', 2, 20, 1, 6), R('size', 'Size', 0.3, 1, 0.02, 0.8), R('y', 'Position (height)', 0.2, 0.8, 0.02, 0.5), CHK('twinkle', 'Twinkles behind', true)],
    render(f, o) {
      // Christmas pictures on the side facing the viewer, one after another with a crossfade.
      const names = ['tree', 'star', 'snowman', 'present', 'candy', 'bell', 'stocking', 'flake'];
      const st = f.st;
      if (!st.imgs) { st.imgs = names.map((nm) => decodeImage(nm)); st.tw = new Float32Array(f.n); }
      const hold = f.p.hold;
      const k = Math.floor(f.t / hold);
      const into = f.t - k * hold;
      const mix = smoothstep(hold - 0.6, hold, into);
      const { h, maxR } = f.G;
      const draw = (img, i) => {
        const cell = f.p.size / img.h;
        const top = f.p.y + f.p.size / 2;
        const row = Math.floor((top - h[i]) / cell);
        const col = Math.floor((f.V.vx[i] * maxR) / cell + img.w / 2);
        if (row < 0 || row >= img.h || col < 0 || col >= img.w || f.V.vz[i] < -0.15) return null;
        const q = row * img.w + col;
        return img.alpha[q] ? [img.rgb[q * 3] / 255, img.rgb[q * 3 + 1] / 255, img.rgb[q * 3 + 2] / 255] : null;
      };
      const A = st.imgs[k % names.length]; const Bimg = st.imgs[(k + 1) % names.length];
      for (let i = 0; i < f.n; i++) {
        if (f.p.twinkle) { st.tw[i] *= Math.exp(-f.dt * 2); if (f.rnd() < f.dt * 0.15) st.tw[i] = 1; }
        const tw = f.p.twinkle ? 0.25 * st.tw[i] * st.tw[i] : 0;
        const a = draw(A, i); const b = draw(Bimg, i);
        for (let c = 0; c < 3; c++) {
          const va = a ? a[c] : tw * [1, 0.85, 0.6][c];
          const vb = b ? b[c] : tw * [1, 0.85, 0.6][c];
          o[i * 3 + c] = va + (vb - va) * mix;
        }
      }
    },
  },

  countdown: {
    name: 'Christmas Countdown', group: 'Viewer-facing', pal: 'Xmas Red & Green',
    params: [R('size', 'Letter height', 0.15, 0.8, 0.02, 0.36), R('y', 'Position (height)', 0, 1, 0.02, 0.5), CHK('usePal', 'Colour from palette', true)],
    render(f, o) {
      // "12 DAYS TO CHRISTMAS" scrolling across the front; on the day itself "MERRY CHRISTMAS".
      const st = f.st;
      const now = new Date();
      const xmas = new Date(now.getFullYear(), 11, 25);
      const days = Math.ceil((xmas - new Date(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
      const text = days === 0 ? 'MERRY CHRISTMAS!   ' : days < 0 ? 'HAPPY HOLIDAYS   ' : `${days} ${days === 1 ? 'SLEEP' : 'DAYS'} TO CHRISTMAS   `;
      if (st.text !== text) { st.text = text; st.cols = textColumns(text); }
      const cols = st.cols; const total = cols.length;
      const cell = f.p.size / 7;
      const top = f.p.y + f.p.size / 2;
      const { h, maxR } = f.G;
      for (let i = 0; i < f.n; i++) {
        const p = i * 3;
        o[p] = 0; o[p + 1] = 0; o[p + 2] = 0;
        const row = Math.floor((top - h[i]) / cell);
        if (row < 0 || row > 6 || f.V.vz[i] < -0.2) continue;
        const cc = mod(Math.floor((f.V.vx[i] * maxR) / cell + f.t * 6), total);
        if ((cols[cc] >> row) & 1) { if (f.p.usePal) samplePal(f.lut, Math.floor(cc / 6) * 0.5, o, p); else setRgb(o, p, f.col[0]); }
      }
    },
  },

  snowdrift: {
    name: 'Snow Drift', group: '3D', pal: '* Color 1',
    colors: [[215, 230, 255], [0, 0, 10], [0, 0, 0]],
    params: [R('rate', 'Flakes per second', 0.5, 12, 0.5, 4), R('fall', 'Fall speed', 0.05, 0.6, 0.01, 0.18), R('trail', 'Trail', 0, 1, 0.05, 0.3), R('drift', 'Swirl', 0, 1, 0.05, 0.3), R('depth', 'Deepest drift', 0.05, 0.5, 0.01, 0.25), R('cycle', 'Seconds to pile up and melt', 20, 300, 5, 90)],
    render(f, o) {
      // Snowfall that piles up at the bottom of the tree, then slowly melts away and starts again.
      EFFECTS.snow.render(f, o);
      const { h } = f.G;
      const level = f.p.depth * (0.5 - 0.5 * Math.cos((TAU * f.t) / f.p.cycle));
      const c = f.col[0];
      for (let i = 0; i < f.n; i++) {
        if (h[i] > level + 0.03) continue;
        const k = (1 - smoothstep(level - 0.03, level + 0.03, h[i])) * (0.55 + 0.25 * Math.sin(f.t * 1.3 + i * 2.1));
        o[i * 3] = Math.max(o[i * 3], c[0] * k); o[i * 3 + 1] = Math.max(o[i * 3 + 1], c[1] * k); o[i * 3 + 2] = Math.max(o[i * 3 + 2], c[2] * k);
      }
    },
  },

  // ---------- Christmas set 2 (ideas from a list of effect names; our own implementations) ----------

  icicles: {
    name: 'Icicles', group: '3D', pal: '* Color 1',
    colors: [[120, 190, 255], [255, 255, 255], [0, 2, 10]],
    params: [R('count', 'Icicles', 4, 30, 1, 10), R('length', 'Length', 0.1, 0.6, 0.02, 0.36), R('drip', 'Drips per second', 0.1, 4, 0.05, 1.2), R('width', 'Width', 0.01, 0.08, 0.005, 0.035)],
    render(f, o) {
      // Icicles hang from three tiers of branches and glow icy blue (colour 1); drops of light (colour 2)
      // run down them and fall off the tip. Colour 3 is the background. Each icicle is a vertical line
      // just inside the tree's surface; bulbs within `width` (tree heights) of it belong to it.
      const { x, z, h } = f.G;
      const surf = surfaceRadius(f.G);
      const st = f.st;
      const N = Math.round(f.p.count);
      if (st.N !== N || st.len !== f.p.length) {
        st.N = N; st.len = f.p.length; st.drops = []; st.spawn = 0;
        st.ice = Array.from({ length: N }, (_, j) => {
          const top = [0.97, 0.7, 0.43][j % 3] - hash01(j * 7 + 2) * 0.05;
          return { th: frac(j * 0.618 + hash01(j * 7 + 1) * 0.08), top, bot: top - f.p.length * (0.55 + 0.45 * hash01(j * 7 + 3)) * (j % 3 === 0 ? 0.8 : 1) };
        });
      }
      st.spawn += f.dt * f.p.drip;
      while (st.spawn >= 1) { st.spawn -= 1; const j = Math.floor(f.rnd() * N); st.drops.push({ j, y: st.ice[j].top, v: 0.05 }); }
      for (const d of st.drops) { d.v += f.dt * 0.6; d.y -= f.dt * d.v; }
      st.drops = st.drops.filter((d) => d.y > st.ice[d.j].bot - 0.12);
      const w = f.p.width; const [A, B, C] = f.col;
      for (let i = 0; i < f.n; i++) {
        let ice = 0; let drop = 0;
        const rr = surf(h[i]) * 0.85;
        for (let j = 0; j < N; j++) {
          const I = st.ice[j];
          if (h[i] > I.top + 0.02 || h[i] < I.bot - 0.14) continue;
          const da = Math.hypot(x[i] - rr * Math.sin(TAU * I.th), z[i] - rr * Math.cos(TAU * I.th));
          if (da >= w * 1.6) continue;
          const across = Math.max(0, 1 - da / (w * 1.6));
          if (h[i] >= I.bot) {
            const along = (I.top - h[i]) / Math.max(0.01, I.top - I.bot); // 0 at the branch, 1 at the tip
            const taper = 1 - along * 0.6; // thinner towards the tip
            if (da < w * taper) ice = Math.max(ice, (0.3 + 0.45 * (1 - along)) * (0.85 + 0.15 * Math.sin(f.t * 1.7 + j * 2.3 + h[i] * 20)));
          }
          for (const d of st.drops) {
            if (d.j !== j) continue;
            const dy = h[i] - d.y;
            if (dy > -0.04 && dy < 0.07) drop = Math.max(drop, across * Math.exp(-((dy > 0 ? dy * 0.6 : dy) ** 2) / 0.0006) * (d.y < I.bot ? Math.max(0, 1 - (I.bot - d.y) / 0.12) : 1));
          }
        }
        for (let q = 0; q < 3; q++) o[i * 3 + q] = Math.min(1, C[q] + A[q] * ice + B[q] * drop);
      }
    },
  },

  frost: {
    name: 'Frost Creep', group: '3D', pal: '* Color 1',
    colors: [[110, 180, 255], [255, 255, 255], [8, 0, 26]],
    params: [R('cycle', 'Seconds to freeze and thaw', 10, 120, 1, 30), R('ragged', 'Ragged edge', 0, 0.3, 0.01, 0.12), R('glint', 'Glints', 0, 1, 0.05, 0.5)],
    render(f, o) {
      // Frost (colour 1) creeps up from the bottom with a ragged crystal edge that flashes white (colour 2),
      // glints once frozen, holds at the top, then thaws away and starts again. Colour 3 = not frozen yet.
      const { ang, h } = f.G;
      const st = f.st;
      if (!st.g || st.g.length !== f.n) st.g = new Float32Array(f.n);
      const k = Math.floor(f.t / f.p.cycle);
      const ph = f.t / f.p.cycle - k;
      const level = ph < 0.6 ? -0.12 + 1.35 * (ph / 0.6) : 1.25;
      const thaw = 1 - smoothstep(0.78, 0.98, ph);
      const r = f.p.ragged;
      const gk = Math.exp(-f.dt * 3);
      const [A, B, C] = f.col;
      for (let i = 0; i < f.n; i++) {
        const a = TAU * ang[i];
        const edge = level + r * (0.5 * Math.sin(a * 3 + k * 1.7) + 0.3 * Math.sin(a * 7 + 0.4 + k) + 0.2 * Math.sin(a * 13 + 2.9)) + r * 0.6 * (hash01(i * 13 + k) - 0.5);
        const d = edge - h[i];
        const frozen = smoothstep(-0.01, 0.03, d) * thaw;
        const fresh = d > 0 ? Math.exp(-d * 22) : 0;
        st.g[i] *= gk;
        if (frozen > 0.5 && f.rnd() < f.dt * 0.35 * f.p.glint) st.g[i] = 1;
        const white = Math.min(1, fresh * 0.9 + st.g[i] * st.g[i] * 0.7) * frozen;
        const ice = frozen * (0.5 + 0.15 * Math.sin(f.t * 0.9 + i * 1.3));
        for (let q = 0; q < 3; q++) o[i * 3 + q] = Math.min(1, C[q] * (1 - frozen) + A[q] * ice + B[q] * white);
      }
    },
  },

  snowglobe: {
    name: 'Snow Globe', group: '3D', pal: '* Color 1',
    colors: [[230, 240, 255], [0, 5, 22], [0, 0, 0]],
    params: [R('flakes', 'Flakes', 10, 70, 1, 45), R('every', 'Shake every (seconds)', 8, 120, 1, 25), R('fall', 'Settling speed', 0.03, 0.3, 0.01, 0.08), R('depth', 'Snow on the ground', 0, 0.3, 0.01, 0.14)],
    render(f, o) {
      // A shaken snow globe: snow is thrown up and swirls round the tree, then drifts down and settles in
      // a pile at the bottom until the next shake (on a timer, or a shake/Burst in the Magic wand).
      const st = f.st; const G = f.G; const dt = f.dt;
      const N = Math.round(f.p.flakes);
      const wb = f.input?.wand?.burst || 0;
      if (st.G !== G || st.N !== N) { st.G = G; st.N = N; st.fl = Array.from({ length: N }, () => ({ y: 0, th: f.rnd(), vy: 0, w: 0, down: true, k: 0.7 + 0.6 * f.rnd() })); st.next = 1; st.burst = wb; }
      let settled = 0; for (const s of st.fl) if (s.down) settled++;
      const pile = f.p.depth * (settled / N);
      st.next -= dt;
      if (st.next <= 0 || (wb && wb !== st.burst)) {
        st.burst = wb; st.next = f.p.every;
        for (const s of st.fl) { s.down = false; s.y = Math.max(0, pile * f.rnd()); s.vy = 0.45 + 0.9 * f.rnd(); s.w = (f.rnd() - 0.5) * 2.6; }
      }
      const drag = 1 - Math.exp(-dt * 1.4);
      for (const s of st.fl) {
        if (s.down) continue;
        s.vy += (-f.p.fall * s.k - s.vy) * drag;
        s.w *= Math.exp(-dt * 0.45);
        s.th = frac(s.th + s.w * dt + 0.01 * dt);
        s.y += s.vy * dt;
        if (s.y > 1.02) { s.y = 1.02; s.vy = -Math.abs(s.vy) * 0.3; }
        if (s.y <= pile && s.vy < 0) s.down = true;
      }
      const surf = surfaceRadius(G);
      const live = st.fl.filter((s) => !s.down);
      for (const s of live) { const rr = surf(clamp(s.y)); s.px = rr * Math.sin(TAU * s.th); s.pz = rr * Math.cos(TAU * s.th); }
      const { x, h, z } = G;
      const [A, B] = f.col;
      for (let i = 0; i < f.n; i++) {
        let w = 0;
        for (const s of live) {
          if (Math.abs(h[i] - s.y) > 0.07) continue;
          const d = Math.hypot(x[i] - s.px, h[i] - s.y, z[i] - s.pz);
          if (d < 0.07) w = Math.max(w, 1 - d / 0.07);
        }
        if (h[i] < pile + 0.03) w = Math.max(w, (1 - smoothstep(pile - 0.03, pile + 0.03, h[i])) * (0.5 + 0.2 * Math.sin(f.t * 1.1 + i * 2.1)));
        for (let q = 0; q < 3; q++) o[i * 3 + q] = B[q] + (A[q] - B[q]) * w;
      }
    },
  },

  baubles: {
    name: 'Baubles', group: '3D', pal: 'Xmas Classic',
    colors: [[0, 50, 8], [0, 0, 0], [0, 0, 0]],
    params: [R('count', 'Baubles', 3, 24, 1, 9), R('size', 'Bauble size', 0.03, 0.2, 0.005, 0.065), R('glint', 'Glints', 0, 1, 0.05, 0.6), R('needles', 'Branches (colour 1)', 0, 1, 0.05, 0.45)],
    render(f, o) {
      // Big shiny balls hanging in the tree, in the palette's colours, swaying a little; now and then a
      // white glint runs across one. The branches between them glow dimly in colour 1.
      const G = f.G; const { x, h, z } = G;
      const N = Math.round(f.p.count);
      const surf = surfaceRadius(G);
      const B = [];
      for (let j = 0; j < N; j++) {
        const y = 0.08 + 0.78 * ((j + 0.2 + 0.6 * hash01(j * 5 + 1)) / N);
        const th = TAU * (frac(j * 0.382 + hash01(j * 5 + 2) * 0.1) + 0.012 * Math.sin(f.t * 0.8 + j));
        const rr = surf(y) * 0.85;
        const g = frac(f.t * 0.11 + hash01(j * 5 + 3));
        B.push({ x: rr * Math.sin(th), y: y - 0.01 * Math.cos(f.t * 0.8 + j), z: rr * Math.cos(th), hue: ((j * 3) % 4) / 4 + 0.02, glint: g < 0.12 ? Math.sin((g / 0.12) * Math.PI) * f.p.glint : 0 });
      }
      const s = f.p.size; const bg = f.col[0];
      for (let i = 0; i < f.n; i++) {
        const p = i * 3;
        setRgb(o, p, bg, f.p.needles);
        for (const b of B) {
          if (Math.abs(h[i] - b.y) > s) continue;
          const d = Math.hypot(x[i] - b.x, h[i] - b.y, z[i] - b.z);
          if (d >= s) continue;
          const k = (1 - (d / s) ** 2) ** 0.6;
          samplePal(f.lut, b.hue, o, p, 0.25 + 0.75 * k);
          const gl = b.glint * k;
          if (gl > 0) { o[p] = Math.min(1, o[p] + gl); o[p + 1] = Math.min(1, o[p + 1] + gl); o[p + 2] = Math.min(1, o[p + 2] + gl * 0.9); }
          break;
        }
      }
    },
  },

  candles: {
    name: 'Advent Candles', group: 'Viewer-facing', pal: '* Color 1',
    colors: [[190, 0, 25], [255, 150, 40], [0, 22, 4]],
    params: [{ k: 'lit', label: 'Candles lit', type: 'select', options: ['Advent (by date)', '1', '2', '3', '4'], def: 'Advent (by date)' }, R('height', 'Candle height', 0.15, 0.6, 0.02, 0.36), R('flicker', 'Flicker', 0, 1, 0.05, 0.6)],
    render(f, o) {
      // Four candles (colour 1) on the side facing you; the Advent ones light by date (one more each Sunday
      // of Advent). Flames are colour 2 and flicker; the rest of the tree glows dimly in colour 3.
      const lit = f.p.lit === 'Advent (by date)' ? adventLit(f.now ? new Date(f.now) : new Date()) : Number(f.p.lit) || 4;
      const { h } = f.G; const V = f.V;
      const surf = surfaceRadius(f.G);
      const base = 0.05; const top = base + f.p.height;
      const half = surf((base + top) / 2) * 1.1; // about half the tree's width where the candles stand
      const sp = half / 2; // four candles across it
      const bw = sp * 0.42;
      const [A, Fl, Bg] = f.col;
      let warm = 0;
      const flame = [];
      for (let c = 0; c < 4; c++) {
        const on = c < lit;
        const fl = on ? 1 - f.p.flicker * 0.35 * (0.5 + 0.5 * Math.sin(f.t * 9.1 + c * 2) * Math.sin(f.t * 5.3 + c * 3.7)) : 0;
        flame.push(fl); warm += fl;
      }
      for (let i = 0; i < f.n; i++) {
        const p = i * 3;
        const front = smoothstep(-0.25, 0.05, V.vz[i]);
        const X = V.vx[i] * f.G.maxR;
        let r = Bg[0]; let g = Bg[1]; let b = Bg[2];
        const glow = 0.05 * warm * front * Math.max(0, 1 - Math.abs(h[i] - top) / 0.5);
        r += Fl[0] * glow; g += Fl[1] * glow; b += Fl[2] * glow;
        if (front > 0) {
          const c = Math.round(X / sp + 1.5);
          if (c >= 0 && c < 4) {
            const dx = Math.abs(X - (c - 1.5) * sp);
            if (h[i] >= base && h[i] <= top && dx < bw) {
              const k = (flame[c] ? 0.9 : 0.45) * front;
              r = A[0] * k; g = A[1] * k; b = A[2] * k;
            } else if (flame[c] && h[i] > top && h[i] < top + 0.13) {
              const u = (h[i] - top) / 0.13; // 0 at the wick, 1 at the tip
              const wdt = bw * 1.3 * Math.sin(Math.PI * Math.min(1, u * 1.4 + 0.15)) * (1 - u * 0.5);
              if (dx < wdt) {
                const k = flame[c] * front * (1 - u * 0.5);
                const hot = 1 - u; // white-hot near the wick
                r = Math.min(1, Fl[0] * k + hot * 0.35 * k); g = Math.min(1, Fl[1] * k + hot * 0.3 * k); b = Math.min(1, Fl[2] * k + hot * 0.15 * k);
              }
            }
          }
        }
        o[p] = Math.min(1, r); o[p + 1] = Math.min(1, g); o[p + 2] = Math.min(1, b);
      }
    },
  },

  tinsel: {
    name: 'Tinsel Garlands', group: '3D', pal: 'Xmas Gold',
    colors: [[0, 30, 5], [0, 0, 0], [0, 0, 0]],
    params: [R('tiers', 'Garlands', 1, 6, 1, 3), R('swags', 'Swags round the tree', 2, 8, 1, 4), R('sag', 'Droop', 0, 0.15, 0.005, 0.06), R('width', 'Thickness', 0.02, 0.12, 0.005, 0.05), R('glitter', 'Glitter', 0, 1, 0.05, 0.7), R('spin', 'Turn', -1, 1, 0.05, 0.15)],
    render(f, o) {
      // Glittering garlands draped round the tree in swags, slowly turning, over dim branches (colour 1).
      const { ang, h } = f.G;
      const st = f.st;
      if (!st.g || st.g.length !== f.n) st.g = new Float32Array(f.n);
      const T = Math.round(f.p.tiers); const sw = Math.round(f.p.swags); const w = f.p.width;
      const gk = Math.exp(-f.dt * 9);
      const bg = f.col[0];
      for (let i = 0; i < f.n; i++) {
        const a = frac(ang[i] - f.t * 0.03 * f.p.spin);
        let k = 0;
        for (let t = 0; t < T; t++) {
          const tier = 0.1 + 0.8 * ((t + 1) / (T + 1)) + 0.05;
          const c = tier - f.p.sag * (1 - t * 0.15) * Math.sin(Math.PI * frac(a * sw + t * 0.5));
          const d = Math.abs(h[i] - c);
          if (d < w) k = Math.max(k, 1 - d / w);
        }
        st.g[i] *= gk;
        if (k > 0 && f.rnd() < f.dt * 6 * f.p.glitter) st.g[i] = 1;
        const p = i * 3;
        if (k <= 0) { setRgb(o, p, bg); continue; }
        samplePal(f.lut, hash01(i * 3 + 1) * 0.35 + f.t * 0.01, f.tmp, 0, 0.35 + 0.65 * Math.max(st.g[i], 1 - f.p.glitter));
        const kk = Math.min(1, k * 1.6);
        for (let q = 0; q < 3; q++) o[p + q] = bg[q] * (1 - kk) + Math.min(1, f.tmp[q] + st.g[i] * 0.35) * kk;
      }
    },
  },

  yulelog: {
    name: 'Yule Log', group: '3D', pal: 'Fire',
    params: [R('height', 'Flame height', 0.1, 0.6, 0.01, 0.32), R('sparks', 'Sparks per second', 0, 15, 0.5, 5), R('glow', 'Warm glow above', 0, 0.5, 0.01, 0.12)],
    render(f, o) {
      // A log fire burning all round the bottom of the tree, flames licking upward, sparks spiralling up
      // through the branches and cooling from yellow to red as they rise.
      const st = f.st; const G = f.G; const { x, h, z, ang } = G;
      if (st.G !== G) { st.G = G; st.sp = []; st.spawn = 0; }
      st.spawn += f.dt * f.p.sparks;
      while (st.spawn >= 1 && st.sp.length < 30) { st.spawn -= 1; st.sp.push({ th: f.rnd(), y: f.p.height * 0.5, v: 0.12 + 0.15 * f.rnd(), w: (f.rnd() - 0.5) * 0.4, age: 0, life: 1.8 + 2.2 * f.rnd() }); }
      if (st.spawn > 3) st.spawn = 0;
      for (const s of st.sp) { s.age += f.dt; s.y += s.v * f.dt; s.th = frac(s.th + s.w * f.dt); }
      st.sp = st.sp.filter((s) => s.age < s.life && s.y < 1.05);
      const surf = surfaceRadius(G);
      for (const s of st.sp) { const rr = surf(clamp(s.y)); s.px = rr * Math.sin(TAU * s.th); s.pz = rr * Math.cos(TAU * s.th); }
      const H = f.p.height; const t = f.t;
      const flick = 0.85 + 0.15 * Math.sin(t * 7.3) * Math.sin(t * 3.1);
      for (let i = 0; i < f.n; i++) {
        const a = TAU * ang[i];
        const tongue = 0.5 + 0.5 * Math.sin(a * 5 + t * 2.1 + 1.3 * Math.sin(a * 2 - t * 1.3));
        const reach = H * (0.6 + 0.6 * tongue);
        let heat = h[i] < reach ? (1 - h[i] / reach) ** 0.9 * (0.75 + 0.25 * Math.sin(t * 6 + i * 1.7) * Math.sin(t * 2.3 + i)) : 0;
        if (h[i] < H * 0.25) heat = Math.max(heat, 0.55 + 0.15 * Math.sin(t * 1.3 + i * 2.7)); // the glowing log
        for (const s of st.sp) {
          if (Math.abs(h[i] - s.y) > 0.07) continue;
          const d = Math.hypot(x[i] - s.px, h[i] - s.y, z[i] - s.pz);
          if (d < 0.07) heat = Math.max(heat, (1 - d / 0.07) * (1 - s.age / s.life) * 0.95);
        }
        const p = i * 3;
        if (heat > 0.02) samplePalClamped(f.lut, heat * 0.9, o, p, Math.min(1, heat * 1.4) * flick);
        else { o[p] = 0; o[p + 1] = 0; o[p + 2] = 0; }
        const gl = f.p.glow * flick * Math.max(0, 1 - h[i]) ** 2;
        o[p] = Math.min(1, o[p] + gl); o[p + 1] = Math.min(1, o[p + 1] + gl * 0.3); o[p + 2] = Math.min(1, o[p + 2] + gl * 0.04);
      }
    },
  },

  stainedglass: {
    name: 'Stained Glass', group: '3D', pal: 'Rainbow',
    params: [R('panes', 'Panes', 4, 30, 1, 14), R('lead', 'Dark lead lines', 0, 1, 0.05, 0.4), R('sun', 'Sunlight sweep', 0, 1, 0.05, 0.6), R('shift', 'Colour change', 0, 1, 0.05, 0.2)],
    render(f, o) {
      // The tree as a stained-glass window: panes of jewel colours separated by dark lead lines, with a
      // band of sunlight sweeping across the side facing you and panes slowly changing colour.
      const G = f.G; const { ang, h } = G;
      const N = Math.round(f.p.panes);
      const surf = surfaceRadius(G);
      const seeds = [];
      for (let j = 0; j < N; j++) seeds.push({ th: frac(j * 0.618 + 0.3 * hash01(j * 3 + 1)), y: (j + 0.2 + 0.6 * hash01(j * 3 + 2)) / N });
      const sunX = (frac(f.t * 0.04) * 2 - 0.5) * 2.4; // sweeps from left to right across the front
      const lw = 0.03 * f.p.lead;
      for (let i = 0; i < f.n; i++) {
        const C = TAU * surf(h[i]);
        let d1 = 9; let d2 = 9; let best = 0;
        for (let j = 0; j < N; j++) {
          const d = Math.hypot(turnDist(ang[i], seeds[j].th) * C, h[i] - seeds[j].y);
          if (d < d1) { d2 = d1; d1 = d; best = j; } else if (d < d2) d2 = d;
        }
        const lead = lw > 0 ? smoothstep(lw * 0.5, lw * 1.5, d2 - d1) : 1;
        const hue = hash01(best * 17 + 5) + Math.floor(f.t * 0.05 * f.p.shift + hash01(best * 17 + 6)) * 0.37;
        const sun = f.p.sun * Math.exp(-(((f.V.vx[i] - sunX) / 0.45) ** 2)) * smoothstep(-0.3, 0.2, f.V.vz[i]);
        const k = (0.45 + 0.08 * Math.sin(f.t * 0.7 + best) + 0.55 * sun) * (0.06 + 0.94 * lead);
        samplePal(f.lut, hue, o, i * 3, Math.min(1, k));
      }
    },
  },

  mirrorball: {
    name: 'Mirror Ball', group: '3D', pal: 'Rainbow',
    colors: [[255, 250, 235], [0, 0, 8], [0, 0, 0]],
    params: [R('spots', 'Light spots', 5, 60, 1, 30), R('spin', 'Spin', -1, 1, 0.05, 0.35), R('size', 'Spot size', 0.02, 0.15, 0.005, 0.05), CHK('colour', 'Coloured spots (palette)', false)],
    render(f, o) {
      // Spots of light from a turning mirror ball sweeping round the tree together, each flaring as it
      // catches the light. Colour 1 = the spots, colour 2 = background.
      const G = f.G; const { x, h, z } = G;
      const N = Math.round(f.p.spots);
      const surf = surfaceRadius(G);
      const turn = f.t * 0.12 * f.p.spin;
      const S = [];
      for (let j = 0; j < N; j++) {
        const th = frac(hash01(j * 9 + 1) + turn);
        const y = 0.04 + 0.92 * hash01(j * 9 + 2) + 0.04 * Math.sin(TAU * th); // a slightly tilted ball
        const rr = surf(clamp(y));
        S.push({ x: rr * Math.sin(TAU * th), y, z: rr * Math.cos(TAU * th), k: 0.7 + 0.3 * Math.max(0, Math.sin(f.t * 2.3 + j * 1.9)) ** 3, hue: j / N });
      }
      const s = f.p.size; const [A, Bg] = f.col;
      for (let i = 0; i < f.n; i++) {
        const p = i * 3;
        let best = 0; let bj = -1;
        for (let j = 0; j < N; j++) {
          const q = S[j];
          if (Math.abs(h[i] - q.y) > s) continue;
          const d = Math.hypot(x[i] - q.x, h[i] - q.y, z[i] - q.z);
          if (d < s) { const k = Math.min(1, 1.4 * (1 - d / s)) * q.k; if (k > best) { best = k; bj = j; } }
        }
        if (bj < 0) { setRgb(o, p, Bg); continue; }
        if (f.p.colour) samplePal(f.lut, S[bj].hue, f.tmp, 0); else { f.tmp[0] = A[0]; f.tmp[1] = A[1]; f.tmp[2] = A[2]; }
        for (let q = 0; q < 3; q++) o[p + q] = Bg[q] + (f.tmp[q] - Bg[q]) * best;
      }
    },
  },

  wand: {
    name: 'Magic Wand', group: 'Interactive', pal: 'Rainbow',
    params: [R('size', 'Spot size', 0.04, 0.3, 0.01, 0.11), R('trail', 'Trail', 0, 1, 0.05, 0.6), CHK('rainbow', 'Rainbow trail', true)],
    render(f, o) {
      // A glowing spot where the phone (or a finger on the pad) points, leaving a fading trail;
      // a "burst" (shake or button) throws sparks around the spot.
      const st = f.st; const n = f.n;
      if (!st.glow || st.glow.length !== n * 3) { st.glow = new Float32Array(n * 3); st.spark = new Float32Array(n); st.sparkHue = new Float32Array(n); st.lastBurst = 0; st.hue = 0; }
      const dt = f.realDt ?? f.dt;
      const decay = Math.exp(-dt * (1 + (1 - f.p.trail) * 9));
      for (let i = 0; i < n * 3; i++) st.glow[i] *= decay;
      const sk = Math.exp(-dt * 2.5);
      for (let i = 0; i < n; i++) st.spark[i] *= sk;
      st.hue += dt * 0.12;
      const w = f.input?.wand;
      const { h, maxR } = f.G; const { vx, vz } = f.V;
      if (w && w.on) {
        const c = f.tmp;
        if (f.p.rainbow && !w.color) samplePal(f.lut, st.hue, c, 0); else { const cc = w.color || [255, 220, 120]; c[0] = cc[0] / 255; c[1] = cc[1] / 255; c[2] = cc[2] / 255; }
        for (let i = 0; i < n; i++) {
          let d = Math.hypot((vx[i] - w.x) * maxR, h[i] - w.y);
          if (vz[i] < -0.3) d *= 1.7; // the far side only catches the edge of the light
          if (d >= f.p.size) continue;
          const k = (1 - d / f.p.size) ** 1.5;
          for (let q = 0; q < 3; q++) st.glow[i * 3 + q] = Math.max(st.glow[i * 3 + q], c[q] * k);
        }
        if (w.burst && w.burst !== st.lastBurst) {
          st.lastBurst = w.burst;
          for (let i = 0; i < n; i++) {
            const d = Math.hypot((vx[i] - w.x) * maxR, h[i] - w.y);
            if (d < 0.35 && f.rnd() < 0.55 * (1 - d / 0.35) + 0.1) { st.spark[i] = 1; st.sparkHue[i] = f.rnd(); }
          }
        }
      }
      for (let i = 0; i < n; i++) {
        const s = st.spark[i];
        if (s > 0.01) samplePal(f.lut, st.sparkHue[i], f.tmp, 0, s); else { f.tmp[0] = 0; f.tmp[1] = 0; f.tmp[2] = 0; }
        o[i * 3] = Math.min(1, st.glow[i * 3] + f.tmp[0]); o[i * 3 + 1] = Math.min(1, st.glow[i * 3 + 1] + f.tmp[1]); o[i * 3 + 2] = Math.min(1, st.glow[i * 3 + 2] + f.tmp[2]);
      }
    },
  },

  picture: {
    name: 'Your Picture', group: 'Viewer-facing',
    params: [
      { k: 'fit', label: 'Fit', type: 'select', options: ['Fill the tree', 'Keep its shape', 'Wrap all round'], def: 'Fill the tree' },
      R('size', 'Size (of the height)', 0.2, 1, 0.02, 0.9), R('y', 'Position (height)', 0, 1, 0.02, 0.5),
      CHK('nobg', 'Leave out the background', false), CHK('back', 'Use the bulbs at the back too', true),
      R('bright', 'Brightness', 0.1, 1, 0.05, 1),
    ],
    render(f, o) {
      // A photo or GIF from the phone (params.pic, made by shared/picture.js) shown on the side facing you.
      // Fill: stretched to the tree's width at every height; Keep its shape: true proportions; Wrap: once
      // all the way round. The bulbs at the back show what is behind them as seen from the front, which on a
      // see-through tree doubles the detail.
      const st = f.st; const pic = f.p.pic;
      const key = pic ? `${pic.data?.length}:${pic.w}x${pic.h}:${pic.data?.slice(0, 64)}:${!!f.p.nobg}` : '';
      if (st.key !== key) {
        st.key = key;
        if (pic?.data) st.img = unpackPicture(pic, { dropBg: !!f.p.nobg });
        else { // no picture chosen yet: the built-in star
          const s = decodeImage('star'); const fr0 = new Float32Array(s.w * s.h * 3);
          for (let q = 0; q < s.w * s.h; q++) if (s.alpha[q]) for (let c = 0; c < 3; c++) fr0[q * 3 + c] = s.rgb[q * 3 + c] / 255;
          st.img = { w: s.w, h: s.h, frameAt: () => fr0 };
        }
      }
      const img = st.img;
      const fr = img.frameAt(f.t * 1000 + 0.05); // a hair past: summed frame times land just short of a GIF frame's start
      const { h, maxR } = f.G; const V = f.V;
      const surf = surfaceRadius(f.G);
      const size = f.p.size; const top = f.p.y + size / 2;
      const fit = f.p.fit; const wrap = fit === 'Wrap all round';
      const width = size * (img.w / img.h);
      const k = f.p.bright ?? 1;
      const W = img.w; const Hh = img.h;
      for (let i = 0; i < f.n; i++) {
        const p = i * 3;
        o[p] = 0; o[p + 1] = 0; o[p + 2] = 0;
        const v = (top - h[i]) / size;
        if (v < 0 || v > 1) continue;
        let u;
        if (wrap) u = 0.5 + Math.atan2(V.vx[i], V.vz[i]) / TAU;
        else {
          if (!f.p.back && V.vz[i] < -0.2) continue;
          const across = V.vx[i] * maxR;
          u = fit === 'Keep its shape' ? 0.5 + across / width : 0.5 + 0.5 * (across / Math.max(0.02, surf(h[i]) * 1.05));
          if (u < 0 || u > 1) continue;
        }
        // bilinear between the 4 nearest picture pixels
        const fx = clamp(u * W - 0.5, 0, W - 1); const fy = clamp(v * Hh - 0.5, 0, Hh - 1);
        const x0 = Math.floor(fx); const y0 = Math.floor(fy);
        const x1 = wrap ? (x0 + 1) % W : Math.min(W - 1, x0 + 1); const y1 = Math.min(Hh - 1, y0 + 1);
        const ax = fx - x0; const ay = fy - y0;
        for (let c = 0; c < 3; c++) {
          const a = fr[(y0 * W + x0) * 3 + c] + (fr[(y0 * W + x1) * 3 + c] - fr[(y0 * W + x0) * 3 + c]) * ax;
          const b = fr[(y1 * W + x0) * 3 + c] + (fr[(y1 * W + x1) * 3 + c] - fr[(y1 * W + x0) * 3 + c]) * ax;
          o[p + c] = (a + (b - a) * ay) * k;
        }
      }
    },
  },

  paint: {
    name: 'Painting', group: 'Interactive',
    params: [CHK('live', 'Show what is being painted now', false), R('twinkle', 'Twinkle', 0, 1, 0.05, 0)],
    render(f, o) {
      // A painting made on the Paint screen: live while painting, or saved in the scene (params.data).
      const st = f.st;
      if (f.p.live && f.input?.paint) {
        renderPaint(f.input.paint, f.input.paintBrushes, f.t, o, f.p.twinkle);
        return;
      }
      if (Array.isArray(f.p.strokes)) {
        if (st.strokes !== f.p.strokes || st.front !== f.V.angle || st.geometry !== f.G) {
          const projected = projectPainting(f.G, f.p.strokes, f.V.angle);
          st.strokes = f.p.strokes;
          st.geometry = f.G;
          st.front = f.V.angle;
          st.saved = projected.paint;
          st.brushes = projected.brushes;
        }
      } else if (st.strokes || !st.saved || st.key !== f.p.data || st.brushKey !== f.p.brushes) {
        st.strokes = null;
        st.key = f.p.data;
        st.brushKey = f.p.brushes;
        st.saved = decodePaint(f.p.data, f.n);
        st.brushes = decodeBrushes(f.p.brushes, f.n);
      }
      renderPaint(st.saved, st.brushes, f.t, o, f.p.twinkle);
    },
  },

  facing: {
    name: 'Facing Test', group: 'Verify', pal: '* Color 1',
    colors: [[255, 150, 30], [0, 0, 0], [0, 0, 0]],
    params: [{ k: 'from', label: 'Half facing', type: 'select', options: ['view 1', 'front'], def: 'view 1' }],
    render(f, o) {
      // 'view 1': lights only the half of the tree that faced the camera in view 1. If the lit half
      // faces away from where the phone stood for view 1, the map is mirrored front to back.
      // 'front': the half facing the chosen front of the tree; it follows the front setting live.
      const { z, maxR } = f.G;
      const front = f.p.from === 'front';
      for (let i = 0; i < f.n; i++) setRgb(o, i * 3, f.col[0], smoothstep(-0.1, 0.1, front ? f.V.vz[i] : z[i] / maxR));
    },
  },

  band: {
    name: 'Sweep Band', group: 'Verify', pal: '* Color 1',
    colors: [[255, 255, 255], [0, 0, 0], [0, 0, 0]],
    params: [ORDER, R('width', 'Width', 0.02, 0.5, 0.01, 0.08)],
    render(f, o) {
      const c = coord1d(f, f.p.order);
      const w = f.p.width;
      const pos = frac(f.t * 0.2) * (1 + 2 * w) - w;
      for (let i = 0; i < f.n; i++) {
        const d = Math.abs(c[i] - pos);
        setRgb(o, i * 3, f.col[0], d < w ? 1 - d / w : 0);
      }
    },
  },
};

export function effectList() {
  return Object.entries(EFFECTS).map(([id, e]) => ({ id, name: e.name, group: e.group, pal: e.pal || null, colors: e.colors || null, params: e.params }));
}

export function defaultParams(effectId) {
  const out = {};
  for (const p of EFFECTS[effectId]?.params || []) out[p.k] = p.def;
  return out;
}
