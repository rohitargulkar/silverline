// Windows only: downloads LibRaw's official Windows tools into vendor/libraw.
// LibRaw is LGPL-2.1 / CDDL-1.0; Silverline only runs its programs, it doesn't include its code.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const VERSION = '0.22.3';
const SHA256 = '4E2213A0B10E32199A30B9114A61376CDB40F94DF861262B4A6DCA659701276B';
const url = `https://www.libraw.org/data/LibRaw-${VERSION}-Win64.zip`;
const dir = path.join(__dirname, '..', 'vendor', 'libraw');
const zip = path.join(dir, `LibRaw-${VERSION}-Win64.zip`);

(async () => {
  if (process.platform !== 'win32') return console.log('Only needed on Windows.');
  if (fs.existsSync(path.join(dir, `LibRaw-${VERSION}`, 'bin', 'dcraw_emu.exe'))) return console.log('LibRaw is already here.');
  fs.mkdirSync(dir, { recursive: true });
  console.log('Downloading ' + url);
  const r = await fetch(url);
  if (!r.ok) throw new Error('download failed: ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  const sum = require('crypto').createHash('sha256').update(buf).digest('hex').toUpperCase();
  if (sum !== SHA256) throw new Error('checksum does not match; not unpacking');
  fs.writeFileSync(zip, buf);
  execFileSync('powershell.exe', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${zip}' -DestinationPath '${dir}' -Force`], { stdio: 'inherit' });
  console.log('LibRaw ready.');
})().catch((e) => { console.error(e.message); process.exit(1); });
