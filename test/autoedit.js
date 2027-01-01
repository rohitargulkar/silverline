// Auto Edit with Claude, for real (uses your Claude plan).  node test/autoedit.js [extra.dng]
const { spawn, execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const { connect } = require('./cdp');

const ROOT = path.join(__dirname, '..');
const OUT = fs.mkdtempSync(path.join(os.tmpdir(), 'silverline-auto-'));
const PROFILE = path.join(OUT, 'profile'), SHOTS = path.join(OUT, 'shots'), folder = path.join(OUT, 'photos');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, m) => { console.log(`  ${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) failed++; };

(async () => {
  fs.mkdirSync(PROFILE, { recursive: true }); fs.mkdirSync(SHOTS); fs.mkdirSync(folder);
  fs.copyFileSync(path.join(ROOT, 'samples', 'DSC00087.ARW'), path.join(folder, 'A_DSC00087.ARW'));
  if (process.argv[2]) fs.copyFileSync(process.argv[2], path.join(folder, 'B_' + path.basename(process.argv[2])));
  fs.writeFileSync(path.join(PROFILE, 'state.json'), JSON.stringify({ folders: [folder], lastFolder: folder, export: {} }));
  execFileSync(process.execPath, [path.join(ROOT, 'native', 'build.js')], { cwd: ROOT });
  const app = spawn(require('electron'), [ROOT, '--remote-debugging-port=9339'], { env: { ...process.env, SILVERLINE_PROFILE: PROFILE }, stdio: 'ignore' });
  const c = await connect(9339);
  // Save the whole (cropped) photo as it looks now to a PNG.
  const grab = async (name) => {
    const b64 = await c.evaluate(`(() => { const { S, pipeline } = __sl, d = S.dev, cr = d.settings.crop, ps = d.previewSize;
      const k = 1200 / Math.max(cr.w * ps.w, cr.h * ps.h), W = Math.round(cr.w * ps.w * k), H = Math.round(cr.h * ps.h * k);
      const px = pipeline.renderOffscreen({ kind: 'preview', settings: d.settings, info: d.info }, W, H, 8);
      const cv = document.createElement('canvas'); cv.width = W; cv.height = H; cv.getContext('2d').putImageData(new ImageData(new Uint8ClampedArray(px.buffer), W, H), 0, 0);
      return cv.toDataURL('image/jpeg', 0.9).split(',')[1]; })()`);
    fs.writeFileSync(path.join(SHOTS, name), Buffer.from(b64, 'base64'));
  };
  try {
    await c.waitFor(`window.__sl && __sl.S.photos.length >= 1`);
    await c.key('d');
    await c.waitFor(`__sl.S.dev && __sl.pipeline.src.preview && document.querySelector('#right .panel')`, 30000);
    const n = await c.evaluate(`__sl.S.photos.length`);
    for (let i = 0; i < n; i++) {
      if (i) { await c.evaluate(`document.activeElement && document.activeElement.blur()`); await c.key('ArrowRight'); await sleep(1500);
        const viaKey = await c.evaluate(`__sl.S.dev.file.includes('B_')`);
        if (!viaKey) { console.log(`     (→ key did not switch photos; focus: ${await c.evaluate('document.activeElement.outerHTML.slice(0,80)')}; using the filmstrip)`); await c.evaluate(`document.querySelectorAll('#strip .fs')[1].dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))`); }
        await c.waitFor(`__sl.S.dev.file.includes('B_') && !!__sl.pipeline.src.preview`, 90000); await sleep(800); }
      const name = await c.evaluate(`__sl.S.dev.photo.name`);
      console.log('Auto edit: ' + name);
      await grab(`${i}-before.jpg`);
      const hist0 = await c.evaluate(`__sl.S.dev.history.length`);
      const t0 = Date.now();
      ok(await c.evaluate(`(() => { const b = [...document.querySelectorAll('#right button')].find(b => b.textContent.trim() === 'Auto Edit with Claude'); if (!b) return false; b.click(); return true; })()`), 'Auto Edit button found');
      await c.waitFor(`__sl.S.autoJob === null && /Done|stopped/.test(document.querySelector('#right .ai-status')?.textContent || document.body.innerText)`, 8 * 60 * 1000);
      const st = await c.evaluate(`({ status: [...document.querySelectorAll('#right .ai-status')].map(e => e.textContent).join(' | '), s: __sl.S.dev.settings, h: __sl.S.dev.history.length })`);
      const s = st.s;
      ok(/Done/.test(st.status), `finished in ${Math.round((Date.now() - t0) / 1000)} s: ${st.status.slice(0, 160)}`);
      console.log(`     look: ${s.autoLook}`);
      console.log(`     global: temp ${s.temp} tint ${s.tint} exp ${s.exposure} con ${s.contrast} hi ${s.highlights} sh ${s.shadows} wh ${s.whites} bl ${s.blacks} clar ${s.clarity} vib ${s.vibrance} sat ${s.saturation} vig ${s.vignette} sharpen ${s.sharpen} NR ${s.lumaNR}/${s.colorNR}`);
      console.log(`     curve: ${JSON.stringify(s.curve)}  hsl sat: ${JSON.stringify(s.hsl.sat)}`);
      for (const m of s.masks) console.log(`     mask: ${m.label}${m.invert ? ' (inverted)' : ''} ${JSON.stringify(m.adj)} — ${m.why || ''}`);
      const changed = ['exposure', 'contrast', 'highlights', 'shadows', 'whites', 'blacks', 'clarity', 'vibrance', 'saturation'].filter((k) => s[k] !== 0).length;
      ok(changed >= 3, `${changed} global sliders set`);
      ok(st.h === hist0 + 1, 'one history step "Auto edit (Claude)"');
      await sleep(800);
      await grab(`${i}-after.jpg`);
      await c.screenshot(path.join(SHOTS, `${i}-ui.png`));
      // Undo goes back.
      await c.evaluate(`document.activeElement && document.activeElement.blur()`);
      await c.key('z', { meta: true });
      await sleep(600);
      ok(await c.evaluate(`__sl.S.dev.settings.exposure === 0 && __sl.S.dev.settings.contrast === 0`), '⌘Z undoes it');
      await c.key('z', { meta: true, shift: true });
      await sleep(600);
    }
    const errs = c.logs.filter((l) => /EXCEPTION|error/i.test(l));
    ok(!errs.length, 'no errors in the window console' + (errs.length ? ': ' + errs.join(' / ').slice(0, 300) : ''));
  } catch (e) { ok(false, 'crashed: ' + e.message); }
  finally { app.kill(); }
  // The copied photos, exports and screenshots are deleted afterwards; pass --keep to look at them.
  const KEEP = process.argv.includes('--keep');
  await new Promise((r) => setTimeout(r, 500));
  if (!KEEP) fs.rmSync(OUT, { recursive: true, force: true });
  console.log(KEEP ? `\nBefore/after images: ${SHOTS}` : '\nTest photos and outputs deleted (use --keep to look at them).');
  console.log(failed ? `${failed} check(s) FAILED` : 'All checks passed');
  process.exit(failed ? 1 : 0);
})();
