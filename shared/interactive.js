// Shared by the phone screens (wand, paint) and the server: where a point on the "front picture" of the
// tree lands, painting strokes onto the bulbs, and storing a painting compactly.
// Coordinates: x across the tree as seen from a viewing direction (-1..1 = the widest part), y = height (0..1).
import { viewerFrame } from './effects.js';
import { hsv } from './util.js';

export const PAINT_BRUSHES = ['Solid', 'Pulse', 'Glitter', 'Rainbow'];

/** Paint a stroke into `paint` (Float32Array n*3, 0..1). Bulbs on the far side are left alone. */
export function paintStroke(G, paint, { points = [], color = [255, 0, 0], size = 0.08, angle = 0, erase = false, brushes, brush = 0 }) {
  const V = viewerFrame(G, angle);
  const c = color.map((v) => v / 255);
  const style = !erase && PAINT_BRUSHES[brush] ? Number(brush) : 0;
  let touched = 0;
  for (const pt of points) {
    for (let i = 0; i < G.n; i++) {
      if (V.vz[i] < -0.2) continue; // the side away from you
      const d = Math.hypot((V.vx[i] - pt.x) * G.maxR, G.h[i] - pt.y);
      if (d >= size) continue;
      const w = Math.min(1, (1 - d / size) * 1.8);
      for (let k = 0; k < 3; k++) paint[i * 3 + k] += ((erase ? 0 : c[k]) - paint[i * 3 + k]) * w;
      if (brushes) brushes[i] = style;
      touched++;
    }
  }
  return touched;
}

// Store brush centres in tree coordinates. An angle of zero means the selected audience side,
// even if the next scan starts from the other side or the string is wound differently.
export function projectPainting(G, strokes, front = 0) {
  const paint = new Float32Array(G.n * 3);
  const brushes = new Uint8Array(G.n);
  for (const stroke of strokes) {
    paintStroke(G, paint, { ...stroke, angle: front + stroke.angle, brushes });
  }
  return { paint, brushes };
}

export function encodePaint(paint) {
  const bytes = new Uint8Array(paint.length);
  for (let i = 0; i < paint.length; i++) bytes[i] = Math.round(Math.min(1, Math.max(0, paint[i])) * 255);
  return encodeBrushes(bytes);
}

export function encodeBrushes(bytes) {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let bin = ''; for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

export function decodeBrushes(b64, n) {
  const out = new Uint8Array(n);
  if (!b64) return out;
  if (typeof Buffer !== 'undefined') out.set(Buffer.from(b64, 'base64').subarray(0, n));
  else { const bin = atob(b64); for (let i = 0; i < Math.min(n, bin.length); i++) out[i] = bin.charCodeAt(i); }
  return out;
}

export function decodePaint(b64, n) {
  return Float32Array.from(decodeBrushes(b64, n * 3), (v) => v / 255);
}

/** Shared animation for phone preview, realtime output and saved recordings. */
export function renderPaint(src, brushes, t, out, twinkle = 0) {
  const phase = t / 3;
  for (let i = 0, p = 0; p < out.length; i++, p += 3) {
    const style = brushes?.[i] || 0;
    const r = src?.[p] || 0;
    const g = src?.[p + 1] || 0;
    const b = src?.[p + 2] || 0;
    if (style === 3) {
      hsv(phase + i * 0.027, 0.9, Math.max(r, g, b), out, p);
      continue;
    }
    let gain = 1;
    if (style === 1) gain = 0.68 + 0.32 * Math.cos(phase * Math.PI * 2);
    else if (style === 2) gain = 0.48 + 0.52 * Math.max(0, Math.cos(phase * Math.PI * 2 + i * 1.618)) ** 12;
    else if (twinkle > 0) gain = 1 - twinkle * 0.6 * (0.5 + 0.5 * Math.sin(t * 2.7 + i * 1.7));
    out[p] = r * gain;
    out[p + 1] = g * gain;
    out[p + 2] = b * gain;
  }
}

/** Phone aim -> tree point. yaw/pitch in degrees relative to the calibration ("pointing at the middle"). */
export function aimToPoint(dYaw, dPitch, { yawSpan = 22, pitchSpan = 30 } = {}) {
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  return { x: clamp(-dYaw / yawSpan, -1.3, 1.3), y: clamp(0.5 + dPitch / pitchSpan, -0.1, 1.1) };
}
