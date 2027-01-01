// End-to-end test: starts Silverline on a throwaway profile, drives the real window and checks results.
//   node test/run.js          -> library, develop sliders, crop, undo, export (JPEG + 16-bit TIFF)
//   node test/run.js --ai     -> also one masked AI edit through Codex (uses your ChatGPT plan)
const { spawn, execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const { connect } = require('./cdp');

const ROOT = path.join(__dirname, '..');
const SAMPLES = path.join(ROOT, 'samples');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'silverline-test-'));
const PROFILE = path.join(OUT, 'profile'), EXPORTS = path.join(OUT, 'exports'), SHOTS = path.join(OUT, 'shots');
const withAI = process.argv.includes('--ai');
let failures = 0;
const ok = (cond, msg) => { console.log((cond ? '  ok   ' : '  FAIL ') + msg); if (!cond) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const raw = fs.readdirSync(SAMPLES).find((n) => /\.(arw|dng|cr3|nef)$/i.test(n));
  if (!raw) { console.log('Put at least one RAW file in samples/ first.'); process.exit(1); }
  fs.mkdirSync(PROFILE, { recursive: true }); fs.mkdirSync(SHOTS);
  // Test sidecars go to a copy so the sample folder stays clean.
  const folder = path.join(OUT, 'photos'); fs.mkdirSync(folder); fs.copyFileSync(path.join(SAMPLES, raw), path.join(folder, raw));
  fs.writeFileSync(path.join(PROFILE, 'state.json'), JSON.stringify({ folders: [folder], lastFolder: folder, export: { dir: EXPORTS, format: 'jpeg', quality: 90, bits: 8, sizeMode: 'full' } }));
  execFileSync(process.execPath, [path.join(ROOT, 'native', 'build.js')], { cwd: ROOT });

  const electron = require('electron');
  const app = spawn(electron, [ROOT, '--remote-debugging-port=9339'], { env: { ...process.env, SILVERLINE_PROFILE: PROFILE }, stdio: 'ignore' });
  const c = await connect(9339);
  try {
    console.log('Library');
    await c.waitFor(`window.__sl && __sl.S.photos.length === 1`);
    await c.waitFor(`[...document.querySelectorAll('#grid img')].every(i => i.naturalWidth > 0)`);
    ok(true, 'folder listed and thumbnail decoded');
    await c.key('3'); await c.key('p');
    await sleep(800);
    const side = JSON.parse(fs.readFileSync(path.join(folder, '.silverline', raw + '.json'), 'utf8'));
    ok(side.rating === 3 && side.flag === 1, 'rating ★★★ and pick flag saved to the sidecar');
    await c.screenshot(path.join(SHOTS, '1-library.png'));

    console.log('Develop');
    await c.key('d');
    await c.waitFor(`!!(__sl.S.dev && __sl.pipeline.src.preview)`, 30000);
    await sleep(500);
    await c.screenshot(path.join(SHOTS, '2-develop.png'));
    const mean = `(() => { const d = __sl.S.dev; const px = __sl.pipeline.renderOffscreen({kind:'preview', settings:d.settings, info:d.info}, 96, 64, 8); let s=0; for (let i=0;i<px.length;i+=4) s+=px[i]+px[i+1]+px[i+2]; return s/(px.length/4*3); })()`;
    const m0 = await c.evaluate(mean);
    ok(m0 > 30 && m0 < 200, `default render has sensible brightness (mean ${m0.toFixed(0)})`);
    const setSlider = async (label, v) => c.evaluate(`(() => { const row = [...document.querySelectorAll('#right .sl')].find(r => r.querySelector('label').textContent === ${JSON.stringify(label)}); const t = row.querySelector('input[type=text]'); t.value = ${JSON.stringify(String(v))}; t.dispatchEvent(new KeyboardEvent('keydown', {key:'Enter', bubbles:true})); return true; })()`);
    await setSlider('Exposure', 1);
    const m1 = await c.evaluate(mean);
    ok(m1 > m0 + 10, `Exposure +1 brightens (${m0.toFixed(0)} -> ${m1.toFixed(0)})`);
    await setSlider('Shadows', 50); await setSlider('Highlights', -40); await setSlider('Vibrance', 30); await setSlider('Temp', 7000);
    const hist = await c.evaluate(`__sl.S.dev.history.map(h => h.label)`);
    ok(hist.length === 6, `history has ${hist.length} steps: ${hist.slice(1).join(', ')}`);
    await c.key('z', { meta: true });
    ok(await c.evaluate(`__sl.S.dev.settings.temp !== 7000`), 'undo (⌘Z) reverts the last change');
    await c.key('z', { meta: true, shift: true });
    ok(await c.evaluate(`__sl.S.dev.settings.temp === 7000`), 'redo (⇧⌘Z) brings it back');
    // Black & white preset -> saturation gone
    await c.evaluate(`[...document.querySelectorAll('#left .item')].find(i => i.textContent.includes('Black & White')).click()`);
    const sat = await c.evaluate(`(() => { const d = __sl.S.dev; const px = __sl.pipeline.renderOffscreen({kind:'preview', settings:d.settings, info:d.info}, 64, 40, 8); let m=0; for (let i=0;i<px.length;i+=4) m=Math.max(m, Math.max(px[i],px[i+1],px[i+2])-Math.min(px[i],px[i+1],px[i+2])); return m; })()`);
    ok(sat <= 3, `Black & White preset removes colour (max channel spread ${sat})`);
    await c.key('z', { meta: true });
    // Crop to 1:1 and straighten 3°
    await c.evaluate(`(() => { const d = __sl.S.dev; d.settings.crop = { x: 0.2, y: 0.1, w: 0.5, h: 0.75, angle: 0, aspect: '1:1' }; return true; })()`);
    await c.evaluate(`(() => { const s=[...document.querySelectorAll('#right select')].find(x => [...x.options].some(o => o.value === '1:1')); s.value='1:1'; s.dispatchEvent(new Event('change')); return true; })()`);
    await setSlider('Angle', 3);
    await sleep(300);
    await c.key('\\'); await sleep(200); await c.screenshot(path.join(SHOTS, '3-before.png')); await c.key('\\');
    await c.key('y'); await sleep(300); await c.screenshot(path.join(SHOTS, '4-split.png')); await c.key('y');
    await c.screenshot(path.join(SHOTS, '5-edited.png'));

    console.log('Export');
    const doExport = async (cfg) => {
      await c.evaluate(`sl.setState({ export: ${JSON.stringify({ dir: EXPORTS, quality: 90, bits: 8, sizeMode: 'full', longEdge: 2048, ...cfg })} })`);
      await c.key('e', { meta: true, shift: true });
      await c.waitFor(`!document.querySelector('#modal-wrap').hidden`);
      await c.evaluate(`document.querySelector('#modal .actions .primary').click()`);
      await c.waitFor(`document.querySelector('#modal-wrap').hidden`, 90000);
      return fs.readdirSync(EXPORTS);
    };
    let files = await doExport({ format: 'jpeg' });
    const jpg = files.find((f) => f.endsWith('.jpg'));
    const dims = (f) => {
      if (process.platform === 'win32') { const m = JSON.parse(execFileSync(path.join(ROOT, 'bin', 'wictool.exe'), ['meta', path.join(EXPORTS, f)]).toString()); return { w: m.width, h: m.height, bits: m.bitsPerSample }; }
      const o = execFileSync('sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', '-g', 'bitsPerSample', path.join(EXPORTS, f)]).toString(); return { w: +o.match(/pixelWidth: (\d+)/)[1], h: +o.match(/pixelHeight: (\d+)/)[1], bits: +(o.match(/bitsPerSample: (\d+)/) || [0, 0])[1] }; };
    const crop = await c.evaluate(`__sl.S.dev.settings.crop`);
    const dj = jpg && dims(jpg);
    ok(!!jpg && Math.abs(dj.w - dj.h) <= 2, `full-size JPEG exported, square crop ${dj && dj.w}×${dj && dj.h} (angle ${crop.angle}°)`);
    const exif = !jpg ? {} : process.platform === 'win32'
      ? JSON.parse(execFileSync(path.join(ROOT, 'bin', 'wictool.exe'), ['meta', path.join(EXPORTS, jpg)]).toString())
      : JSON.parse(execFileSync(path.join(ROOT, 'bin', 'rawtool'), ['info', path.join(EXPORTS, jpg)]).toString());
    ok(exif.model === 'ILCE-6400' || !!exif.model, `camera EXIF copied (${exif.make} ${exif.model}, ISO ${exif.iso}, ${exif.lens})`);
    files = await doExport({ format: 'tiff', bits: 16, sizeMode: 'long', longEdge: 1200 });
    const tif = files.find((f) => f.endsWith('.tif'));
    const dt = tif && dims(tif);
    ok(!!tif && Math.max(dt.w, dt.h) === 1200 && dt.bits === 16, `16-bit TIFF at long edge 1200 (${dt && dt.w}×${dt && dt.h}, ${dt && dt.bits}-bit)`);
    const side2 = JSON.parse(fs.readFileSync(path.join(folder, '.silverline', raw + '.json'), 'utf8'));
    ok(side2.settings && side2.settings.exposure === 1, 'edits saved in the sidecar, original RAW untouched');
    ok(fs.statSync(path.join(folder, raw)).size === fs.statSync(path.join(SAMPLES, raw)).size, 'RAW file unchanged in size');

    if (withAI) {
      console.log('AI object edit (Codex, your ChatGPT plan)');
      // Reset crop so the whole frog is visible, then brush over its head and the space above it.
      await c.evaluate(`(() => { __sl.S.dev.settings.crop = { x:0, y:0, w:1, h:1, angle:0, aspect:'original' }; return true; })()`);
      await c.key('b');
      await sleep(300);
      const toPage = (sx, sy) => c.evaluate(`(() => { const S=__sl.S, ps=S.dev.previewSize; const cv=document.querySelector('#overlay'); const b=cv.getBoundingClientRect(); const dpr=devicePixelRatio; const W=cv.width,H=cv.height,m=24*dpr; const k=Math.min((W-2*m)/ps.w,(H-2*m)/ps.h); const w=ps.w*k,h=ps.h*k; return [b.left + ((W-w)/2 + ${sx}*w)/dpr, b.top + ((H-h)/2 + ${sy}*h)/dpr]; })()`);
      await c.evaluate(`(() => { __sl.S.brush.size = 40; return true; })()`);
      for (let y = 0.40; y <= 0.99; y += 0.03) {
        const a = await toPage(0.11, y), b = await toPage(0.32, y);
        await c.mouse('mousePressed', a[0], a[1]);
        for (let t = 0; t <= 1; t += 0.1) await c.mouse('mouseMoved', a[0] + (b[0] - a[0]) * t, a[1]);
        await c.mouse('mouseReleased', b[0], b[1]);
      }
      await sleep(300);
      await c.screenshot(path.join(SHOTS, '6-mask.png'));
      await c.evaluate(`(() => { const t=document.querySelector('#right textarea'); t.value='Make the frog statue noticeably taller: stretch its head upward so it stands about 30% higher, same stone texture and lighting.'; return true; })()`);
      const t0 = Date.now();
      await c.evaluate(`[...document.querySelectorAll('#right button')].find(b => b.textContent === 'Generate').click()`);
      await c.waitFor(`__sl.S.aiBusy === false && __sl.S.dev.settings.layers.length === 1 || /No image|failed|stopped|off/i.test(document.querySelector('.ai-status').textContent)`, 8 * 60 * 1000);
      const statusText = await c.evaluate(`document.querySelector('.ai-status').textContent`);
      const layer = await c.evaluate(`__sl.S.dev.settings.layers[0] || null`);
      ok(!!layer, `AI layer created in ${Math.round((Date.now() - t0) / 1000)} s (${statusText})`);
      if (layer) {
        await sleep(500);
        await c.screenshot(path.join(SHOTS, '7-ai-result.png'));
        // Pixel check at full resolution: render with the layer on and off, compare.
        const cmp = await c.evaluate(`(async () => {
          const P = __sl.pipeline, d = __sl.S.dev, f = P.src.full, L = d.settings.layers[0];
          const base = { kind: 'full', info: d.info, neutral: true, cropOverride: { x: 0, y: 0, w: 1, h: 1, angle: 0 } };
          const on = P.renderOffscreen({ ...base, settings: d.settings }, f.w, f.h, 16);
          const off = P.renderOffscreen({ ...base, settings: { ...d.settings, layers: [] } }, f.w, f.h, 16);
          // mask at full res
          const r = await fetch(sl.fileURL(L.mask)); const bm = await createImageBitmap(await r.blob(), { colorSpaceConversion: 'none' });
          const cv = new OffscreenCanvas(bm.width, bm.height); const cx = cv.getContext('2d'); cx.drawImage(bm, 0, 0); const md = cx.getImageData(0, 0, bm.width, bm.height).data;
          const rx = L.rect.x * f.w, ry = L.rect.y * f.h, rw = L.rect.w * f.w, rh = L.rect.h * f.h;
          let outside = 0, outsideDiff = 0, inside = 0, insideDiff = 0, maxOut = 0;
          for (let y = 0; y < f.h; y++) for (let x = 0; x < f.w; x++) {
            const i = (y * f.w + x) * 4;
            const diff = Math.max(Math.abs(on[i] - off[i]), Math.abs(on[i+1] - off[i+1]), Math.abs(on[i+2] - off[i+2]));
            const lx = Math.floor((x + 0.5 - rx) / rw * bm.width), ly = Math.floor((y + 0.5 - ry) / rh * bm.height);
            let m = 0;
            if (lx >= -1 && ly >= -1 && lx <= bm.width && ly <= bm.height) {
              for (let yy = ly - 1; yy <= ly + 1; yy++) for (let xx = lx - 1; xx <= lx + 1; xx++) if (xx >= 0 && yy >= 0 && xx < bm.width && yy < bm.height) m = Math.max(m, md[(yy * bm.width + xx) * 4]);
            }
            if (m === 0) { outside++; if (diff) { outsideDiff++; maxOut = Math.max(maxOut, diff); } } else { inside++; if (diff > 256) insideDiff++; }
          }
          return { outside, outsideDiff, maxOut, inside, insideDiff };
        })()`);
        ok(cmp.outsideDiff === 0, `outside the brushed area: ${cmp.outsideDiff} of ${cmp.outside.toLocaleString()} pixels changed (must be 0)`);
        ok(cmp.insideDiff > 1000, `inside the brushed area: ${cmp.insideDiff.toLocaleString()} pixels changed`);
        await c.evaluate(`(() => { const cb = document.querySelector('#right .list input[type=checkbox]'); cb.click(); return true; })()`);
        await sleep(400);
        ok(await c.evaluate(`__sl.S.dev.settings.layers[0].enabled === false`), 'AI layer can be switched off');
        await c.screenshot(path.join(SHOTS, '8-ai-off.png'));
        await c.evaluate(`(() => { const cb = document.querySelector('#right .list input[type=checkbox]'); cb.click(); return true; })()`);
        files = await doExport({ format: 'jpeg', sizeMode: 'full' });
        ok(files.filter((f) => f.endsWith('.jpg')).length === 2, 'export with the AI layer works');
      }
    }
    const errors = c.logs.filter((l) => /EXCEPTION|error/i.test(l));
    ok(errors.length === 0, 'no errors in the window console' + (errors.length ? ': ' + errors.join(' | ') : ''));
  } catch (e) {
    console.log('  FAIL ' + e.message); failures++;
    await c.screenshot(path.join(SHOTS, 'failure.png')).catch(() => {});
    console.log(c.logs.join('\n'));
  } finally {
    c.close(); app.kill();
  }
  // The copied photos, exports and screenshots are deleted afterwards; pass --keep to look at them.
  const KEEP = process.argv.includes('--keep');
  await new Promise((r) => setTimeout(r, 500));
  if (!KEEP) fs.rmSync(OUT, { recursive: true, force: true });
  console.log(KEEP ? `\nScreenshots and exports: ${OUT}` : '\nTest photos and outputs deleted (use --keep to look at them).');
  console.log(failures ? `${failures} check(s) failed` : 'All checks passed');
  process.exit(failures ? 1 : 0);
})();
