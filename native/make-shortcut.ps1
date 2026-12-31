# Windows: draws Silverline's icon (assets\silverline.ico) and adds "Silverline" to the Start menu.
# The shortcut starts Electron with this folder, so it opens Silverline (clicking electron.exe alone does not).
#   powershell -ExecutionPolicy Bypass -File native\make-shortcut.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$assets = Join-Path $root 'assets'
New-Item -ItemType Directory -Force $assets | Out-Null
$ico = Join-Path $assets 'silverline.ico'

# Icon: the Silverline ring and wave on a dark rounded square (same mark as the app's top bar).
Add-Type -AssemblyName System.Drawing
$pngs = @()
foreach ($size in 256, 48, 32, 16) {
  $bmp = New-Object Drawing.Bitmap $size, $size
  $g = [Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = 'AntiAlias'
  $k = $size / 32.0
  $bg = New-Object Drawing.Drawing2D.GraphicsPath
  $r = 7 * $k; $w = $size - 1
  $bg.AddArc(0, 0, 2*$r, 2*$r, 180, 90); $bg.AddArc($w-2*$r, 0, 2*$r, 2*$r, 270, 90)
  $bg.AddArc($w-2*$r, $w-2*$r, 2*$r, 2*$r, 0, 90); $bg.AddArc(0, $w-2*$r, 2*$r, 2*$r, 90, 90); $bg.CloseFigure()
  $g.FillPath((New-Object Drawing.SolidBrush ([Drawing.Color]::FromArgb(255, 30, 31, 35))), $bg)
  $pen = New-Object Drawing.Pen ([Drawing.Color]::FromArgb(255, 220, 226, 234)), ([Math]::Max(1.2, 2.2 * $k))
  $pen.StartCap = 'Round'; $pen.EndCap = 'Round'
  $g.DrawEllipse($pen, 3*$k, 3*$k, 26*$k, 26*$k)
  $g.DrawBezier($pen, 5*$k, 19*$k, 11*$k, 12*$k, 15*$k, 23*$k, 21*$k, 15*$k)
  $g.DrawBezier($pen, 21*$k, 15*$k, 24*$k, 11.5*$k, 26.5*$k, 12*$k, 28*$k, 13*$k)
  $g.Dispose()
  $ms = New-Object IO.MemoryStream; $bmp.Save($ms, [Drawing.Imaging.ImageFormat]::Png); $bmp.Dispose()
  $pngs += ,@($size, $ms.ToArray())
}
# .ico file holding PNG images (supported since Windows Vista)
$fs = [IO.File]::Create($ico); $bw = New-Object IO.BinaryWriter $fs
$bw.Write([uint16]0); $bw.Write([uint16]1); $bw.Write([uint16]$pngs.Count)
$offset = 6 + 16 * $pngs.Count
foreach ($p in $pngs) {
  $s = $p[0]; $b = if ($s -ge 256) { 0 } else { $s }
  $bw.Write([byte]$b); $bw.Write([byte]$b); $bw.Write([byte]0); $bw.Write([byte]0)
  $bw.Write([uint16]1); $bw.Write([uint16]32); $bw.Write([uint32]$p[1].Length); $bw.Write([uint32]$offset)
  $offset += $p[1].Length
}
foreach ($p in $pngs) { $bw.Write($p[1]) }
$bw.Close()

# Start menu shortcut (not the Desktop: that folder is in OneDrive on this PC).
$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path $electron)) { throw 'Electron is missing. Run: npm install' }
$lnk = Join-Path ([Environment]::GetFolderPath('Programs')) 'Silverline.lnk'
$sh = New-Object -ComObject WScript.Shell
$s = $sh.CreateShortcut($lnk)
$s.TargetPath = $electron
$s.Arguments = '"' + $root + '"'
$s.WorkingDirectory = $root
$s.IconLocation = "$ico,0"
$s.Description = 'Silverline RAW photo editor'
$s.Save()
"Made $lnk"
