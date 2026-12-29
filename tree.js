import { Compositor } from './shared/compositor.js';
import { prepareGeometry } from './shared/effects.js';
import { FALLBACK_PALETTES, XMAS_PALETTES } from './shared/palette.js';
import { mulberry32 } from './shared/util.js';

// A deterministic virtual string on a tapered tree. Never request saved map data.
export function model(n = 480) {
  const random = mulberry32(77);
  return Array.from({ length: n }, (_, i) => {
    const height = 1 - Math.sqrt(1 - i / (n - 1));
    const theta = height * 102 + .22 * random();
    const y = Math.max(0, height + (random() - .5) * .03);
    const radius = (.31 * (1 - height) + .008) * (.82 + random() * .22);
    return { i, x: radius * Math.sin(theta), y, z: radius * Math.cos(theta),
      radius, height: y, angle: (theta * 180 / Math.PI) % 360 };
  });
}

export function preview(canvas) {
  const pixels = model();
  const comp = new Compositor(prepareGeometry(pixels, 1), [...FALLBACK_PALETTES, ...XMAS_PALETTES]);
  const rgb = new Float32Array(3 * pixels.length);
  const ctx = canvas.getContext('2d');
  const random = mulberry32(42);
  const stars = Array.from({ length: 175 }, () => [random(), random(), random()]);
  let w, h, scale, base, angle = 0, hold, last = 0, dirty = true;
  const state = {
    playing: !matchMedia('(prefers-reduced-motion: reduce)').matches, orbit: false,
    update(scene) { comp.setScene(scene); comp.render(.016, rgb); dirty = true; },
    front() { angle = 0; dirty = true; },
  };
  const resize = () => {
    w = canvas.clientWidth; h = canvas.clientHeight;
    const ratio = Math.min(2, devicePixelRatio);
    canvas.width = Math.round(w * ratio); canvas.height = Math.round(h * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    scale = Math.min(w * 1.14, (h - 106) * .88);
    base = (h + scale) / 2 - 13;
    dirty = true;
  };
  new ResizeObserver(resize).observe(canvas);
  resize();
  canvas.onpointerdown = e => { hold = e.clientX; canvas.setPointerCapture(e.pointerId); };
  canvas.onpointermove = e => {
    if (hold == null) return;
    angle += (e.clientX - hold) / w * 5;
    hold = e.clientX; dirty = true;
  };
  canvas.onlostpointercapture = () => { hold = null; };
  canvas.onkeydown = e => {
    if (['ArrowRight','ArrowLeft'].includes(e.key)) {
      e.preventDefault(); angle += e.key === 'ArrowRight' ? .2 : -.2; dirty = true;
    }
  };
  function paint() {
    ctx.clearRect(0, 0, w, h);
    for (const [x, y, b] of stars) {
      ctx.fillStyle = 'rgba(195,222,255,' + (.08 + b * .34) + ')';
      ctx.fillRect(x * w, y * h, b * 1.9, b * 1.9);
    }
    ctx.lineWidth = 1;
    for (let i = 0; i < 3; i++) {
      ctx.strokeStyle = 'rgba(142,206,230,' + (.18 - i * .055) + ')';
      ctx.beginPath(); ctx.ellipse(w / 2, base, scale * (.34 + .048 * i), scale * (.062 + .009 * i), 0, 0, Math.PI * 2); ctx.stroke();
    }
    const s = Math.sin(angle), c = Math.cos(angle);
    const dots = pixels.map(({ i, x, y, z }) => {
      const depth = z * c - x * s;
      return { i, x: w / 2 + (x * c + z * s) * scale, y: base + (depth * .17 - y) * scale, depth };
    }).sort((a,b) => a.depth - b.depth);
    ctx.globalCompositeOperation = 'lighter';
    for (const { i, x, y, depth } of dots) {
      const power = Math.min(1, Math.max(rgb[3*i], rgb[3*i+1], rgb[3*i+2]));
      const alpha = Math.min(1, .66 + depth * 1.5);
      const radius = Math.max(1.5, scale * .0065) * (.86 + depth * .95);
      const color = [0,1,2].map(k => Math.round(255 * Math.sqrt(Math.max(0, rgb[3*i+k]) / (power || 1)))).join(',');
      if (power > .003) {
        const glow = ctx.createRadialGradient(x,y,0,x,y,radius*6);
        glow.addColorStop(0, 'rgba(' + color + ',' + alpha * Math.sqrt(power) * .88 + ')');
        glow.addColorStop(.27, 'rgba(' + color + ',' + alpha * power * .23 + ')');
        glow.addColorStop(1, 'rgba(' + color + ',0)');
        ctx.fillStyle = glow; ctx.fillRect(x-radius*6,y-radius*6,radius*12,radius*12);
      }
      ctx.beginPath(); ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fillStyle = power > .003 ? 'rgba(' + color + ',' + Math.sqrt(power) * alpha + ')' : '#749cb537';
      ctx.fill();
      if (power > .3) {
        ctx.fillStyle = 'rgba(255,251,235,' + alpha * power * .73 + ')';
        ctx.beginPath(); ctx.arc(x,y,radius*.49,0,Math.PI*2); ctx.fill();
      }
    }
    ctx.globalCompositeOperation = 'source-over';
  }
  function frame(now) {
    requestAnimationFrame(frame);
    if (now - last < 32 || document.hidden) return;
    const dt = Math.min(.09, (now - last) / 1000); last = now;
    if (!state.playing && !dirty && !state.orbit) return;
    if (state.playing) comp.render(dt, rgb);
    if (state.orbit && hold == null) angle += dt * .33;
    paint(); dirty = false;
  }
  requestAnimationFrame(frame);
  return state;
}
