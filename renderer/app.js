// Silverline UI: Library + Develop modules, panels, shortcuts, export and the AI object edit.
import { Pipeline } from './gl.js';
import { defaults, clone, wbMultipliers, curveLUT, HSL_BANDS, PRESET_KEYS, BUILTIN_PRESETS } from './settings.js';
import { maskBBox, chooseRegion, alignAndMatch, featherMask, binarize, canvasFromPixels, pngBase64, b64ToBlob } from './ai.js';

const sl = window.sl;
const $ = (s, el = document) => el.querySelector(s);
const el = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === 'class') e.className = v; else if (k === 'style') e.style.cssText = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (k === 'html') e.innerHTML = v;
    else e.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c != null) e.append(c.nodeType ? c : document.createTextNode(c));
  return e;
};
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// ---------------- app state ----------------
const S = {
  state: null, folder: null, photos: [], cur: -1, selected: new Set(),
  module: 'library', libView: 'grid', filter: 'all',
  dev: null, tool: null, before: false, split: false, zoom: 'fit', pan: { x: 0, y: 0 },
  presets: [], clipboard: null, brush: { size: 60, erase: false }, aiBusy: false, hslTab: 'hue',
};
let pipeline, openToken = 0;
const app = $('#app'), viewer = $('#viewer'), glCanvas = $('#gl'), overlay = $('#overlay');
const octx = overlay.getContext('2d');

// ---------------- toast / status ----------------
let toastTimer;
function toast(msg, ms = 2600) { const t = $('#toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), ms); }
function status(msg) { $('#status').textContent = msg || ''; }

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
  S.photos = folder ? await sl.listFolder(folder) : [];
  S.selected.clear();
  S.cur = S.photos.length ? 0 : -1;
  await sl.setState({ lastFolder: folder });
  renderLeft(); renderGrid(); renderStrip(); renderRight(); renderToolbar();
  $('#center').classList.toggle('empty', !S.photos.length);
  viewer.classList.toggle('empty', !S.photos.length);
  if (S.cur >= 0 && (S.module === 'develop' || S.libView === 'loupe')) openPhoto(S.cur);
  status(folder ? `${folder.split('/').pop()} — ${S.photos.length} photos` : '');
}

async function importFolder() {
  const r = await sl.pickFolder();
  if (r) await afterImport(r);
}

async function afterImport({ folder, file }) {
  S.state = await sl.getState();
  await openFolder(folder);
  if (file) {
    const i = S.photos.findIndex((ph) => ph.file === file);
    if (i >= 0) { S.selected.clear(); selectPhoto(i, {}); }
  }
}

// Drag a folder or RAW/DNG files onto the window to import them.
document.addEventListener('dragover', (e) => { e.preventDefault(); });
document.addEventListener('drop', async (e) => {
  e.preventDefault();
  const files = [...(e.dataTransfer?.files || [])];
  let last = null;
  for (const f of files) {
    try { last = await sl.addPath(sl.pathForFile(f)); } catch (err) { status(String(err.message || err).replace(/^.*Error: /, '')); }
  }
  if (last) await afterImport(last);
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
  markSelection(); renderRight();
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
function refreshMarks() { renderGrid(); renderStrip(); renderRight(); }

// ---------------- modules ----------------
function setModule(m) {
  if (m === 'develop' && S.cur < 0) return toast('Import a folder first');
  S.module = m;
  app.classList.toggle('mod-library', m === 'library');
  app.classList.toggle('mod-develop', m === 'develop');
  document.querySelectorAll('#modules button').forEach((b) => b.classList.toggle('on', b.dataset.mod === m));
  if (m === 'library') { setTool(null); app.classList.toggle('lib-grid', S.libView === 'grid'); }
  else app.classList.remove('lib-grid');
  renderLeft(); renderRight(); renderToolbar();
  if ((m === 'develop' || S.libView === 'loupe') && S.cur >= 0 && (!S.dev || S.dev.file !== S.photos[S.cur].file)) openPhoto(S.cur);
  resize();
}
function setLibView(v) {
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
    resetMask();
    renderLeft(); renderRight(); renderToolbar();
    requestRender();
    status(`${ph.name}  ·  ${describe(info)}`);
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
// Where the (cropped) image sits on the canvas, in canvas pixels.
function imgRect() {
  const W = glCanvas.width, H = glCanvas.height, dpr = window.devicePixelRatio || 1;
  const ps = S.dev.previewSize, cr = viewCrop();
  const cw = cr.w * ps.w, ch = cr.h * ps.h;
  if (S.zoom === '1:1' && S.tool !== 'crop') {
    const f = fullDims(), w = cr.w * f.w, h = cr.h * f.h;
    return { x: (W - w) / 2 + S.pan.x, y: (H - h) / 2 + S.pan.y, w, h };
  }
  const m = 24 * dpr, k = Math.min((W - 2 * m) / cw, (H - 2 * m) / ch);
  const w = cw * k, h = ch * k;
  return { x: (W - w) / 2, y: (H - h) / 2, w, h };
}

function draw() {
  renderPending = false;
  if (!S.dev || !pipeline.src.preview) { octx.clearRect(0, 0, overlay.width, overlay.height); return; }
  if (S.module === 'library' && S.libView === 'grid') return;
  const d = S.dev, r = imgRect();
  const kind = S.zoom === '1:1' && pipeline.src.full && S.tool !== 'crop' ? 'full' : 'preview';
  const src = pipeline.src[kind];
  const sharpenScale = Math.max(1, (viewCrop().w * src.w) / r.w);
  const o = { kind, settings: d.settings, info: d.info, imgRect: r, cropOverride: S.tool === 'crop' ? viewCrop() : null,
    showMask: S.tool === 'brush' || S.maskDirty, sharpenScale, before: S.before && !S.split, split: S.split ? 0.5 : null };
  pipeline.render(o);
  drawOverlay(r);
  clearTimeout(histTimer);
  histTimer = setTimeout(drawHistogram, 120);
}

// ---------------- overlay: crop frame, brush cursor ----------------
let pointer = null;
function drawOverlay(r) {
  octx.clearRect(0, 0, overlay.width, overlay.height);
  const dpr = window.devicePixelRatio || 1;
  if (S.tool === 'crop') {
    const c = S.dev.settings.crop;
    const x = r.x + c.x * r.w, y = r.y + c.y * r.h, w = c.w * r.w, h = c.h * r.h;
    octx.fillStyle = 'rgba(0,0,0,0.55)';
    octx.beginPath(); octx.rect(0, 0, overlay.width, overlay.height); octx.rect(x, y, w, h); octx.fill('evenodd');
    octx.strokeStyle = 'rgba(255,255,255,0.35)'; octx.lineWidth = 1;
    octx.beginPath();
    for (let k = 1; k < 3; k++) { octx.moveTo(x + (w * k) / 3, y); octx.lineTo(x + (w * k) / 3, y + h); octx.moveTo(x, y + (h * k) / 3); octx.lineTo(x + w, y + (h * k) / 3); }
    octx.stroke();
    octx.strokeStyle = '#fff'; octx.lineWidth = 1.5 * dpr; octx.strokeRect(x, y, w, h);
    const L = 16 * dpr; octx.lineWidth = 4 * dpr;
    for (const [cx, cy, sx, sy] of [[x, y, 1, 1], [x + w, y, -1, 1], [x, y + h, 1, -1], [x + w, y + h, -1, -1]]) {
      octx.beginPath(); octx.moveTo(cx, cy + sy * L); octx.lineTo(cx, cy); octx.lineTo(cx + sx * L, cy); octx.stroke();
    }
  }
  if (S.tool === 'brush' && pointer) {
    octx.strokeStyle = '#fff'; octx.lineWidth = 1.5 * dpr;
    octx.beginPath(); octx.arc(pointer.x, pointer.y, S.brush.size * dpr / 2, 0, Math.PI * 2); octx.stroke();
    octx.strokeStyle = '#000'; octx.lineWidth = 1 * dpr;
    octx.beginPath(); octx.arc(pointer.x, pointer.y, S.brush.size * dpr / 2 + 1.5 * dpr, 0, Math.PI * 2); octx.stroke();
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
  } else if (S.tool === 'brush') {
    drag = { kind: 'brush', last: null }; S.brush.erase = e.altKey; paintAt(x, y);
  } else if (S.zoom === '1:1') {
    drag = { kind: 'pan', x, y, pan: { ...S.pan }, moved: false };
  } else if (S.module === 'develop' || S.libView === 'loupe') {
    zoomTo(x, y);
  }
});
overlay.addEventListener('pointermove', (e) => {
  const dpr = window.devicePixelRatio || 1, x = e.offsetX * dpr, y = e.offsetY * dpr;
  pointer = { x, y };
  if (S.tool === 'brush') requestRender();
  if (!drag) return;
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
  drag = null;
});
overlay.addEventListener('pointerleave', () => { pointer = null; if (S.tool === 'brush') requestRender(); });
overlay.addEventListener('dblclick', () => { if (S.tool === 'crop') setTool(null); });

function zoomTo(x, y) {
  if (S.zoom === 'fit') {
    const before = imgRect(), u = (x - before.x) / before.w, v = (y - before.y) / before.h;
    S.zoom = '1:1'; S.pan = { x: 0, y: 0 };
    const after = imgRect();
    S.pan = { x: x - (after.x + u * after.w), y: y - (after.y + v * after.h) };
    viewer.classList.add('zoomed');
    ensureFull().then(requestRender).catch(() => {});
  } else { S.zoom = 'fit'; S.pan = { x: 0, y: 0 }; viewer.classList.remove('zoomed'); }
  requestRender(); renderToolbar();
}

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
  viewer.classList.toggle('tool-brush', t === 'brush');
  viewer.classList.toggle('tool-wb', t === 'wb');
  if (t === 'brush' && S.module !== 'develop') setModule('develop');
  renderToolbar(); requestRender();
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
  const h = el('h3', {}, title, right ? el('span', { class: 'right' }, right) : null);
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

function slider(parent, { k, label, min, max, step = 1, cls = '', fmt = fmtSigned, track, onDone, scale }) {
  const range = scale ? el('input', { type: 'range', min: 0, max: 1000, step: 1 }) : el('input', { type: 'range', min, max, step });
  const num = el('input', { type: 'text' });
  const lab = el('label', { title: 'Double-click to reset' }, label);
  const row = el('div', { class: 'sl ' + cls }, lab, range, num);
  if (track) row.style.setProperty('--trk', track);
  const get = () => getPath(S.dev.settings, k);
  const show = () => { const v = S.dev ? get() : 0; range.value = scale ? scale.toPos(clamp(+v || min, min, max)) : v; num.value = fmt(+(+v).toFixed(step < 1 ? 2 : 0)); };
  const set = (v) => { setPath(S.dev.settings, k, clamp(+v, min, max)); show(); requestRender(); };
  const done = () => { commit(`${label} ${fmt(+(+get()).toFixed(step < 1 ? 2 : 0))}`); onDone && onDone(); };
  range.addEventListener('input', () => S.dev && set(scale ? scale.fromPos(+range.value) : range.value));
  range.addEventListener('change', () => S.dev && done());
  num.addEventListener('keydown', (e) => { if (e.key === 'Enter') { const v = parseFloat(num.value); if (!isNaN(v)) { set(v); done(); } num.blur(); } if (e.key === 'Escape') { show(); num.blur(); } });
  lab.addEventListener('dblclick', () => { if (!S.dev) return; set(getPath(S.dev.base, k)); done(); });
  sliders.push(show); parent.append(row); show();
  return row;
}
function syncControls() { sliders.forEach((f) => f()); drawCurve(); }

let histCanvas, histInfo, curveCanvas;
function renderLeft() {
  const L = $('#left'); L.innerHTML = '';
  if (S.module === 'library') {
    L.append(panel('Folders', (b) => {
      const list = el('div', { class: 'list' });
      for (const f of S.state.folders) {
        list.append(el('div', { class: 'item' + (f === S.folder ? ' on' : ''), title: f, onclick: (e) => { if (!e.target.classList.contains('x')) openFolder(f); } },
          el('span', {}, '▤'), el('span', { class: 'grow' }, f.split('/').pop()),
          el('span', { class: 'x', title: 'Remove from library (files stay on disk)', onclick: async () => { S.state = await sl.removeFolder(f); if (f === S.folder) openFolder(S.state.lastFolder); else renderLeft(); } }, '✕')));
      }
      if (!S.state.folders.length) list.append(el('div', { class: 'hint' }, 'No folders yet.'));
      b.append(list, el('div', { class: 'row' }, el('button', { onclick: importFolder }, 'Import Folder…')));
    }));
    L.append(panel('Filter', (b) => {
      const sel = el('select', { onchange: () => { S.filter = sel.value; renderGrid(); renderStrip(); } });
      for (const [v, t] of [['all', 'All photos'], ['picked', 'Picked'], ['unflagged', 'Unflagged'], ['rejected', 'Rejected'], ['r1', '★ and up'], ['r2', '★★ and up'], ['r3', '★★★ and up'], ['r4', '★★★★ and up'], ['r5', '★★★★★']]) sel.append(el('option', { value: v }, t));
      sel.value = S.filter; b.append(sel);
    }));
    return;
  }
  // Develop
  L.append(panel('Presets', (b) => {
    const list = el('div', { class: 'list' });
    const all = [...BUILTIN_PRESETS, ...S.presets];
    for (const p of all) {
      list.append(el('div', { class: 'item', onclick: (e) => { if (!e.target.classList.contains('x')) applyPreset(p); } },
        el('span', { class: 'grow' }, p.name), p.builtin ? el('span', { class: 'ai-note' }, 'built-in') :
          el('span', { class: 'x', title: 'Delete preset', onclick: async () => { S.presets = S.presets.filter((q) => q !== p); await sl.setPresets(S.presets); renderLeft(); } }, '✕')));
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
  for (let i = d.history.length - 1; i >= 0; i--) {
    h.append(el('div', { class: 'item' + (i === d.hIndex ? ' on' : '') + (i > d.hIndex ? ' future' : ''), onclick: () => gotoHistory(i) }, el('span', { class: 'grow' }, d.history[i].label)));
  }
}

function applyPreset(p) {
  if (!S.dev) return;
  const base = S.dev.base;
  for (const k of PRESET_KEYS) S.dev.settings[k] = clone(p.settings[k] ?? base[k]);
  S.dev.settings.hsl = { ...clone(base.hsl), ...(p.settings.hsl ? clone(p.settings.hsl) : {}) };
  syncControls(); requestRender(); commit('Preset: ' + p.name);
}

function renderRight() {
  const R = $('#right'); R.innerHTML = ''; sliders.length = 0;
  if (S.module === 'library') {
    const ph = S.photos[S.cur];
    R.append(panel('Quick Develop', (b) => {
      if (!ph) return b.append(el('div', { class: 'hint' }, 'No photo selected.'));
      const stars = el('div', { class: 'row stars-row' }, el('label', {}, 'Rating'));
      for (let n = 0; n <= 5; n++) stars.append(el('button', { class: ph.rating === n ? 'on' : '', onclick: () => setRating(n) }, n ? '★'.repeat(n) : '–'));
      const flags = el('div', { class: 'row' }, el('label', {}, 'Flag'),
        el('button', { class: ph.flag === 1 ? 'on' : '', onclick: () => setFlag(1) }, 'Pick (P)'),
        el('button', { class: ph.flag === -1 ? 'on' : '', onclick: () => setFlag(-1) }, 'Reject (X)'),
        el('button', { onclick: () => setFlag(0) }, 'Clear (U)'));
      b.append(stars, flags, el('div', { class: 'row' }, el('button', { class: 'primary', onclick: () => setModule('develop') }, 'Edit in Develop (D)'), el('button', { onclick: openExport }, 'Export…')));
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
    b.append(histCanvas, histInfo);
  }, { id: 'hist' }));
  R.append(panel('Basic', (b) => {
    b.append(el('div', { class: 'row' }, el('span', { class: 'sub', style: 'margin:0;flex:1' }, 'White Balance'),
      el('button', { 'data-tool': 'wb', class: S.tool === 'wb' ? 'on' : '', title: 'White balance picker (W)', onclick: () => setTool('wb') }, '◎ Pick'),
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
    const redecode = async () => { status('Applying noise reduction…'); await loadPreview(); S.dev.fullKey = null; requestRender(); status(`${S.dev.photo.name}  ·  ${describe(S.dev.info)}`); };
    slider(b, { k: 'lumaNR', label: 'Luminance', min: 0, max: 100, fmt: String, onDone: redecode });
    slider(b, { k: 'colorNR', label: 'Color', min: 0, max: 100, fmt: String, onDone: redecode });
  }, { id: 'detail', open: false }));
  R.append(panel('Effects', (b) => { slider(b, { k: 'vignette', label: 'Vignette', min: -100, max: 100 }); }, { id: 'effects', open: false }));
  R.append(panel('Crop & Straighten', (b) => {
    const asp = el('select', { onchange: () => { S.dev.settings.crop.aspect = asp.value; S.dev.settings.crop = applyAspect(S.dev.settings.crop); requestRender(); commit('Crop ratio ' + asp.value); } });
    for (const k of Object.keys(ASPECTS)) asp.append(el('option', { value: k }, k === 'original' ? 'As shot' : k === 'free' ? 'Free' : k));
    asp.value = S.dev?.settings.crop.aspect || 'original';
    b.append(el('div', { class: 'row' }, el('button', { 'data-tool': 'crop', class: S.tool === 'crop' ? 'on' : '', onclick: () => setTool('crop') }, '⛶ Crop (R)'), el('label', {}, 'Aspect'), asp,
      el('button', { onclick: () => { S.dev.settings.crop = { x: 0, y: 0, w: 1, h: 1, angle: 0, aspect: 'original' }; asp.value = 'original'; syncControls(); requestRender(); commit('Reset crop'); } }, 'Reset')));
    const angle = slider(b, { k: 'crop.angle', label: 'Angle', min: -45, max: 45, step: 0.1, fmt: (v) => v.toFixed(1) + '°' });
    angle.querySelector('input[type=range]').addEventListener('input', () => { S.dev.settings.crop = shrinkToFit(S.dev.settings.crop); requestRender(); });
  }, { id: 'crop', open: false }));
  R.append(panel('AI Object Edit', buildAiPanel, { id: 'ai' }));
  syncControls();
}

function resetAll() {
  if (!S.dev) return;
  S.dev.settings = { ...clone(S.dev.base), layers: S.dev.settings.layers.map((l) => ({ ...l, enabled: false })) };
  afterSettingsReplaced(); commit('Reset all');
}

// ---------------- histogram ----------------
function drawHistogram() {
  if (!histCanvas || !S.dev || S.module !== 'develop' || !pipeline.src.preview) return;
  const h = pipeline.histogram({ kind: 'preview', settings: S.dev.settings, info: S.dev.info });
  const c = histCanvas.getContext('2d'), W = histCanvas.width, H = histCanvas.height;
  c.clearRect(0, 0, W, H);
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
  b.append(
    el('div', { class: 'hint' }, '1. Brush over the object and the space it should grow into. Hold ⌥ to erase.'),
    el('div', { class: 'row' }, el('button', { 'data-tool': 'brush', class: S.tool === 'brush' ? 'on' : '', onclick: () => setTool('brush') }, '✎ Brush (B)'),
      el('label', {}, 'Size'), size, el('button', { onclick: () => { resetMask(); requestRender(); } }, 'Clear')),
    el('div', { class: 'hint' }, '2. Say what to change:'), aiPrompt,
    el('div', { class: 'row' }, aiGenBtn, aiCancelBtn),
    aiStatusEl,
    el('div', { class: 'ai-note' }, 'Sends only the area around your brush (plus a small copy of the whole photo for context) to ChatGPT through Codex. Uses your ChatGPT plan, no API key. Everything outside the brushed area stays pixel-for-pixel the same.'),
    el('div', { class: 'sub' }, 'AI layers'), aiLayersEl);
  renderAiLayers();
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
sl.onAiProgress((m) => { if (aiStatusEl) aiStatusEl.textContent = m; status(m); });

async function aiGenerate() {
  const d = S.dev; if (!d || S.aiBusy) return;
  const prompt = aiPrompt.value.trim();
  if (!prompt) return toast('Type what to change first');
  const bb = maskBBox(maskCanvas);
  if (!bb) return toast('Brush over the object first (B)');
  S.aiBusy = true; aiGenBtn.disabled = true; aiCancelBtn.style.display = ''; aiStatusEl.textContent = 'Preparing…';
  const t0 = performance.now();
  try {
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

    const res = await sl.aiEdit({ contextPng: pngBase64(ctxImg), cropPng: pngBase64(crop), maskPng: pngBase64(maskSend), prompt });
    aiStatusEl.textContent = 'Blending the result in…';
    const bmp = await createImageBitmap(b64ToBlob(res.png, 'image/png'), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' });
    const fixed = alignAndMatch(crop, bmp, maskSend);
    // layer image at full resolution of the region
    const L = document.createElement('canvas'); L.width = regW; L.height = regH;
    const lc = L.getContext('2d'); lc.imageSmoothingQuality = 'high'; lc.drawImage(fixed.canvas, 0, 0, regW, regH);
    const M = featherMask(maskCanvas, reg, regW, regH);
    const id = 'ai-' + Date.now().toString(36);
    const saved = await sl.saveLayer(d.file, id, pngBase64(L), pngBase64(M));
    pipeline.setLayerTextures(id, L, M);
    d.settings.layers.push({ id, rect, prompt, enabled: true, image: saved.image, mask: saved.mask, created: new Date().toISOString(), shift: [fixed.dx, fixed.dy], gain: fixed.gain });
    resetMask(); setTool(null);
    commit('AI: ' + prompt.slice(0, 40));
    renderAiLayers(); requestRender();
    aiStatusEl.textContent = `Done in ${Math.round((performance.now() - t0) / 1000)} s. Toggle it under AI layers.`;
    status(`${d.photo.name}  ·  ${describe(d.info)}`);
  } catch (e) {
    aiStatusEl.textContent = e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '');
    status('');
  } finally {
    S.aiBusy = false; aiGenBtn.disabled = false; aiCancelBtn.style.display = 'none';
  }
}

// ---------------- toolbar ----------------
function renderToolbar() {
  const t = $('#toolbar'); t.innerHTML = '';
  if (S.module === 'library') {
    t.append(el('button', { class: S.libView === 'grid' ? 'on' : '', title: 'Grid (G)', onclick: () => setLibView('grid') }, '▦ Grid'),
      el('button', { class: S.libView === 'loupe' ? 'on' : '', title: 'Loupe (E)', onclick: () => setLibView('loupe') }, '▢ Loupe'));
    const size = el('input', { type: 'range', min: 120, max: 360, value: parseInt(getComputedStyle($('#grid')).getPropertyValue('--cell')) || 190, style: 'width:120px' });
    size.addEventListener('input', () => $('#grid').style.setProperty('--cell', size.value + 'px'));
    t.append(el('span', { class: 'spacer' }), el('label', { class: 'info' }, 'Thumbnails'), size,
      el('button', { onclick: importFolder }, 'Import…'), el('button', { onclick: openExport }, 'Export…'), el('button', { onclick: showKeys, title: 'Shortcuts (?)' }, '?'));
    return;
  }
  const d = S.dev;
  t.append(
    el('button', { class: S.before && !S.split ? 'on' : '', title: 'Before / after (\\)', onclick: () => { S.before = !S.before; S.split = false; viewer.classList.remove('split'); renderToolbar(); requestRender(); } }, 'Before'),
    el('button', { class: S.split ? 'on' : '', title: 'Side by side (Y)', onclick: toggleSplit }, '◧ Split'),
    el('button', { class: S.zoom === '1:1' ? 'on' : '', title: 'Zoom 100% (Z)', onclick: () => { const r = imgRect(); zoomTo(r.x + r.w / 2, r.y + r.h / 2); } }, '1:1'),
    el('button', { 'data-tool': 'crop', class: S.tool === 'crop' ? 'on' : '', title: 'Crop (R)', onclick: () => setTool('crop') }, '⛶'),
    el('button', { 'data-tool': 'wb', class: S.tool === 'wb' ? 'on' : '', title: 'White balance picker (W)', onclick: () => setTool('wb') }, '◎'),
    el('button', { 'data-tool': 'brush', class: S.tool === 'brush' ? 'on' : '', title: 'AI object brush (B)', onclick: () => setTool('brush') }, '✎ AI'),
    el('span', { class: 'info' }, S.tool === 'crop' ? 'Drag the frame edges or move it. Enter or R when done.' : S.tool === 'brush' ? 'Paint the object. [ ] brush size, ⌥ erases.' : S.tool === 'wb' ? 'Click something that should be neutral grey.' : (d ? `${d.photo.name}  ·  ${describe(d.info)}` : '')),
    el('span', { class: 'spacer' }),
    el('button', { onclick: undo, title: 'Undo (⌘Z)' }, '↶'), el('button', { onclick: redo, title: 'Redo (⇧⌘Z)' }, '↷'),
    el('button', { onclick: openExport, title: 'Export (⇧⌘E)' }, 'Export…'), el('button', { onclick: showKeys, title: 'Shortcuts (?)' }, '?'));
}
function toggleSplit() { S.split = !S.split; S.before = false; viewer.classList.toggle('split', S.split); renderToolbar(); requestRender(); }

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
  const upd = () => { q.parentElement.style.display = fmt.value === 'jpeg' ? '' : 'none'; bits.parentElement.style.display = fmt.value === 'jpeg' ? 'none' : ''; long.style.display = sizeSel.value === 'long' ? '' : 'none'; qv.textContent = q.value; };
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
  ['\\', 'Before / after'], ['Y', 'Before | after side by side'], ['Z or click', 'Zoom 100% / fit'], ['R', 'Crop & straighten'], ['W', 'White balance picker'], ['B', 'AI object brush'],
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
  else if (k === '\\' && S.dev) { S.before = !S.before; S.split = false; viewer.classList.remove('split'); renderToolbar(); requestRender(); }
  else if ((k === 'y' || k === 'Y') && S.dev) toggleSplit();
  else if ((k === 'z' || k === 'Z') && S.dev) { const r = imgRect(); zoomTo(r.x + r.w / 2, r.y + r.h / 2); }
  else if ((k === 'r' || k === 'R') && S.dev) { if (S.module !== 'develop') setModule('develop'); setTool('crop'); }
  else if ((k === 'w' || k === 'W') && S.dev) { if (S.module !== 'develop') setModule('develop'); setTool('wb'); }
  else if ((k === 'b' || k === 'B') && S.dev) setTool('brush');
  else if (k === '[') { S.brush.size = Math.max(5, S.brush.size * 0.85); requestRender(); }
  else if (k === ']') { S.brush.size = Math.min(400, S.brush.size * 1.18); requestRender(); }
  else if (k === 'Enter' && S.tool === 'crop') setTool(null);
  else if (k === 'Escape') { if (S.tool) setTool(null); else if (S.zoom === '1:1') { S.zoom = 'fit'; viewer.classList.remove('zoomed'); requestRender(); } }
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
