// "Your picture": a photo or animated GIF from the phone, shrunk to a small picture that the `picture`
// effect plays on the tree. Shared by the browser (import, preview) and the server (stream, recordings).
//  - decodeGifFrames: a full GIF decoder (local colour tables, transparency, disposal, interlace, frames
//    smaller than the canvas), for GIFs from anywhere, not just the ones we write.
//  - shrinkFrame / buildPicture: average down to at most 48 x 48 and a few dozen frames, stored in the scene
//    as { w, h, delays: [ms], data: base64 RGB of all frames }.

export const MAX_SIDE = 48;
export const MAX_FRAMES = 48;
export const MAX_BYTES = 300000; // raw RGB of all frames together (about 400 KB in the scene file)
const MAX_DECODE = 600; // frames read from a GIF at most

export const isGif = (bytes) => bytes.length > 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46;

function lzwDecode(data, minCode, npix) {
  const out = new Uint8Array(npix);
  const clear = 1 << minCode; const eoi = clear + 1;
  const prefix = new Int16Array(4096); const suffix = new Uint8Array(4096); const stack = new Uint8Array(4097);
  for (let i = 0; i < clear; i++) { prefix[i] = -1; suffix[i] = i; }
  let size = minCode + 1; let mask = (1 << size) - 1; let avail = clear + 2; let old = -1; let first = 0;
  let bits = 0; let datum = 0; let p = 0; let op = 0;
  while (op < npix) {
    while (bits < size) { if (p >= data.length) return out; datum |= data[p++] << bits; bits += 8; }
    let code = datum & mask; datum >>>= size; bits -= size;
    if (code === clear) { size = minCode + 1; mask = (1 << size) - 1; avail = clear + 2; old = -1; continue; }
    if (code === eoi) break;
    if (old === -1) { if (code >= clear) code = 0; out[op++] = suffix[code]; old = code; first = code; continue; }
    const inCode = code; let sp = 0;
    if (code >= avail) { stack[sp++] = first; code = old; }
    while (code > clear) { stack[sp++] = suffix[code]; code = prefix[code]; if (sp > 4096) return out; }
    first = suffix[code]; stack[sp++] = first;
    if (avail < 4096) {
      prefix[avail] = old; suffix[avail] = first; avail++;
      if ((avail & mask) === 0 && avail < 4096) { size++; mask = (1 << size) - 1; }
    }
    old = inCode;
    while (sp > 0 && op < npix) out[op++] = stack[--sp];
  }
  return out;
}

/**
 * Decode an animated (or still) GIF. Calls onFrame(rgba, width, height, delayMs) with the whole picture
 * as it looks at each frame (RGBA, transparent where nothing is drawn). Returns { width, height, count }.
 */
export function decodeGifFrames(bytes, onFrame) {
  const b = bytes;
  if (!isGif(b)) throw new Error('Not a GIF.');
  const W = b[6] | (b[7] << 8); const H = b[8] | (b[9] << 8);
  if (!W || !H || W * H > 4096 * 4096) throw new Error('This GIF has an unusable size.');
  let p = 13;
  let gct = null;
  if (b[10] & 0x80) { const n = 2 << (b[10] & 7); gct = b.subarray(p, p + n * 3); p += n * 3; }
  const canvas = new Uint8ClampedArray(W * H * 4);
  let saved = null;
  let gce = { disposal: 0, delay: 0, trans: -1 };
  let prev = null; // { disposal, x, y, w, h }
  let count = 0;
  const readBlocks = () => {
    const parts = []; let len = 0;
    while (p < b.length && b[p] !== 0) { const n = b[p]; parts.push(b.subarray(p + 1, p + 1 + n)); len += n; p += n + 1; }
    p++;
    const out = new Uint8Array(len); let o = 0;
    for (const s of parts) { out.set(s, o); o += s.length; }
    return out;
  };
  while (p < b.length && count < MAX_DECODE) {
    const t = b[p++];
    if (t === 0x3b) break;
    if (t === 0x21) {
      const label = b[p++];
      if (label === 0xf9) {
        const pk = b[p + 1];
        gce = { disposal: (pk >> 2) & 7, delay: (b[p + 2] | (b[p + 3] << 8)) * 10, trans: pk & 1 ? b[p + 4] : -1 };
      }
      readBlocks();
      continue;
    }
    if (t !== 0x2c) break; // damaged file: keep what we have
    const x = b[p] | (b[p + 1] << 8); const y = b[p + 2] | (b[p + 3] << 8);
    const w = b[p + 4] | (b[p + 5] << 8); const h = b[p + 6] | (b[p + 7] << 8);
    const pk = b[p + 8]; p += 9;
    let ct = gct;
    if (pk & 0x80) { const n = 2 << (pk & 7); ct = b.subarray(p, p + n * 3); p += n * 3; }
    const minCode = b[p++];
    const idx = lzwDecode(readBlocks(), Math.min(11, Math.max(2, minCode)), w * h);
    // what the previous frame asked to happen after it was shown
    if (prev?.disposal === 2) {
      for (let yy = prev.y; yy < Math.min(H, prev.y + prev.h); yy++) for (let xx = prev.x; xx < Math.min(W, prev.x + prev.w); xx++) canvas.fill(0, (yy * W + xx) * 4, (yy * W + xx) * 4 + 4);
    } else if (prev?.disposal === 3 && saved) canvas.set(saved);
    saved = gce.disposal === 3 ? canvas.slice() : null;
    const rows = [];
    if (pk & 0x40) { for (const [s, st] of [[0, 8], [4, 8], [2, 4], [1, 2]]) for (let r = s; r < h; r += st) rows.push(r); } else for (let r = 0; r < h; r++) rows.push(r);
    if (ct) {
      for (let k = 0; k < h; k++) {
        const yy = y + rows[k]; if (yy >= H) continue;
        for (let xx = 0; xx < w; xx++) {
          const X = x + xx; if (X >= W) continue;
          const c = idx[k * w + xx];
          if (c === gce.trans || c * 3 + 2 >= ct.length) continue;
          const q = (yy * W + X) * 4;
          canvas[q] = ct[c * 3]; canvas[q + 1] = ct[c * 3 + 1]; canvas[q + 2] = ct[c * 3 + 2]; canvas[q + 3] = 255;
        }
      }
    }
    onFrame(canvas, W, H, gce.delay > 10 ? gce.delay : 100);
    count++;
    prev = { disposal: gce.disposal, x, y, w, h };
    gce = { disposal: 0, delay: 0, trans: -1 };
  }
  if (!count) throw new Error('No pictures found in this GIF.');
  return { width: W, height: H, count };
}

/** Size of the stored picture for a W x H source: fits in MAX_SIDE x MAX_SIDE, keeping its shape. */
export function pictureSize(W, H, maxSide = MAX_SIDE) {
  const k = Math.min(1, maxSide / Math.max(W, H));
  return { w: Math.max(1, Math.round(W * k)), h: Math.max(1, Math.round(H * k)) };
}

/** Average an RGBA picture down to w x h RGB (transparent counts as dark). */
export function shrinkFrame(rgba, W, H, w, h) {
  const out = new Uint8Array(w * h * 3);
  for (let ty = 0; ty < h; ty++) {
    const y0 = Math.floor((ty * H) / h); const y1 = Math.max(y0 + 1, Math.floor(((ty + 1) * H) / h));
    for (let tx = 0; tx < w; tx++) {
      const x0 = Math.floor((tx * W) / w); const x1 = Math.max(x0 + 1, Math.floor(((tx + 1) * W) / w));
      let r = 0; let g = 0; let bl = 0; let c = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const q = (yy * W + xx) * 4; const a = rgba[q + 3] / 255;
          r += rgba[q] * a; g += rgba[q + 1] * a; bl += rgba[q + 2] * a; c++;
        }
      }
      const o = (ty * w + tx) * 3;
      out[o] = Math.round(r / c); out[o + 1] = Math.round(g / c); out[o + 2] = Math.round(bl / c);
    }
  }
  return out;
}

const toB64 = (bytes) => {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes).toString('base64');
  let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
};
const fromB64 = (s) => {
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(s, 'base64'));
  const bin = atob(s); const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

/**
 * Small frames (w x h RGB each) with their delays -> the stored picture. Long GIFs are thinned out evenly
 * in time (same total length) so the scene stays small.
 */
export function buildPicture(frames, delays, w, h) {
  const total = delays.reduce((s, d) => s + d, 0) || 100;
  const keep = Math.max(1, Math.min(frames.length, MAX_FRAMES, Math.floor(MAX_BYTES / (w * h * 3))));
  let picked = frames.map((f, k) => k); let dl = delays.slice();
  if (keep < frames.length) {
    const starts = []; let acc = 0; for (const d of delays) { starts.push(acc); acc += d; }
    picked = []; dl = [];
    for (let j = 0; j < keep; j++) {
      const t = (j * total) / keep;
      let k = starts.length - 1; while (k > 0 && starts[k] > t) k--;
      picked.push(k);
    }
    dl = picked.map(() => Math.round(total / keep));
  }
  const data = new Uint8Array(picked.length * w * h * 3);
  picked.forEach((k, j) => data.set(frames[k], j * w * h * 3));
  return { w, h, delays: dl.map((d) => Math.max(20, Math.round(d))), data: toB64(data) };
}

/** Seconds one play-through lasts (0 for a still picture). */
export function picturePeriod(pic) {
  if (!pic?.delays || pic.delays.length < 2) return 0;
  return pic.delays.reduce((s, d) => s + d, 0) / 1000;
}

/**
 * Stored picture -> { w, h, frames: [Float32Array w*h*3 0..1], frameAt(ms) }. With dropBg, colours close to
 * the picture's background (the commonest corner colour of the first frame) are left dark.
 */
export function unpackPicture(pic, { dropBg = false } = {}) {
  const { w, h } = pic;
  const bytes = fromB64(pic.data || '');
  const size = w * h * 3;
  const n = Math.max(1, Math.min(pic.delays?.length || 1, Math.floor(bytes.length / size)));
  const frames = [];
  for (let k = 0; k < n; k++) {
    const f = new Float32Array(size);
    for (let i = 0; i < size; i++) f[i] = (bytes[k * size + i] || 0) / 255;
    frames.push(f);
  }
  if (dropBg && frames.length) {
    const f0 = frames[0];
    const corners = [0, w - 1, (h - 1) * w, h * w - 1].map((q) => [f0[q * 3], f0[q * 3 + 1], f0[q * 3 + 2]]);
    const near = (a, b2) => Math.max(Math.abs(a[0] - b2[0]), Math.abs(a[1] - b2[1]), Math.abs(a[2] - b2[2])) < 0.14;
    const bg = corners.map((c) => [c, corners.filter((d) => near(c, d)).length]).sort((a, b2) => b2[1] - a[1])[0][0];
    for (const f of frames) for (let q = 0; q < w * h; q++) if (near([f[q * 3], f[q * 3 + 1], f[q * 3 + 2]], bg)) f.fill(0, q * 3, q * 3 + 3);
  }
  const delays = (pic.delays || [100]).slice(0, n);
  const starts = []; let total = 0; for (const d of delays) { starts.push(total); total += d; }
  return {
    w, h, frames,
    frameAt(ms) {
      if (frames.length === 1) return frames[0];
      const t = ((ms % total) + total) % total;
      let k = starts.length - 1; while (k > 0 && starts[k] > t) k--;
      return frames[k];
    },
  };
}
