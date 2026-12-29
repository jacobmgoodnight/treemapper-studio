import { initial, choices, decodeRecipe, encodeRecipe, fromRecipe, connectorOrigin } from './shared/studio.js';
import { preview } from './tree.js';

const $ = selector => document.querySelector(selector);
const tree = preview($('canvas'));
const local = location.pathname === '/studio/' && (() => {
  try { return connectorOrigin(location.origin) === location.origin; } catch { return false; }
})();
const read = key => { try { return localStorage.getItem('tm.studio.' + key); } catch { return null; } };
function write(key, value) {
  try {
    if (value) localStorage.setItem('tm.studio.' + key, value);
    else localStorage.removeItem('tm.studio.' + key);
  } catch { /* Private browsing can block persistence. */ }
}
let timer;
function notify(message) {
  clearTimeout(timer); $('#toast').textContent = message;
  timer = setTimeout(() => { $('#toast').textContent = ''; }, 4200);
}
function info(title, message, link = '') {
  $('#heading').textContent = title; $('#message').textContent = message;
  $('#copy').hidden = !link; $('#copy').value = link; $('#info').showModal();
  if (link) $('#copy').select();
}
let recipe = { ...initial };
const input = location.hash.startsWith('#mix=') ? location.hash.slice(5) : read('mix');
if (input) {
  try { recipe = decodeRecipe(input); } catch (e) { notify(e.message); }
}
const controls = [
  ['speed','Speed',25,300,5], ['size','Size',50,200,5], ['sparkle','Extra sparkle',0,100,5],
];
for (const [key,title,min,max,step] of controls) {
  const label = document.createElement('label');
  label.innerHTML = '<span class="row">' + title + '<output></output></span><input type="range" id="' + key + '" aria-label="' + title + '" min="' + min + '" max="' + max + '" step="' + step + '">';
  $('#controls').append(label);
  $('#' + key).oninput = e => { recipe[key] = e.target.valueAsNumber / 100; update(); };
}
const favorites = [
  ['trimmed-tree','#f45662,#ffdf9d,#48c687'], ['aurora','#54faaa,#4199ed,#af72fa'],
  ['snowfall','#fff,#70abff'], ['gold-rings','#fff6c2,#ed9d3a'],
  ['xmas-helix','#fc4261,#27ce98'], ['color-wheel','#ff788c,#fec673,#67f2c3,#8375ff'],
];
function tile({id,name}, colors) {
  const button = document.createElement('button');
  button.dataset.id = id;
  if (colors) {
    const swatch = document.createElement('span');
    swatch.className = 'swatch'; swatch.style.background = 'linear-gradient(135deg,' + colors + ')';
    button.append(swatch);
  }
  button.append(name); button.onclick = () => { $('#library').close(); select(id); };
  button.setAttribute('aria-current', String(recipe.id === id));
  return button;
}
for (const [id, colors] of favorites) $('#picks').append(tile(choices.find(s => s.id === id), colors));
function select(id) { recipe = { ...initial, id }; update(); }
function update() {
  const code = encodeRecipe(recipe);
  const scene = fromRecipe(code);
  tree.update(scene);
  $('#name').textContent = scene.name;
  for (const [key,,min,max] of controls) {
    const el = $('#' + key);
    el.value = Math.round(recipe[key] * 100);
    el.style.setProperty('--fill', (el.value - min) / (max - min) * 100 + '%');
    el.previousElementSibling.querySelector('output').textContent = key === 'sparkle' ? el.value + '%' : recipe[key].toFixed(2) + '×';
  }
  for (const b of document.querySelectorAll('#picks button')) b.setAttribute('aria-current', String(recipe.id === b.dataset.id));
  write('mix', code);
  if (location.hash) history.replaceState(null, '', location.pathname + location.search);
}
// Following a shared link from an already open Studio tab only changes
// the fragment, so the browser does not boot the app again.
window.addEventListener('hashchange', () => {
  if (!location.hash.startsWith('#mix=')) return;
  try {
    recipe = decodeRecipe(location.hash.slice(5));
    document.querySelector('dialog[open]')?.close();
    update();
  } catch (e) { notify(e.message); }
});
$('#reset').onclick = () => select(recipe.id);
function cycle(delta) { select(choices[(choices.findIndex(s => s.id === recipe.id) + choices.length + delta) % choices.length].id); }
$('#next').onclick = () => cycle(1); $('#prev').onclick = () => cycle(-1);
function library() {
  const q = $('#filter').value.trim().toLowerCase();
  const results = choices.filter(s => s.name.toLowerCase().includes(q));
  $('#list').replaceChildren(...results.map(s => tile(s)));
  if (!results.length) $('#list').textContent = 'No matching scenes.';
}
$('#browse').textContent = 'All ' + choices.length + ' scenes';
$('#browse').onclick = () => { $('#filter').value = ''; library(); $('#library').showModal(); $('#filter').focus(); };
$('#filter').oninput = library;
function playIcon() {
  $('#play').setAttribute('aria-label', tree.playing ? 'Pause preview' : 'Play preview');
  $('#play').innerHTML = '<svg viewBox="0 0 24 24"><path fill="currentColor" d="' +
    (tree.playing ? 'M6 5h3v14H6zM15 5h3v14h-3z' : 'M6 4v16l13-8z') + '"/></svg>';
}
$('#play').onclick = () => { tree.playing = !tree.playing; playIcon(); };
$('#spin').onclick = () => { tree.orbit = !tree.orbit; $('#spin').setAttribute('aria-pressed', String(tree.orbit)); };
$('#front').onclick = () => { if (tree.orbit) $('#spin').click(); tree.front(); };
$('#share').onclick = async () => {
  const code = encodeRecipe(recipe);
  const url = 'https://jacobmgoodnight.github.io/treemapper-studio/#mix=' + code;
  try { await navigator.clipboard.writeText(url); notify('Design link copied'); }
  catch { info('Share design', 'Copy the link to open this design on a device with access to Studio.', url); }
};
$('#load').onclick = () => {
  try { recipe = decodeRecipe($('#code').value.trim().split('#mix=').at(-1)); $('#library').close(); update(); }
  catch (e) { $('#code').setCustomValidity(e.message); $('#code').reportValidity(); }
};
$('#code').oninput = () => $('#code').setCustomValidity('');
$('#connect').onclick = () => {
  $('#host').value = local ? location.origin : read('host') || '';
  $('#remember').checked = !!read('host');
  $('#error').textContent = ''; $('#bridge').showModal();
};
$('#remember').onchange = () => { if (!$('#remember').checked) write('host', null); };
$('#send').onsubmit = e => {
  e.preventDefault();
  try {
    const origin = connectorOrigin($('#host').value);
    write('host', $('#remember').checked ? origin : null);
    location.assign(origin + '/#studio=' + encodeRecipe(recipe));
  } catch (err) { $('#error').textContent = err.message; }
};

let promptInstall;
window.addEventListener('beforeinstallprompt', e => { e.preventDefault(); promptInstall = e; });
$('#install').onclick = async () => {
  if (promptInstall) { await promptInstall.prompt(); promptInstall = null; return; }
  info('Install Studio', 'On iPhone or iPad, open Studio in Safari and choose Share, then Add to Home Screen. On Android or desktop, look for Install app or Add to Home Screen in your browser menu.');
};
if (matchMedia('(display-mode: standalone)').matches || navigator.standalone) $('#install').hidden = true;
if (location.pathname !== '/studio/' && 'serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => notify('Offline mode unavailable in this browser.'));
playIcon(); update();
