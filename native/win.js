// Windows version of the RAW helper (the Mac uses native/rawtool.swift with Apple's CIRAWFilter).
//
//   info, decode  → LibRaw's official command-line tools (vendor/libraw, LGPL-2.1 / CDDL-1.0),
//                   run as separate programs: raw-identify for metadata, dcraw_emu for linear 16-bit pixels
//   thumb, encode → native/wictool.cs (built with Windows' own C# compiler): Windows Imaging Component,
//                   which reads RAW thumbnails through Microsoft's Raw Image Extension and writes
//                   JPEG / PNG / TIFF with camera EXIF
//
// Output formats match the Mac tool exactly, so the rest of the app does not care which one ran.
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const { execFile } = require('child_process');

const ROOT = path.join(__dirname, '..');
const WICTOOL = path.join(ROOT, 'bin', 'wictool.exe');

function libraw(name) {
  const base = path.join(ROOT, 'vendor', 'libraw');
  if (fs.existsSync(base)) {
    for (const d of fs.readdirSync(base).sort().reverse()) {
      const p = path.join(base, d, 'bin', name);
      if (fs.existsSync(p)) return p;
    }
  }
  throw new Error('LibRaw is missing. Run: npm run get-libraw');
}

function exec(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 512 * 1024 * 1024, windowsHide: true, ...opts }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).toString().trim().split('\n').pop()));
      else resolve(stdout);
    });
  });
}

// ---------- info ----------
// As-shot colour temperature from the camera's white-balance table: interpolate in mireds between
// the camera's own Tungsten (~3200 K) and Daylight (~5200 K) presets by the red/blue balance.
function asShotTemp(txt) {
  const row = (label) => {
    const m = txt.match(new RegExp('^\\s*' + label + '[^\\n]*?\\s(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(\\d+)\\s', 'mi'));
    return m ? Math.log(+m[1] / +m[3]) : null;
  };
  const shot = row('As shot'), day = row('Daylight'), tung = row('Tungsten');
  if (shot == null || day == null || tung == null || day === tung) return null;
  const t = (shot - tung) / (day - tung);
  const mired = 1e6 / 3200 + t * (1e6 / 5200 - 1e6 / 3200);
  return Math.round(Math.min(50000, Math.max(2000, 1e6 / Math.max(20, mired))));
}

async function info(file) {
  const txt = (await exec(libraw('raw-identify.exe'), ['-v', file])).toString();
  const get = (re) => { const m = txt.match(re); return m ? m[1].trim() : null; };
  const out = {};
  const mm = get(/Normalized Make\/Model:\s*=([^=]*)=/);
  if (mm) { const [mk, ...mo] = mm.split('/'); out.make = mk; out.model = mo.join('/'); }
  else { const cam = get(/^Camera:\s*(.+?)(?:\s+ID:.*)?$/m); if (cam) { const [mk, ...mo] = cam.split(' '); out.make = mk; out.model = mo.join(' '); } }
  const iso = get(/^ISO speed:\s*([\d.]+)/m); if (iso) out.iso = +iso;
  const sh = get(/^Shutter:\s*([\d./]+)/m);
  if (sh) out.exposureTime = sh.includes('/') ? +sh.split('/')[0] / +sh.split('/')[1] : +sh;
  const ap = get(/^Aperture:\s*f\/([\d.]+)/m); if (ap) out.fNumber = +ap;
  const fl = get(/^Focal length:\s*([\d.]+)/m); if (fl) out.focalLength = +fl;
  const lens = (txt.match(/^\s*Lens:\s*(\S.*)$/m) || [])[1]; if (lens) out.lens = lens.trim();
  const ts = get(/^Timestamp:\s*(.+)$/m);
  if (ts) { const d = new Date(ts); if (!isNaN(d)) { const p = (n) => String(n).padStart(2, '0'); out.date = `${d.getFullYear()}:${p(d.getMonth() + 1)}:${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`; } }
  const os = txt.match(/^Output size:\s*(\d+)\s*x\s*(\d+)/m);
  const flip = +(get(/^Image flip:\s*(\d+)/m) || 0);
  if (os) { let w = +os[1], h = +os[2]; if (flip === 5 || flip === 6) [w, h] = [h, w]; out.width = w; out.height = h; out.rawWidth = w; out.rawHeight = h; }
  out.orientation = flip === 3 ? 3 : flip === 5 ? 8 : flip === 6 ? 6 : 1;
  // DNGs (e.g. iPhone ProRAW) store how much to brighten the raw data; Apple's reader applies it, so do the same.
  const be = get(/^Baseline exposure:\s*(-?[\d.]+)/m); if (be != null && !isNaN(+be)) out.baselineExposure = +be;
  out.asShotTemp = asShotTemp(txt) || 5500;
  out.asShotTint = 0;
  // LibRaw's noise reduction is slower than Apple's, so default to off (the sliders still work).
  out.lumaNR = 0; out.colorNR = 0;
  return out;
}

// ---------- decode ----------
// float32 → IEEE half, as uint16
const f32 = new Float32Array(1), u32 = new Uint32Array(f32.buffer);
function toHalf(v) {
  f32[0] = v; const x = u32[0];
  const s = (x >>> 16) & 0x8000; let e = ((x >>> 23) & 0xff) - 112, m = x & 0x7fffff;
  if (e <= 0) return s; if (e >= 31) return s | 0x7c00;
  return s | (e << 10) | ((m + 0x1000) >>> 13 > 0x3ff ? 0x3ff : (m + 0x1000) >>> 13);
}
// x1.19 (+0.25 EV) puts LibRaw's linear output at the same brightness as Apple's decoder on the Mac;
// a DNG's baseline exposure is added on top. One lookup table per brightness.
const tables = new Map();
function halfTable(ev) {
  if (!tables.has(ev)) {
    const k = 1.19 * Math.pow(2, ev), T = new Uint16Array(65536);
    for (let i = 0; i < 65536; i++) T[i] = toHalf((i / 65535) * k);
    tables.set(ev, T);
  }
  return tables.get(ev);
}

// decode <raw> → "SLRW" file: magic, u32 width, u32 height, RGBA half floats, linear sRGB, upright.
async function decode(file, outPath, maxPx, lumaNR, colorNR) {
  const args = ['-4', '-w', '-o', '1', '-Z', '-'];
  const meta = await info(file).catch(() => ({}));
  const long = Math.max(meta.width || 0, meta.height || 0);
  const half = maxPx > 0 && long && maxPx <= long / 2 * 1.05;
  if (half) args.push('-h'); else args.push('-q', '3');
  if (lumaNR > 0) args.push('-n', String(Math.round(lumaNR * 800)));
  if (colorNR > 0) args.push('-m', String(Math.max(1, Math.round(colorNR * 3))));
  args.push(file);
  const ppm = await exec(libraw('dcraw_emu.exe'), args, { encoding: 'buffer' });
  // PPM header: P6 <w> <h> <max>
  let pos = 0; const tok = () => {
    while (/\s/.test(String.fromCharCode(ppm[pos]))) pos++;
    let s = ''; while (!/\s/.test(String.fromCharCode(ppm[pos]))) s += String.fromCharCode(ppm[pos++]);
    return s;
  };
  if (tok() !== 'P6') throw new Error('LibRaw did not return an image');
  const W = +tok(), H = +tok(), max = +tok(); pos++;
  if (max !== 65535) throw new Error('unexpected bit depth');
  const k = maxPx > 0 && Math.max(W, H) > maxPx ? maxPx / Math.max(W, H) : 1;
  const w = Math.max(1, Math.round(W * k)), h = Math.max(1, Math.round(H * k));
  const out = Buffer.alloc(12 + w * h * 8);
  out.write('SLRW', 0); out.writeUInt32LE(w, 4); out.writeUInt32LE(h, 8);
  const dst = new Uint16Array(out.buffer, out.byteOffset + 12, w * h * 4);
  const src = ppm.subarray(pos);
  const at = (x, y, c) => { const i = ((y * W + x) * 3 + c) * 2; return (src[i] << 8) | src[i + 1]; };
  const ONE = toHalf(1), HALF = halfTable(meta.baselineExposure || 0);
  if (k === 1) {
    for (let i = 0, n = W * H; i < n; i++) {
      dst[i * 4] = HALF[(src[i * 6] << 8) | src[i * 6 + 1]];
      dst[i * 4 + 1] = HALF[(src[i * 6 + 2] << 8) | src[i * 6 + 3]];
      dst[i * 4 + 2] = HALF[(src[i * 6 + 4] << 8) | src[i * 6 + 5]];
      dst[i * 4 + 3] = ONE;
    }
  } else {
    // Area average over the source pixels that fall in each output pixel.
    const sx = W / w, sy = H / h;
    for (let y = 0; y < h; y++) {
      const y0 = Math.floor(y * sy), y1 = Math.max(y0 + 1, Math.min(H, Math.floor((y + 1) * sy)));
      for (let x = 0; x < w; x++) {
        const x0 = Math.floor(x * sx), x1 = Math.max(x0 + 1, Math.min(W, Math.floor((x + 1) * sx)));
        let r = 0, g = 0, b = 0;
        for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) { r += at(xx, yy, 0); g += at(xx, yy, 1); b += at(xx, yy, 2); }
        const n = (y1 - y0) * (x1 - x0), o = (y * w + x) * 4;
        dst[o] = HALF[Math.round(r / n)]; dst[o + 1] = HALF[Math.round(g / n)]; dst[o + 2] = HALF[Math.round(b / n)]; dst[o + 3] = ONE;
      }
    }
  }
  await fsp.writeFile(outPath, out);
  return { width: w, height: h };
}

// ---------- thumbnails, export, EXIF check (C# helper) ----------
function wic(args) {
  if (!fs.existsSync(WICTOOL)) throw new Error('bin\\wictool.exe is missing. Run: npm run build-native');
  return exec(WICTOOL, args).then((b) => b.toString());
}
async function thumb(file, out, maxPx) {
  try { await wic(['thumb', file, out, String(maxPx)]); }
  catch {
    // No Windows RAW codec for this file: make one from a quick half-size LibRaw decode.
    const tmp = out + '.slrw';
    await decode(file, tmp, maxPx, 0, 0);
    try { await wic(['thumbslrw', tmp, out]); } finally { fsp.unlink(tmp).catch(() => {}); }
  }
}
async function encode(inBin, out, fmt, q, bits, source) {
  const args = ['encode', inBin, out, fmt, String(q), String(bits)];
  if (source) {
    const m = await info(source).catch(() => ({}));
    for (const [k, v] of Object.entries({ make: m.make, model: m.model, iso: m.iso, exposure: m.exposureTime, fnumber: m.fNumber, focal: m.focalLength, lens: m.lens, date: m.date }))
      if (v != null && v !== '') args.push(`${k}=${v}`);
  }
  return wic(args);
}
const meta = (file) => wic(['meta', file]).then((s) => JSON.parse(s));

module.exports = { info, decode, thumb, encode, meta };
