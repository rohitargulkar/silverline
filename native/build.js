// Builds the native RAW helper for this computer.
//   Mac:     bin/rawtool     from native/rawtool.swift (swiftc, Xcode Command Line Tools)
//   Windows: bin/wictool.exe from native/wictool.cs   (C# compiler that ships with Windows)
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
fs.mkdirSync(path.join(ROOT, 'bin'), { recursive: true });

if (process.platform === 'darwin') {
  execFileSync('swiftc', ['-O', 'native/rawtool.swift', '-o', 'bin/rawtool'], { cwd: ROOT, stdio: 'inherit' });
} else if (process.platform === 'win32') {
  const fw = path.join(process.env.WINDIR || 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319');
  const src = path.join(ROOT, 'native', 'wictool.cs'), out = path.join(ROOT, 'bin', 'wictool.exe');
  const fresh = fs.existsSync(out) && fs.statSync(out).mtimeMs > fs.statSync(src).mtimeMs;
  if (!fresh) {
    execFileSync(path.join(fw, 'csc.exe'), ['/nologo', '/optimize+', '/target:exe', `/out:${out}`,
      `/r:${path.join(fw, 'WPF', 'PresentationCore.dll')}`, `/r:${path.join(fw, 'WPF', 'WindowsBase.dll')}`, `/r:${path.join(fw, 'System.Xaml.dll')}`, src],
      { cwd: ROOT, stdio: 'inherit' });
  }
  if (!fs.existsSync(path.join(ROOT, 'vendor', 'libraw'))) console.log('LibRaw is missing: run  npm run get-libraw');
} else {
  console.log('Silverline runs on macOS and Windows only.');
}
