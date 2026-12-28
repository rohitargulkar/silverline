// Masks for local adjustments (Masks panel).
//
//   Subject / People  → Apple Vision on this Mac draws the exact edge.
//   Object / Sky / Landscape → Claude (your Claude subscription) looks at a small copy of the photo
//        and outlines where the thing is; Silverline then snaps that rough outline to the real
//        edges by comparing colours on each side of it.
//
// All masks are grey canvases in photo coordinates (white = selected).

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

// Analysis size: long edge ANALYSIS px, same aspect as the photo.
export const ANALYSIS = 1536;
export function analysisSize(pw, ph) { const k = ANALYSIS / Math.max(pw, ph); return { W: Math.round(pw * k), H: Math.round(ph * k) }; }

// Summed-area box blur of a Float32 field (radius r, clamped at the edges).
function boxBlur(src, W, H, r) {
  const S = new Float64Array((W + 1) * (H + 1));
  for (let y = 0; y < H; y++) { let row = 0; for (let x = 0; x < W; x++) { row += src[y * W + x]; S[(y + 1) * (W + 1) + x + 1] = S[y * (W + 1) + x + 1] + row; } }
  const out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    const y0 = Math.max(0, y - r), y1 = Math.min(H, y + r + 1);
    for (let x = 0; x < W; x++) {
      const x0 = Math.max(0, x - r), x1 = Math.min(W, x + r + 1);
      const sum = S[y1 * (W + 1) + x1] - S[y0 * (W + 1) + x1] - S[y1 * (W + 1) + x0] + S[y0 * (W + 1) + x0];
      out[y * W + x] = sum / ((x1 - x0) * (y1 - y0));
    }
  }
  return out;
}

// Claude's polygons (0..1000) → 0/1 field.
export function rasterPolys(polys, W, H) {
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.fillStyle = '#fff';
  for (const poly of polys || []) {
    if (!Array.isArray(poly) || poly.length < 3) continue;
    x.beginPath();
    poly.forEach(([px, py], i) => { const X = (px / 1000) * W, Y = (py / 1000) * H; i ? x.lineTo(X, Y) : x.moveTo(X, Y); });
    x.closePath(); x.fill();
  }
  const d = x.getImageData(0, 0, W, H).data, out = new Float32Array(W * H);
  for (let i = 0; i < out.length; i++) out[i] = d[i * 4] > 127 ? 1 : 0;
  return out;
}

// Grey image (canvas / bitmap) → Float32 field at W×H.
export function fieldFrom(img, W, H) {
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingQuality = 'high'; x.drawImage(img, 0, 0, W, H);
  const d = x.getImageData(0, 0, W, H).data, out = new Float32Array(W * H);
  for (let i = 0; i < out.length; i++) out[i] = d[i * 4] / 255;
  return out;
}

export function fieldToCanvas(f, W, H) {
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const x = c.getContext('2d'); const im = x.createImageData(W, H);
  for (let i = 0; i < f.length; i++) { const v = Math.round(clamp(f[i], 0, 1) * 255); im.data[i * 4] = im.data[i * 4 + 1] = im.data[i * 4 + 2] = v; im.data[i * 4 + 3] = 255; }
  x.putImageData(im, 0, 0);
  return c;
}

export const coverage = (f) => { let s = 0; for (let i = 0; i < f.length; i++) s += f[i]; return s / f.length; };

// Snap a rough outline to the photo's real edges.
// Far inside the outline = selected, far outside = not. In the band around the outline each
// pixel goes to whichever side its colour is closer to (compared with nearby sure pixels).
export function refine(rough, rgba, W, H) {
  const r = Math.max(4, Math.round(0.03 * Math.max(W, H)));
  const B = boxBlur(rough, W, H, r);
  const N = W * H, sureIn = new Float32Array(N), sureOut = new Float32Array(N);
  for (let i = 0; i < N; i++) { if (rough[i] && B[i] > 0.985) sureIn[i] = 1; else if (!rough[i] && B[i] < 0.015) sureOut[i] = 1; }
  // Colour in a simple opponent space so brightness and hue both count.
  const ch = [new Float32Array(N), new Float32Array(N), new Float32Array(N)];
  for (let i = 0; i < N; i++) {
    const R = rgba[i * 4] / 255, G = rgba[i * 4 + 1] / 255, Bl = rgba[i * 4 + 2] / 255;
    ch[0][i] = (R + G + Bl) / 3; ch[1][i] = (R - Bl) * 0.7; ch[2][i] = (2 * G - R - Bl) * 0.35;
  }
  const R2 = r * 2;
  const wIn = boxBlur(sureIn, W, H, R2), wOut = boxBlur(sureOut, W, H, R2);
  const mIn = [], mOut = [];
  const gIn = [0, 0, 0], gOut = [0, 0, 0]; let nIn = 0, nOut = 0;
  for (let i = 0; i < N; i++) { if (sureIn[i]) { nIn++; for (let k = 0; k < 3; k++) gIn[k] += ch[k][i]; } else if (sureOut[i]) { nOut++; for (let k = 0; k < 3; k++) gOut[k] += ch[k][i]; } }
  for (let k = 0; k < 3; k++) {
    gIn[k] /= nIn || 1; gOut[k] /= nOut || 1;
    const a = new Float32Array(N), b = new Float32Array(N);
    for (let i = 0; i < N; i++) { a[i] = ch[k][i] * sureIn[i]; b[i] = ch[k][i] * sureOut[i]; }
    mIn.push(boxBlur(a, W, H, R2)); mOut.push(boxBlur(b, W, H, R2));
  }
  const out = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    if (sureIn[i]) { out[i] = 1; continue; }
    if (sureOut[i]) { out[i] = 0; continue; }
    let dIn = 0, dOut = 0;
    for (let k = 0; k < 3; k++) {
      const ci = wIn[i] > 1e-4 ? mIn[k][i] / wIn[i] : gIn[k], co = wOut[i] > 1e-4 ? mOut[k][i] / wOut[i] : gOut[k];
      dIn += (ch[k][i] - ci) ** 2; dOut += (ch[k][i] - co) ** 2;
    }
    let p = dOut / (dIn + dOut + 1e-9);
    p = p * 0.8 + rough[i] * 0.2;               // lean a little toward Claude's outline
    const t = clamp((p - 0.35) / 0.3, 0, 1); out[i] = t * t * (3 - 2 * t);
  }
  // Remove speckles, keep edges soft but tight.
  const sm = boxBlur(out, W, H, 1);
  return sm;
}

// For "Object": if Apple Vision found a matching instance inside Claude's outline, use its
// crisper edge; otherwise use the refined outline.
export function pickInstances(instances, rough) {
  const picked = [];
  let roughArea = 0; for (let i = 0; i < rough.length; i++) roughArea += rough[i];
  for (const f of instances) {
    let inter = 0, area = 0;
    for (let i = 0; i < f.length; i++) { const v = f[i] > 0.5 ? 1 : 0; area += v; inter += v * rough[i]; }
    if (area && inter / area > 0.6 && inter / (roughArea || 1) > 0.25) picked.push(f);
  }
  if (!picked.length) return null;
  const out = new Float32Array(rough.length);
  for (const f of picked) for (let i = 0; i < f.length; i++) out[i] = Math.max(out[i], f[i]);
  return out;
}
