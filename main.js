// Silverline: main (Node) process.
// Owns files, the RAW helper (Swift on Mac, LibRaw + Windows Imaging on Windows), sidecars, presets,
// export encoding and the AI (Codex, Claude) calls.
const { app, BrowserWindow, ipcMain, dialog, protocol, net, shell, Menu } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const { pathToFileURL } = require('url');

const RAW_EXT = ['.arw', '.cr2', '.cr3', '.nef', '.nrw', '.dng', '.raf', '.orf', '.rw2', '.pef', '.srw'];
const SIDE_DIR = '.silverline';
const RAWTOOL = path.join(__dirname, 'bin', 'rawtool');
// Windows: LibRaw + Windows Imaging instead of the Mac's Swift helper (same inputs and outputs).
const WIN = process.platform === 'win32' ? require('./native/win') : null;
// A .cmd launcher (npm installs) needs a shell on Windows; real .exe files do not.
const spawnTool = (cmd, args, opts) => spawn(cmd, args, { windowsHide: true, ...opts, shell: /\.(cmd|bat)$/i.test(cmd) });

const userDir = () => app.getPath('userData');
const cacheDir = () => path.join(userDir(), 'cache');
const thumbDir = () => path.join(userDir(), 'thumbs');
const editedThumbPath = (file) => path.join(thumbDir(), 'edited-' + hash(file) + '.jpg');
const statePath = () => path.join(userDir(), 'state.json');
const presetPath = () => path.join(userDir(), 'presets.json');

// ---------- small helpers ----------
function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 64 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).toString().trim()));
      else resolve(stdout.toString());
    });
  });
}
const hash = (s) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
async function readJSON(p, fallback) {
  try { return JSON.parse(await fsp.readFile(p, 'utf8')); } catch { return fallback; }
}
async function writeJSON(p, v) {
  await fsp.mkdir(path.dirname(p), { recursive: true });
  const tmp = p + '.tmp';
  await fsp.writeFile(tmp, JSON.stringify(v, null, 1));
  await fsp.rename(tmp, p);
}
const sidecarPath = (file) => path.join(path.dirname(file), SIDE_DIR, path.basename(file) + '.json');
const layerDir = (file) => path.join(path.dirname(file), SIDE_DIR, path.basename(file) + '.layers');

// Only files under folders the user imported (plus our own cache) may be served to the window.
let allowedRoots = new Set();
// Windows paths ignore upper/lower case, so compare them in lower case there.
const normPath = (p) => (WIN ? path.resolve(p).toLowerCase() : path.resolve(p));
function isAllowed(p) {
  const r = normPath(p);
  if (r.startsWith(normPath(userDir()) + path.sep)) return true;
  for (const root of allowedRoots) if (r.startsWith(normPath(root) + path.sep)) return true;
  return false;
}

// ---------- state ----------
async function loadState() {
  const s = await readJSON(statePath(), { folders: [], lastFolder: null, export: {} });
  allowedRoots = new Set(s.folders.map((f) => path.resolve(f)));
  return { ...s, exportDefaultDir: path.join(app.getPath('pictures'), 'Silverline Exports') };
}
async function saveState(s) { const { exportDefaultDir, ...rest } = s; await writeJSON(statePath(), rest); }

// ---------- library ----------
async function listFolder(folder, only) {
  let names = await fsp.readdir(folder);
  if (Array.isArray(only)) names = names.filter((n) => only.includes(n));
  const files = names
    .filter((n) => !n.startsWith('.'))
    .filter((n) => RAW_EXT.includes(path.extname(n).toLowerCase()))
    .sort();
  const out = [];
  for (const n of files) {
    const file = path.join(folder, n);
    const side = await readJSON(sidecarPath(file), {});
    out.push({
      file, name: n,
      isRaw: RAW_EXT.includes(path.extname(n).toLowerCase()),
      rating: side.rating || 0, flag: side.flag || 0,
      editedThumb: fs.existsSync(editedThumbPath(file)) ? editedThumbPath(file) : null,
      edited: !!(side.settings && Object.keys(side.settings).length),
    });
  }
  return out;
}

async function thumbnail(file) {
  await fsp.mkdir(thumbDir(), { recursive: true });
  const st = await fsp.stat(file);
  const out = path.join(thumbDir(), hash(file + st.mtimeMs) + '.jpg');
  if (!fs.existsSync(out)) {
    if (WIN) await WIN.thumb(file, out, 640);
    else await run(RAWTOOL, ['thumb', file, out, '640']);
  }
  return out;
}

const infoCache = new Map();
async function info(file) {
  if (!infoCache.has(file)) infoCache.set(file, WIN ? await WIN.info(file) : JSON.parse(await run(RAWTOOL, ['info', file])));
  return infoCache.get(file);
}

// Decoded linear pixels, cached on disk per file + size + noise settings.
async function decode(file, maxPx, lumaNR, colorNR) {
  await fsp.mkdir(cacheDir(), { recursive: true });
  const st = await fsp.stat(file);
  // The last part changes whenever the Windows decoder's output changes, so old cached decodes are not reused.
  const key = hash([file, st.mtimeMs, maxPx, lumaNR, colorNR, WIN ? 'libraw-2' : ''].join('|'));
  const out = path.join(cacheDir(), key + '.bin');
  if (!fs.existsSync(out)) {
    const tmp = out + '.part';
    if (WIN) await WIN.decode(file, tmp, maxPx, lumaNR, colorNR);
    else await run(RAWTOOL, ['decode', file, tmp, String(maxPx), String(lumaNR), String(colorNR)]);
    await fsp.rename(tmp, out);
    pruneCache().catch(() => {});
  }
  return out;
}
// Keep the decode cache under ~3 GB.
async function pruneCache() {
  const dir = cacheDir();
  const items = [];
  for (const n of await fsp.readdir(dir)) {
    const p = path.join(dir, n);
    const s = await fsp.stat(p);
    items.push({ p, size: s.size, t: s.atimeMs });
  }
  items.sort((a, b) => b.t - a.t);
  let total = 0;
  for (const it of items) { total += it.size; if (total > 3e9) await fsp.unlink(it.p).catch(() => {}); }
}

// ---------- AI object edit through Codex (ChatGPT plan, no API key) ----------
let winCodex;
function findCodex() {
  if (WIN) {
    // The Codex app from the Microsoft Store keeps codex.exe in its (versioned) install folder.
    if (winCodex === undefined) {
      winCodex = null;
      try {
        const loc = require('child_process').execFileSync('powershell.exe', ['-NoProfile', '-Command', '(Get-AppxPackage -Name OpenAI.Codex).InstallLocation'], { windowsHide: true }).toString().trim().split(/\r?\n/)[0];
        const exe = loc && path.join(loc, 'app', 'resources', 'codex.exe');
        if (exe && fs.existsSync(exe)) winCodex = exe;
      } catch {}
      if (!winCodex) winCodex = [path.join(process.env.APPDATA || '', 'npm', 'codex.cmd')].find((c) => fs.existsSync(c)) || null;
    }
    return winCodex;
  }
  const candidates = [
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex',
    '/Applications/Codex.app/Contents/Resources/codex',
    path.join(os.homedir(), '.local/bin/codex'),
    '/usr/local/bin/codex', '/opt/homebrew/bin/codex',
  ];
  return candidates.find((c) => fs.existsSync(c)) || null;
}


// ---------- masks ----------
// Apple Vision on this Mac: people / main subject. Returns one grey PNG (base64) per instance.
async function visionMasks(pngB64, kind) {
  if (WIN) return []; // no Apple Vision on Windows: the caller asks Claude to outline it instead
  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'silverline-mask-'));
  try {
    const inp = path.join(work, 'in.png');
    await fsp.writeFile(inp, Buffer.from(pngB64, 'base64'));
    const r = JSON.parse(await run(RAWTOOL, ['segment', inp, path.join(work, 'm'), kind === 'people' ? 'people' : 'subject']));
    const out = [];
    for (let i = 0; i < r.count; i++) out.push((await fsp.readFile(path.join(work, `m-${i}.png`))).toString('base64'));
    return out;
  } finally { fsp.rm(work, { recursive: true, force: true }).catch(() => {}); }
}

function findClaude() {
  if (WIN) {
    const home = os.homedir(), c = [path.join(home, '.local', 'bin', 'claude.exe'), path.join(process.env.APPDATA || '', 'npm', 'claude.cmd')];
    // The copy of Claude Code that comes with the Claude desktop app (newest version folder).
    const base = path.join(process.env.LOCALAPPDATA || '', 'Claude-Data');
    try {
      for (const d of fs.readdirSync(base)) {
        const cc = path.join(base, d, 'claude-code');
        for (const v of fs.readdirSync(cc).sort((a, b) => b.localeCompare(a, undefined, { numeric: true })))
          for (const h of fs.readdirSync(path.join(cc, v))) c.push(path.join(cc, v, h, 'claude.exe'));
      }
    } catch {}
    return c.find((p) => fs.existsSync(p)) || null;
  }
  const c = [path.join(os.homedir(), '.local/bin/claude'), '/opt/homebrew/bin/claude', '/usr/local/bin/claude', path.join(os.homedir(), '.claude/local/claude')];
  return c.find((p) => fs.existsSync(p)) || null;
}

const { autoEditContent } = require('./autoedit-prompt');
const LANDSCAPE = {
  mountains: 'mountains and hills', water: 'water (sea, lake, river, pool)', vegetation: 'vegetation (trees, bushes, grass, plants)',
  ground: 'the ground (floor, road, sand, dirt, deck)', architecture: 'buildings and built structures', 'natural-ground': 'natural ground (rock, soil, snow)',
};
// Claude (your Claude subscription, no API key, no tools) looks at a small copy of the photo
// and says where the thing is: a box and outline polygons, in 0–1000 coordinates.
async function claudeLocate({ jpegB64, kind, label }) {
  const what = kind === 'sky' ? 'the SKY (all visible sky, including sky seen through gaps)'
    : kind === 'landscape' ? (LANDSCAPE[label] || String(label))
    : `the object described as "${String(label).replace(/"/g, "'").slice(0, 200)}" (if there are several, include all of them)`;
  const text = [
    `You are the selection step inside a photo editor. Find ${what} in this photo.`,
    'Reply with ONLY one JSON object, no other text:',
    '{"found": true|false, "box": [x0, y0, x1, y1], "polygons": [[[x, y], ...], ...]}',
    'Coordinates are integers 0-1000: x as a fraction of the image width, y of the height, origin top-left.',
    'Each polygon traces the outline closely (20-80 points); use several polygons for separate parts. Leave out anything in front of it.',
  ].join('\n');
  const r = await runClaude([{ type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpegB64 } }, { type: 'text', text }], 'sonnet', 3);
  return parseJSONReply(r, 'Claude did not return a selection.');
}

function parseJSONReply(text, why) {
  const m = String(text).match(/\{[\s\S]*\}/);
  if (!m) throw new Error(why);
  try { return JSON.parse(m[0]); } catch { throw new Error(why); }
}

// One Claude Code call on your Claude subscription: no API key, no tools, no files, nothing saved.
// content: Anthropic message content blocks (images + text). Resolves with Claude's reply text.
const claudeProcs = new Set();
async function runClaude(content, model = 'sonnet', minutes = 3) {
  const claude = findClaude();
  if (!claude) throw new Error('Claude Code was not found. Install it and sign in with your Claude account.');
  const msg = { type: 'user', message: { role: 'user', content } };
  const env = { ...process.env }; delete env.ANTHROPIC_API_KEY; delete env.ANTHROPIC_AUTH_TOKEN; delete env.ANTHROPIC_BASE_URL;
  const args = ['-p', '--model', model, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
    '--tools', '', '--strict-mcp-config', '--setting-sources', 'project', '--no-session-persistence'];
  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'silverline-claude-'));
  return new Promise((resolve, reject) => {
    const proc = spawnTool(claude, args, { cwd: work, env }); claudeProcs.add(proc);
    let out = '', err = '';
    const timer = setTimeout(() => proc.kill('SIGTERM'), minutes * 60 * 1000);
    proc.stdout.on('data', (d) => (out += d)); proc.stderr.on('data', (d) => (err += d));
    proc.on('error', reject);
    proc.on('close', () => {
      clearTimeout(timer); claudeProcs.delete(proc); fsp.rm(work, { recursive: true, force: true }).catch(() => {});
      const line = out.split('\n').reverse().find((l) => l.includes('"type":"result"'));
      if (!line) return reject(new Error('Claude gave no answer. ' + (err.trim().split('\n').pop() || 'Is Claude Code signed in? Run: claude')));
      const r = JSON.parse(line);
      if (r.is_error) return reject(new Error('Claude: ' + String(r.result || r.subtype).slice(0, 200)));
      resolve(String(r.result));
    });
    proc.stdin.end(JSON.stringify(msg) + '\n');
  });
}

let aiProc = null;
async function aiEdit(win, { contextPng, cropPng, maskPng, prompt }) {
  // Tests only: SILVERLINE_FAKE_AI returns the crop unchanged after a short wait (no ChatGPT call).
  if (process.env.SILVERLINE_FAKE_AI) { await new Promise((r) => setTimeout(r, +process.env.SILVERLINE_FAKE_AI || 4000)); return { png: cropPng, seconds: 0 }; }
  const codex = findCodex();
  if (!codex) throw new Error('Codex was not found. Install the ChatGPT app and sign in to Codex.');
  const work = await fsp.mkdtemp(path.join(os.tmpdir(), 'silverline-ai-'));
  const write = (n, b64) => fsp.writeFile(path.join(work, n), Buffer.from(b64, 'base64'));
  await write('1-whole-photo.png', contextPng);
  await write('2-crop-to-edit.png', cropPng);
  await write('3-mask.png', maskPng);

  const instructions = [
    'You are the retouching step inside a photo editor. Use your built-in image generation tool exactly once, in edit mode, and do not run any shell commands or write any files.',
    'Attached images:',
    '  1. 1-whole-photo.png - the whole photo, only for context (light direction, colour, perspective). The red box shows where the crop comes from.',
    '  2. 2-crop-to-edit.png - THE IMAGE TO EDIT.',
    '  3. 3-mask.png - same size as image 2. White = the only area you may change. Black = must stay exactly as it is.',
    '',
    `The photographer's request: "${prompt.replace(/"/g, "'")}"`,
    '',
    'Edit image 2 so the request is carried out inside the white area only.',
    'Keep the same framing, the same aspect ratio, the same camera angle and lens perspective, the same lighting, colour temperature, depth of field, sharpness and noise/grain as the rest of the photo, so the change blends in invisibly.',
    'Do not crop, zoom, shift, recolour or restyle anything. Everything in the black area must stay as it is.',
    'Return only the edited version of image 2, photorealistic.',
  ].join('\n');

  const args = ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--json', '--ephemeral',
    '-C', work,
    '-i', path.join(work, '1-whole-photo.png'), '-i', path.join(work, '2-crop-to-edit.png'), '-i', path.join(work, '3-mask.png')];
  // No prompt argument: -i takes several values, so the prompt goes in on stdin.
  const send = (msg) => { if (!win.isDestroyed()) win.webContents.send('ai:progress', msg); };
  send('Sending the crop to ChatGPT (Codex)…');

  return new Promise((resolve, reject) => {
    const started = Date.now();
    // Subscription only: strip any API key so Codex can't fall back to billed API calls.
    const env = { ...process.env }; delete env.OPENAI_API_KEY; delete env.CODEX_API_KEY; delete env.OPENAI_BASE_URL;
    const proc = spawnTool(codex, args, { cwd: work, env });
    aiProc = proc;
    let threadId = null, buf = '', errText = '', lastMsg = '';
    const timer = setTimeout(() => { proc.kill('SIGTERM'); }, 6 * 60 * 1000);
    proc.stdout.on('data', (d) => {
      buf += d.toString();
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        try {
          const e = JSON.parse(line);
          if (e.type === 'thread.started') threadId = e.thread_id;
          if (e.item && e.item.tool === 'image_generation' && e.type === 'item.started') send('Generating the new pixels…');
          if (e.item && e.item.type === 'agent_message' && e.item.text) lastMsg = e.item.text;
        } catch { /* not JSON */ }
      }
    });
    proc.stderr.on('data', (d) => { errText += d.toString(); });
    proc.stdin.end(instructions);
    proc.on('close', async (code) => {
      clearTimeout(timer);
      aiProc = null;
      const genDir = threadId && path.join(os.homedir(), '.codex', 'generated_images', threadId);
      let result = null;
      try {
        const files = (await fsp.readdir(genDir)).filter((n) => n.endsWith('.png'));
        const withTime = await Promise.all(files.map(async (n) => ({ n, t: (await fsp.stat(path.join(genDir, n))).mtimeMs })));
        withTime.sort((a, b) => b.t - a.t);
        if (withTime.length) result = path.join(genDir, withTime[0].n);
      } catch { /* none */ }
      fsp.rm(work, { recursive: true, force: true }).catch(() => {});
      if (!result) {
        const why = code === null || code === 143 ? 'stopped' : (lastMsg || errText.split('\n').filter(Boolean).slice(-3).join(' ') || `codex exited with ${code}`);
        return reject(new Error('No image came back: ' + why));
      }
      const png = await fsp.readFile(result);
      resolve({ png: png.toString('base64'), seconds: Math.round((Date.now() - started) / 1000) });
    });
  });
}

// ---------- window ----------
function createWindow() {
  const win = new BrowserWindow({
    width: 1500, height: 940, minWidth: 1100, minHeight: 700,
    backgroundColor: '#19191b', title: 'Silverline',
    icon: fs.existsSync(path.join(__dirname, 'assets', 'silverline.ico')) ? path.join(__dirname, 'assets', 'silverline.ico') : undefined,
    titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 21 },
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, backgroundThrottling: !process.env.SILVERLINE_PROFILE },
    // Test runs (separate profile): open off-screen, without taking focus or a taskbar button.
    ...(process.env.SILVERLINE_PROFILE ? { show: false, x: -5000, y: 0, skipTaskbar: true } : {}),
  });
  if (process.env.SILVERLINE_PROFILE) win.showInactive();
  win.loadURL('sl://app/index.html');
  return win;
}

// Show as "Silverline" (not "Electron") in the Windows taskbar and task list.
app.setName('Silverline');
if (WIN) app.setAppUserModelId('Silverline.RawEditor');
// Windows: no File/Edit/View menu bar; Silverline has its own top bar (and Alt is the brush's erase key).
if (WIN) Menu.setApplicationMenu(null);

// Tests run against a separate profile so they never touch your real library.
if (process.env.SILVERLINE_PROFILE) app.setPath('userData', process.env.SILVERLINE_PROFILE);

protocol.registerSchemesAsPrivileged([
  { scheme: 'sl', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
]);

app.whenReady().then(async () => {
  await loadState();
  protocol.handle('sl', async (req) => {
    const u = new URL(req.url);
    // Photos, thumbnails and decoded pixels are served from the same origin as the UI
    // (so fetch() works), and only from imported folders or the app's own cache.
    if (u.host === 'app' && u.pathname === '/__file') {
      const p = u.searchParams.get('p');
      if (!p || !isAllowed(p)) return new Response('not allowed', { status: 403 });
      return net.fetch(pathToFileURL(p).toString());
    }
    if (u.host === 'app') {
      const p = path.normalize(path.join(__dirname, 'renderer', decodeURIComponent(u.pathname)));
      if (!p.startsWith(path.join(__dirname, 'renderer'))) return new Response('no', { status: 403 });
      return net.fetch(pathToFileURL(p).toString());
    }
    return new Response('not found', { status: 404 });
  });

  const h = (name, fn) => ipcMain.handle(name, (e, ...a) => fn(BrowserWindow.fromWebContents(e.sender), ...a));
  h('state:get', () => loadState());
  h('state:set', async (w, patch) => { const s = await loadState(); Object.assign(s, patch); await saveState(s); return s; });
  // Import = copy into ~/Pictures/Silverline/<date taken>/ (like Lightroom's "Copy"), so the
  // camera or card can be unplugged afterwards. Edits already made on the card come along.
  const libRoot = () => process.env.SILVERLINE_LIBRARY || path.join(app.getPath('pictures'), 'Silverline');
  const inLib = (p) => normPath(p).startsWith(normPath(libRoot()) + path.sep);
  async function rawFilesIn(dir, depth = 0) {
    const out = [];
    for (const d of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      if (d.name.startsWith('.')) continue;
      const p = path.join(dir, d.name);
      if (d.isDirectory() && depth < 4) out.push(...await rawFilesIn(p, depth + 1));
      else if (d.isFile() && RAW_EXT.includes(path.extname(d.name).toLowerCase())) out.push(p);
    }
    return out.sort();
  }
  const day = (t) => { const d = new Date(t); const z = (n) => String(n).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())}`; };
  async function copyIn(src) {
    if (inLib(src)) return { file: src, copied: false };
    const st = await fsp.stat(src);
    const dir = path.join(libRoot(), day(st.mtimeMs));
    await fsp.mkdir(dir, { recursive: true });
    const ext = path.extname(src), base = path.basename(src, ext);
    let dest = path.join(dir, base + ext);
    for (let i = 1; ; i++) {
      const have = await fsp.stat(dest).catch(() => null);
      if (!have) break;
      if (have.size === st.size) return { file: dest, copied: false };   // already imported
      dest = path.join(dir, `${base}-${i}${ext}`);
    }
    const tmp = dest + '.part';
    await fsp.copyFile(src, tmp);
    await fsp.utimes(tmp, st.atime, st.mtime);
    await fsp.rename(tmp, dest);
    // Bring along edits made before the copy: layer images, then the sidecar with its paths moved.
    const oldLayers = layerDir(src), newLayers = layerDir(dest);
    if (await fsp.stat(oldLayers).catch(() => null)) await fsp.cp(oldLayers, newLayers, { recursive: true });
    const side = await fsp.readFile(sidecarPath(src), 'utf8').catch(() => null);
    if (side) {
      const moved = side.split(JSON.stringify(oldLayers).slice(1, -1)).join(JSON.stringify(newLayers).slice(1, -1));
      await writeJSON(sidecarPath(dest), JSON.parse(moved));
    }
    return { file: dest, copied: true };
  }
  // p: a folder (all RAW photos in it and its subfolders) or one RAW file.
  async function addImport(p, w) {
    const st = await fsp.stat(p);
    let files;
    if (st.isDirectory()) { files = await rawFilesIn(p); if (!files.length) throw new Error('No RAW photos in ' + path.basename(p)); }
    else { if (!RAW_EXT.includes(path.extname(p).toLowerCase())) throw new Error('Not a RAW file: ' + path.basename(p)); files = [p]; }
    const s = await loadState();
    s.only = s.only || {};
    const out = [];
    for (let i = 0; i < files.length; i++) {
      if (w && !w.isDestroyed() && files.length > 1) w.webContents.send('import:progress', { done: i, total: files.length });
      const r = await copyIn(files[i]);
      const folder = path.dirname(r.file);
      if (!s.folders.includes(folder)) s.folders.push(folder);
      if (inLib(folder)) delete s.only[folder];
      else { s.only[folder] = s.only[folder] || []; if (!s.only[folder].includes(path.basename(r.file))) s.only[folder].push(path.basename(r.file)); }
      // The photo now lives in the Silverline folder: drop the card copy from the library.
      const from = path.dirname(files[i]);
      if (r.file !== files[i] && s.folders.includes(from)) {
        if (Array.isArray(s.only[from])) s.only[from] = s.only[from].filter((n) => n !== path.basename(files[i]));
        if (!Array.isArray(s.only[from]) || !s.only[from].length) { s.folders = s.folders.filter((f) => f !== from); delete s.only[from]; allowedRoots.delete(path.resolve(from)); }
      }
      s.lastFolder = folder; allowedRoots.add(path.resolve(folder));
      out.push({ folder, file: r.file, copied: r.copied });
    }
    if (w && !w.isDestroyed()) w.webContents.send('import:progress', { done: files.length, total: files.length });
    await saveState(s);
    return out;
  }
  h('folder:pick', async (w) => {
    const r = await dialog.showOpenDialog(w, {
      properties: ['openDirectory', 'openFile', 'multiSelections'], title: 'Import folders or RAW / DNG photos (they are copied to Pictures › Silverline)',
      filters: [{ name: 'RAW photos', extensions: RAW_EXT.map((e) => e.slice(1)).flatMap((e) => [e, e.toUpperCase()]) }],
    });
    if (r.canceled || !r.filePaths[0]) return null;
    const done = [];
    for (const p of r.filePaths) { try { done.push(...await addImport(p, w)); } catch { /* not a RAW file: skip */ } }
    if (!done.length) throw new Error('None of those are RAW photos.');
    return done;
  });
  h('folder:add', (w, p) => addImport(String(p), w));
  h('folder:remove', async (w, f) => { const s = await loadState(); s.folders = s.folders.filter((x) => x !== f); if (s.only) delete s.only[f]; if (s.lastFolder === f) s.lastFolder = s.folders[0] || null; await saveState(s); allowedRoots.delete(path.resolve(f)); return s; });
  h('folder:list', async (w, f) => { if (!allowedRoots.has(path.resolve(f))) throw new Error('folder not imported'); const s = await loadState(); return listFolder(f, s.only?.[f]); });
  h('photo:thumb', (w, file) => { if (!isAllowed(file)) throw new Error('not allowed'); return thumbnail(file); });
  h('photo:info', (w, file) => { if (!isAllowed(file)) throw new Error('not allowed'); return info(file); });
  h('photo:decode', (w, file, maxPx, l, c) => { if (!isAllowed(file)) throw new Error('not allowed'); return decode(file, maxPx, l, c); });
  h('sidecar:read', (w, file) => { if (!isAllowed(file)) throw new Error('not allowed'); return readJSON(sidecarPath(file), {}); });
  // Writes to one sidecar run one after another, so quick key presses can't overwrite each other.
  const sideQueue = new Map();
  h('sidecar:write', (w, file, data) => {
    if (!isAllowed(file)) throw new Error('not allowed');
    const job = (sideQueue.get(file) || Promise.resolve()).catch(() => {}).then(async () => {
      const prev = await readJSON(sidecarPath(file), {});
      await writeJSON(sidecarPath(file), { ...prev, ...data, app: 'Silverline', updated: new Date().toISOString() });
      return true;
    });
    sideQueue.set(file, job);
    return job;
  });
  h('mask:vision', (w, pngB64, kind) => visionMasks(pngB64, kind));
  h('mask:claude', (w, req) => claudeLocate(req));
  // Auto edit: Claude looks at the whole photo and returns slider settings + masks (JSON).
  h('auto:edit', async (w, req) => parseJSONReply(await runClaude(autoEditContent(req), 'opus', 5), 'Claude did not return settings.'));
  h('auto:cancel', () => { for (const p of claudeProcs) p.kill('SIGTERM'); return true; });
  h('mask:claudeAvailable', async () => {
    const c = findClaude(); if (!c) return { ok: false, why: 'Claude Code is not installed.' };
    const env = { ...process.env }; delete env.ANTHROPIC_API_KEY; delete env.ANTHROPIC_AUTH_TOKEN; delete env.ANTHROPIC_BASE_URL;
    // `auth status` exits with an error when signed out, but still prints its JSON.
    const out = await new Promise((res) => execFile(c, ['auth', 'status'], { env, windowsHide: true, shell: /\.(cmd|bat)$/i.test(c) }, (e, so) => res(String(so || ''))));
    let st; try { st = JSON.parse(out); } catch { return { ok: true, why: '' }; }
    const how = `"${c}" auth login`;
    if (!st.loggedIn) return { ok: false, why: `Claude Code is not signed in. Run: ${how}` };
    if (st.authMethod !== 'claude.ai') return { ok: false, why: `Claude Code is signed in with an API key, not your Claude subscription. Run: ${how}` };
    return { ok: true, why: 'Signed in with your Claude account' };
  });
  h('mask:save', async (w, file, id, pngB64) => {
    if (!isAllowed(file)) throw new Error('not allowed');
    const dir = layerDir(file); await fsp.mkdir(dir, { recursive: true });
    const p = path.join(dir, id + '.png'); await fsp.writeFile(p, Buffer.from(pngB64, 'base64')); return p;
  });
  h('layer:save', async (w, file, id, imagePngB64, maskPngB64) => {
    if (!isAllowed(file)) throw new Error('not allowed');
    const dir = layerDir(file);
    await fsp.mkdir(dir, { recursive: true });
    const img = path.join(dir, id + '.png'), mask = path.join(dir, id + '-mask.png');
    await fsp.writeFile(img, Buffer.from(imagePngB64, 'base64'));
    await fsp.writeFile(mask, Buffer.from(maskPngB64, 'base64'));
    return { image: img, mask };
  });
  h('thumb:save', async (w, file, b64) => {
    if (!isAllowed(file)) throw new Error('not allowed');
    await fsp.mkdir(thumbDir(), { recursive: true });
    await fsp.writeFile(editedThumbPath(file), Buffer.from(b64, 'base64'));
    return editedThumbPath(file);
  });
  h('presets:get', () => readJSON(presetPath(), []));
  h('presets:set', (w, list) => writeJSON(presetPath(), list));
  h('export:pickDir', async (w) => {
    const r = await dialog.showOpenDialog(w, { properties: ['openDirectory', 'createDirectory'], title: 'Export to…' });
    return r.canceled ? null : r.filePaths[0];
  });
  // Receives finished sRGB pixels from the GPU and writes JPEG / PNG / TIFF with the camera EXIF.
  h('export:write', async (w, { pixels, width, height, bits, format, quality, outDir, baseName, source }) => {
    await fsp.mkdir(outDir, { recursive: true });
    const ext = format === 'jpeg' ? 'jpg' : format === 'png' ? 'png' : 'tif';
    let out = path.join(outDir, `${baseName}.${ext}`);
    for (let i = 2; fs.existsSync(out); i++) out = path.join(outDir, `${baseName}-${i}.${ext}`);
    const header = Buffer.alloc(16);
    header.write('SLPX', 0); header.writeUInt32LE(width, 4); header.writeUInt32LE(height, 8); header.writeUInt32LE(bits, 12);
    const tmp = path.join(os.tmpdir(), `silverline-${process.pid}-${Date.now()}.bin`);
    await fsp.writeFile(tmp, Buffer.concat([header, Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength)]));
    try {
      if (WIN) await WIN.encode(tmp, out, format, quality, bits, source);
      else await run(RAWTOOL, ['encode', tmp, out, format, String(quality), String(bits), source]);
    }
    finally { fsp.unlink(tmp).catch(() => {}); }
    return out;
  });
  h('shell:reveal', (w, p) => shell.showItemInFolder(p));
  h('ai:available', async () => {
    const codex = findCodex();
    if (!codex) return { ok: false, why: WIN ? 'Codex not found (install the Codex app from the Microsoft Store).' : 'Codex not found (comes with the ChatGPT app).' };
    // Codex prints its sign-in state on stdout on the Mac but on stderr on Windows: read both.
    const s = await new Promise((res) => execFile(codex, ['login', 'status'], { windowsHide: true, shell: /\.(cmd|bat)$/i.test(codex) },
      (e, so, se) => res(String(so || '') + String(se || ''))));
    if (!/logged in using chatgpt/i.test(s)) return { ok: false, why: `Codex is not signed in with your ChatGPT account. Run: "${codex}" login` };
    return { ok: true, why: s.trim() };
  });
  h('ai:edit', (w, req) => aiEdit(w, req));
  h('ai:cancel', () => { if (aiProc) aiProc.kill('SIGTERM'); return true; });

  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => app.quit());
