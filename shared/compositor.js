// Layer compositor: N layers, each with effect, palette, speed, opacity, blend mode and an
// optional spatial mask, so a wrap-around effect can run on the back while a 2D effect faces the viewer.
import { clamp, smoothstep, mulberry32 } from './util.js';
import { buildLut, findPalette } from './palette.js';
import { EFFECTS, defaultParams, viewerFrame } from './effects.js';

export const BLEND_MODES = ['normal', 'add', 'screen', 'multiply', 'max'];
export const MASK_TYPES = ['none', 'front', 'back', 'above', 'below', 'band', 'sector'];

/** Blend one channel. d = what is underneath, s = this layer. Both 0..1. */
export function blend(mode, d, s) {
  switch (mode) {
    case 'add': return Math.min(1, d + s);
    case 'screen': return 1 - (1 - d) * (1 - s);
    case 'multiply': return d * s;
    case 'max': return d > s ? d : s;
    default: return s;
  }
}

/** Composite one channel: blend, then mix by opacity * mask. */
export function mixChannel(mode, d, s, alpha) {
  return d + (blend(mode, d, s) - d) * alpha;
}

/**
 * Mask weight 0..1 for pixel i.
 *  front/back : a = depth threshold (-1..1, 0 = the tree's silhouette line)
 *  above/below: a = height 0..1
 *  band       : a..b = height range
 *  sector     : a = centre angle relative to the viewer (deg), b = width (deg)
 */
export function maskValue(mask, i, G, V) {
  if (!mask || !mask.type || mask.type === 'none') return 1;
  const f = Math.max(1e-4, mask.feather ?? 0.1);
  const a = mask.a ?? 0;
  const b = mask.b ?? 1;
  let m = 1;
  switch (mask.type) {
    case 'front': m = smoothstep(a - f, a + f, V.vz[i]); break;
    case 'back': m = 1 - smoothstep(a - f, a + f, V.vz[i]); break;
    case 'above': m = smoothstep(a - f, a + f, G.h[i]); break;
    case 'below': m = 1 - smoothstep(a - f, a + f, G.h[i]); break;
    case 'band': m = smoothstep(a - f, a + f, G.h[i]) * (1 - smoothstep(b - f, b + f, G.h[i])); break;
    case 'sector': {
      let d = (G.ang[i] * 360 - (V.angle + a)) % 360;
      if (d > 180) d -= 360;
      if (d < -180) d += 360;
      m = 1 - smoothstep(b / 2 - f * 90, b / 2 + f * 90, Math.abs(d));
      break;
    }
    default: m = 1;
  }
  return mask.invert ? 1 - m : m;
}

/**
 * Scene-wide "Size": params that make an effect's shapes bigger (+1) or more numerous (-1). The factor is
 * applied on top of each layer's own value and clamped to that param's range.
 */
const SIZE_KEYS = { thickness: 1, width: 1, size: 1, tail: 1, density: -1, bands: -1, stripes: -1 };
export function applySize(effectId, params, factor) {
  if (!factor || factor === 1) return params;
  const out = { ...params };
  for (const d of EFFECTS[effectId]?.params || []) {
    const sign = SIZE_KEYS[d.k];
    if (!sign || d.type !== 'range' || typeof out[d.k] !== 'number') continue;
    let v = out[d.k] * factor ** sign;
    if (d.step >= 1) v = Math.round(v);
    out[d.k] = clamp(v, d.min, d.max);
  }
  return out;
}

let layerSeq = 1;
export function defaultLayer(effectId = 'rainbow') {
  const fx = EFFECTS[effectId] || EFFECTS.rainbow;
  return {
    id: `l${Date.now().toString(36)}${layerSeq++}`,
    effect: EFFECTS[effectId] ? effectId : 'rainbow',
    params: defaultParams(effectId),
    palette: fx.pal || 'Rainbow',
    colors: fx.colors ? fx.colors.map((c) => [...c]) : [[255, 160, 0], [0, 0, 0], [0, 0, 0]],
    speed: 1,
    opacity: 1,
    blend: 'normal',
    mask: { type: 'none', a: 0, b: 1, feather: 0.1, invert: false },
    key: false,
    enabled: true,
  };
}

export class Compositor {
  /** G from prepareGeometry(); palettes: [{id, name, def}] as fetched from WLED. */
  constructor(G, palettes, opts = {}) {
    this.G = G;
    this.palettes = palettes;
    this.seed = opts.seed ?? 1;
    this.V = viewerFrame(G, opts.viewerAngle ?? 0);
    this.layers = [];
    this.tmp = new Float32Array(3);
    this.sceneSpeed = 1;
    // live input shared with the outside world: { wand: {x, y, on, burst, color}, paint: Float32Array(n*3) }
    this.input = opts.input || {};
  }

  setViewer(angleDeg) {
    if (angleDeg !== this.V.angle) viewerFrame(this.G, angleDeg, this.V);
  }

  /** Replace the layer stack. Layers that keep their id and effect keep their animation state. */
  setScene(scene) {
    const old = new Map(this.layers.map((l) => [l.def.id, l]));
    this.sceneSpeed = scene?.speed ?? 1; // scene-wide speed, on top of each layer's own
    this.layers = (scene?.layers || []).filter((d) => EFFECTS[d.effect]).map((def, k) => {
      const prev = old.get(def.id);
      const rt = prev && prev.def.effect === def.effect
        ? prev
        : { st: {}, t: 0, buf: new Float32Array(this.G.n * 3), rnd: mulberry32(this.seed * 1000 + k * 77 + 5), lutKey: '' };
      rt.def = def;
      rt.fx = EFFECTS[def.effect];
      rt.p = applySize(def.effect, { ...defaultParams(def.effect), ...(def.params || {}) }, scene?.size ?? 1);
      const colors = def.colors || [[255, 160, 0], [0, 0, 0], [0, 0, 0]];
      const key = `${def.palette}|${JSON.stringify(colors)}`;
      if (key !== rt.lutKey) {
        rt.lutKey = key;
        rt.lut = buildLut(findPalette(this.palettes, def.palette).def, colors, this.seed + k);
        rt.col = colors.map((c) => [c[0] / 255, c[1] / 255, c[2] / 255]);
      }
      return rt;
    });
  }

  /** Advance by dt seconds and write the composited frame (rgb 0..1) into out. */
  render(dt, out) {
    const { G, V } = this;
    const n = G.n;
    out.fill(0);
    dt = clamp(dt, 0, 0.25);
    for (const rt of this.layers) {
      const def = rt.def;
      const opacity = clamp(def.opacity ?? 1);
      const ldt = dt * (def.speed ?? 1) * this.sceneSpeed;
      rt.t += ldt; // keep animating while hidden so re-enabling does not jump
      if (def.enabled === false || opacity <= 0) continue;
      rt.fx.render({ n, t: rt.t, dt: Math.abs(ldt), G, V, p: rt.p, lut: rt.lut, col: rt.col, rnd: rt.rnd, st: rt.st, tmp: this.tmp, input: this.input, realDt: dt }, rt.buf);
      const src = rt.buf;
      const mode = def.blend || 'normal';
      const masked = def.mask && def.mask.type && def.mask.type !== 'none';
      for (let i = 0; i < n; i++) {
        let alpha = opacity;
        if (masked) alpha *= maskValue(def.mask, i, G, V);
        const p = i * 3;
        if (def.key) alpha *= Math.min(1, Math.max(src[p], src[p + 1], src[p + 2]) * 4); // dark = transparent
        if (alpha <= 0) continue;
        out[p] = mixChannel(mode, out[p], src[p], alpha);
        out[p + 1] = mixChannel(mode, out[p + 1], src[p + 1], alpha);
        out[p + 2] = mixChannel(mode, out[p + 2], src[p + 2], alpha);
      }
    }
    return out;
  }
}

/** Starter scenes, written to data/scenes.json on first run. */
export function starterScenes() {
  const L = (effect, over = {}) => {
    const l = defaultLayer(effect);
    return { ...l, ...over, params: { ...l.params, ...(over.params || {}) }, mask: { ...l.mask, ...(over.mask || {}) } };
  };
  const scene = (id, name, layers) => ({ id, name, layers: layers.map((l, k) => ({ ...l, id: `${id}-${k}` })) });
  return [
    scene('wrap-text', 'Wrap rainbow + front text', [
      L('rainbow', { params: { order: 'native', density: 2 }, opacity: 0.8 }),
      L('text', { blend: 'normal', key: true, mask: { type: 'front', a: 0.1, feather: 0.15 }, palette: '* Color 1', colors: [[255, 255, 255], [0, 0, 0], [0, 0, 0]], params: { usePal: false } }),
    ]),
    scene('plasma-sparkle', 'Cylinder plasma + sparkle', [
      L('plasma', { params: { domain: 'cylinder' }, speed: 0.4 }),
      L('sparkle', { blend: 'add', speed: 1.5, params: { density: 0.2, white: true } }),
    ]),
    scene('fire-comet', 'Front fire, comets round the back', [
      L('comet', { params: { order: 'native', count: 3 }, mask: { type: 'back', a: 0, feather: 0.2 } }),
      L('fire', { params: { domain: 'front' }, mask: { type: 'front', a: 0, feather: 0.2 } }),
    ]),
    scene('barber', 'Barber pole', [L('barber', {})]),
    scene('spiral-chase', 'Spiral chase', [L('chase', { params: { order: 'spiral', count: 4, width: 0.4 } })]),
    scene('beacon-wave', 'Lighthouse over plane wave', [
      L('wave', { params: { dir: 'toward' }, opacity: 0.6 }),
      L('lighthouse', { blend: 'screen' }),
    ]),
    scene('matrix', 'Matrix rain (front)', [L('matrix', { params: { domain: 'front' } })]),
    scene('spheres', 'Expanding spheres', [L('spheres', { params: { rate: 1.5, thickness: 0.18 } })]),
    scene('cones-planes', 'Cones + sweeping planes', [
      L('cones', { opacity: 0.9 }),
      L('sweep', { blend: 'add', params: { axis: 'tumble' } }),
    ]),
    ...moreScenes(),
  ];
}

/** Scenes added after the first release; loadScenes adds any that a saved scenes.json has never had. */
export function moreScenes() {
  const L = (effect, over = {}) => {
    const l = defaultLayer(effect);
    return { ...l, ...over, params: { ...l.params, ...(over.params || {}) }, mask: { ...l.mask, ...(over.mask || {}) } };
  };
  const scene = (id, name, layers) => ({ id, name, layers: layers.map((l, k) => ({ ...l, id: `${id}-${k}` })) });
  return [
    scene('fireworks', 'Fireworks', [L('fireworks', {})]),
    scene('rising-rings', 'Rising rings', [L('wave', { palette: 'Rainbow', params: { dir: 'up', bands: 2.5, sharp: 3 } })]),
    scene('color-wheel', 'Spinning colour wheel', [
      L('rainbow', { params: { order: 'angle', density: 1 } }),
      L('sparkle', { blend: 'add', opacity: 0.7, params: { density: 0.1, white: true } }),
    ]),
    scene('classic-star', 'Classic tree, star on top', [
      L('solid', { palette: '* Color 1', colors: [[0, 90, 15], [0, 0, 0], [0, 0, 0]] }),
      L('sparkle', { blend: 'add', palette: '* Color 1', colors: [[255, 200, 120], [0, 0, 0], [0, 0, 0]], params: { density: 0.12, decay: 1, white: false } }),
      L('solid', { palette: '* Color 1', colors: [[255, 170, 40], [0, 0, 0], [0, 0, 0]], mask: { type: 'above', a: 0.88, feather: 0.03 } }),
    ]),
    scene('orbits', 'Orbiting comets', [L('orbits', {})]),
    scene('double-helix', 'Double helix', [L('helix', {})]),
    scene('rainbow-tumble', 'Rainbow tumble', [L('tumble', {})]),
    scene('snowfall', 'Snowfall', [L('snow', {})]),
    scene('star-ripples', 'Ripples from the star', [L('starpulse', {})]),
    // Christmas set
    scene('aurora', 'Aurora curtains', [L('aurora', {})]),
    scene('ribbon', 'Gold ribbon', [L('ribbon', {})]),
    scene('lava', 'Christmas lava lamp', [L('lava', {})]),
    scene('vortex', 'Red & green vortex', [L('vortex', {})]),
    scene('heartbeat', 'Heartbeat', [L('heartbeat', {})]),
    scene('fireplace', 'Fireplace', [
      L('solid', { palette: '* Color 1', colors: [[60, 14, 0], [0, 0, 0], [0, 0, 0]], mask: { type: 'back', a: 0, feather: 0.3 } }),
      L('fire', { palette: 'Fire', params: { domain: 'front', cooling: 0.4, sparking: 0.7 }, mask: { type: 'front', a: -0.2, feather: 0.3 } }),
      L('sparkle', { blend: 'add', palette: '* Color 1', colors: [[255, 120, 20], [0, 0, 0], [0, 0, 0]], opacity: 0.6, params: { density: 0.06, decay: 2.5, white: false } }),
    ]),
    scene('xmas-pictures', 'Christmas pictures', [L('pictures', {})]),
    scene('countdown', 'Countdown to Christmas', [
      L('palette', { palette: 'Xmas Red & Green', opacity: 0.35, params: { order: 'angle', density: 2 }, mask: { type: 'back', a: 0, feather: 0.2 } }),
      L('countdown', { key: true }),
    ]),
    scene('snow-drift', 'Snow drift', [L('snowdrift', {})]),
    scene('xmas-helix', 'Red & green helix', [L('helix', { palette: 'Xmas Red & Green' })]),
    scene('xmas-comets', 'Christmas comets', [L('orbits', { palette: 'Xmas Classic' })]),
    scene('gold-rings', 'Golden rings', [L('wave', { palette: 'Xmas Gold', params: { dir: 'up', bands: 2.5, sharp: 3 } })]),
    // Christmas set 2
    scene('icicles', 'Icicles', [L('icicles', {})]),
    scene('frost', 'Frost creep', [L('frost', {})]),
    scene('snow-globe', 'Snow globe', [L('snowglobe', {})]),
    scene('baubles', 'Baubles', [L('baubles', {})]),
    scene('advent', 'Advent candles', [L('candles', {})]),
    scene('tinsel', 'Tinsel garlands', [L('tinsel', {})]),
    scene('trimmed-tree', 'Trimmed tree', [
      L('baubles', { params: { count: 8 } }),
      L('tinsel', { blend: 'max', key: true, params: { tiers: 2 }, colors: [[0, 0, 0], [0, 0, 0], [0, 0, 0]] }),
    ]),
    scene('yule-log', 'Yule log', [L('yulelog', {})]),
    scene('stained-glass', 'Stained glass', [L('stainedglass', {})]),
    scene('mirror-ball', 'Mirror ball', [L('mirrorball', {})]),
  ];
}

/** The Magic wand's scene; with `globe`, a snow globe behind it that a shake (or Burst) stirs up. */
export function wandScene(globe = false) {
  const wand = { ...defaultLayer('wand'), id: 'play-wand' };
  if (!globe) return { id: 'play-wand', name: 'Magic wand', layers: [wand] };
  const g = defaultLayer('snowglobe');
  return { id: 'play-wand', name: 'Magic wand + snow globe', layers: [{ ...g, id: 'play-globe', params: { ...g.params, every: 120 } }, { ...wand, blend: 'screen' }] };
}

/** A tour of the scenes that use the 3D map best: Run playlist on the Live tab plays it. */
export const TOUR = ['fireworks', 'spheres', 'rising-rings', 'color-wheel', 'cones-planes', 'double-helix', 'orbits', 'barber', 'rainbow-tumble', 'spiral-chase', 'snowfall', 'star-ripples', 'matrix', 'classic-star'];
