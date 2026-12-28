// Helpers for the AI object edit: pick the region, build the masks, line the result up.
//
// The guarantee: the saved layer mask is exactly 0 everywhere you did not brush,
// so the compositing shader copies those pixels through untouched.

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export function canvasFromPixels(px, w, h) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  c.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(px.buffer, px.byteOffset, w * h * 4), w, h), 0, 0);
  return c;
}
export const pngBase64 = (c) => c.toDataURL('image/png').split(',')[1];
export function b64ToBlob(b64, type) {
  const bin = atob(b64), u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return new Blob([u], { type });
}

// Bounding box of brushed pixels in the mask canvas (preview pixels).
export function maskBBox(mask) {
  const { width: W, height: H } = mask;
  const a = mask.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  let x0 = W, y0 = H, x1 = -1, y1 = -1;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (a[(y * W + x) * 4 + 3] > 127) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  return x1 < 0 ? null : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

// Region to send: the brushed box plus context around it, shaped 1:1, 3:2 or 2:3
// (the shapes the image model returns), kept inside the photo.
export function chooseRegion(bb, W, H) {
  const pad = Math.max(48, 0.3 * Math.max(bb.w, bb.h));
  let w = bb.w + 2 * pad, h = bb.h + 2 * pad;
  const ratios = [1, 3 / 2, 2 / 3];
  const R = ratios.reduce((best, r) => (Math.abs(Math.log(w / h / r)) < Math.abs(Math.log(w / h / best)) ? r : best), 1);
  if (w / h < R) w = h * R; else h = w / R;
  if (w > W) { w = W; h = w / R; }
  if (h > H) { h = H; w = Math.min(W, h * R); }
  const cx = bb.x + bb.w / 2, cy = bb.y + bb.h / 2;
  const x = clamp(Math.round(cx - w / 2), 0, W - Math.round(w)), y = clamp(Math.round(cy - h / 2), 0, H - Math.round(h));
  return { x, y, w: Math.round(w), h: Math.round(h) };
}

// White = brushed, black = keep. Sent to the model as a guide.
export function binarize(mask, reg, w, h) {
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.fillStyle = '#000'; x.fillRect(0, 0, w, h);
  x.drawImage(mask, reg.x, reg.y, reg.w, reg.h, 0, 0, w, h);
  const d = x.getImageData(0, 0, w, h);
  for (let i = 0; i < d.data.length; i += 4) { const v = d.data[i] > 127 ? 255 : 0; d.data[i] = d.data[i + 1] = d.data[i + 2] = v; d.data[i + 3] = 255; }
  x.putImageData(d, 0, 0);
  return c;
}

// Soft edge that fades INSIDE the brushed area and is exactly 0 outside it.
// featherPx: how far in from the brush edge the fade reaches (region pixels); 0 = hard edge.
export function featherMask(mask, reg, w, h, featherPx = 0.012 * Math.max(w, h)) {
  const hard = binarize(mask, reg, w, h);
  if (featherPx < 1) return hard;
  const sigma = featherPx / 2;
  const blur = document.createElement('canvas'); blur.width = w; blur.height = h;
  const bx = blur.getContext('2d', { willReadFrequently: true });
  bx.fillStyle = '#000'; bx.fillRect(0, 0, w, h);
  bx.filter = `blur(${sigma}px)`; bx.drawImage(hard, 0, 0); bx.filter = 'none';
  const hd = hard.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, w, h).data;
  const bd = bx.getImageData(0, 0, w, h);
  for (let i = 0; i < bd.data.length; i += 4) {
    const inside = hd[i] > 127 ? 1 : 0;
    const v = inside * clamp((bd.data[i] / 255 - 0.5) * 2, 0, 1);
    const o = Math.round(v * 255);
    bd.data[i] = bd.data[i + 1] = bd.data[i + 2] = o; bd.data[i + 3] = 255;
  }
  bx.putImageData(bd, 0, 0);
  return blur;
}

const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
const enc = (v) => { v = clamp(v, 0, 1); return 255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055); };

// The model may return a slightly different size, a small shift or a small colour drift.
// Fit it to the crop, find the best small shift and per-channel gain using only the area
// outside the brush (which should match), and apply both.
export function alignAndMatch(cropCanvas, resultBitmap, maskCanvas) {
  const W = cropCanvas.width, H = cropCanvas.height;
  // 1. cover-fit the result to W x H
  const fit = document.createElement('canvas'); fit.width = W; fit.height = H;
  const fx = fit.getContext('2d', { willReadFrequently: true });
  const s = Math.max(W / resultBitmap.width, H / resultBitmap.height);
  const dw = resultBitmap.width * s, dh = resultBitmap.height * s;
  fx.imageSmoothingQuality = 'high';
  fx.drawImage(resultBitmap, (W - dw) / 2, (H - dh) / 2, dw, dh);

  // 2. small-scale search for the shift
  const k = Math.min(1, 192 / Math.max(W, H)), w = Math.max(8, Math.round(W * k)), h = Math.max(8, Math.round(H * k));
  const small = (src, filter) => { const c = document.createElement('canvas'); c.width = w; c.height = h; const x = c.getContext('2d', { willReadFrequently: true }); if (filter) x.filter = filter; x.drawImage(src, 0, 0, w, h); return x.getImageData(0, 0, w, h).data; };
  const a = small(cropCanvas), b = small(fit), m = small(maskCanvas, 'blur(3px)');
  const lum = (d, i) => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
  let best = { dx: 0, dy: 0, e: Infinity };
  const R = 6;
  for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
    let e = 0, n = 0;
    for (let y = R; y < h - R; y += 1) for (let x = R; x < w - R; x += 1) {
      const i = (y * w + x) * 4; if (m[i] > 8) continue;
      const j = ((y + dy) * w + (x + dx)) * 4;
      e += Math.abs(lum(a, i) - lum(b, j)); n++;
    }
    if (n > 50) { e /= n; if (e < best.e - 1e-6 || (Math.abs(e - best.e) < 1e-6 && Math.abs(dx) + Math.abs(dy) < Math.abs(best.dx) + Math.abs(best.dy))) best = { dx, dy, e }; }
  }
  const sx = -best.dx / k, sy = -best.dy / k;

  // 3. shifted result
  const out = document.createElement('canvas'); out.width = W; out.height = H;
  const ox = out.getContext('2d', { willReadFrequently: true });
  ox.drawImage(fit, sx, sy);
  ox.globalCompositeOperation = 'destination-over'; ox.drawImage(fit, 0, 0); ox.globalCompositeOperation = 'source-over';

  // 4. colour gain in linear light, measured outside the brush
  const A = cropCanvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const Bimg = ox.getImageData(0, 0, W, H), B = Bimg.data;
  const Mk = document.createElement('canvas'); Mk.width = W; Mk.height = H;
  const mk = Mk.getContext('2d', { willReadFrequently: true }); mk.filter = 'blur(6px)'; mk.drawImage(maskCanvas, 0, 0);
  const M = mk.getImageData(0, 0, W, H).data;
  const sa = [0, 0, 0], sb = [0, 0, 0]; let n = 0;
  for (let i = 0; i < A.length; i += 16) {
    if (M[i] > 4) continue;
    for (let c = 0; c < 3; c++) { sa[c] += lin(A[i + c]); sb[c] += lin(B[i + c]); }
    n++;
  }
  const gain = n > 100 ? sa.map((v, c) => clamp(v / Math.max(1e-6, sb[c]), 0.8, 1.25)) : [1, 1, 1];
  if (gain.some((g) => Math.abs(g - 1) > 0.005)) {
    const lut = gain.map((g) => { const t = new Uint8ClampedArray(256); for (let v = 0; v < 256; v++) t[v] = Math.round(enc(lin(v) * g)); return t; });
    for (let i = 0; i < B.length; i += 4) { B[i] = lut[0][B[i]]; B[i + 1] = lut[1][B[i + 1]]; B[i + 2] = lut[2][B[i + 2]]; }
    ox.putImageData(Bimg, 0, 0);
  }
  return { canvas: out, dx: Math.round(sx), dy: Math.round(sy), gain: gain.map((g) => +g.toFixed(3)) };
}
