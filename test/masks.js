// Masks, brush feather and background AI.  node test/masks.js [path/to/extra.dng]
// Uses Apple Vision and Claude (your Claude plan) for real; the ChatGPT edit is faked
// (SILVERLINE_FAKE_AI) so this costs no ChatGPT use.
const { spawn, execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const { connect } = require('./cdp');

const ROOT = path.join(__dirname, '..'), SAMPLES = path.join(ROOT, 'samples');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'silverline-masks-'));
const PROFILE = path.join(OUT, 'profile'), SHOTS = path.join(OUT, 'shots'), folder = path.join(OUT, 'photos');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) failed++; };

(async () => {
  fs.mkdirSync(PROFILE, { recursive: true }); fs.mkdirSync(SHOTS); fs.mkdirSync(folder);
  fs.copyFileSync(path.join(SAMPLES, 'DSC00087.ARW'), path.join(folder, 'DSC00087.ARW'));
  const extra = process.argv[2];
  if (extra) fs.copyFileSync(extra, path.join(folder, 'Z_' + path.basename(extra)));
  fs.writeFileSync(path.join(PROFILE, 'state.json'), JSON.stringify({ folders: [folder], lastFolder: folder, export: {} }));
  execFileSync(process.execPath, [path.join(ROOT, 'native', 'build.js')], { cwd: ROOT });
  const app = spawn(require('electron'), [ROOT, '--remote-debugging-port=9339'], { env: { ...process.env, SILVERLINE_PROFILE: PROFILE, SILVERLINE_FAKE_AI: '6000' }, stdio: 'ignore' });
  const c = await connect(9339);
  const click = (txt, scope = '#right') => c.evaluate(`(() => { const b = [...document.querySelectorAll('${scope} button')].find(b => b.textContent.trim() === ${JSON.stringify(txt)}); if (!b) return false; b.click(); return true; })()`);
  try {
    await c.waitFor(`window.__sl && __sl.S.photos.length >= 1`);
    await c.key('d');
    await c.waitFor(`__sl.S.dev && __sl.pipeline.src.preview && document.querySelector('#right .panel')`, 30000);
    await sleep(500);

    console.log(process.platform === 'win32' ? 'Subject mask (Claude; no Apple Vision on Windows)' : 'Subject mask (Apple Vision)');
    let t0 = Date.now();
    ok(await click('Subject'), 'Subject button found');
    await c.waitFor(`__sl.S.dev.settings.masks.length === 1`, 60000);
    ok(true, `subject mask made in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    // Local exposure only changes pixels inside the mask.
    const cmp = await c.evaluate(`(async () => {
      const { S, pipeline } = __sl, d = S.dev, m = d.settings.masks[0];
      const W = 600, H = 400, o = { kind: 'preview', settings: d.settings, info: d.info };
      const a = pipeline.renderOffscreen(o, W, H, 8);
      m.adj.exposure = 1.5;
      const b = pipeline.renderOffscreen(o, W, H, 8);
      const img = await createImageBitmap(await (await fetch(sl.fileURL(m.file))).blob());
      const cv = document.createElement('canvas'); cv.width = W; cv.height = H; const x = cv.getContext('2d'); x.drawImage(img, 0, 0, W, H);
      const mk = x.getImageData(0, 0, W, H).data;
      let inside = 0, insideCh = 0, outside = 0, outsideCh = 0;
      for (let i = 0; i < W * H; i++) {
        const ch = Math.abs(a[i*4]-b[i*4]) + Math.abs(a[i*4+1]-b[i*4+1]) + Math.abs(a[i*4+2]-b[i*4+2]) > 0;
        if (mk[i*4] > 200) { inside++; insideCh += ch; } else if (mk[i*4] === 0) { outside++; outsideCh += ch; }
      }
      return { inside, insideCh, outside, outsideCh, cover: inside / (W * H) };
    })()`);
    ok(cmp.cover > 0.05 && cmp.cover < 0.4, `subject covers ${(cmp.cover * 100).toFixed(1)}% of the photo (the frog)`);
    ok(cmp.insideCh / cmp.inside > 0.9, `local exposure +1.5 brightened ${cmp.insideCh} of ${cmp.inside} pixels inside`);
    ok(cmp.outsideCh <= cmp.outside * 0.0001, `outside the mask ${cmp.outsideCh} of ${cmp.outside} pixels changed (only mask-edge smoothing allowed)`);
    await c.evaluate(`(() => { __sl.S.dev.settings.masks[0].adj.exposure = 1.0; __sl.S.dev.settings.masks[0].adj.saturation = 40; return true; })()`);
    await c.key('o'); await c.key('o');
    await sleep(400); await c.screenshot(path.join(SHOTS, '1-subject-mask.png'));

    console.log('Object mask (Claude)');
    await c.evaluate(`(() => { const i = [...document.querySelectorAll('#right input[type=text]')].find(i => /Object/.test(i.placeholder)); i.value = 'the frog statue'; return true; })()`);
    t0 = Date.now();
    await click('Select');
    await c.waitFor(`__sl.S.dev.settings.masks.length === 2`, 180000);
    ok(true, `object mask "the frog statue" made in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    const iou = await c.evaluate(`(async () => {
      const f = async (p) => { const img = await createImageBitmap(await (await fetch(sl.fileURL(p))).blob()); const cv = document.createElement('canvas'); cv.width = 300; cv.height = 200; const x = cv.getContext('2d'); x.drawImage(img, 0, 0, 300, 200); return x.getImageData(0, 0, 300, 200).data; };
      const [a, b] = await Promise.all(__sl.S.dev.settings.masks.map((m) => f(m.file)));
      let i = 0, u = 0; for (let k = 0; k < a.length; k += 4) { const A = a[k] > 127, B = b[k] > 127; i += A && B; u += A || B; } return i / u;
    })()`);
    ok(iou > 0.6, `object mask overlaps the Subject mask: IoU ${iou.toFixed(2)}`);
    await sleep(300); await c.screenshot(path.join(SHOTS, '2-object-mask.png'));

    console.log('Brush feather + AI edit in the background (fake ChatGPT, 6 s)');
    await c.evaluate(`(() => { __sl.S.selMask = null; __sl.S.dev.settings.masks.forEach(m => m.enabled = false); return true; })()`);
    await c.key('b'); await sleep(300);
    const toPage = (sx, sy) => c.evaluate(`(() => { const S=__sl.S, ps=S.dev.previewSize; const cv=document.querySelector('#overlay'); const b=cv.getBoundingClientRect(); const dpr=devicePixelRatio; const W=cv.width,H=cv.height,m=24*dpr; const k=Math.min((W-2*m)/ps.w,(H-2*m)/ps.h); const w=ps.w*k,h=ps.h*k; return [b.left + ((W-w)/2 + ${sx}*w)/dpr, b.top + ((H-h)/2 + ${sy}*h)/dpr]; })()`);
    await c.evaluate(`(() => { __sl.S.brush.size = 50; __sl.S.brush.feather = 60; return true; })()`);
    for (let y = 0.55; y <= 0.95; y += 0.05) {
      const a = await toPage(0.12, y), b = await toPage(0.30, y);
      await c.mouse('mousePressed', a[0], a[1]);
      for (let t = 0; t <= 1; t += 0.2) await c.mouse('mouseMoved', a[0] + (b[0] - a[0]) * t, a[1]);
      await c.mouse('mouseReleased', b[0], b[1]);
    }
    await c.screenshot(path.join(SHOTS, '3-brush-feather.png'));
    await c.evaluate(`(() => { document.querySelector('#right textarea').value = 'test'; return true; })()`);
    await click('Generate');
    await c.waitFor(`__sl.S.aiBusy === true && __sl.S.tool === null`, 20000);
    const exp0 = await c.evaluate(`__sl.S.dev.settings.exposure`);
    // Move the real Exposure slider while the AI runs.
    await c.evaluate(`(() => { const r = [...document.querySelectorAll('#right .sl')].find(s => s.querySelector('label').textContent === 'Exposure').querySelector('input[type=range]'); r.value = 0.7; r.dispatchEvent(new Event('input')); r.dispatchEvent(new Event('change')); return true; })()`);
    const mid = await c.evaluate(`({ busy: __sl.S.aiBusy, exp: __sl.S.dev.settings.exposure, pill: document.querySelector('#jobs')?.textContent || '' })`);
    ok(mid.busy && mid.exp === 0.7 && exp0 !== 0.7, `sliders work while the AI runs (exposure ${exp0} → ${mid.exp}); top bar says "${mid.pill}"`);
    await c.screenshot(path.join(SHOTS, '4-ai-running.png'));
    const hasExtra = await c.evaluate(`__sl.S.photos.length > 1`);
    if (hasExtra) { await c.key('ArrowRight'); await c.waitFor(`__sl.S.dev.file.includes('Z_')`, 20000); }
    await c.waitFor(`__sl.S.aiBusy === false`, 60000);
    await sleep(800);
    const side = JSON.parse(fs.readFileSync(path.join(folder, '.silverline', 'DSC00087.ARW.json'), 'utf8'));
    ok(side.settings.layers.length === 1, `AI layer saved to the photo it started on${hasExtra ? ' after switching to another photo' : ''}`);
    if (hasExtra) ok(await c.evaluate(`__sl.S.dev.settings.layers.length === 0`), 'the other photo got no layer');
    const L = side.settings.layers[0];
    const soft = await c.evaluate(`(async () => { const img = await createImageBitmap(await (await fetch(sl.fileURL(${JSON.stringify(L.mask)}))).blob()); const cv = document.createElement('canvas'); cv.width = img.width; cv.height = img.height; const x = cv.getContext('2d'); x.drawImage(img, 0, 0); const d = x.getImageData(0, 0, img.width, img.height).data; let mid = 0, full = 0; for (let i = 0; i < d.length; i += 4) { if (d[i] > 10 && d[i] < 245) mid++; else if (d[i] >= 245) full++; } return { mid, full }; })()`);
    ok(L.feather === 60 && soft.mid > soft.full * 0.2, `feather 60%: ${soft.mid} soft-edge pixels vs ${soft.full} solid`);

    if (hasExtra) {
      console.log('Sky mask (Claude) on ' + path.basename(extra));
      t0 = Date.now();
      await click('Sky');
      await c.waitFor(`__sl.S.dev.settings.masks.length === 1`, 180000);
      ok(true, `sky mask made in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
      await c.evaluate(`(() => { __sl.S.dev.settings.masks[0].adj.exposure = 1.2; __sl.S.dev.settings.masks[0].adj.temp = -40; return true; })()`);
      await c.key('o'); await c.key('o');
      await sleep(400); await c.screenshot(path.join(SHOTS, '5-sky-mask.png'));
      await c.key('o'); await sleep(400); await c.screenshot(path.join(SHOTS, '6-sky-adjusted.png'));
    }
    const errs = c.logs.filter((l) => /EXCEPTION|error/i.test(l));
    ok(!errs.length, 'no errors in the window console' + (errs.length ? ': ' + JSON.stringify(errs).slice(0, 300) : ''));
  } catch (e) { ok(false, 'crashed: ' + e.message); }
  finally { app.kill(); }
  // The copied photos, exports and screenshots are deleted afterwards; pass --keep to look at them.
  const KEEP = process.argv.includes('--keep');
  await new Promise((r) => setTimeout(r, 500));
  if (!KEEP) fs.rmSync(OUT, { recursive: true, force: true });
  console.log(KEEP ? `\nScreenshots: ${SHOTS}` : '\nTest photos and outputs deleted (use --keep to look at them).');
  console.log(failed ? `${failed} check(s) FAILED` : 'All checks passed');
  process.exit(failed ? 1 : 0);
})();
