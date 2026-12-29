// Classic 5x7 column font, ASCII 32..126. Five bytes per glyph, bit 0 = top row.
const HEX =
  '0000000000' + '00005F0000' + '0007000700' + '147F147F14' + '242A7F2A12' + '2313086462' + '3649552250' + '0005030000' +
  '001C224100' + '0041221C00' + '082A1C2A08' + '08083E0808' + '0050300000' + '0808080808' + '0060600000' + '2010080402' +
  '3E5149453E' + '00427F4000' + '4261514946' + '2141454B31' + '1814127F10' + '2745454539' + '3C4A494930' + '0171090503' +
  '3649494936' + '064949291E' + '0036360000' + '0056360000' + '0814224100' + '1414141414' + '0041221408' + '0201510906' +
  '324979413E' + '7E1111117E' + '7F49494936' + '3E41414122' + '7F4141221C' + '7F49494941' + '7F09090901' + '3E4149497A' +
  '7F0808087F' + '00417F4100' + '2040413F01' + '7F08142241' + '7F40404040' + '7F020C027F' + '7F0408107F' + '3E4141413E' +
  '7F09090906' + '3E4151215E' + '7F09192946' + '4649494931' + '01017F0101' + '3F4040403F' + '1F2040201F' + '3F4038403F' +
  '6314081463' + '0708700807' + '6151494543' + '007F414100' + '0204081020' + '0041417F00' + '0402010204' + '4040404040' +
  '0001020400' + '2054545478' + '7F48444438' + '3844444420' + '384444487F' + '3854545418' + '087E090102' + '0C5252523E' +
  '7F08040478' + '00447D4000' + '2040443D00' + '7F10284400' + '00417F4000' + '7C04180478' + '7C08040478' + '3844444438' +
  '7C14141408' + '081414187C' + '7C08040408' + '4854545420' + '043F444020' + '3C4040207C' + '1C2040201C' + '3C4030403C' +
  '4428102844' + '0C5050503C' + '4464544C44' + '0008364100' + '00007F0000' + '0041360800' + '0804081008';

const GLYPHS = new Uint8Array(HEX.length / 2);
for (let i = 0; i < GLYPHS.length; i++) GLYPHS[i] = parseInt(HEX.substr(i * 2, 2), 16);

export const FONT_H = 7;
export const CHAR_W = 6; // 5 columns + 1 spacing

/** Render text into a column bitmap: Uint8Array of column bytes (bit 0 = top), 6 columns per char. */
export function textColumns(text) {
  const s = String(text ?? '');
  const cols = new Uint8Array(s.length * CHAR_W);
  for (let c = 0; c < s.length; c++) {
    let code = s.charCodeAt(c);
    if (code < 32 || code > 126) code = 63; // '?'
    const g = (code - 32) * 5;
    for (let k = 0; k < 5; k++) cols[c * CHAR_W + k] = GLYPHS[g + k];
  }
  return cols;
}

// Small built-in sprites for the Image effect. '.' = transparent, letters index the colour table.
const SPRITE_COLORS = { R: [255, 0, 0], G: [0, 200, 40], W: [255, 255, 255], Y: [255, 200, 0], B: [0, 80, 255], O: [255, 110, 0], P: [255, 60, 160], N: [120, 60, 20] };
const SPRITE_ROWS = {
  star: ['....Y....', '....Y....', '...YYY...', 'YYYYYYYYY', '.YYYYYYY.', '..YYYYY..', '..YY.YY..', '.YY...YY.', '.Y.....Y.'],
  heart: ['.RR...RR.', 'RRRR.RRRR', 'RRRRRRRRR', 'RRRRRRRRR', '.RRRRRRR.', '..RRRRR..', '...RRR...', '....R....'],
  tree: ['....Y....', '....G....', '...GGG...', '..GGRGG..', '...GGG...', '..GGGGG..', '.GGBGGGG.', '..GGGGG..', '.GGGGGYG.', 'GGGRGGGGG', '....N....', '....N....'],
  candy: ['..RWR....', '.W...W...', '.R...R...', '.....W...', '.....R...', '.....W...', '.....R...', '.....W...', '.....R...'],
  flake: ['W...W...W', '.W..W..W.', '..W.W.W..', '...WWW...', 'WWWWWWWWW', '...WWW...', '..W.W.W..', '.W..W..W.', 'W...W...W'],
  snowman: ['...NNN...', '..NNNNN..', '...WWW...', '..WNWNW..', '..WWOWW..', '...WWW...', '.WWWWWWW.', 'WWWWNWWWW', 'WWWWWWWWW', 'WWWWNWWWW', '.WWWWWWW.'],
  present: ['...R.R...', '....R....', 'GGGGRGGGG', 'GGGGRGGGG', 'RRRRRRRRR', 'GGGGRGGGG', 'GGGGRGGGG', 'GGGGRGGGG', 'GGGGRGGGG'],
  stocking: ['.WWWWW...', '.RRRRR...', '.RRRRR...', '.RRRRR...', '.RRRRR...', '.RRRRRR..', '.RRRRRRR.', 'RRRRRRRRR', '.RRRRRRR.'],
  bell: ['....Y....', '...YYY...', '..YYYYY..', '..YYYYY..', '..YYYYY..', '.YYYYYYY.', 'YYYYYYYYY', '....R....'],
};

export const SPRITE_NAMES = Object.keys(SPRITE_ROWS);

/** Returns { w, h, rgb: Uint8Array(w*h*3), alpha: Uint8Array(w*h) }. */
export function sprite(name) {
  const rows = SPRITE_ROWS[name] || SPRITE_ROWS.star;
  const h = rows.length;
  const w = rows[0].length;
  const rgb = new Uint8Array(w * h * 3);
  const alpha = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = SPRITE_COLORS[rows[y][x]];
      if (!c) continue;
      const p = y * w + x;
      rgb[p * 3] = c[0]; rgb[p * 3 + 1] = c[1]; rgb[p * 3 + 2] = c[2];
      alpha[p] = 1;
    }
  }
  return { w, h, rgb, alpha };
}

function b64ToBytes(b64) {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  return new Uint8Array(Buffer.from(b64, 'base64'));
}

/** Decode an uploaded picture: { w, h, data: base64 RGB } -> same shape as sprite(). */
export function decodeImage(img) {
  if (!img || typeof img === 'string') return sprite(img || 'star');
  const rgb = b64ToBytes(img.data || '');
  const n = img.w * img.h;
  if (rgb.length < n * 3) return sprite('star');
  const alpha = new Uint8Array(n);
  for (let i = 0; i < n; i++) alpha[i] = rgb[i * 3] + rgb[i * 3 + 1] + rgb[i * 3 + 2] > 24 ? 1 : 0;
  return { w: img.w, h: img.h, rgb, alpha };
}
