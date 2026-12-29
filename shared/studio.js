// The only portable state is a small, versioned recipe. Never accept layers, IDs
// for local saves, device addresses or arbitrary effect parameters from a link.
import { starterScenes } from './compositor.js';

const library = starterScenes();
export const choices = library.map(({ id, name }) => ({ id, name }));
export const initial = { id: 'trimmed-tree', speed: 1, size: 1, sparkle: 0 };
export function decodeRecipe(input) {
  const invalid = () => { throw new Error('This design is invalid or needs a newer TreeMapper.'); };
  if (typeof input !== 'string' || input.length > 96 || !/^1\.[a-z0-9-]+\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(input)) invalid();
  const [, id, rate, scale, glitter] = input.split('.');
  const speed = Number(rate) / 100, size = Number(scale) / 100, sparkle = Number(glitter) / 100;
  if (!library.some(s => s.id === id) || speed < .25 || speed > 3 || size < .5 || size > 2 || sparkle > 1) invalid();
  return { id, speed, size, sparkle };
}

export function encodeRecipe({ id, speed, size, sparkle }) {
  const input = ['1', id, ...[speed, size, sparkle].map(x => Math.round(x * 100))].join('.');
  decodeRecipe(input);
  return input;
}

export function fromRecipe(input) {
  const { id, speed, size, sparkle } = decodeRecipe(input);
  const scene = structuredClone(library.find(s => s.id === id));
  if (sparkle) {
    const glints = structuredClone(library.find(s => s.id === 'color-wheel').layers[1]);
    scene.layers.push({ ...glints, id: 'studio-glints', opacity: sparkle });
  }
  return { ...scene, speed, size };
}

// Only a top-level navigation to the user's local connector. No LAN discovery,
// cross-origin fetches, credentials, query parameters or remote control API.
export function connectorOrigin(value) {
  const str = value.trim();
  const fail = () => { throw new Error('Enter the local HTTPS address printed by TreeMapper, such as https://192.168.1.20:8443'); };
  if (!/^(?:https:\/\/)?(?:localhost|[a-z0-9-]+\.local|\d{1,3}(?:\.\d{1,3}){3})(?::[1-9]\d{0,4})?\/?$/i.test(str)) fail();
  let url;
  try { url = new URL(/^https:/i.test(str) ? str : 'https://' + str); } catch { fail(); }
  const host = url.hostname;
  if (!(host === 'localhost' || host.endsWith('.local') || /^(?:127\.|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host))) fail();
  if (!url.port && !/:443\/?$/.test(str)) url.port = '8443';
  return url.origin;
}
