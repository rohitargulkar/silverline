// Auto Edit: Claude looks at the whole photo and chooses real Silverline settings
// (global sliders, tone curve, HSL and up to 4 local masks). Nothing is repainted by AI;
// the result is an ordinary, fully editable set of sliders, like a custom preset for this photo.
//
//   render photo with defaults ─► Claude picks settings ─► find mask areas ─► apply
//        ─► (optional) Claude looks at its own result and corrects it ─► one history step

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const num = (v, a, b, d = 0) => (Number.isFinite(+v) && v !== null && v !== '' ? clamp(+v, a, b) : d);
const SIGNED = ['contrast', 'highlights', 'shadows', 'whites', 'blacks', 'clarity', 'vibrance', 'saturation', 'vignette'];
const ADJ = { exposure: [-4, 4], contrast: [-100, 100], highlights: [-100, 100], shadows: [-100, 100], temp: [-100, 100], tint: [-100, 100], clarity: [-100, 100], saturation: [-100, 100] };
const KINDS = ['subject', 'people', 'sky', 'object', 'landscape'];
const LAND = ['mountains', 'water', 'vegetation', 'ground', 'architecture', 'natural-ground'];

// Claude's global values → safe settings (anything missing or odd falls back to the default).
export function cleanGlobal(g = {}, base) {
  g = g && typeof g === 'object' ? g : {};
  const s = {
    temp: Math.round(num(g.temp, 2000, 50000, base.temp) / 50) * 50,
    tint: Math.round(num(g.tint, -150, 150, base.tint)),
    exposure: Math.round(num(g.exposure, -5, 5) * 100) / 100,
    sharpen: Math.round(num(g.sharpen, 0, 150, base.sharpen)),
    lumaNR: Math.round(num(g.lumaNR, 0, 100, base.lumaNR)),
    colorNR: Math.round(num(g.colorNR, 0, 100, base.colorNR)),
  };
  for (const k of SIGNED) s[k] = Math.round(num(g[k], -100, 100));
  // tone curve: sorted points in 0..1 with both ends
  let c = Array.isArray(g.curve) ? g.curve.filter((p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(+p[0]) && Number.isFinite(+p[1])) : [];
  c = c.map(([x, y]) => [clamp(+x, 0, 1), clamp(+y, 0, 1)]).sort((a, b) => a[0] - b[0]).slice(0, 16);
  if (c.length >= 2) {
    if (c[0][0] > 0) c.unshift([0, c[0][1]]); else c[0][0] = 0;
    if (c[c.length - 1][0] < 1) c.push([1, c[c.length - 1][1]]); else c[c.length - 1][0] = 1;
    c = c.filter((p, i) => i === 0 || p[0] - c[i - 1][0] >= 0.02 || i === c.length - 1);
    s.curve = c;
  } else s.curve = base.curve;
  const band = (a) => (Array.isArray(a) && a.length === 8 ? a.map((v) => Math.round(num(v, -100, 100))) : Array(8).fill(0));
  const h = g.hsl && typeof g.hsl === 'object' ? g.hsl : {};
  s.hsl = { hue: band(h.hue), sat: band(h.sat), lum: band(h.lum) };
  return s;
}

export function cleanAdj(a = {}) {
  const o = {};
  for (const [k, [lo, hi]] of Object.entries(ADJ)) o[k] = k === 'exposure' ? Math.round(num(a?.[k], lo, hi) * 100) / 100 : Math.round(num(a?.[k], lo, hi));
  return o;
}

export function cleanMasks(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((m) => m && KINDS.includes(m.select)).map((m) => {
    let what = String(m.what || '').trim().slice(0, 120);
    if (m.select === 'landscape' && !LAND.includes(what)) what = LAND.find((l) => what.toLowerCase().includes(l.split('-')[0])) || 'vegetation';
    if (m.select === 'object' && !what) what = String(m.name || '').slice(0, 120);
    return { name: String(m.name || m.select).slice(0, 40), select: m.select, what, invert: !!m.invert, why: String(m.why || '').slice(0, 200), adj: cleanAdj(m.adj) };
  }).filter((m) => m.select !== 'object' || m.what).slice(0, 4);
}

const toJpeg = (canvas, maxPx = 1568) => {
  const k = Math.min(1, maxPx / Math.max(canvas.width, canvas.height));
  const c = document.createElement('canvas'); c.width = Math.round(canvas.width * k); c.height = Math.round(canvas.height * k);
  const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(canvas, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', 0.9).split(',')[1];
};

// ctx: { S, pipeline, sl, defaults, analysisImage, findMaskField, saveMaskFor }
// Resolves with { file, settings, look, notes } for the photo that was open when it started.
export async function runAutoEdit(ctx, { style = '', review = true, onStatus = () => {} } = {}) {
  const { S, pipeline, sl } = ctx;
  const d = S.dev;
  const file = d.file, info = d.info;
  const keepManual = (d.settings.masks || []).filter((m) => !m.auto);
  // Start from the camera defaults, keeping the crop and any AI layers.
  const base = { ...ctx.defaults(info), crop: d.settings.crop, layers: d.settings.layers, masks: [] };
  const A = ctx.analysisImage(d, base);
  const before = toJpeg(A.img);

  onStatus('Claude is looking at the whole photo…');
  const r1 = await sl.autoEdit({ jpegB64: before, info, style });
  const g1 = cleanGlobal(r1.global, base);
  const want = cleanMasks(r1.masks);
  const notes = [];

  if (want.length) onStatus(`Finding ${want.map((m) => m.name.toLowerCase()).join(', ')}…`);
  const found = await Promise.all(want.map(async (m) => {
    try { return { ...m, canvas: await ctx.findMaskField(m.select, m.what, A) }; }
    catch { notes.push(`couldn't find ${m.name.toLowerCase()}`); return null; }
  }));
  const ok = found.filter(Boolean);
  const saved = await Promise.all(ok.map((m) => ctx.saveMaskFor(file, m.select, m.name, m.canvas, { auto: true, invert: m.invert, adj: m.adj, why: m.why })));
  saved.forEach((m, i) => pipeline.setLocalMask(m.id, ok[i].canvas));

  let settings = { ...base, ...g1, masks: [...keepManual, ...saved], autoLook: r1.look || '' };
  let look = r1.look || '';

  // Second look: Claude sees its own result and corrects it (only if the photo is still open).
  if (review && S.dev === d) {
    onStatus('Claude is checking the result…');
    const B = ctx.analysisImage(d, settings);
    const previous = { look, global: g1, masks: ok.map(({ canvas, ...m }) => m) };
    try {
      const r2 = await sl.autoEdit({ jpegB64: before, resultJpegB64: toJpeg(B.img), info, style, previous });
      const g2 = cleanGlobal(r2.global, base);
      const upd = Array.isArray(r2.masks) ? r2.masks : [];
      const kept = [];
      saved.forEach((m, i) => {
        const u = upd[i];
        if (u && u.remove) return;
        if (u && u.adj) m.adj = cleanAdj(u.adj);
        if (u && typeof u.invert === 'boolean') m.invert = u.invert;
        kept.push(m);
      });
      look = r2.look || look; notes.push('checked by Claude');
      settings = { ...base, ...g2, masks: [...keepManual, ...kept], autoLook: look };
    } catch (e) { notes.push('second check skipped: ' + String(e.message || e).slice(0, 80)); }
  }
  return { file, settings, look, notes };
}
