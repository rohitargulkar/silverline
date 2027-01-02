// Silverline UI: Library + Develop modules, panels, shortcuts, export and the AI object edit.
import { Pipeline } from './gl.js';
import { defaults, clone, wbMultipliers, curveLUT, HSL_BANDS, PRESET_KEYS, BUILTIN_PRESETS } from './settings.js';
import { maskBBox, chooseRegion, alignAndMatch, featherMask, binarize, canvasFromPixels, pngBase64, b64ToBlob } from './ai.js';
import { analysisSize, rasterPolys, fieldFrom, fieldToCanvas, coverage, refine, pickInstances } from './masks.js';
import { runAutoEdit } from './autoedit.js';

import { icon } from './icons.js';
const sl = window.sl;
const $ = (s, el = document) => el.querySelector(s);
// Shortcut labels: Mac symbols on the Mac, Ctrl / Shift / Alt on Windows (the keys work either way).
const IS_WIN = /Win/i.test(navigator.platform);
const keys = (s) => (IS_WIN && typeof s === 'string'
  ? s.replace(/⇧⌘/g, 'Ctrl+Shift+').replace(/⌘⇧/g, 'Ctrl+Shift+').replace(/⌘/g, 'Ctrl+').replace(/⇧/g, 'Shift+').replace(/⌥/g, 'Alt').replace(/\bReturn\b/g, 'Enter')
  : s);
const el = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v; else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (k === 'html') e.innerHTML = keys(v);
    else e.setAttribute(k, keys(v));
  }
  for (const c of kids.flat()) if (c != null) e.append(c.nodeType ? c : document.createTextNode(keys(String(c))));
  return e;
};
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// ---------------- app state ----------------
const S = {
  state: null, folder: null, photos: [], cur: -1, selected: new Set(),
  module: 'library', libView: 'grid', filter: 'all',
  dev: null, tool: null, before: false, split: false, zoom: 'fit', pan: { x: 0, y: 0 },
  presets: [], clipboard: null, brush: { size: 60, erase: false, feather: 30 }, mbrush: { size: 80, feather: 50, flow: 100, erase: false }, aiBusy: false, aiJob: null, selMask: null, maskShow: true, hslTab: 'hue',
};
let pipeline, openToken = 0;
const app = $('#app'), viewer = $('#viewer'), glCanvas = $('#gl'), overlay = $('#overlay');
const octx = overlay.getContext('2d');

// ---------------- toast / status ----------------
let toastTimer;
function toast(msg, ms = 2600) { const t = $('#toast'); t.textContent = keys(msg); t.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms); }
let statusTimer;
function status(msg) {
  clearTimeout(statusTimer);
  $('#status').textContent = msg || '';
  if (msg && !msg.endsWith('…')) statusTimer = setTimeout(() => status(''), 4500);
}
// Background work (AI edits, mask finding) shown in the top bar; nothing else is blocked.
function renderJobsPill() {
  let p = $('#jobs');
  if (!p) { p = el('div', { id: 'jobs' }); $('#status').after(p); }
  const parts = [];
  if (S.aiJob) parts.push(`AI edit on ${S.aiJob.name}`);
  if (S.autoJob) parts.push(`Auto edit on ${S.autoJob.name}`);
  for (const j of maskJobs) parts.push(`Finding ${j.label.toLowerCase()}`);
  p.textContent = parts.length ? '● ' + parts.join(' · ') + '…' : '';
  p.hidden = !parts.length;
}
const cleanErr = (e) => String(e?.message || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

// ---------------- photos & library ----------------
const thumbQueue = []; let thumbBusy = 0;
function queueThumb(ph, img) {
  if (ph.thumbURL) { img.src = ph.thumbURL; return; }
  thumbQueue.push({ ph, img }); pumpThumbs();
}
function pumpThumbs() {
  while (thumbBusy < 4 && thumbQueue.length) {
    const { ph, img } = thumbQueue.shift();
    thumbBusy++;
    const p = ph.editedThumb ? Promise.resolve(ph.editedThumb) : sl.thumb(ph.file);
    p.then((t) => { ph.thumbURL = sl.fileURL(t) + '&v=' + (ph.thumbV || 0); document.querySelectorAll(`img[data-file="${CSS.escape(ph.file)}"]`).forEach((i) => (i.src = ph.thumbURL)); })
      .catch(() => {}).finally(() => { thumbBusy--; pumpThumbs(); });
  }
}

async function openFolder(folder) {
  S.folder = folder;
  S.filter = 'all';
  ++openToken;
  S.dev = null;
  S.tool = null;
  viewer.classList.remove('tool-wb', 'tool-brush', 'zoomed');
  S.before = S.split = false; viewer.classList.remove('before');
  viewer.classList.remove('split');
  S.photos = folder ? await sl.listFolder(folder) : [];
  S.selected.clear();
  S.cur = S.photos.length ? 0 : -1;
  await sl.setState({ lastFolder: folder });
  app.classList.toggle('no-photos', !S.photos.length);
  if (!S.photos.length) setLibView('grid');
  $('#empty-msg h1').textContent = folder ? 'No RAW photos in this folder' : 'Bring in your photos';
  renderLeft(); renderGrid(); renderStrip(); renderRight(); renderToolbar();
  $('#center').classList.toggle('empty', !S.photos.length);
  viewer.classList.toggle('empty', !S.photos.length);
  if (S.cur >= 0 && (S.module === 'develop' || S.libView === 'loupe')) openPhoto(S.cur);
  if (S.module === 'library' && S.libView === 'grid') status('');
}

async function importFolder() {
  try { const r = await sl.pickFolder(); if (r) await afterImport(r); }
  catch (e) { toast(String(e.message || e).replace(/^.*Error: /, ''), 4000); }
}

// results: one { folder, file } per imported folder or photo. Shows the last folder and
// selects the photos that were picked in it.
async function afterImport(results) {
  results = [].concat(results).flat().filter(Boolean);
  if (!results.length) return;
  const folder = results[results.length - 1].folder;
  S.state = await sl.getState();
  await openFolder(folder);
  const idx = results.filter((r) => r.file && r.folder === folder).map((r) => S.photos.findIndex((ph) => ph.file === r.file)).filter((i) => i >= 0);
  if (idx.length) {
    S.selected.clear();
    selectPhoto(idx[0], {});
    for (const i of idx.slice(1)) selectPhoto(i, { metaKey: true });
  }
  const n = results.length, copied = results.filter((r) => r.copied).length;
  const other = new Set(results.map((r) => r.folder)).size - 1;
  toast(`${n} photo${n > 1 ? 's' : ''} imported` + (copied ? ` – copied to Pictures › Silverline, safe to unplug the card` : ' – already in Pictures › Silverline') +
    (other > 0 ? ` (${other} other date folder${other > 1 ? 's' : ''} on the left)` : ''), 4500);
}

// Drag a folder or RAW/DNG files onto the window to import them.
document.addEventListener('dragover', (e) => { e.preventDefault(); });
document.addEventListener('drop', async (e) => {
  e.preventDefault();
  const files = [...(e.dataTransfer?.files || [])];
  const done = [];
  for (const f of files) {
    try { done.push(...await sl.addPath(sl.pathForFile(f))); } catch (err) { status(String(err.message || err).replace(/^.*Error: /, '')); }
  }
  if (done.length) await afterImport(done);
});

function visible() {
  return S.photos.map((ph, i) => ({ ph, i })).filter(({ ph }) => {
    if (S.filter === 'picked') return ph.flag === 1;
    if (S.filter === 'unflagged') return ph.flag === 0;
    if (S.filter === 'rejected') return ph.flag === -1;
    if (S.filter.startsWith('r')) return ph.rating >= +S.filter.slice(1);
    return true;
  });
}

const starsHTML = (n) => '★'.repeat(n) + `<span class="off">${'★'.repeat(5 - n)}</span>`;
const flagHTML = (f) => (f === 1 ? '<span class="flag-pick">⚑</span>' : f === -1 ? '<span class="flag-rej">✕</span>' : '');

function renderGrid() {
  const g = $('#grid'); g.innerHTML = '';
  if (S.photos.length && !visible().length) {
    g.append(el('div', { class: 'no-results' }, 'No photos match this filter.',
      el('button', { onclick: () => filterBy('all') }, 'Show All Photos')));
  }
  for (const { ph, i } of visible()) {
    const img = el('img', { 'data-file': ph.file, draggable: 'false' });
    const cell = el('div', { class: 'cell' + (i === S.cur ? ' cur' : '') + (S.selected.has(i) ? ' sel' : '') + (ph.flag === -1 ? ' rejected' : ''), 'data-i': i },
      el('div', { class: 'im' }, img),
      el('div', { class: 'meta' }, el('span', { class: 'name' }, ph.name), el('span', { html: (ph.edited ? '<span class="badge">◐</span> ' : '') + flagHTML(ph.flag) })),
      el('div', { class: 'stars', html: starsHTML(ph.rating) }));
    cell.addEventListener('mousedown', (e) => selectPhoto(i, e));
    cell.addEventListener('dblclick', () => { setLibView('loupe'); });
    g.append(cell);
    queueThumb(ph, img);
  }
}

function renderStrip() {
  const s = $('#strip'); s.innerHTML = '';
  for (const { ph, i } of visible()) {
    const img = el('img', { 'data-file': ph.file, draggable: 'false' });
    const c = el('div', { class: 'fs' + (i === S.cur ? ' cur' : '') + (S.selected.has(i) ? ' sel' : ''), 'data-i': i }, img,
      el('span', { class: 'r' }, ph.rating ? '★'.repeat(ph.rating) : ''), el('span', { class: 'f', html: flagHTML(ph.flag) }));
    c.addEventListener('mousedown', (e) => selectPhoto(i, e));
    c.addEventListener('dblclick', () => setModule('develop'));
    s.append(c);
    queueThumb(ph, img);
  }
  const cur = s.querySelector('.cur'); if (cur) cur.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function markSelection() {
  document.querySelectorAll('.cell, .fs').forEach((c) => {
    const i = +c.dataset.i;
    c.classList.toggle('cur', i === S.cur); c.classList.toggle('sel', S.selected.has(i));
  });
  const cur = $('#strip .cur'); if (cur) cur.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const gc = $('#grid .cur'); if (gc && S.module === 'library') gc.scrollIntoView({ block: 'nearest' });
}

function selectPhoto(i, e) {
  if (e && (e.metaKey || e.ctrlKey)) { S.selected.has(i) ? S.selected.delete(i) : S.selected.add(i); if (!S.selected.size) S.selected.add(i); }
  else if (e && e.shiftKey && S.cur >= 0) { const [a, b] = [Math.min(S.cur, i), Math.max(S.cur, i)]; S.selected.clear(); for (let k = a; k <= b; k++) S.selected.add(k); }
  else { S.selected.clear(); S.selected.add(i); }
  const changed = S.cur !== i; S.cur = i;
  markSelection(); renderRight(); renderToolbar();
  if (changed && (S.module === 'develop' || S.libView === 'loupe')) openPhoto(i);
}

function step(d) {
  const v = visible(); if (!v.length) return;
  let k = v.findIndex((x) => x.i === S.cur); k = clamp(k + d, 0, v.length - 1);
  selectPhoto(v[k].i);
}

async function setRating(n) { for (const i of targets()) { S.photos[i].rating = n; await sl.writeSidecar(S.photos[i].file, { rating: n }); } refreshMarks(); toast(n ? `Rated ${'★'.repeat(n)}` : 'Rating cleared', 900); }
async function setFlag(f) { for (const i of targets()) { S.photos[i].flag = f; await sl.writeSidecar(S.photos[i].file, { flag: f }); } refreshMarks(); toast(f === 1 ? 'Flagged as pick' : f === -1 ? 'Rejected' : 'Unflagged', 900); }
function targets() { return S.module === 'library' && S.selected.size > 1 ? [...S.selected] : (S.cur >= 0 ? [S.cur] : []); }
function refreshMarks() {
  if (S.module === 'library') {
    if (S.cur >= 0 && S.filter !== 'all' && !visible().some(x => x.i === S.cur)) return filterBy(S.filter);
    renderLeft(); renderRight();
  }
  renderGrid(); renderStrip(); renderToolbar();
}

function filterBy(value) {
  S.filter = value;
  const matches = visible();
  if (!matches.some(x => x.i === S.cur)) {
    S.selected.clear();
    if (matches.length) selectPhoto(matches[0].i);
    else { S.cur = -1; setLibView('grid'); }
  } else {
    const keep = new Set(matches.map(x => x.i));
    S.selected = new Set([...S.selected].filter(i => keep.has(i)));
  }
  refreshMarks();
}

// ---------------- modules ----------------
function setModule(m) {
  if (m === 'develop' && S.cur < 0) return toast('Select a photo first');
  S.module = m;
  app.classList.toggle('mod-library', m === 'library');
  app.classList.toggle('mod-develop', m === 'develop');
  document.querySelectorAll('#modules button').forEach((b) => b.classList.toggle('on', b.dataset.mod === m));
  if (m === 'library') {
    if (S.filter !== 'all' && !visible().some(x => x.i === S.cur)) S.filter = 'all';
    setTool(null); app.classList.toggle('lib-grid', S.libView === 'grid'); }
  else app.classList.remove('lib-grid');
  renderLeft(); renderRight(); renderToolbar();
  if ((m === 'develop' || S.libView === 'loupe') && S.cur >= 0 && (!S.dev || S.dev.file !== S.photos[S.cur].file)) openPhoto(S.cur);
  resize();
}
function setLibView(v) {
  if (v === 'loupe' && S.cur < 0) return;
  S.libView = v;
  if (S.module !== 'library') setModule('library');
  app.classList.toggle('lib-grid', v === 'grid');
  if (v === 'loupe' && S.cur >= 0 && (!S.dev || S.dev.file !== S.photos[S.cur].file)) openPhoto(S.cur);
  renderToolbar(); resize();
  if (v === 'grid') { renderGrid(); }
}

// ---------------- develop: open photo ----------------
function mergeSettings(base, saved) {
  const s = { ...base, ...saved };
  s.hsl = { ...base.hsl, ...(saved.hsl || {}) };
  s.crop = { ...base.crop, ...(saved.crop || {}) };
  s.layers = saved.layers || [];
  s.masks = saved.masks || [];
  return s;
}

async function openPhoto(i) {
  const ph = S.photos[i]; if (!ph) return;
  const token = ++openToken;
  status(`Opening ${ph.name}…`);
  try {
    const [info, side] = await Promise.all([sl.info(ph.file), sl.readSidecar(ph.file)]);
    if (token !== openToken) return;
    const base = defaults(info);
    const settings = mergeSettings(base, side.settings || {});
    let history = Array.isArray(side.history) && side.history.length ? side.history : [{ label: 'Import', settings: clone(settings) }];
    let hIndex = Number.isInteger(side.hIndex) ? clamp(side.hIndex, 0, history.length - 1) : history.length - 1;
    S.dev = { file: ph.file, photo: ph, info, base, settings, history, hIndex, nrKey: null, fullKey: null, previewSize: null };
    pipeline.dropSource('full');
    S.zoom = 'fit'; S.pan = { x: 0, y: 0 }; viewer.classList.remove('zoomed');
    await loadPreview(token);
    if (token !== openToken) return;
    await ensureLayers(settings.layers);
    await ensureLocalMasks(settings.masks);
    if (!settings.masks.some((m) => m.id === S.selMask)) S.selMask = null;
    resetMask();
    renderLeft(); renderRight(); renderToolbar();
    requestRender();
    status('');
  } catch (e) {
    status(''); toast('Could not open: ' + e.message, 5000);
  }
}

function describe(info) {
  const parts = [];
  if (info.model) parts.push(info.model);
  if (info.exposureTime) parts.push(info.exposureTime >= 1 ? `${info.exposureTime}s` : `1/${Math.round(1 / info.exposureTime)}s`);
  if (info.fNumber) parts.push(`f/${info.fNumber}`);
  if (info.iso) parts.push(`ISO ${info.iso}`);
  if (info.focalLength) parts.push(`${info.focalLength}mm`);
  return parts.join('  ');
}

async function fetchBuffer(p) { const r = await fetch(sl.fileURL(p)); if (!r.ok) throw new Error('read failed'); return r.arrayBuffer(); }

async function loadPreview(token = openToken) {
  const d = S.dev, key = `${d.settings.lumaNR}|${d.settings.colorNR}`;
  if (d.nrKey === key && pipeline.src.preview) return;
  const p = await sl.decode(d.file, 2560, d.settings.lumaNR / 100, d.settings.colorNR / 100);
  const buf = await fetchBuffer(p);
  if (token !== openToken) return;
  d.previewSize = pipeline.loadSource('preview', buf);
  d.nrKey = key;
}

async function ensureFull() {
  const d = S.dev, key = `${d.file}|${d.settings.lumaNR}|${d.settings.colorNR}`;
  if (d.fullKey === key && pipeline.src.full) return pipeline.src.full;
  status('Loading full resolution…');
  const p = await sl.decode(d.file, 0, d.settings.lumaNR / 100, d.settings.colorNR / 100);
  const buf = await fetchBuffer(p);
  if (S.dev !== d) throw new Error('photo changed');
  pipeline.loadSource('full', buf);
  d.fullKey = key;
  status(`${d.photo.name}  ·  ${describe(d.info)}`);
  return pipeline.src.full;
}

async function loadImageBitmap(path) {
  const r = await fetch(sl.fileURL(path));
  return createImageBitmap(await r.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
}
const maskFileLoaded = new Map();   // mask id -> file its texture came from
async function ensureLocalMasks(masks) {
  for (const m of masks || []) {
    if (m.kind === 'luminance') continue;
    if (pipeline.hasLocalMask(m.id) && (maskFileLoaded.get(m.id) ?? m.file) === m.file) continue;
    try { pipeline.setLocalMask(m.id, await loadImageBitmap(m.file)); maskFileLoaded.set(m.id, m.file); if (mEdit && mEdit.id === m.id) mEdit = null; }
    catch { toast('A mask file is missing: ' + m.label); }
  }
}
async function ensureLayers(layers) {
  for (const l of layers || []) {
    if (pipeline.hasLayer(l.id)) continue;
    try { pipeline.setLayerTextures(l.id, await loadImageBitmap(l.image), await loadImageBitmap(l.mask)); }
    catch { toast('An AI layer file is missing: ' + l.prompt); }
  }
}

// ---------------- history ----------------
let saveTimer, thumbTimer;
function commit(label) {
  const d = S.dev; if (!d) return;
  d.history = d.history.slice(0, d.hIndex + 1);
  d.history.push({ label, settings: clone(d.settings) });
  if (d.history.length > 120) d.history.splice(1, d.history.length - 120);
  d.hIndex = d.history.length - 1;
  renderHistory(); saveSoon();
}
function saveSoon() {
  const d = S.dev; clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const edited = JSON.stringify({ ...d.settings }) !== JSON.stringify(d.base);
    sl.writeSidecar(d.file, { settings: d.settings, history: d.history, hIndex: d.hIndex });
    d.photo.edited = edited;
  }, 300);
  clearTimeout(thumbTimer);
  thumbTimer = setTimeout(() => updateThumb(d), 1500);
}
async function updateThumb(d) {
  if (S.dev !== d || !pipeline.src.preview) return;
  const ps = d.previewSize, cr = d.settings.crop;
  const cw = cr.w * ps.w, ch = cr.h * ps.h, k = 640 / Math.max(cw, ch);
  const W = Math.round(cw * k), H = Math.round(ch * k);
  const px = pipeline.renderOffscreen({ kind: 'preview', settings: d.settings, info: d.info }, W, H, 8);
  const c = canvasFromPixels(px, W, H);
  const b64 = c.toDataURL('image/jpeg', 0.85).split(',')[1];
  const p = await sl.saveThumb(d.file, b64);
  d.photo.editedThumb = p; d.photo.thumbV = (d.photo.thumbV || 0) + 1; d.photo.thumbURL = null;
  document.querySelectorAll(`img[data-file="${CSS.escape(d.file)}"]`).forEach((i) => (i.src = sl.fileURL(p) + '&v=' + d.photo.thumbV));
  requestRender();
}
async function gotoHistory(i) {
  const d = S.dev; if (!d || i < 0 || i >= d.history.length) return;
  d.hIndex = i; d.settings = clone(d.history[i].settings);
  await afterSettingsReplaced();
  renderHistory(); saveSoon();
}
async function afterSettingsReplaced() {
  syncControls(); requestRender();
  await ensureLayers(S.dev.settings.layers); pipeline.invalidateComposite();
  S.dev.settings.masks ??= [];
  await ensureLocalMasks(S.dev.settings.masks);
  if (!S.dev.settings.masks.some((m) => m.id === S.selMask)) S.selMask = null;
  renderMasksPanel();
  const key = `${S.dev.settings.lumaNR}|${S.dev.settings.colorNR}`;
  if (key !== S.dev.nrKey) { await loadPreview(); S.dev.fullKey = null; }
  renderAiLayers(); requestRender();
}
const undo = () => S.dev && gotoHistory(S.dev.hIndex - 1);
const redo = () => S.dev && gotoHistory(S.dev.hIndex + 1);

// ---------------- rendering ----------------
let renderPending = false, histTimer = 0;
function requestRender() { if (!renderPending) { renderPending = true; requestAnimationFrame(draw); } }

function resize() {
  const dpr = window.devicePixelRatio || 1, r = viewer.getBoundingClientRect();
  for (const c of [glCanvas, overlay]) { c.width = Math.max(1, Math.round(r.width * dpr)); c.height = Math.max(1, Math.round(r.height * dpr)); }
  requestRender();
}
window.addEventListener('resize', resize);
new ResizeObserver(resize).observe(viewer);

function viewCrop() {
  const c = S.dev.settings.crop;
  return S.tool === 'crop' ? { x: 0, y: 0, w: 1, h: 1, angle: c.angle } : c;
}
function fullDims() {
  const ps = S.dev.previewSize, info = S.dev.info;
  const long = Math.max(info.rawWidth || info.width || ps.w, info.rawHeight || info.height || ps.h);
  const k = long / Math.max(ps.w, ps.h);
  return { w: Math.round(ps.w * k), h: Math.round(ps.h * k) };
}
// Zoom: S.zoom is 'fit', '1:1' or 'custom' (pinch), with S.zoomScale = canvas px per full-size px.
function fitScale() {
  const W = glCanvas.width, H = glCanvas.height, dpr = window.devicePixelRatio || 1;
  const cr = viewCrop(), f = fullDims(), m = 24 * dpr;
  return Math.min((W - 2 * m) / (cr.w * f.w), (H - 2 * m) / (cr.h * f.h));
}
function zoomScale() {
  if (S.tool === 'crop' || S.zoom === 'fit') return fitScale();
  return S.zoom === '1:1' ? 1 : S.zoomScale;
}
// Where the (cropped) image sits on the canvas, in canvas pixels.
function imgRect() {
  const W = glCanvas.width, H = glCanvas.height;
  const cr = viewCrop(), f = fullDims(), k = zoomScale();
  const w = cr.w * f.w * k, h = cr.h * f.h * k;
  if (S.tool === 'crop') return { x: (W - w) / 2, y: (H - h) / 2, w, h };
  // Bigger than the view: it keeps covering it. Smaller: it can move until it touches an edge.
  const lim = (view, size) => Math.abs(size - view) / 2;
  S.pan.x = Math.max(-lim(W, w), Math.min(lim(W, w), S.pan.x));
  S.pan.y = Math.max(-lim(H, h), Math.min(lim(H, h), S.pan.y));
  return { x: (W - w) / 2 + S.pan.x, y: (H - h) / 2 + S.pan.y, w, h };
}
// Zoom to scale k (or 'fit' / '1:1') keeping the canvas point x,y on the same spot of the photo.
function setZoom(mode, k, x, y) {
  const r = imgRect(), u = (x - r.x) / r.w, v = (y - r.y) / r.h;
  S.zoom = mode; if (mode === 'custom') S.zoomScale = k;
  if (mode === 'fit') S.pan = { x: 0, y: 0 };
  else {
    const W = glCanvas.width, H = glCanvas.height, cr = viewCrop(), f = fullDims(), s = zoomScale();
    const w = cr.w * f.w * s, h = cr.h * f.h * s;
    S.pan = { x: x - u * w - (W - w) / 2, y: y - v * h - (H - h) / 2 };
  }
  viewer.classList.toggle('zoomed', S.zoom !== 'fit');
  if (zoomScale() > (S.dev.previewSize.w / fullDims().w) * 1.05) ensureFull().then(requestRender).catch(() => {});
  requestRender(); renderToolbar();
}

function draw() {
  renderPending = false;
  if (!S.dev || !pipeline.src.preview) { octx.clearRect(0, 0, overlay.width, overlay.height); return; }
  if (S.module === 'library' && S.libView === 'grid') return;
  const d = S.dev, r = imgRect();
  const kind = pipeline.src.full && S.tool !== 'crop' && zoomScale() > (d.previewSize.w / fullDims().w) * 1.05 ? 'full' : 'preview';
  const src = pipeline.src[kind];
  const sharpenScale = Math.max(1, (viewCrop().w * src.w) / r.w);
  const o = { kind, bg: [0.082, 0.082, 0.09], settings: d.settings, info: d.info, imgRect: r, cropOverride: S.tool === 'crop' ? viewCrop() : null,
    showMask: S.tool === 'brush' || S.maskDirty, showLocal: S.maskShow && S.tool !== 'brush' ? S.selMask : null, sharpenScale, before: S.before && !S.split, split: S.split ? 0.5 : null, clip: S.clip || 0 };
  pipeline.render(o);
  drawOverlay(r);
  clearTimeout(histTimer);
  histTimer = setTimeout(drawHistogram, 120);
}

// ---------------- overlay: crop frame, brush cursor ----------------
let pointer = null;
// Rule of thirds (and a fine grid while rotating, to line up horizons), like Lightroom.
let rotatingUntil = 0, gridTimer = null;
function showRotateGrid() {
  rotatingUntil = performance.now() + 900;
  clearTimeout(gridTimer); gridTimer = setTimeout(requestRender, 950);
}
function drawThirds(x, y, w, h, dpr, fine) {
  const lines = (n) => { octx.beginPath(); for (let k = 1; k < n; k++) { octx.moveTo(x + (w * k) / n, y); octx.lineTo(x + (w * k) / n, y + h); octx.moveTo(x, y + (h * k) / n); octx.lineTo(x + w, y + (h * k) / n); } octx.stroke(); };
  if (fine) { octx.strokeStyle = 'rgba(255,255,255,0.22)'; octx.lineWidth = 1; lines(9); }
  octx.strokeStyle = 'rgba(0,0,0,0.35)'; octx.lineWidth = 2.5 * dpr; lines(3);
  octx.strokeStyle = 'rgba(255,255,255,0.8)'; octx.lineWidth = 1 * dpr; lines(3);
}
function drawOverlay(r) {
  octx.clearRect(0, 0, overlay.width, overlay.height);
  const dpr = window.devicePixelRatio || 1;
  if (S.tool === 'crop') {
    const c = S.dev.settings.crop;
    const x = r.x + c.x * r.w, y = r.y + c.y * r.h, w = c.w * r.w, h = c.h * r.h;
    octx.fillStyle = 'rgba(0,0,0,0.55)';
    octx.beginPath(); octx.rect(0, 0, overlay.width, overlay.height); octx.rect(x, y, w, h); octx.fill('evenodd');
    drawThirds(x, y, w, h, dpr, performance.now() < rotatingUntil);
    octx.strokeStyle = '#fff'; octx.lineWidth = 1.5 * dpr; octx.strokeRect(x, y, w, h);
    const L = 16 * dpr; octx.lineWidth = 4 * dpr;
    for (const [cx, cy, sx, sy] of [[x, y, 1, 1], [x + w, y, -1, 1], [x, y + h, 1, -1], [x + w, y + h, -1, -1]]) {
      octx.beginPath(); octx.moveTo(cx, cy + sy * L); octx.lineTo(cx, cy); octx.lineTo(cx + sx * L, cy); octx.stroke();
    }
  }
  // Rotating outside the crop tool: the grid over the whole (cropped) photo.
  if (S.tool !== 'crop' && performance.now() < rotatingUntil) drawThirds(r.x, r.y, r.w, r.h, dpr, true);
  if (S.tool === 'mbrush' && pointer) {
    const R = S.mbrush.size * dpr / 2;
    octx.strokeStyle = '#fff'; octx.lineWidth = 1.5 * dpr; octx.beginPath(); octx.arc(pointer.x, pointer.y, R, 0, Math.PI * 2); octx.stroke();
    octx.strokeStyle = '#000'; octx.lineWidth = 1 * dpr; octx.beginPath(); octx.arc(pointer.x, pointer.y, R + 1.5 * dpr, 0, Math.PI * 2); octx.stroke();
    if (S.mbrush.feather > 0) { octx.setLineDash([4 * dpr, 4 * dpr]); octx.strokeStyle = 'rgba(255,255,255,0.8)'; octx.beginPath(); octx.arc(pointer.x, pointer.y, Math.max(1, R * (1 - S.mbrush.feather / 100)), 0, Math.PI * 2); octx.stroke(); octx.setLineDash([]); }
    // + or − in the middle
    octx.strokeStyle = '#fff'; octx.lineWidth = 1.5 * dpr; const q = 4 * dpr; octx.beginPath(); octx.moveTo(pointer.x - q, pointer.y); octx.lineTo(pointer.x + q, pointer.y);
    if (!S.mbrush.erase) { octx.moveTo(pointer.x, pointer.y - q); octx.lineTo(pointer.x, pointer.y + q); } octx.stroke();
  }
  if (S.tool === 'brush' && pointer) {
    octx.strokeStyle = '#fff'; octx.lineWidth = 1.5 * dpr;
    octx.beginPath(); octx.arc(pointer.x, pointer.y, S.brush.size * dpr / 2, 0, Math.PI * 2); octx.stroke();
    octx.strokeStyle = '#000'; octx.lineWidth = 1 * dpr;
    octx.beginPath(); octx.arc(pointer.x, pointer.y, S.brush.size * dpr / 2 + 1.5 * dpr, 0, Math.PI * 2); octx.stroke();
    if (S.brush.feather > 0) { // inner ring: where the soft edge ends
      octx.setLineDash([4 * dpr, 4 * dpr]); octx.strokeStyle = 'rgba(255,255,255,0.8)';
      octx.beginPath(); octx.arc(pointer.x, pointer.y, Math.max(1, S.brush.size * dpr / 2 * (1 - S.brush.feather / 100)), 0, Math.PI * 2); octx.stroke();
      octx.setLineDash([]);
    }
  }
}

// canvas px -> crop-frame position p (0..1 of straightened frame) and source position s (0..1 of photo)
function aspectSrc() { const ps = S.dev.previewSize; return ps.w / ps.h; }
function pToS(p, angleDeg) {
  const A = aspectSrc(), a = angleDeg * Math.PI / 180, qx = (p[0] - 0.5) * A, qy = p[1] - 0.5;
  const cs = Math.cos(a), sn = Math.sin(a);
  return [(cs * qx + sn * qy) / A + 0.5, (-sn * qx + cs * qy) + 0.5];
}
function canvasToP(x, y) { const r = imgRect(), c = viewCrop(); return [c.x + ((x - r.x) / r.w) * c.w, c.y + ((y - r.y) / r.h) * c.h]; }
function canvasToS(x, y) { return pToS(canvasToP(x, y), viewCrop().angle || 0); }
function cropValid(c) {
  for (const p of [[c.x, c.y], [c.x + c.w, c.y], [c.x, c.y + c.h], [c.x + c.w, c.y + c.h]]) {
    const s = pToS(p, c.angle || 0);
    if (s[0] < -1e-4 || s[0] > 1.0001 || s[1] < -1e-4 || s[1] > 1.0001) return false;
  }
  return c.w > 0.01 && c.h > 0.01;
}
function shrinkToFit(c) {
  if (cropValid(c)) return c;
  const cx = c.x + c.w / 2, cy = c.y + c.h / 2;
  let lo = 0, hi = 1;
  for (let k = 0; k < 30; k++) {
    const m = (lo + hi) / 2, t = { ...c, w: c.w * m, h: c.h * m, x: cx - (c.w * m) / 2, y: cy - (c.h * m) / 2 };
    if (cropValid(t)) lo = m; else hi = m;
  }
  // also try centring
  const m = lo, t = { ...c, w: c.w * m, h: c.h * m, x: cx - (c.w * m) / 2, y: cy - (c.h * m) / 2 };
  return cropValid(t) ? t : { ...c, x: 0.5 - (c.w * m) / 2, y: 0.5 - (c.h * m) / 2, w: c.w * m, h: c.h * m };
}
// When rotating: the biggest crop with the same shape that still fits inside the photo.
// Keeps the crop where you put it, unless centring it lets it be clearly bigger.
function biggestCrop(c) {
  const ratio = c.w / c.h;
  const fit = (cx, cy) => {
    let lo = 0, hi = Math.min(1 / c.w, 1 / c.h);   // scale factor: up to the whole photo
    const at = (m) => { const w = c.w * m, h = w / ratio; return { ...c, w, h, x: cx - w / 2, y: cy - h / 2 }; };
    const ok = (m) => { const t = at(m); return cropValid(t) && t.x >= -1e-4 && t.y >= -1e-4 && t.x + t.w <= 1.0001 && t.y + t.h <= 1.0001; };
    lo = 0.02 / Math.min(c.w, c.h); if (!ok(lo)) return null;
    for (let k = 0; k < 32; k++) { const m = (lo + hi) / 2; if (ok(m)) lo = m; else hi = m; }
    return at(lo);
  };
  const here = fit(c.x + c.w / 2, c.y + c.h / 2), mid = fit(0.5, 0.5);
  if (!here) return mid || c;
  return mid && mid.w > here.w * 1.1 ? mid : here;
}
const ASPECTS = { original: null, free: 0, '1:1': 1, '4:5': 4 / 5, '5:4': 5 / 4, '3:2': 3 / 2, '2:3': 2 / 3, '16:9': 16 / 9, '9:16': 9 / 16 };
function cropRatio(c) {
  const a = ASPECTS[c.aspect];
  if (a === 0) return 0;
  return a == null ? aspectSrc() : a; // pixel ratio w/h
}
function applyAspect(c) {
  const R = cropRatio(c); if (!R) return c;
  const A = aspectSrc(); // normalised: w*A / h = R  -> w = R*h/A
  const cx = c.x + c.w / 2, cy = c.y + c.h / 2;
  let w = c.w, h = (w * A) / R;
  if (h > 1) { h = 1; w = (R * h) / A; }
  return shrinkToFit({ ...c, w, h, x: clamp(cx - w / 2, 0, 1 - w), y: clamp(cy - h / 2, 0, 1 - h) });
}

let drag = null;
overlay.addEventListener('pointerdown', (e) => {
  if (!S.dev) return;
  overlay.setPointerCapture(e.pointerId);
  const dpr = window.devicePixelRatio || 1, x = e.offsetX * dpr, y = e.offsetY * dpr;
  // Hold Space: the hand tool, whatever tool is active (like Lightroom).
  if (spaceDown) { if (S.tool !== 'crop') drag = { kind: 'pan', x, y, pan: { ...S.pan }, moved: false }; return; }
  if (S.tool === 'crop') {
    const r = imgRect(), c = S.dev.settings.crop;
    const X = r.x + c.x * r.w, Y = r.y + c.y * r.h, Wd = c.w * r.w, Hd = c.h * r.h, tol = 14 * dpr;
    const near = (a, b) => Math.abs(a - b) < tol;
    const edges = { l: near(x, X), r: near(x, X + Wd), t: near(y, Y), b: near(y, Y + Hd) };
    const inY = y > Y - tol && y < Y + Hd + tol, inX = x > X - tol && x < X + Wd + tol;
    const mode = (edges.l || edges.r || edges.t || edges.b) && inX && inY ? edges : null;
    drag = { kind: 'crop', start: canvasToP(x, y), orig: { ...c }, edges: mode, inside: x > X && x < X + Wd && y > Y && y < Y + Hd };
  } else if (S.tool === 'wb') {
    pickWhiteBalance(canvasToS(x, y));
  } else if (S.tool === 'lumpick') {
    const v = brightnessAt(canvasToS(x, y)), m = (S.dev.settings.masks || []).find((q) => q.id === S.lumPickFor);
    if (v != null && m) { normRange(m); Object.assign(m.range, { lo: Math.max(0, v - 8), hi: Math.min(100, v + 8), fadeLo: 12, fadeHi: 12 }); commit('Luminance range: picked'); }
    setTool(null); renderMasksPanel(); requestRender();
  } else if (S.tool === 'brush') {
    drag = { kind: 'brush', last: null }; S.brush.erase = e.altKey; paintAt(x, y);
  } else if (S.tool === 'mbrush') {
    const m = selMaskObj();
    if (!m || !mEdit || mEdit.id !== m.id || mEdit.file !== m.file) { if (m) prepareMaskEdit(m).catch(() => {}); return; }
    drag = { kind: 'mbrush', last: null, erase: S.mbrush.erase !== e.altKey }; mStrokeBegin(); mPaintAt(x, y);
  } else if (S.zoom !== 'fit') {
    drag = { kind: 'pan', x, y, pan: { ...S.pan }, moved: false };
  }
});
overlay.addEventListener('pointermove', (e) => {
  const dpr = window.devicePixelRatio || 1, x = e.offsetX * dpr, y = e.offsetY * dpr;
  pointer = { x, y };
  if (S.tool === 'brush' || S.tool === 'mbrush') requestRender();
  if (!drag) return;
  if (drag.kind === 'mbrush') mPaintAt(x, y);
  if (drag.kind === 'pan') { S.pan = { x: drag.pan.x + x - drag.x, y: drag.pan.y + y - drag.y }; drag.moved = true; requestRender(); }
  if (drag.kind === 'brush') paintAt(x, y);
  if (drag.kind === 'crop') {
    const p = canvasToP(x, y), o = drag.orig, dx = p[0] - drag.start[0], dy = p[1] - drag.start[1];
    let c = { ...o };
    if (drag.edges) {
      const R = cropRatio(o), A = aspectSrc();
      let l = o.x, t = o.y, rr = o.x + o.w, b = o.y + o.h;
      if (drag.edges.l) l = clamp(o.x + dx, 0, rr - 0.02); if (drag.edges.r) rr = clamp(o.x + o.w + dx, l + 0.02, 1);
      if (drag.edges.t) t = clamp(o.y + dy, 0, b - 0.02); if (drag.edges.b) b = clamp(o.y + o.h + dy, t + 0.02, 1);
      c = { ...o, x: l, y: t, w: rr - l, h: b - t };
      if (R) {
        const horiz = drag.edges.l || drag.edges.r;
        if (horiz) { const h = (c.w * A) / R; c.y = drag.edges.t ? c.y + c.h - h : (drag.edges.b ? c.y : o.y + o.h / 2 - h / 2); c.h = h; }
        else { const w = (R * c.h) / A; c.x = o.x + o.w / 2 - w / 2; c.w = w; }
      }
    } else if (drag.inside) {
      c.x = clamp(o.x + dx, 0, 1 - o.w); c.y = clamp(o.y + dy, 0, 1 - o.h);
    }
    if (cropValid(c) && c.x >= -1e-4 && c.y >= -1e-4 && c.x + c.w <= 1.0001 && c.y + c.h <= 1.0001) { S.dev.settings.crop = c; requestRender(); }
  }
});
overlay.addEventListener('pointerup', () => {
  if (!drag) return;
  if (drag.kind === 'crop') commit('Crop');
  if (drag.kind === 'brush') { pipeline.setMask(maskCanvas); }
  if (drag.kind === 'mbrush') { const er = drag.erase; drag = null; mStrokeEnd(er).catch((err) => toast('Could not save the mask: ' + err.message)); return; }
  drag = null;
});
overlay.addEventListener('pointerleave', () => { pointer = null; if (S.tool === 'brush' || S.tool === 'mbrush') requestRender(); });
// Double-click: finish a crop, otherwise switch between fit and the last zoom (100%) at that spot.
overlay.addEventListener('dblclick', (e) => {
  if (!S.dev) return;
  if (S.tool === 'crop') { setTool(null); return; }
  if (S.tool || spaceDown) return;
  const dpr = window.devicePixelRatio || 1;
  if (S.module === 'develop' || S.libView === 'loupe') zoomTo(e.offsetX * dpr, e.offsetY * dpr);
});
let spaceDown = false;
const setSpace = (on) => { spaceDown = on; viewer.classList.toggle('hand', on); };
window.addEventListener('keyup', (e) => { if (e.key === ' ') setSpace(false); });
window.addEventListener('blur', () => setSpace(false));

function zoomTo(x, y) {
  if (S.zoom === 'fit') setZoom('1:1', 1, x, y); else setZoom('fit', 0, x, y);
}
// Trackpad: pinch zooms around the fingers, two-finger scroll pans.
overlay.addEventListener('wheel', (e) => {
  if (!S.dev || !S.dev.previewSize || S.tool === 'crop' || (S.module === 'library' && S.libView === 'grid')) return;
  e.preventDefault();
  const dpr = window.devicePixelRatio || 1, x = e.offsetX * dpr, y = e.offsetY * dpr;
  if (e.ctrlKey) {
    const fit = fitScale(), k = Math.min(4, Math.max(fit, zoomScale() * Math.exp(-e.deltaY * 0.01)));
    if (k <= fit * 1.001) { if (S.zoom !== 'fit') setZoom('fit', 0, x, y); }
    else setZoom('custom', k, x, y);
  } else {
    S.pan = { x: S.pan.x - e.deltaX * dpr, y: S.pan.y - e.deltaY * dpr }; requestRender();
  }
}, { passive: false });

// ---------------- AI mask brush ----------------
const maskCanvas = document.createElement('canvas');
const mctx = maskCanvas.getContext('2d', { willReadFrequently: true });
function resetMask() {
  const ps = S.dev?.previewSize; if (!ps) return;
  maskCanvas.width = ps.w; maskCanvas.height = ps.h;
  mctx.clearRect(0, 0, ps.w, ps.h);
  S.maskDirty = false;
  pipeline.setMask(maskCanvas);
}
let maskUploadPending = false;
function paintAt(x, y) {
  const s = canvasToS(x, y), ps = S.dev.previewSize, r = imgRect();
  const px = s[0] * ps.w, py = s[1] * ps.h;
  const radius = ((S.brush.size * (window.devicePixelRatio || 1)) / 2) * ((viewCrop().w * ps.w) / r.w);
  mctx.globalCompositeOperation = S.brush.erase ? 'destination-out' : 'source-over';
  mctx.fillStyle = '#fff'; mctx.strokeStyle = '#fff'; mctx.lineCap = 'round'; mctx.lineWidth = radius * 2;
  if (drag.last) { mctx.beginPath(); mctx.moveTo(drag.last[0], drag.last[1]); mctx.lineTo(px, py); mctx.stroke(); }
  mctx.beginPath(); mctx.arc(px, py, radius, 0, Math.PI * 2); mctx.fill();
  drag.last = [px, py];
  S.maskDirty = true;
  if (!maskUploadPending) { maskUploadPending = true; requestAnimationFrame(() => { maskUploadPending = false; pipeline.setMask(maskCanvas); requestRender(); }); }
}

// ---------------- mask brush (add to / erase from a mask, like Lightroom) ----------------
let mEdit = null;   // { id, file, canvas, ctx, base, stroke, sctx }
const selMaskObj = () => (S.dev?.settings.masks || []).find((m) => m.id === S.selMask);
async function prepareMaskEdit(m) {
  if (mEdit && mEdit.id === m.id && mEdit.file === m.file) return mEdit;
  const img = await loadImageBitmap(m.file);
  const mk = () => { const c = document.createElement('canvas'); c.width = img.width; c.height = img.height; return c; };
  const canvas = mk(), base = mk(), stroke = mk();
  canvas.getContext('2d').drawImage(img, 0, 0);
  return (mEdit = { id: m.id, file: m.file, canvas, ctx: canvas.getContext('2d'), base, stroke, sctx: stroke.getContext('2d') });
}
async function startMaskBrush(erase) {
  const m = selMaskObj(); if (!m || m.kind === 'luminance') return;
  S.mbrush.erase = erase;
  try { await prepareMaskEdit(m); } catch { return toast('This mask\'s file is missing.'); }
  if (S.tool !== 'mbrush') setTool('mbrush'); else { renderMasksPanel(); requestRender(); }
}
async function addBrushMask() {
  if (!S.dev) return;
  const ps = S.dev.previewSize, k = 1536 / Math.max(ps.w, ps.h);
  const c = document.createElement('canvas'); c.width = Math.round(ps.w * k); c.height = Math.round(ps.h * k);
  const cx = c.getContext('2d'); cx.fillStyle = '#000'; cx.fillRect(0, 0, c.width, c.height);
  const m = await saveMaskFor(S.dev.file, 'brush', 'Brush', c);
  pipeline.setLocalMask(m.id, c); maskFileLoaded.set(m.id, m.file);
  S.dev.settings.masks.push(m); S.selMask = m.id; S.maskShow = true;
  commit('Mask: Brush'); await startMaskBrush(false);
  toast('Paint where you want the mask. ⌥ erases. Then set the sliders below.', 3500);
}
function mStrokeBegin() {
  const e = mEdit; e.base.getContext('2d').clearRect(0, 0, e.base.width, e.base.height);
  e.base.getContext('2d').drawImage(e.canvas, 0, 0);
  e.sctx.clearRect(0, 0, e.stroke.width, e.stroke.height);
}
function mStamp(px, py, radius) {
  const c = mEdit.sctx, hard = 1 - S.mbrush.feather / 100;
  if (hard >= 0.99) { c.fillStyle = '#fff'; }
  else {
    const g = c.createRadialGradient(px, py, radius * hard, px, py, radius);
    g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(1, 'rgba(255,255,255,0)'); c.fillStyle = g;
  }
  c.beginPath(); c.arc(px, py, radius, 0, Math.PI * 2); c.fill();
}
let mUploadPending = false;
function mPaintAt(x, y) {
  const e = mEdit, s = canvasToS(x, y), r = imgRect();
  const px = s[0] * e.canvas.width, py = s[1] * e.canvas.height;
  const radius = Math.max(0.5, ((S.mbrush.size * (window.devicePixelRatio || 1)) / 2) * (e.canvas.width / (r.w / viewCrop().w)));
  const last = drag.last, step = Math.max(1, radius * 0.15);
  if (last) { const d = Math.hypot(px - last[0], py - last[1]); for (let t = step; t < d; t += step) mStamp(last[0] + (px - last[0]) * t / d, last[1] + (py - last[1]) * t / d, radius); }
  mStamp(px, py, radius); drag.last = [px, py];
  // mask = stroke start + this stroke at Flow strength (added, or erased with ⌥ / Erase)
  e.ctx.globalCompositeOperation = 'copy'; e.ctx.drawImage(e.base, 0, 0);
  e.ctx.globalCompositeOperation = drag.erase ? 'destination-out' : 'source-over';
  e.ctx.globalAlpha = S.mbrush.flow / 100; e.ctx.drawImage(e.stroke, 0, 0);
  e.ctx.globalAlpha = 1; e.ctx.globalCompositeOperation = 'source-over';
  if (drag.erase) { e.ctx.globalCompositeOperation = 'destination-over'; e.ctx.fillStyle = '#000'; e.ctx.fillRect(0, 0, e.canvas.width, e.canvas.height); e.ctx.globalCompositeOperation = 'source-over'; }
  if (!mUploadPending) { mUploadPending = true; requestAnimationFrame(() => { mUploadPending = false; if (mEdit) pipeline.setLocalMask(mEdit.id, mEdit.canvas); requestRender(); }); }
}
async function mStrokeEnd(erase) {
  const e = mEdit, m = selMaskObj(), file = S.dev?.file; if (!e || !m || m.id !== e.id || !file) return;
  pipeline.setLocalMask(e.id, e.canvas);
  // each stroke gets its own file so undo can go back to the previous one
  const p = await sl.saveMask(file, `${m.id}-b${Date.now().toString(36)}`, pngBase64(e.canvas));
  m.file = p; e.file = p; maskFileLoaded.set(m.id, p);
  commit(erase ? 'Mask erase' : 'Mask brush');
}
function mBrushSlider(key, label, min, max, unit = '') {
  const r = el('input', { type: 'range', min, max, value: S.mbrush[key] }), v = el('span', { class: 'info' }, S.mbrush[key] + unit);
  r.addEventListener('input', () => { S.mbrush[key] = +r.value; v.textContent = r.value + unit; requestRender(); });
  return el('div', { class: 'row' }, el('label', {}, label), r, v);
}

// ---------------- white balance dropper ----------------
function pickWhiteBalance(s) {
  const d = S.dev, c = pipeline.samplePreview(s[0], s[1]); if (!c) return;
  const test = (temp, tint) => { const m = wbMultipliers({ temp, tint }, d.info); return [c[0] * m[0], c[1] * m[1], c[2] * m[2]]; };
  let lo = 2000, hi = 50000, tint = d.info.asShotTint || 0;
  for (let k = 0; k < 40; k++) { const mid = (lo + hi) / 2, v = test(mid, tint); if (v[0] / v[2] > 1) hi = mid; else lo = mid; }
  const temp = Math.round((lo + hi) / 2);
  let tl = -150, th = 150;
  for (let k = 0; k < 40; k++) { const mid = (tl + th) / 2, v = test(temp, mid); if (v[1] > (v[0] + v[2]) / 2) tl = mid; else th = mid; }
  d.settings.temp = clamp(temp, 2000, 50000); d.settings.tint = Math.round(clamp((tl + th) / 2, -150, 150));
  syncControls(); requestRender(); commit('White Balance: picked');
  setTool(null);
}

// ---------------- tools ----------------
function setTool(t) {
  if (S.tool === t) t = null;
  if (t && !S.dev) return;
  if (t === 'crop' || t === 'brush') { S.zoom = 'fit'; S.pan = { x: 0, y: 0 }; viewer.classList.remove('zoomed'); }
  S.tool = t;
  viewer.classList.toggle('tool-brush', t === 'brush' || t === 'mbrush');
  if (t === 'mbrush' || S.tool === null) renderMasksPanel();
  viewer.classList.toggle('tool-wb', t === 'wb' || t === 'lumpick');
  if (t === 'brush' && S.module !== 'develop') setModule('develop');
  renderToolbar(); requestRender();
  if (t) {
    app.classList.remove('hide-sides');
    const section = $('#right [data-panel="' + ({brush:'ai',crop:'crop',wb:'basic'})[t] + '"]');
    if (section) {
      if (section.classList.contains('closed')) section.querySelector('h3').click();
      section.scrollIntoView({ block:'nearest' });
    }
  }
  document.querySelectorAll('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === t));
}

// ---------------- panels ----------------
const sliders = [];
function getPath(o, path) { return path.split('.').reduce((a, k) => a?.[k], o); }
function setPath(o, path, v) { const ks = path.split('.'); const last = ks.pop(); ks.reduce((a, k) => a[k], o)[last] = v; }

function panel(title, build, { id, open = true, right } = {}) {
  const key = 'panel:' + (id || title);
  const stored = localStorage.getItem(key);
  const p = el('section', { class: 'panel' + ((stored ? stored === 'closed' : !open) ? ' closed' : '') });
  p.dataset.panel = id || title;
  const symbol = { Folders:'folder', Filter:'filter', Metadata:'info', Rating:'star', presets:'presets', history:'clock', hist:'hist', masks:'effects', basic:'develop', curve:'curve', hsl:'presets', detail:'detail', effects:'effects', crop:'crop', ai:'sparkle' }[p.dataset.panel];
  const h = el('h3', {}, symbol ? icon(symbol) : null, title, right ? el('span', { class: 'right' }, right) : null);
  h.addEventListener('click', (e) => { if (e.target.closest('button')) return; p.classList.toggle('closed'); localStorage.setItem(key, p.classList.contains('closed') ? 'closed' : 'open'); });
  const body = el('div', { class: 'body' });
  p.append(h, body); build(body);
  return p;
}

const fmtSigned = (v) => (v > 0 ? '+' : '') + v;
// Temp slider scale: 2000 K at the left, 5500 K (daylight) in the middle, 50000 K at the right,
// log-spaced on each side, so the useful 2500–10000 K range gets most of the track.
const TEMP_MID = 5500;
const tempScale = {
  toPos: (K) => (K <= TEMP_MID ? 500 * Math.log(K / 2000) / Math.log(TEMP_MID / 2000) : 500 + 500 * Math.log(K / TEMP_MID) / Math.log(50000 / TEMP_MID)),
  fromPos: (p) => Math.round((p <= 500 ? 2000 * Math.pow(TEMP_MID / 2000, p / 500) : TEMP_MID * Math.pow(50000 / TEMP_MID, (p - 500) / 500)) / 50) * 50,
};

function slider(parent, { k, label, min, max, step = 1, cls = '', fmt = fmtSigned, track, onDone, onSet, scale }) {
  const range = scale ? el('input', { type: 'range', min: 0, max: 1000, step: 1 }) : el('input', { type: 'range', min, max, step });
  const num = el('input', { type: 'text' });
  const lab = el('label', { title: 'Double-click to reset' }, label);
  range.setAttribute('aria-label', label);
  num.setAttribute('aria-label', label + ' value');
  const row = el('div', { class: 'sl ' + cls }, lab, range, num);
  if (track) row.style.setProperty('--trk', track);
  const get = () => getPath(S.dev.settings, k);
  const show = () => { const v = S.dev ? get() : 0; range.value = scale ? scale.toPos(clamp(+v || min, min, max)) : v; num.value = fmt(+(+v).toFixed(step < 1 ? 2 : 0));
    const pct = 100 * (range.value - range.min) / (range.max - range.min);
    const origin = min < 0 ? 50 : 0;
    row.style.setProperty('--start', Math.min(origin, pct) + '%');
    row.style.setProperty('--end', Math.max(origin, pct) + '%');
    row.classList.toggle('adjusted', !!S.dev && (getPath(S.dev.base, k) ?? 0) !== v); };
  const set = (v) => { setPath(S.dev.settings, k, clamp(+v, min, max)); onSet && onSet(); show(); requestRender(); };
  const done = () => { commit(`${label} ${fmt(+(+get()).toFixed(step < 1 ? 2 : 0))}`); onDone && onDone(); };
  range.addEventListener('input', () => S.dev && set(scale ? scale.fromPos(+range.value) : range.value));
  range.addEventListener('change', () => S.dev && done());
  num.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const v = parseFloat(num.value); if (!isNaN(v)) { set(v); done(); } num.blur(); } if (e.key === 'Escape') { show(); num.blur(); } });
  const reset = () => { if (!S.dev) return; set(getPath(S.dev.base, k) ?? 0); done(); };
  lab.addEventListener('dblclick', reset);
  range.addEventListener('dblclick', reset);
  sliders.push(show); parent.append(row); show();
  return row;
}
function syncControls() { sliders.forEach((f) => f()); drawCurve(); }

let histCanvas, histInfo, curveCanvas, clipBtns, lastClip = { hi: 0, lo: 0 };
// Clipping warning: bit 1 = pure black (blue), bit 2 = pure white (red).
function toggleClip(bits) { S.clip = (S.clip || 0) ^ bits; syncClipBtns(); requestRender(); }
function syncClipBtns() {
  if (!clipBtns) return;
  const pct = (v) => v > 0 ? ` – ${v < 0.001 ? '<0.1' : (v * 100).toFixed(1)}% of the photo` : ' – none';
  for (const [k, bit, name] of [['lo', 1, 'pure black'], ['hi', 2, 'pure white']]) {
    clipBtns[k].classList.toggle('on', !!((S.clip || 0) & bit));
    clipBtns[k].classList.toggle('clipped', lastClip[k] > 0);
    clipBtns[k].title = `Show ${name} (J)${pct(lastClip[k])}`;
  }
}
function renderLeft() {
  previewObserver.disconnect();
  const L = $('#left'); L.innerHTML = '';
  if (S.module === 'library') {
    L.append(panel('Folders', (b) => {
      const list = el('div', { class: 'list' });
      for (const f of S.state.folders) {
        list.append(el('div', { class: 'item' + (f === S.folder ? ' on' : ''), title: f, onclick: (e) => { if (!e.target.classList.contains('x')) openFolder(f); } },
          icon('folder'), el('span', { class: 'grow' }, f.split(/[\\/]/).pop()),
          el('span', { class: 'x', title: 'Remove from library (files stay on disk)', onclick: async () => { S.state = await sl.removeFolder(f); if (f === S.folder) openFolder(S.state.lastFolder); else renderLeft(); } }, '✕')));
      }
      if (!S.state.folders.length) list.append(el('div', { class: 'hint' }, 'No folders yet.'));
      b.append(list, el('div', { class: 'row' }, el('button', { class:'add-folder', onclick: importFolder }, icon('plus', 15), 'Add Folder…')));
    }));
    L.append(panel('Filter', (b) => {
      const list = el('div', { class: 'list' });
      for (const [value, label, symbol, flag] of [['all','All Photos','loupe'], ['picked','Picked','flag',1], ['unflagged','Unflagged','unflagged',0], ['rejected','Rejected','rejected',-1]]) {
        const count = flag == null ? S.photos.length : S.photos.filter(ph => ph.flag === flag).length;
        list.append(el('button', { class: 'item' + (S.filter === value ? ' on' : ''), onclick: () => filterBy(value) },
          icon(symbol), el('span', {class:'grow'}, label), el('span', {class:'count'}, count)));
      }
      const rating = el('select', { 'aria-label':'Rating filter', onchange: () => filterBy(rating.value) }, el('option',{value:'all'},'Any rating'));
      for (let n=1; n<=5; n++) rating.append(el('option',{value:'r'+n}, '★'.repeat(n) + (n<5 ? ' and up' : '')));
      rating.value = /^r[1-5]$/.test(S.filter) ? S.filter : 'all';
      b.append(list, el('div',{class:'sub'},'Star rating'), rating);
    }));
    return;
  }
  // Develop
  L.append(panel('Presets', (b) => {
    const list = el('div', { class: 'list' });
    const all = [...BUILTIN_PRESETS, ...S.presets];
    for (const p of all) {
      const preview = el('span', { class:'swatch' });
      list.append(el('div', { class: 'item preset', onclick: (e) => { if (!e.target.classList.contains('x')) applyPreset(p); } },
        preview, el('span', { class: 'grow' }, p.name), p.builtin ? null :
          el('span', { class: 'x', title: 'Delete preset', onclick: async () => { S.presets = S.presets.filter((q) => q !== p); await sl.setPresets(S.presets); renderLeft(); } }, '✕')));
      previewPreset(preview, p);
    }
    const name = el('input', { type: 'text', placeholder: 'New preset name', style: 'flex:1' });
    const add = () => { const n = name.value.trim(); if (!n || !S.dev) return; const s = {}; for (const k of PRESET_KEYS) s[k] = clone(S.dev.settings[k]); S.presets.push({ name: n, settings: s }); sl.setPresets(S.presets); renderLeft(); toast(`Saved preset “${n}”`); };
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
    b.append(list, el('div', { class: 'row' }, name, el('button', { onclick: add }, 'Save')));
  }, { id: 'presets' }));
  L.append(panel('History', (b) => { b.append(el('div', { class: 'list', id: 'history' })); }, { id: 'history' }));
  renderHistory();
}

function renderHistory() {
  const h = $('#history'); if (!h || !S.dev) return;
  h.innerHTML = '';
  const d = S.dev;
  for (const item of document.querySelectorAll('.preset')) {
    item.classList.toggle('on', d.history[d.hIndex]?.label === 'Preset: ' + $('.grow', item).textContent);
  }
  updateUndo();
  for (let i = d.history.length - 1; i >= 0; i--) {
    h.append(el('div', { class: 'item' + (i === d.hIndex ? ' on' : '') + (i > d.hIndex ? ' future' : ''), onclick: () => gotoHistory(i) }, el('span', { class: 'grow' }, d.history[i].label)));
  }
}

function presetSettings(d, p) {
  const settings = { ...d.settings };
  for (const k of PRESET_KEYS) settings[k] = clone(p.settings[k] ?? d.base[k]);
  settings.hsl = { ...clone(d.base.hsl), ...(p.settings.hsl ? clone(p.settings.hsl) : {}) };
  return settings;
}

// Draw only visible presets. Each preview uses the same pipeline as the editor.
const previewObserver = new IntersectionObserver(entries => {
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting || !target.isConnected) continue;
    previewObserver.unobserve(target);
    const d = S.dev;
    if (!d?.previewSize || !pipeline.src.preview || d.file !== S.photos[S.cur]?.file) continue;
    const settings = presetSettings(d, target.preset);
    const ratio = d.previewSize.w * settings.crop.w / (d.previewSize.h * settings.crop.h);
    const w = Math.max(1, Math.round(144 * Math.min(1, ratio)));
    const h = Math.max(1, Math.round(144 / Math.max(1, ratio)));
    const pixels = pipeline.renderOffscreen({kind:'preview', settings, info:d.info}, w, h, 8);
    target.replaceChildren(canvasFromPixels(pixels, w, h));
  }
});
function previewPreset(target, preset) {
  target.preset = preset;
  previewObserver.observe(target);
}

function applyPreset(p) {
  if (!S.dev) return;
  Object.assign(S.dev.settings, presetSettings(S.dev, p));
  syncControls(); requestRender(); commit('Preset: ' + p.name);
}

function renderRight() {
  const R = $('#right'); R.innerHTML = ''; sliders.length = 0; maskSliderRange = null;
  if (S.module === 'library') {
    const ph = S.photos[S.cur];
    if (!ph) return;
    const preview = el('img', { 'data-file': ph.file, draggable:'false', alt:ph.name });
    R.append(el('div', {class:'photo-summary'}, el('button',{title:'Open in Loupe', onclick:()=>setLibView('loupe')}, preview),
      el('strong',{}, ph.name), el('span',{}, S.selected.size > 1 ? S.selected.size + ' selected' : ph.edited ? 'Edited' : 'Original')));
    queueThumb(ph, preview);
    R.append(panel('Rating', (b) => {
      const stars = el('div', { class:'stars-row' });
      for (let n=1; n<=5; n++) {
        stars.append(el('button', { class:n<=ph.rating?'rated':'', title: n===ph.rating ? 'Clear rating' : 'Rate '+n+' out of 5',
          onclick:()=>setRating(n===ph.rating?0:n) }, icon('star',21)));
      }
      const flags = el('div', {class:'tabs'});
      for (const [f,label] of [[1,'Pick'],[0,'None'],[-1,'Reject']]) {
        flags.append(el('button', { class:ph.flag===f?'on':'', onclick:()=>setFlag(f) }, label));
      }
      b.append(stars, flags, el('button', { class:'edit-photo', onclick:()=>setModule('develop') }, icon('develop',15),'Edit in Develop'));
    }));
    R.append(panel('Metadata', (b) => {
      if (!ph) return;
      const box = el('div', { class: 'keys' }); b.append(box);
      sl.info(ph.file).then((i) => {
        const rows = [['File', ph.name], ['Camera', [i.make, i.model].filter(Boolean).join(' ')], ['Lens', i.lens], ['Exposure', i.exposureTime ? (i.exposureTime >= 1 ? i.exposureTime + ' s' : '1/' + Math.round(1 / i.exposureTime) + ' s') : ''],
          ['Aperture', i.fNumber ? 'f/' + i.fNumber : ''], ['ISO', i.iso], ['Focal length', i.focalLength ? i.focalLength + ' mm' : ''], ['Size', i.width ? `${i.width} × ${i.height}` : ''], ['Captured', i.date], ['As-shot WB', i.asShotTemp ? Math.round(i.asShotTemp) + ' K' : '']];
        for (const [k, v] of rows) if (v) box.append(el('span', {}, k), el('b', {}, String(v)));
      }).catch(() => {});
    }));
    return;
  }
  // ---- Develop ----
  R.append(panel('Histogram', (b) => {
    histCanvas = el('canvas', { class: 'hist', width: 520, height: 180 });
    histInfo = el('div', { class: 'histinfo' });
    clipBtns = { lo: el('button', { class: 'clip-tri lo', title: 'Show pure black (J)', onclick: () => toggleClip(1) }),
                 hi: el('button', { class: 'clip-tri hi', title: 'Show pure white (J)', onclick: () => toggleClip(2) }) };
    b.append(el('div', { class: 'hist-wrap' }, histCanvas, clipBtns.lo, clipBtns.hi), histInfo);
    syncClipBtns();
  }, { id: 'hist' }));
  R.append(panel('Auto Edit', buildAutoPanel, { id: 'auto' }));
  R.append(panel('Adjustments', (b) => {
    b.append(el('div', { class: 'row' }, el('span', { class: 'sub', style: 'margin:0;flex:1' }, 'White Balance'),
      el('button', { 'data-tool': 'wb', class: S.tool === 'wb' ? 'on' : '', title: 'White balance picker (W)', onclick: () => setTool('wb') }, icon('wb',14)),
      el('button', { onclick: () => { S.dev.settings.temp = S.dev.base.temp; S.dev.settings.tint = S.dev.base.tint; syncControls(); requestRender(); commit('White Balance: As Shot'); } }, 'As Shot')));
    slider(b, { k: 'temp', label: 'Temp', min: 2000, max: 50000, step: 50, cls: 'wb-temp', fmt: (v) => String(v), scale: tempScale });
    slider(b, { k: 'tint', label: 'Tint', min: -150, max: 150, cls: 'wb-tint' });
    b.append(el('div', { class: 'sub' }, 'Tone'));
    slider(b, { k: 'exposure', label: 'Exposure', min: -5, max: 5, step: 0.01, fmt: (v) => (v > 0 ? '+' : '') + v.toFixed(2) });
    slider(b, { k: 'contrast', label: 'Contrast', min: -100, max: 100 });
    slider(b, { k: 'highlights', label: 'Highlights', min: -100, max: 100 });
    slider(b, { k: 'shadows', label: 'Shadows', min: -100, max: 100 });
    slider(b, { k: 'whites', label: 'Whites', min: -100, max: 100 });
    slider(b, { k: 'blacks', label: 'Blacks', min: -100, max: 100 });
    b.append(el('div', { class: 'sub' }, 'Presence'));
    slider(b, { k: 'clarity', label: 'Clarity', min: -100, max: 100 });
    slider(b, { k: 'vibrance', label: 'Vibrance', min: -100, max: 100 });
    slider(b, { k: 'saturation', label: 'Saturation', min: -100, max: 100 });
  }, { id: 'basic', right: el('button', { title: 'Reset all settings (⇧⌘R)', onclick: resetAll }, 'Reset') }));
  R.append(panel('Tone Curve', (b) => {
    curveCanvas = el('canvas', { class: 'curve', width: 520, height: 520 });
    b.append(curveCanvas, el('div', { class: 'hint' }, 'Click to add a point, drag to move, double-click a point to remove it.'));
    setupCurve();
  }, { id: 'curve', open: false }));
  R.append(panel('HSL / Color', (b) => {
    const tabs = el('div', { class: 'tabs' }); const box = el('div');
    const show = (t) => {
      S.hslTab = t; tabs.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x.dataset.t === t));
      box.innerHTML = '';
      const hues = [0, 30, 55, 120, 180, 225, 275, 315];
      HSL_BANDS.forEach((name, i) => {
        const h = hues[i];
        const track = t === 'hue' ? `linear-gradient(90deg, hsl(${h - 30},70%,55%), hsl(${h},70%,55%), hsl(${h + 30},70%,55%))`
          : t === 'sat' ? `linear-gradient(90deg, hsl(${h},0%,55%), hsl(${h},85%,55%))` : `linear-gradient(90deg, hsl(${h},60%,20%), hsl(${h},60%,75%))`;
        slider(box, { k: `hsl.${t}.${i}`, label: name, min: -100, max: 100, track });
      });
    };
    for (const [t, n] of [['hue', 'Hue'], ['sat', 'Saturation'], ['lum', 'Luminance']]) tabs.append(el('button', { 'data-t': t, onclick: () => show(t) }, n));
    b.append(tabs, box); show(S.hslTab);
  }, { id: 'hsl', open: false }));
  R.append(panel('Detail', (b) => {
    b.append(el('div', { class: 'sub', style: 'margin-top:0' }, 'Sharpening'));
    slider(b, { k: 'sharpen', label: 'Amount', min: 0, max: 150, fmt: String });
    b.append(el('div', { class: 'sub' }, 'Noise Reduction'));
    const redecode = async () => { status('Applying noise reduction…'); await loadPreview(); S.dev.fullKey = null; requestRender(); status(''); };
    slider(b, { k: 'lumaNR', label: 'Luminance', min: 0, max: 100, fmt: String, onDone: redecode });
    slider(b, { k: 'colorNR', label: 'Color', min: 0, max: 100, fmt: String, onDone: redecode });
  }, { id: 'detail', open: false }));
  R.append(panel('Effects', (b) => { slider(b, { k: 'vignette', label: 'Vignette', min: -100, max: 100 }); }, { id: 'effects', open: false }));
  R.append(panel('Crop & Straighten', (b) => {
    const asp = el('select', { onchange: () => { S.dev.settings.crop.aspect = asp.value; S.dev.settings.crop = applyAspect(S.dev.settings.crop); requestRender(); commit('Crop ratio ' + asp.value); } });
    for (const k of Object.keys(ASPECTS)) asp.append(el('option', { value: k }, k === 'original' ? 'As shot' : k === 'free' ? 'Free' : k));
    asp.value = S.dev?.settings.crop.aspect || 'original';
    b.append(el('div', { class: 'row' }, el('button', { 'data-tool': 'crop', class: S.tool === 'crop' ? 'on' : '', onclick: () => setTool('crop') }, icon('crop',14), 'Crop'), el('label', {}, 'Aspect'), asp,
      el('button', { onclick: () => { S.dev.settings.crop = { x: 0, y: 0, w: 1, h: 1, angle: 0, aspect: 'original' }; asp.value = 'original'; syncControls(); requestRender(); commit('Reset crop'); } }, 'Reset')));
    // Rotating keeps the crop as big as it can be (typing a value or double-click reset too).
    slider(b, { k: 'crop.angle', label: 'Angle', min: -45, max: 45, step: 0.1, fmt: (v) => v.toFixed(1) + '°', onSet: () => { S.dev.settings.crop = biggestCrop(S.dev.settings.crop); showRotateGrid(); } });
  }, { id: 'crop', open: false }));
  R.append(panel('Masks', (b) => { masksBodyEl = b; }, { id: 'masks' }));
  renderMasksPanel();
  R.append(panel('AI Object Edit', buildAiPanel, { id: 'ai' }));
  syncControls();
}

function resetAll() {
  if (!S.dev) return;
  S.dev.settings = { ...clone(S.dev.base), layers: S.dev.settings.layers.map((l) => ({ ...l, enabled: false })), masks: [] };
  afterSettingsReplaced(); commit('Reset all');
}

// ---------------- histogram ----------------
function drawHistogram() {
  if (!histCanvas || !S.dev || S.module !== 'develop' || !pipeline.src.preview) return;
  const h = pipeline.histogram({ kind: 'preview', settings: S.dev.settings, info: S.dev.info });
  const c = histCanvas.getContext('2d'), W = histCanvas.width, H = histCanvas.height;
  c.clearRect(0, 0, W, H);
  lastClip = { hi: h.clipHi, lo: h.clipLo }; syncClipBtns();
  let max = 1; for (const a of [h.r, h.g, h.b]) for (let i = 1; i < 63; i++) max = Math.max(max, a[i]);
  c.globalCompositeOperation = 'lighter';
  for (const [a, col] of [[h.r, 'rgba(220,60,60,.75)'], [h.g, 'rgba(60,200,80,.75)'], [h.b, 'rgba(70,110,240,.8)']]) {
    c.fillStyle = col; c.beginPath(); c.moveTo(0, H);
    for (let i = 0; i < 64; i++) c.lineTo((i / 63) * W, H - Math.min(1, a[i] / max) * (H - 4));
    c.lineTo(W, H); c.fill();
  }
  c.globalCompositeOperation = 'source-over';
  const i = S.dev.info;
  histInfo.innerHTML = `<span>${i.iso ? 'ISO ' + i.iso : ''}</span><span>${i.focalLength ? i.focalLength + ' mm' : ''}</span><span>${i.fNumber ? 'f/' + i.fNumber : ''}</span><span>${i.exposureTime ? (i.exposureTime >= 1 ? i.exposureTime + 's' : '1/' + Math.round(1 / i.exposureTime) + 's') : ''}</span>`;
}

// ---------------- tone curve editor ----------------
let curveDrag = null;
function setupCurve() {
  const pos = (e) => { const r = curveCanvas.getBoundingClientRect(); return [clamp((e.clientX - r.left) / r.width, 0, 1), clamp(1 - (e.clientY - r.top) / r.height, 0, 1)]; };
  const hit = (p) => S.dev.settings.curve.findIndex((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < 0.04);
  curveCanvas.addEventListener('pointerdown', (e) => {
    if (!S.dev) return; curveCanvas.setPointerCapture(e.pointerId);
    const p = pos(e), pts = S.dev.settings.curve; let i = hit(p);
    if (i < 0) { const y = curveLUT(pts).evalAt(p[0]); pts.push([p[0], y]); pts.sort((a, b) => a[0] - b[0]); i = pts.findIndex((q) => q[0] === p[0]); }
    curveDrag = i; drawCurve(); requestRender();
  });
  curveCanvas.addEventListener('pointermove', (e) => {
    if (curveDrag == null) return;
    const p = pos(e), pts = S.dev.settings.curve, i = curveDrag;
    const lo = i === 0 ? 0 : pts[i - 1][0] + 0.01, hi = i === pts.length - 1 ? 1 : pts[i + 1][0] - 0.01;
    pts[i] = [i === 0 ? 0 : i === pts.length - 1 ? 1 : clamp(p[0], lo, hi), p[1]];
    drawCurve(); requestRender();
  });
  curveCanvas.addEventListener('pointerup', () => { if (curveDrag != null) { curveDrag = null; commit('Tone Curve'); } });
  curveCanvas.addEventListener('dblclick', (e) => {
    const pts = S.dev.settings.curve, i = hit(pos(e));
    if (i > 0 && i < pts.length - 1) { pts.splice(i, 1); drawCurve(); requestRender(); commit('Tone Curve'); }
  });
  drawCurve();
}
function drawCurve() {
  if (!curveCanvas || !S.dev) return;
  const c = curveCanvas.getContext('2d'), W = curveCanvas.width, H = curveCanvas.height, pts = S.dev.settings.curve;
  c.clearRect(0, 0, W, H);
  c.strokeStyle = '#333'; c.lineWidth = 1;
  for (let k = 1; k < 4; k++) { c.beginPath(); c.moveTo((W * k) / 4, 0); c.lineTo((W * k) / 4, H); c.moveTo(0, (H * k) / 4); c.lineTo(W, (H * k) / 4); c.stroke(); }
  c.strokeStyle = '#444'; c.beginPath(); c.moveTo(0, H); c.lineTo(W, 0); c.stroke();
  const lut = curveLUT(pts);
  c.strokeStyle = '#e8e8e8'; c.lineWidth = 2.5; c.beginPath();
  for (let i = 0; i < 256; i++) { const x = (i / 255) * W, y = H - (lut[i * 4] / 255) * H; i ? c.lineTo(x, y) : c.moveTo(x, y); }
  c.stroke();
  c.fillStyle = '#fff';
  for (const p of pts) { c.beginPath(); c.arc(p[0] * W, H - p[1] * H, 7, 0, Math.PI * 2); c.fill(); }
}

// ---------------- AI object edit ----------------
let aiStatusEl, aiLayersEl, aiGenBtn, aiCancelBtn, aiPrompt;
function buildAiPanel(b) {
  aiPrompt = el('textarea', { rows: 3, placeholder: 'e.g. make the statue a little taller' });
  aiGenBtn = el('button', { class: 'primary', onclick: aiGenerate }, 'Generate');
  aiCancelBtn = el('button', { onclick: () => sl.aiCancel(), style: 'display:none' }, 'Stop');
  aiStatusEl = el('div', { class: 'ai-status' });
  aiLayersEl = el('div', { class: 'list' });
  const size = el('input', { type: 'range', min: 5, max: 400, value: S.brush.size });
  size.addEventListener('input', () => { S.brush.size = +size.value; requestRender(); });
  const feather = el('input', { type: 'range', min: 0, max: 100, value: S.brush.feather });
  const featherV = el('span', { class: 'info' }, S.brush.feather + '%');
  feather.addEventListener('input', () => { S.brush.feather = +feather.value; featherV.textContent = feather.value + '%'; requestRender(); });
  b.append(
    el('div', { class: 'hint' }, '1. Brush over the object and the space it should grow into. Hold ⌥ to erase.'),
    el('div', { class: 'row' }, el('button', { 'data-tool': 'brush', class: S.tool === 'brush' ? 'on' : '', onclick: () => setTool('brush') }, 'Brush'),
      el('label', {}, 'Size'), size, el('button', { onclick: () => { resetMask(); requestRender(); } }, 'Clear')),
    el('div', { class: 'row', title: 'How soft the edge of the AI change is. The dashed ring shows where the soft edge ends. The change never spreads outside what you brushed.' },
      el('label', {}, 'Feather'), feather, featherV),
    el('div', { class: 'hint' }, '2. Say what to change:'), aiPrompt,
    el('div', { class: 'row' }, aiGenBtn, aiCancelBtn),
    aiStatusEl,
    el('div', { class: 'ai-note' }, 'Sends only the area around your brush (plus a small copy of the whole photo for context) to ChatGPT through Codex. Uses your ChatGPT plan, no API key. Everything outside the brushed area stays pixel-for-pixel the same.'),
    el('div', { class: 'sub' }, 'AI layers'), aiLayersEl);
  renderAiLayers(); updateAiButtons();
  sl.aiAvailable().then((r) => { if (!r.ok) aiStatusEl.textContent = 'AI is off: ' + r.why; }).catch(() => {});
}
function renderAiLayers() {
  if (!aiLayersEl || !S.dev) return;
  aiLayersEl.innerHTML = '';
  const layers = S.dev.settings.layers;
  if (!layers.length) aiLayersEl.append(el('div', { class: 'hint' }, 'None yet.'));
  layers.forEach((l, i) => {
    const cb = el('input', { type: 'checkbox' }); cb.checked = l.enabled;
    cb.addEventListener('change', () => { l.enabled = cb.checked; pipeline.invalidateComposite(); requestRender(); commit(`AI layer ${cb.checked ? 'on' : 'off'}`); });
    aiLayersEl.append(el('div', { class: 'item' }, cb, el('span', { class: 'grow', title: l.prompt }, l.prompt),
      el('span', { class: 'x', title: 'Remove layer', onclick: () => { layers.splice(i, 1); pipeline.invalidateComposite(); renderAiLayers(); requestRender(); commit('Remove AI layer'); } }, '✕')));
  });
}
sl.onImportProgress(({ done, total }) => status(done < total ? `Copying photos to Pictures › Silverline… ${done} of ${total}` : ''));
sl.onAiProgress((m) => { if (aiStatusEl) aiStatusEl.textContent = m + ' You can keep editing.'; });
function updateAiButtons() {
  if (!aiGenBtn) return;
  aiGenBtn.disabled = !!S.aiBusy; aiGenBtn.textContent = S.aiBusy ? 'Running…' : 'Generate';
  aiCancelBtn.style.display = S.aiBusy ? '' : 'none';
  if (S.aiBusy && S.aiJob) aiStatusEl.textContent = `Working on "${S.aiJob.prompt.slice(0, 40)}" (${S.aiJob.name}) in the background. You can keep editing.`;
}
// Brush radius in preview pixels at the current zoom.
function brushRadiusPreview() {
  const ps = S.dev.previewSize, r = imgRect();
  return ((S.brush.size * (window.devicePixelRatio || 1)) / 2) * ((viewCrop().w * ps.w) / r.w);
}
// Add a finished AI layer or mask to a photo that is no longer open (straight into its sidecar).
async function appendToSidecar(file, key, item, label) {
  const [side, info] = await Promise.all([sl.readSidecar(file), sl.info(file)]);
  const settings = mergeSettings(defaults(info), side.settings || {});
  settings[key].push(item);
  const hist = Array.isArray(side.history) && side.history.length ? side.history.slice(0, (Number.isInteger(side.hIndex) ? side.hIndex : side.history.length - 1) + 1) : [{ label: 'Import', settings: mergeSettings(defaults(info), {}) }];
  hist.push({ label, settings: clone(settings) });
  await sl.writeSidecar(file, { settings, history: hist, hIndex: hist.length - 1 });
  const ph = S.photos.find((p) => p.file === file); if (ph) ph.edited = true;
}

async function aiGenerate() {
  const d = S.dev; if (!d) return;
  if (S.aiBusy) return toast('An AI edit is already running. Keep editing; it finishes on its own.');
  const prompt = aiPrompt.value.trim();
  if (!prompt) return toast('Type what to change first');
  const bb = maskBBox(maskCanvas);
  if (!bb) return toast('Brush over the object first (B)');
  const file = d.file, name = d.photo.name;
  S.aiBusy = true; S.aiJob = { file, name, prompt }; updateAiButtons(); renderJobsPill();
  aiStatusEl.textContent = 'Preparing…';
  const t0 = performance.now();
  try {
    // Everything that needs the brush and the open photo happens now, up front.
    const PW = maskCanvas.width, PH = maskCanvas.height;
    const reg = chooseRegion(bb, PW, PH); // preview px
    const rect = { x: reg.x / PW, y: reg.y / PH, w: reg.w / PW, h: reg.h / PH };
    const full = await ensureFull();
    const regW = Math.max(16, Math.round(rect.w * full.w)), regH = Math.max(16, Math.round(rect.h * full.h));
    const k = Math.min(1, 1536 / Math.max(regW, regH));
    const sw = Math.round(regW * k), sh = Math.round(regH * k);
    const crop = canvasFromPixels(pipeline.renderOffscreen({ kind: 'full', settings: d.settings, info: d.info, neutral: true, cropOverride: { ...rect, angle: 0 } }, sw, sh, 8), sw, sh);
    const maskSend = binarize(maskCanvas, reg, sw, sh);
    const ck = Math.min(1, 1024 / Math.max(PW, PH)), cw = Math.round(PW * ck), ch = Math.round(PH * ck);
    const ctxImg = canvasFromPixels(pipeline.renderOffscreen({ kind: 'preview', settings: d.settings, info: d.info, neutral: true, cropOverride: { x: 0, y: 0, w: 1, h: 1, angle: 0 } }, cw, ch, 8), cw, ch);
    const cc = ctxImg.getContext('2d'); cc.strokeStyle = '#ff2020'; cc.lineWidth = 3; cc.strokeRect(rect.x * cw, rect.y * ch, rect.w * cw, rect.h * ch);
    const feather = S.brush.feather;
    const M = featherMask(maskCanvas, reg, regW, regH, (feather / 100) * brushRadiusPreview() * (regW / reg.w));
    // The brush is handed over: clear it so you can keep working while ChatGPT runs.
    resetMask(); if (S.tool === 'brush') setTool(null); requestRender();
    updateAiButtons();

    const res = await sl.aiEdit({ contextPng: pngBase64(ctxImg), cropPng: pngBase64(crop), maskPng: pngBase64(maskSend), prompt });
    const bmp = await createImageBitmap(b64ToBlob(res.png, 'image/png'), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    const fixed = alignAndMatch(crop, bmp, maskSend);
    const L = document.createElement('canvas'); L.width = regW; L.height = regH;
    const lc = L.getContext('2d'); lc.imageSmoothingQuality = 'high'; lc.drawImage(fixed.canvas, 0, 0, regW, regH);
    const id = 'ai-' + Date.now().toString(36);
    const saved = await sl.saveLayer(file, id, pngBase64(L), pngBase64(M));
    const layer = { id, rect, prompt, enabled: true, image: saved.image, mask: saved.mask, feather, created: new Date().toISOString(), shift: [fixed.dx, fixed.dy], gain: fixed.gain };
    const secs = Math.round((performance.now() - t0) / 1000);
    if (S.dev && S.dev.file === file) {
      pipeline.setLayerTextures(id, L, M);
      S.dev.settings.layers.push(layer);
      commit('AI: ' + prompt.slice(0, 40));
      renderAiLayers(); requestRender();
      toast(`AI edit done in ${secs} s`);
    } else {
      await appendToSidecar(file, 'layers', layer, 'AI: ' + prompt.slice(0, 40));
      toast(`AI edit on ${name} done in ${secs} s. Open it to see.`, 5000);
    }
    S.aiBusy = false; S.aiJob = null; updateAiButtons();
    if (aiStatusEl) aiStatusEl.textContent = `Done in ${secs} s. Toggle it under AI layers.`;
  } catch (e) {
    S.aiBusy = false; S.aiJob = null; updateAiButtons();
    if (aiStatusEl) aiStatusEl.textContent = cleanErr(e);
    toast('AI edit stopped: ' + cleanErr(e), 5000);
  } finally {
    S.aiBusy = false; S.aiJob = null; updateAiButtons(); renderJobsPill();
  }
}

// ---------------- masks (local adjustments) ----------------
const LANDSCAPE = { mountains: 'Mountains', water: 'Water', vegetation: 'Vegetation', ground: 'Ground', architecture: 'Architecture', 'natural-ground': 'Natural ground' };
const MASK_ADJ = [['exposure', 'Exposure', -4, 4, 0.05, (v) => (v > 0 ? '+' : '') + v.toFixed(2)], ['contrast', 'Contrast', -100, 100, 1], ['highlights', 'Highlights', -100, 100, 1],
  ['shadows', 'Shadows', -100, 100, 1], ['temp', 'Temp', -100, 100, 1], ['tint', 'Tint', -100, 100, 1], ['clarity', 'Clarity', -100, 100, 1], ['saturation', 'Saturation', -100, 100, 1]];
const maskJobs = [];
let masksBodyEl = null, maskStatusEl = null, maskSliderRange = null;

function maskName(kind, label) {
  if (kind === 'subject') return 'Subject';
  if (kind === 'people') return 'People';
  if (kind === 'sky') return 'Sky';
  if (kind === 'landscape') return LANDSCAPE[label] || label;
  return label.charAt(0).toUpperCase() + label.slice(1);
}

async function createMask(kind, label = '') {
  const d = S.dev; if (!d || !pipeline.src.preview) return;
  const job = { kind, label: maskName(kind, label), file: d.file };
  maskJobs.push(job); renderMaskStatus();
  try {
    // A copy of the whole photo as it looks now (taken immediately; you can keep editing).
    const field = await findMaskField(kind, label, analysisImage(d, d.settings));
    await addMaskToPhoto(job.file, kind, job.label, field);
  } catch (e) {
    toast(cleanErr(e), 5000);
  } finally {
    maskJobs.splice(maskJobs.indexOf(job), 1); renderMaskStatus();
  }
}

// Whole photo (no crop) at the analysis size, rendered with the given settings.
function analysisImage(d, settings) {
  const { W, H } = analysisSize(d.previewSize.w, d.previewSize.h);
  const px = pipeline.renderOffscreen({ kind: 'preview', settings, info: d.info, cropOverride: { x: 0, y: 0, w: 1, h: 1, angle: 0 } }, W, H, 8);
  return { px, W, H, img: canvasFromPixels(px, W, H) };
}

// Find one area of the photo; resolves with a grey canvas (white = selected) at W×H.
async function findMaskField(kind, label, { px, W, H, img }) {
  {
    const vision = async (k) => {
      const list = await sl.visionMasks(pngBase64(img), k);
      return Promise.all(list.map(async (b64) => fieldFrom(await createImageBitmap(b64ToBlob(b64, 'image/png')), W, H)));
    };
    const claude = async (k, lab) => {
      const jk = 1024 / Math.max(W, H), jc = document.createElement('canvas');
      jc.width = Math.round(W * jk); jc.height = Math.round(H * jk);
      const jx = jc.getContext('2d'); jx.imageSmoothingQuality = 'high'; jx.drawImage(img, 0, 0, jc.width, jc.height);
      const r = await sl.claudeLocate({ jpegB64: jc.toDataURL('image/jpeg', 0.88).split(',')[1], kind: k, label: lab });
      return r && r.found && Array.isArray(r.polygons) && r.polygons.length ? rasterPolys(r.polygons, W, H) : null;
    };
    const union = (fs) => { if (!fs.length) return null; const o = new Float32Array(fs[0].length); for (const f of fs) for (let i = 0; i < f.length; i++) o[i] = Math.max(o[i], f[i]); return o; };
    let field = null;
    if (kind === 'subject' || kind === 'people') {
      field = union(await vision(kind));
      if (!field || coverage(field) < 0.0005) { // Vision found nothing: ask Claude instead
        const rough = await claude('object', kind === 'people' ? 'every person' : 'the main subject of the photo');
        field = rough && refine(rough, px, W, H);
      }
    } else if (kind === 'object') {
      const [rough, inst] = await Promise.all([claude('object', label), vision('subject').catch(() => [])]);
      field = rough && (pickInstances(inst, rough) || refine(rough, px, W, H));
    } else {
      const rough = await claude(kind, label);
      field = rough && refine(rough, px, W, H);
    }
    if (!field || coverage(field) < 0.0002) throw new Error(`Couldn't find ${maskName(kind, label).toLowerCase()} in this photo.`);
    return fieldToCanvas(field, W, H);
  }
}

// Save a mask image for a photo and describe it (not yet added to any settings).
async function saveMaskFor(file, kind, label, canvas, extra = {}) {
  const id = 'mask-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  const p = await sl.saveMask(file, id, pngBase64(canvas));
  return { id, kind, label, file: p, invert: false, enabled: true, adj: { exposure: 0, contrast: 0, highlights: 0, shadows: 0, temp: 0, tint: 0, clarity: 0, saturation: 0 }, ...extra };
}

// Lightroom-style luminance range mask: no image file, worked out live from the photo's brightness.
function addBrightnessMask(kind) {
  if (!S.dev) return;
  const id = 'mask-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
  S.dev.settings.masks = S.dev.settings.masks || [];
  S.dev.settings.masks.push({ id, kind: 'luminance', label: kind === 'darks' ? 'Darks' : kind === 'brights' ? 'Brights' : 'Luminance range', invert: false, enabled: true,
    range: kind === 'darks' ? { lo: 0, hi: 25, fadeLo: 0, fadeHi: 15 } : { lo: 75, hi: 100, fadeLo: 15, fadeHi: 0 },
    adj: { exposure: 0, contrast: 0, highlights: 0, shadows: 0, temp: 0, tint: 0, clarity: 0, saturation: 0 } });
  S.selMask = id; S.maskShow = true;
  commit('Mask: Luminance range'); renderMasksPanel(); requestRender();
  toast('Luminance range: drag the handles, pick Darks / Brights, or click Pick from photo. Red shows what it covers (O hides it).', 4500);
}
// Lightroom's luminance range: lo..hi at full strength, fading over fadeLo below and fadeHi above (0-100).
function normRange(m) {
  const r = m.range = m.range || { lo: 0, hi: 100 };
  const f = (r.feather ?? 30) * 0.3;
  if (r.fadeLo == null) r.fadeLo = r.lo > 0 ? f : 0;
  if (r.fadeHi == null) r.fadeHi = r.hi < 100 ? f : 0;
  delete r.feather;
  return r;
}
function lumBar(m) {
  const r = m.range;
  const bar = el('div', { class: 'lumbar' });
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); svg.setAttribute('viewBox', '0 0 100 30'); svg.setAttribute('preserveAspectRatio', 'none');
  const poly = document.createElementNS('http://www.w3.org/2000/svg', 'polygon'); svg.append(poly);
  const hs = ['oLo', 'lo', 'hi', 'oHi'].map((k) => el('div', { class: 'lh ' + (k[0] === 'o' ? 'outer' : 'inner'), 'data-k': k }));
  const label = el('div', { class: 'lumvals' });
  bar.append(el('div', { class: 'lumgrad' }, svg), ...hs);
  const pos = () => ({ oLo: Math.max(0, r.lo - r.fadeLo), lo: r.lo, hi: r.hi, oHi: Math.min(100, r.hi + r.fadeHi) });
  const paint = () => {
    const p = pos();
    poly.setAttribute('points', `${p.oLo},30 ${p.lo},2 ${p.hi},2 ${p.oHi},30`);
    hs.forEach((h) => { h.style.left = p[h.dataset.k] + '%'; });
    label.textContent = `${Math.round(p.oLo)} · ${Math.round(r.lo)} – ${Math.round(r.hi)} · ${Math.round(p.oHi)}`;
  };
  let drag = null;
  const val = (e) => { const b = bar.getBoundingClientRect(); return Math.max(0, Math.min(100, ((e.clientX - b.left) / b.width) * 100)); };
  bar.addEventListener('pointerdown', (e) => {
    bar.setPointerCapture(e.pointerId);
    const v = val(e), p = pos();
    // nearest handle within reach, otherwise drag the whole range if inside it
    let best = null, bd = 4;
    for (const k of ['lo', 'hi', 'oLo', 'oHi']) { const d = Math.abs(p[k] - v); if (d < bd) { bd = d; best = k; } }
    drag = best ? { k: best } : (v > r.lo && v < r.hi ? { k: 'move', v0: v, lo: r.lo, hi: r.hi } : null);
  });
  bar.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const v = val(e);
    if (drag.k === 'lo') r.lo = Math.min(v, r.hi);
    else if (drag.k === 'hi') r.hi = Math.max(v, r.lo);
    else if (drag.k === 'oLo') r.fadeLo = Math.max(0, r.lo - v);
    else if (drag.k === 'oHi') r.fadeHi = Math.max(0, v - r.hi);
    else { const w = drag.hi - drag.lo, lo = Math.max(0, Math.min(100 - w, drag.lo + v - drag.v0)); r.lo = lo; r.hi = lo + w; }
    paint(); requestRender();
  });
  bar.addEventListener('pointerup', () => { if (!drag) return; drag = null; for (const k of ['lo', 'hi', 'fadeLo', 'fadeHi']) r[k] = Math.round(r[k] * 10) / 10; commit('Luminance range'); });
  bar.addEventListener('dblclick', () => { Object.assign(r, m.kind === 'luminance' ? { lo: 75, hi: 100, fadeLo: 15, fadeHi: 0 } : { lo: 0, hi: 100, fadeLo: 0, fadeHi: 0 }); paint(); requestRender(); commit('Reset luminance range'); });
  paint();
  return el('div', {}, bar, label);
}
// Brightness of the photo at a spot, on the same 0-100 scale the mask uses.
function brightnessAt(sxy) {
  const d = S.dev, c = pipeline.samplePreview(sxy[0], sxy[1]); if (!c) return null;
  const w = wbMultipliers(d.settings, d.info), k = Math.pow(2, d.settings.exposure + 0.25);
  const l = (0.2126 * c[0] * w[0] + 0.7152 * c[1] * w[1] + 0.0722 * c[2] * w[2]) * k;
  return Math.pow(Math.max(0, Math.min(1, l)), 1 / 2.2) * 100;
}

async function addMaskToPhoto(file, kind, label, canvas) {
  const m = await saveMaskFor(file, kind, label, canvas), id = m.id;
  if (S.dev && S.dev.file === file) {
    pipeline.setLocalMask(id, canvas);
    S.dev.settings.masks.push(m); S.selMask = id; S.maskShow = true;
    commit('Mask: ' + label); renderMasksPanel(); requestRender();
    toast(`${label} mask ready. Red shows what it covers (O hides it).`, 3500);
  } else {
    await appendToSidecar(file, 'masks', m, 'Mask: ' + label);
    toast(`${label} mask added to ${file.split(/[\\/]/).pop()}`, 4000);
  }
}

function renderMaskStatus() {
  if (maskStatusEl) maskStatusEl.textContent = maskJobs.length ? maskJobs.map((j) => `Finding ${j.label.toLowerCase()}…`).join('  ') + ' You can keep editing.' : '';
  renderJobsPill();
}

function renderMasksPanel() {
  const b = masksBodyEl; if (!b || !b.isConnected) return;
  b.innerHTML = '';
  if (maskSliderRange) { sliders.splice(maskSliderRange[0], maskSliderRange[1]); maskSliderRange = null; }
  if (!S.dev) return;
  const masks = S.dev.settings.masks || [];
  const obj = el('input', { type: 'text', placeholder: 'Object, e.g. the statue', style: 'flex:1; min-width:0' });
  const pickObj = () => (obj.value.trim() ? createMask('object', obj.value.trim()) : toast('Type what to select'));
  obj.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); pickObj(); } });
  const land = el('select', { style: 'flex:1' });
  for (const [v, t] of Object.entries(LANDSCAPE)) land.append(el('option', { value: v }, t));
  b.append(
    el('div', { class: 'row' }, el('button', { onclick: () => createMask('subject') }, 'Subject'), el('button', { onclick: () => createMask('people') }, 'People'), el('button', { onclick: () => createMask('sky') }, 'Sky'), el('button', { title: 'Paint a mask by hand', onclick: () => addBrushMask() }, 'Brush')),
    el('div', { class: 'row' }, el('button', { title: 'Luminance range: select by brightness, like Lightroom', onclick: () => addBrightnessMask() }, 'Luminance range'),
      el('button', { title: 'Select the dark parts of the photo', onclick: () => addBrightnessMask('darks') }, 'Darks'),
      el('button', { title: 'Select the bright parts of the photo', onclick: () => addBrightnessMask('brights') }, 'Brights')),
    el('div', { class: 'row' }, obj, el('button', { onclick: pickObj }, 'Select')),
    el('div', { class: 'row' }, el('label', {}, 'Landscape'), land, el('button', { onclick: () => createMask('landscape', land.value) }, 'Select')));
  maskStatusEl = el('div', { class: 'ai-status' }); b.append(maskStatusEl); renderMaskStatus();
  const list = el('div', { class: 'list' });
  if (!masks.length) list.append(el('div', { class: 'hint' }, 'No masks yet.'));
  masks.forEach((m, i) => {
    const on = el('input', { type: 'checkbox', title: 'Mask on / off' }); on.checked = m.enabled !== false;
    on.addEventListener('change', () => { m.enabled = on.checked; requestRender(); commit(`Mask ${m.label} ${on.checked ? 'on' : 'off'}`); });
    list.append(el('div', { class: 'item' + (S.selMask === m.id ? ' on' : ''), title: 'Click to edit this mask',
      onclick: (e) => { if (e.target.closest('input, .x')) return; S.selMask = S.selMask === m.id ? null : m.id; renderMasksPanel(); requestRender(); } },
      on, el('span', { class: 'grow' }, m.label + (m.invert ? ' (inverted)' : '')),
      el('span', { class: 'x', title: 'Delete mask', onclick: () => { masks.splice(i, 1); if (S.selMask === m.id) S.selMask = null; renderMasksPanel(); requestRender(); commit('Delete mask'); } }, '✕')));
  });
  b.append(list);
  const idx = masks.findIndex((m) => m.id === S.selMask);
  if (idx < 0) { if (masks.length) b.append(el('div', { class: 'hint' }, 'Click a mask to adjust it.')); return; }
  const m = masks[idx];
  const show = el('input', { type: 'checkbox' }); show.checked = S.maskShow;
  show.addEventListener('change', () => { S.maskShow = show.checked; requestRender(); });
  b.append(el('div', { class: 'sub' }, m.label),
    el('div', { class: 'row' }, el('label', { style: 'display:flex;gap:4px;align-items:center;width:auto' }, show, 'Overlay (O)'),
      el('button', { onclick: () => { m.invert = !m.invert; renderMasksPanel(); requestRender(); commit('Invert mask'); } }, 'Invert'),
      ...(m.kind === 'luminance' ? [] : [el('button', { title: 'Copy this mask to the AI brush', onclick: () => maskToBrush(m) }, '→ AI brush')])));
  const from = sliders.length;
  // Paint on the mask: add (Brush) or take away (Erase).
  if (m.kind !== 'luminance') {
    const act = S.tool === 'mbrush';
    b.append(el('div', { class: 'row' },
      el('button', { class: act && !S.mbrush.erase ? 'on' : '', title: 'Paint to add to this mask', onclick: () => (act && !S.mbrush.erase ? setTool(null) : startMaskBrush(false)) }, icon('wb', 14), ' Brush'),
      el('button', { class: act && S.mbrush.erase ? 'on' : '', title: 'Paint to take away from this mask', onclick: () => (act && S.mbrush.erase ? setTool(null) : startMaskBrush(true)) }, 'Erase'),
      ...(act ? [el('button', { onclick: () => setTool(null) }, 'Done')] : [])));
    if (act) b.append(mBrushSlider('size', 'Size', 5, 600), mBrushSlider('feather', 'Feather', 0, 100, '%'), mBrushSlider('flow', 'Flow', 1, 100, '%'),
      el('div', { class: 'hint' }, 'Hold ⌥ to switch between adding and erasing. [ and ] change the size.'));
  }
  // Brightness range: the whole mask for a Brightness mask, an optional limit for the others.
  const lumMask = m.kind === 'luminance';
  if (!lumMask) {
    const lim = el('input', { type: 'checkbox' }); lim.checked = !!m.range?.on;
    lim.addEventListener('change', () => { m.range = { lo: 0, hi: 100, feather: 30, ...m.range, on: lim.checked }; renderMasksPanel(); requestRender(); commit(`Brightness range ${lim.checked ? 'on' : 'off'}`); });
    b.append(el('div', { class: 'row' }, el('label', { style: 'display:flex;gap:4px;align-items:center;width:auto' }, lim, 'Only some brightness')));
  }
  if (lumMask || m.range?.on) {
    normRange(m);
    b.append(el('div', { class: 'sub' }, 'Brightness range'), lumBar(m),
      el('div', { class: 'row' }, el('button', { class: S.tool === 'lumpick' ? 'on' : '', title: 'Click the photo to select that brightness', onclick: () => { S.lumPickFor = m.id; setTool('lumpick'); } }, icon('wb', 14), ' Pick from photo'),
        el('button', { onclick: () => { Object.assign(m.range, { lo: 0, hi: 25, fadeLo: 0, fadeHi: 15 }); renderMasksPanel(); requestRender(); commit('Range: darks'); } }, 'Darks'),
        el('button', { onclick: () => { Object.assign(m.range, { lo: 75, hi: 100, fadeLo: 15, fadeHi: 0 }); renderMasksPanel(); requestRender(); commit('Range: brights'); } }, 'Brights')),
      el('div', { class: 'hint' }, 'Inner handles: full strength between them. Outer handles: how softly it fades out. Drag the middle to move the whole range. Red shows what it covers (O).'));
  }
  for (const [k, label, min, max, step, fmt] of MASK_ADJ) slider(b, { k: `masks.${idx}.adj.${k}`, label, min, max, step, fmt: fmt || fmtSigned });
  maskSliderRange = [from, sliders.length - from];
}

// ---------------- auto edit (Claude picks the sliders) ----------------
let autoStatusEl = null, autoBtn = null;
function buildAutoPanel(b) {
  const style = el('input', { type: 'text', placeholder: 'Style (optional), e.g. moody, bright and airy', style: 'flex:1; min-width:0' });
  style.value = S.autoStyle || '';
  style.addEventListener('input', () => { S.autoStyle = style.value; });
  const review = el('input', { type: 'checkbox' }); review.checked = S.autoReview !== false;
  review.addEventListener('change', () => { S.autoReview = review.checked; });
  autoBtn = el('button', { class: 'primary', onclick: () => autoEditNow(style.value) }, S.autoJob ? 'Working…' : 'Auto Edit with Claude');
  autoBtn.disabled = !!S.autoJob;
  autoStatusEl = el('div', { class: 'ai-status' }, S.autoJob ? S.autoJob.msg || '' : '');
  const look = S.dev?.settings.autoLook;
  b.append(
    el('div', { class: 'hint' }, 'Claude looks at the whole photo and sets the sliders, curve, colours and masks for it. Everything stays editable, and ⌘Z undoes it.'),
    el('div', { class: 'row' }, style),
    el('div', { class: 'row' }, el('label', { style: 'display:flex;gap:4px;align-items:center;width:auto' }, review, 'Let Claude check its result (slower, better)')),
    el('div', { class: 'row' }, autoBtn),
    autoStatusEl,
    ...(look ? [el('div', { class: 'ai-note' }, 'Last auto edit: ' + look)] : []));
}

async function autoEditNow(style = '') {
  const d = S.dev; if (!d || !pipeline.src.preview) return;
  if (S.autoJob) return toast('Auto edit is already running.');
  S.autoJob = { name: d.photo.name, msg: 'Starting…' };
  const say = (m) => { if (S.autoJob) S.autoJob.msg = m; if (autoStatusEl) autoStatusEl.textContent = m + ' You can keep working.'; };
  if (autoBtn) { autoBtn.disabled = true; autoBtn.textContent = 'Working…'; }
  renderJobsPill();
  const t0 = performance.now();
  try {
    const r = await runAutoEdit({ S, pipeline, sl, defaults, analysisImage, findMaskField, saveMaskFor },
      { style, review: S.autoReview !== false, onStatus: say });
    const secs = Math.round((performance.now() - t0) / 1000);
    const extra = r.notes.length ? ` (${r.notes.join('; ')})` : '';
    if (S.dev && S.dev.file === r.file) {
      S.dev.settings = r.settings;
      S.selMask = null;
      await afterSettingsReplaced();
      commit('Auto edit (Claude)');
      renderRight();
      toast(`Auto edit done in ${secs} s: ${r.look}${extra}`, 6000);
    } else {
      const [side, info] = await Promise.all([sl.readSidecar(r.file), sl.info(r.file)]);
      const hist = Array.isArray(side.history) && side.history.length ? side.history : [{ label: 'Import', settings: mergeSettings(defaults(info), {}) }];
      hist.push({ label: 'Auto edit (Claude)', settings: clone(r.settings) });
      await sl.writeSidecar(r.file, { settings: r.settings, history: hist, hIndex: hist.length - 1 });
      toast(`Auto edit on ${r.file.split(/[\\/]/).pop()} done in ${secs} s. Open it to see.`, 5000);
    }
    say(`Done in ${secs} s.${extra}`);
  } catch (e) {
    say('Auto edit stopped: ' + cleanErr(e));
    toast('Auto edit stopped: ' + cleanErr(e), 5000);
  } finally {
    S.autoJob = null; renderJobsPill();
    if (autoBtn) { autoBtn.disabled = false; autoBtn.textContent = 'Auto Edit with Claude'; }
  }
}

async function maskToBrush(m) {
  const img = await loadImageBitmap(m.file);
  resetMask();
  const W = maskCanvas.width, H = maskCanvas.height;
  const t = document.createElement('canvas'); t.width = W; t.height = H;
  const tx = t.getContext('2d', { willReadFrequently: true }); tx.drawImage(img, 0, 0, W, H);
  const d = tx.getImageData(0, 0, W, H);
  for (let i = 0; i < d.data.length; i += 4) { let v = d.data[i]; if (m.invert) v = 255 - v; d.data[i] = d.data[i + 1] = d.data[i + 2] = 255; d.data[i + 3] = v > 127 ? 255 : 0; }
  mctx.putImageData(d, 0, 0); S.maskDirty = true; pipeline.setMask(maskCanvas);
  if (S.tool !== 'brush') setTool('brush');
  requestRender();
  toast('Mask copied to the AI brush. Brush to add, ⌥ to erase, then say what to change.', 4000);
}

// ---------------- toolbar ----------------
function action(symbol, title, onclick, label = '', cls = '') {
  return el('button', { title, 'aria-label':title, onclick, class:cls }, icon(symbol), label || null);
}
function updateUndo() {
  const d = S.dev;
  if ($('#undo')) {
    $('#undo').disabled = !d || d.hIndex <= 0;
    $('#redo').disabled = !d || d.hIndex >= d.history.length - 1;
  }
}
function renderToolbar() {
  const t = $('#toolbar'), bar = $('#viewbar');
  t.replaceChildren(); bar.replaceChildren();
  const library = S.module === 'library', grid = library && S.libView === 'grid';
  const ph = S.photos[S.cur], matches = visible();
  $('#actions .primary').disabled = !ph;
  $('#modules [data-mod=develop]').disabled = !ph;
  for (const b of document.querySelectorAll('#modules button')) b.setAttribute('aria-pressed', b.classList.contains('on'));
  $('#guidance').textContent = keys(S.tool === 'crop' ? 'Drag to crop  ·  Return to finish' : S.tool === 'brush' ? 'Paint to select  ·  [ ] Resize  ·  ⌥ Erase' : S.tool === 'mbrush' ? (S.mbrush.erase ? 'Paint to erase from the mask' : 'Paint to add to the mask') + '  ·  [ ] Resize  ·  ⌥ Switch add / erase  ·  Esc Done' : S.tool === 'wb' ? 'Click a neutral gray area' : '');
  if (library) {
    const size = el('input', { type:'range', min:120, max:360, 'aria-label':'Thumbnail size', value:parseInt(getComputedStyle($('#grid')).getPropertyValue('--cell')) || 210 });
    size.addEventListener('input', () => $('#grid').style.setProperty('--cell', size.value + 'px'));
    bar.append(el('strong',{}, grid ? S.folder?.split(/[\\/]/).pop() || 'Library' : ph?.name || ''),
      el('span',{class:'count'}, S.selected.size > 1 ? S.selected.size+' selected' : matches.length+' photo'+(matches.length===1?'':'s')),
      el('div',{class:'spacer'}));
    if (grid) bar.append(size);
    const loupe = action('loupe','Loupe (E)',()=>setLibView('loupe'),'',grid?'':'on');
    loupe.disabled = !ph;
    bar.append(el('div',{class:'tabs'},action('library','Grid (G)',()=>setLibView('grid'),'',grid?'on':''),loupe));
    if (grid) return;
  } else {
    const back = action('undo','Undo (⌘Z)',undo), forward = action('redo','Redo (⇧⌘Z)',redo);
    back.id='undo'; forward.id='redo';
    bar.append(el('div',{class:'group'},back,forward), el('strong',{},ph?.name || ''),
      el('div',{class:'group'},action('film','Toggle filmstrip',()=>app.classList.toggle('hide-film')),
        action('loupe','Toggle 100% zoom (Z)',()=>{
          if (!S.dev?.previewSize) return;
          const r=imgRect(); zoomTo(r.x+r.w/2,r.y+r.h/2);
        }, S.zoom==='fit'?'Fit':Math.round(zoomScale()*100)+'%', S.zoom!=='fit'?'on':'')));
    updateUndo();
  }
  const idx = matches.findIndex(x=>x.i===S.cur);
  const prev = action('prev','Previous photo (←)',()=>step(-1)), next = action('next','Next photo (→)',()=>step(1));
  prev.disabled = idx<=0; next.disabled = idx>=matches.length-1;
  const nav = el('div',{class:'group nav'},prev,el('span',{},(idx+1)+' / '+matches.length),next);
  if (library) {
    t.append(nav, el('span',{class:'info'},S.dev?describe(S.dev.info):''), action('develop','Develop (D)',()=>setModule('develop'),'Develop'));
    return;
  }
  const tools = el('div',{class:'tools'});
  for (const [tool,symbol,label,title] of [['crop','crop','Crop','Crop (R)'], ['wb','wb','Picker','White balance (W)'], ['brush','sparkle','AI Edit','AI object brush (B)']]) {
    const b = action(symbol,title,()=>setTool(tool),label,S.tool===tool?'on':'');
    b.dataset.tool=tool; tools.append(b);
    if (tool === 'wb') tools.append(action('effects','Show masks',()=>{
      app.classList.remove('hide-sides');
      const section = $('#right [data-panel=masks]');
      if (section.classList.contains('closed')) section.querySelector('h3').click();
      section.scrollIntoView({block:'nearest'});
    }, 'Masks'));
  }
  t.append(nav, tools, el('div',{class:'group compare'},
    action('before','Show the whole photo before your edits (\\)',toggleBefore,S.before?'Before':'After',S.before?'on':''),
    action('split','Split comparison (Y)',toggleSplit,'',S.split?'on':'')));
}
function toggleBefore() { S.before = !S.before; S.split = false; viewer.classList.remove('split'); viewer.classList.toggle('before', S.before); renderToolbar(); requestRender(); }
function toggleSplit() { S.split = !S.split; S.before = false; viewer.classList.remove('before'); viewer.classList.toggle('split', S.split); renderToolbar(); requestRender(); }

// ---------------- export ----------------
async function openExport() {
  const ids = S.module === 'library' && S.selected.size > 1 ? [...S.selected].sort((a, b) => a - b) : (S.cur >= 0 ? [S.cur] : []);
  if (!ids.length) return toast('Nothing selected');
  const st = (S.state = await sl.getState());
  const ex = { format: 'jpeg', quality: 90, bits: 8, sizeMode: 'full', longEdge: 2048, dir: st.export?.dir || st.exportDefaultDir, ...(st.export || {}) };
  const m = $('#modal'); m.innerHTML = '';
  const fmt = el('select', {}, el('option', { value: 'jpeg' }, 'JPEG'), el('option', { value: 'png' }, 'PNG'), el('option', { value: 'tiff' }, 'TIFF'));
  const q = el('input', { type: 'range', min: 40, max: 100, value: ex.quality }); const qv = el('span', {}, ex.quality);
  const bits = el('select', {}, el('option', { value: 8 }, '8-bit'), el('option', { value: 16 }, '16-bit'));
  const sizeSel = el('select', {}, el('option', { value: 'full' }, 'Full size'), el('option', { value: 'long' }, 'Long edge'));
  const long = el('input', { type: 'text', value: ex.longEdge, style: 'width:70px' });
  const dir = el('span', { class: 'info', style: 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap' }, ex.dir);
  const bar = el('div'); const msg = el('div', { class: 'hint' });
  fmt.value = ex.format; bits.value = ex.bits; sizeSel.value = ex.sizeMode;
  const upd = () => {
    for (const field of [q, bits]) {
      const row = field.parentElement;
      row.hidden = row.previousElementSibling.hidden = (field === q) !== (fmt.value === 'jpeg');
    }
    long.hidden = long.nextElementSibling.hidden = sizeSel.value !== 'long';
    qv.textContent = q.value + '%';
  };
  fmt.onchange = upd; q.oninput = upd; sizeSel.onchange = upd;
  const go = el('button', { class: 'primary' }, ids.length > 1 ? `Export ${ids.length} photos` : 'Export');
  const cancel = el('button', { onclick: () => { $('#modal-wrap').hidden = true; } }, 'Cancel');
  m.append(el('h2', {}, ids.length > 1 ? `Export ${ids.length} photos` : `Export ${S.photos[ids[0]].name}`),
    el('div', { class: 'grid2' },
      el('label', {}, 'Format'), el('div', {}, fmt),
      el('label', {}, 'Quality'), el('div', { class: 'row', style: 'margin:0' }, q, qv),
      el('label', {}, 'Bit depth'), el('div', {}, bits),
      el('label', {}, 'Size'), el('div', { class: 'row', style: 'margin:0' }, sizeSel, long, el('span', { class: 'hint' }, 'px')),
      el('label', {}, 'Folder'), el('div', { class: 'row', style: 'margin:0' }, dir, el('button', { onclick: async () => { const p = await sl.pickExportDir(); if (p) { ex.dir = p; dir.textContent = p; } } }, 'Choose…'))),
    el('div', { class: 'bar' }, bar), msg, el('div', { class: 'actions' }, cancel, go));
  upd();
  $('#modal-wrap').hidden = false;
  go.onclick = async () => {
    Object.assign(ex, { format: fmt.value, quality: +q.value, bits: +bits.value, sizeMode: sizeSel.value, longEdge: parseInt(long.value) || 2048 });
    await sl.setState({ export: ex });
    go.disabled = true; cancel.disabled = true;
    let last = null;
    try {
      for (let n = 0; n < ids.length; n++) {
        const ph = S.photos[ids[n]];
        msg.textContent = `${n + 1} / ${ids.length}: ${ph.name}`;
        last = await exportPhoto(ph, ex, (f) => { bar.style.width = (((n + f) / ids.length) * 100).toFixed(1) + '%'; });
      }
      bar.style.width = '100%';
      $('#modal-wrap').hidden = true;
      toast(`Exported to ${last}`, 4000);
      sl.reveal(last);
    } catch (e) { msg.textContent = 'Export failed: ' + e.message; }
    finally { go.disabled = false; cancel.disabled = false; }
  };
}

async function exportPhoto(ph, ex, onProgress) {
  let settings, info;
  if (S.dev && S.dev.file === ph.file) { settings = S.dev.settings; info = S.dev.info; }
  else { info = await sl.info(ph.file); const side = await sl.readSidecar(ph.file); settings = mergeSettings(defaults(info), side.settings || {}); }
  onProgress(0.05);
  const p = await sl.decode(ph.file, 0, settings.lumaNR / 100, settings.colorNR / 100);
  const src = pipeline.loadSource('export', await fetchBuffer(p));
  await ensureLayers(settings.layers);
  await ensureLocalMasks(settings.masks);
  onProgress(0.3);
  try {
    const cr = settings.crop;
    let W = Math.round(cr.w * src.w), H = Math.round(cr.h * src.h);
    if (ex.sizeMode === 'long') { const k = Math.min(1, ex.longEdge / Math.max(W, H)); W = Math.max(1, Math.round(W * k)); H = Math.max(1, Math.round(H * k)); }
    const bitsOut = ex.format === 'jpeg' ? 8 : ex.bits;
    const sharpenScale = Math.max(1, (cr.w * src.w) / W);
    const pixels = pipeline.renderOffscreen({ kind: 'export', settings, info, sharpenScale }, W, H, bitsOut, (f) => onProgress(0.3 + f * 0.5));
    const base = ph.name.replace(/\.[^.]+$/, '');
    const out = await sl.writeExport({ pixels, width: W, height: H, bits: bitsOut, format: ex.format, quality: ex.quality / 100, outDir: ex.dir, baseName: base, source: ph.file });
    onProgress(1);
    return out;
  } finally { pipeline.dropSource('export'); }
}

// ---------------- shortcuts ----------------
const KEYS = [['G', 'Library grid'], ['E', 'Library loupe'], ['D', 'Develop'], ['← →', 'Previous / next photo'], ['0 – 5', 'Star rating'], ['P / X / U', 'Pick / reject / unflag'],
  ['\\', 'Before / after'], ['Y', 'Before | after side by side'], ['Z or double-click', 'Zoom 100% / fit'], ['Pinch', 'Zoom in / out'], ['Hold Space and drag', 'Move the photo'], ['J', 'Show pure black (blue) and pure white (red)'], ['Double-click a slider', 'Reset it'], ['R', 'Crop & straighten'], ['W', 'White balance picker'], ['B', 'AI object brush'], ['O', 'Show / hide the selected mask'],
  ['[ ]', 'Brush size'], ['⌘Z / ⇧⌘Z', 'Undo / redo'], ['⇧⌘C / ⇧⌘V', 'Copy / paste settings'], ['⇧⌘R', 'Reset all settings'], ['⇧⌘E', 'Export'], ['⇧⌘I', 'Import folder'],
  ['Tab', 'Hide side panels'], ['⇧Tab', 'Hide all panels'], ['Esc', 'Leave tool'], ['?', 'This list']];
function showKeys() {
  const m = $('#modal'); m.innerHTML = '';
  const k = el('div', { class: 'keys' }); for (const [a, b] of KEYS) k.append(el('b', {}, a), el('span', {}, b));
  m.append(el('h2', {}, 'Keyboard shortcuts'), k, el('div', { class: 'actions' }, el('button', { class: 'primary', onclick: () => ($('#modal-wrap').hidden = true) }, 'Close')));
  $('#modal-wrap').hidden = false;
}

window.addEventListener('keydown', (e) => {
  const typing = e.target.closest('input[type=text], textarea, select');
  const modalOpen = !$('#modal-wrap').hidden;
  if (modalOpen) { if (e.key === 'Escape') $('#modal-wrap').hidden = true; return; }
  const cmd = e.metaKey || e.ctrlKey;
  if (cmd && e.key.toLowerCase() === 'z' && !typing) { e.preventDefault(); e.shiftKey ? redo() : undo(); return; }
  if (cmd && e.shiftKey && e.key.toLowerCase() === 'e') { e.preventDefault(); openExport(); return; }
  if (cmd && e.shiftKey && e.key.toLowerCase() === 'i') { e.preventDefault(); importFolder(); return; }
  if (cmd && e.shiftKey && e.key.toLowerCase() === 'r') { e.preventDefault(); resetAll(); return; }
  if (cmd && e.shiftKey && e.key.toLowerCase() === 'c' && S.dev) { e.preventDefault(); S.clipboard = {}; for (const k of [...PRESET_KEYS, 'temp', 'tint', 'lumaNR', 'colorNR']) S.clipboard[k] = clone(S.dev.settings[k]); toast('Settings copied'); return; }
  if (cmd && e.shiftKey && e.key.toLowerCase() === 'v' && S.clipboard) { e.preventDefault(); pasteSettings(); return; }
  if (typing || cmd) return;
  if (e.target.matches('input[type=range]') && ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(e.key)) return;
  const k = e.key;
  if (k === ' ') { e.preventDefault(); if (!e.repeat) setSpace(true); return; }
  if (k === 'Tab') { e.preventDefault(); if (e.shiftKey) { const hidden = app.classList.toggle('hide-sides'); app.classList.toggle('hide-film', hidden); } else app.classList.toggle('hide-sides'); setTimeout(resize, 30); return; }
  if (k === 'g' || k === 'G') setLibView('grid');
  else if (k === 'e' || k === 'E') setLibView('loupe');
  else if (k === 'd' || k === 'D') setModule('develop');
  else if (k === 'ArrowRight') { e.preventDefault(); step(1); }
  else if (k === 'ArrowLeft') { e.preventDefault(); step(-1); }
  else if (/^[0-5]$/.test(k)) setRating(+k);
  else if (k === 'p' || k === 'P') setFlag(1);
  else if (k === 'x' || k === 'X') setFlag(-1);
  else if (k === 'u' || k === 'U') setFlag(0);
  else if (k === '\\' && S.dev) toggleBefore();
  else if ((k === 'y' || k === 'Y') && S.dev) toggleSplit();
  else if ((k === 'j' || k === 'J') && S.dev) toggleClip(S.clip === 3 ? 3 : 3 & ~(S.clip || 0));
  else if ((k === 'z' || k === 'Z') && S.dev) { const r = imgRect(); zoomTo(r.x + r.w / 2, r.y + r.h / 2); }
  else if ((k === 'r' || k === 'R') && S.dev) { if (S.module !== 'develop') setModule('develop'); setTool('crop'); }
  else if ((k === 'w' || k === 'W') && S.dev) { if (S.module !== 'develop') setModule('develop'); setTool('wb'); }
  else if ((k === 'b' || k === 'B') && S.dev) setTool('brush');
  else if (k === 'o' && S.dev) { S.maskShow = !S.maskShow; renderMasksPanel(); requestRender(); }
  else if (k === '[' && S.tool === 'mbrush') { S.mbrush.size = Math.max(5, Math.round(S.mbrush.size * 0.85)); renderMasksPanel(); requestRender(); }
  else if (k === ']' && S.tool === 'mbrush') { S.mbrush.size = Math.min(600, Math.round(S.mbrush.size * 1.18)); renderMasksPanel(); requestRender(); }
  else if (k === '[') { S.brush.size = Math.max(5, S.brush.size * 0.85); requestRender(); }
  else if (k === ']') { S.brush.size = Math.min(400, S.brush.size * 1.18); requestRender(); }
  else if (k === 'Enter' && S.tool === 'crop') setTool(null);
  else if (k === 'Escape') { if (S.tool) setTool(null); else if (S.zoom !== 'fit') { S.zoom = 'fit'; S.pan = { x: 0, y: 0 }; viewer.classList.remove('zoomed'); requestRender(); renderToolbar(); } }
  else if (k === '?') showKeys();
});

function pasteSettings() {
  if (!S.clipboard) return;
  const ids = S.module === 'library' && S.selected.size > 1 ? [...S.selected] : [S.cur];
  (async () => {
    for (const i of ids) {
      const ph = S.photos[i];
      if (S.dev && ph.file === S.dev.file) { Object.assign(S.dev.settings, clone(S.clipboard)); await afterSettingsReplaced(); commit('Paste Settings'); }
      else {
        const info = await sl.info(ph.file), side = await sl.readSidecar(ph.file);
        const settings = { ...mergeSettings(defaults(info), side.settings || {}), ...clone(S.clipboard) };
        const history = [...(side.history || [{ label: 'Import', settings: defaults(info) }]), { label: 'Paste Settings', settings }];
        await sl.writeSidecar(ph.file, { settings, history, hIndex: history.length - 1 });
        ph.edited = true;
      }
    }
    toast(`Pasted settings on ${ids.length} photo${ids.length > 1 ? 's' : ''}`);
    renderGrid();
  })();
}

// ---------------- start ----------------
document.querySelectorAll('#modules button').forEach((b) => b.addEventListener('click', () => setModule(b.dataset.mod)));
for (const b of document.querySelectorAll('#modules button')) b.prepend(icon(b.dataset.mod, 16));
$('#actions').append(
  action('help','Keyboard shortcuts (?)',showKeys),
  action('panels','Toggle sidebars (Tab)',()=>app.classList.toggle('hide-sides')),
  el('i',{class:'divider'}),
  action('import','Import photos or a folder (⇧⌘I)',importFolder,'Import'),
  action('export','Export (⇧⌘E)',openExport,'Export','primary'));
$('#empty-import').addEventListener('click', importFolder);
$('#modal-wrap').addEventListener('mousedown', (e) => { if (e.target.id === 'modal-wrap' && !e.target.querySelector('button.primary:disabled')) $('#modal-wrap').hidden = true; });

(async function start() {
  try { pipeline = new Pipeline(glCanvas); }
  catch (e) { document.body.innerHTML = `<p style="padding:40px">This Mac's graphics could not start: ${e.message}</p>`; return; }
  window.__sl = { S, pipeline }; // for debugging in DevTools
  S.state = await sl.getState();
  S.presets = await sl.getPresets();
  app.classList.add('lib-grid');
  setModule('library');
  await openFolder(S.state.lastFolder && S.state.folders.includes(S.state.lastFolder) ? S.state.lastFolder : S.state.folders[0] || null);
  resize();
})();
