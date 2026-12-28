// Develop settings: defaults, white balance maths, tone-curve lookup table, presets.

export const HSL_BANDS = ['Red', 'Orange', 'Yellow', 'Green', 'Aqua', 'Blue', 'Purple', 'Magenta'];

export function defaults(info = {}) {
  return {
    temp: Math.round(info.asShotTemp || 5500),
    tint: Math.round(info.asShotTint || 0),
    exposure: 0, contrast: 0, highlights: 0, shadows: 0, whites: 0, blacks: 0,
    clarity: 0, vibrance: 0, saturation: 0,
    curve: [[0, 0], [1, 1]],
    hsl: { hue: Array(8).fill(0), sat: Array(8).fill(0), lum: Array(8).fill(0) },
    sharpen: 25, lumaNR: Math.round((info.lumaNR ?? 0) * 100), colorNR: Math.round((info.colorNR ?? 0.5) * 100),
    vignette: 0,
    crop: { x: 0, y: 0, w: 1, h: 1, angle: 0, aspect: 'original' },
    layers: [],
  };
}

export const clone = (o) => JSON.parse(JSON.stringify(o));

// Kelvin -> linear sRGB of a white light of that colour (Tanner Helland fit, then linearised).
function kelvinRGB(k) {
  const t = k / 100;
  let r, g, b;
  if (t <= 66) { r = 255; g = 99.4708025861 * Math.log(t) - 161.1195681661; }
  else { r = 329.698727446 * Math.pow(t - 60, -0.1332047592); g = 288.1221695283 * Math.pow(t - 60, -0.0755148492); }
  if (t >= 66) b = 255; else if (t <= 19) b = 0; else b = 138.5177312231 * Math.log(t - 10) - 305.0447927307;
  const lin = (v) => { v = Math.min(255, Math.max(1, v)) / 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  return [lin(r), lin(g), lin(b)];
}

// Multipliers that move the as-shot white balance to the chosen temp/tint.
// The decoded image is already balanced for the as-shot light, so as-shot = [1,1,1].
export function wbMultipliers(s, info = {}) {
  const shot = kelvinRGB(info.asShotTemp || 5500);
  const want = kelvinRGB(s.temp);
  // Picking a warmer number means the light was warmer, so we cool the image less: divide.
  const m = [shot[0] / want[0], shot[1] / want[1], shot[2] / want[2]];
  const tintDelta = (s.tint - (info.asShotTint || 0)) / 100;
  m[1] *= Math.exp(-tintDelta * 0.35);
  const norm = 0.2126 * m[0] + 0.7152 * m[1] + 0.0722 * m[2];
  return m.map((v) => v / norm);
}

// Monotone cubic (Fritsch–Carlson) through the curve points -> 256 entries.
export function curveLUT(points) {
  const p = [...points].sort((a, b) => a[0] - b[0]);
  const n = p.length, lut = new Uint8Array(256 * 4);
  const xs = p.map((q) => q[0]), ys = p.map((q) => q[1]);
  const d = [], m = [];
  for (let i = 0; i < n - 1; i++) d.push((ys[i + 1] - ys[i]) / Math.max(1e-6, xs[i + 1] - xs[i]));
  m[0] = d[0]; m[n - 1] = d[n - 2];
  for (let i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
  for (let i = 0; i < n - 1; i++) {
    if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
    const a = m[i] / d[i], b = m[i + 1] / d[i], h = a * a + b * b;
    if (h > 9) { const t = 3 / Math.sqrt(h); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i]; }
  }
  const evalAt = (x) => {
    if (x <= xs[0]) return ys[0];
    if (x >= xs[n - 1]) return ys[n - 1];
    let i = 0; while (x > xs[i + 1]) i++;
    const hh = xs[i + 1] - xs[i], t = (x - xs[i]) / hh, t2 = t * t, t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * ys[i] + (t3 - 2 * t2 + t) * hh * m[i] + (-2 * t3 + 3 * t2) * ys[i + 1] + (t3 - t2) * hh * m[i + 1];
  };
  for (let i = 0; i < 256; i++) {
    const v = Math.round(Math.min(1, Math.max(0, evalAt(i / 255))) * 255);
    lut[i * 4] = v; lut[i * 4 + 1] = v; lut[i * 4 + 2] = v; lut[i * 4 + 3] = 255;
  }
  lut.evalAt = evalAt;
  return lut;
}

// Which keys a preset carries (never crop, AI layers or noise settings).
export const PRESET_KEYS = ['exposure', 'contrast', 'highlights', 'shadows', 'whites', 'blacks', 'clarity', 'vibrance', 'saturation', 'curve', 'hsl', 'sharpen', 'vignette'];

export const BUILTIN_PRESETS = [
  { name: 'Clean Pop', builtin: true, settings: { contrast: 15, highlights: -30, shadows: 25, whites: 10, blacks: -8, vibrance: 20, sharpen: 35 } },
  { name: 'Matte Fade', builtin: true, settings: { contrast: -10, highlights: -20, shadows: 15, curve: [[0, 0.08], [0.25, 0.25], [0.75, 0.76], [1, 0.95]], saturation: -12 } },
  { name: 'Moody', builtin: true, settings: { exposure: -0.3, contrast: 25, highlights: -45, shadows: -10, blacks: -15, vibrance: -10, vignette: -30,
    hsl: { hue: [0, 0, -10, 15, 0, 0, 0, 0], sat: [0, 0, -20, -35, -10, -15, 0, 0], lum: [0, 0, 0, -20, 0, -15, 0, 0] } } },
  { name: 'Black & White', builtin: true, settings: { saturation: -100, contrast: 25, highlights: -20, shadows: 15, whites: 10, blacks: -10 } },
  { name: 'Golden Hour', builtin: true, settings: { contrast: 10, highlights: -25, shadows: 20, vibrance: 25, curve: [[0, 0.02], [0.5, 0.52], [1, 1]],
    hsl: { hue: [5, 5, -5, 0, 0, 0, 0, 0], sat: [10, 15, 10, -10, 0, -10, 0, 0], lum: [0, 10, 5, 0, 0, -10, 0, 0] } } },
];
