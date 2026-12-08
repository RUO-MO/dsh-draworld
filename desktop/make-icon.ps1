# 生成 desktop\draworld.ico（多尺寸），给窗口和桌面快捷方式用。
# 用 System.Drawing 直接画，不依赖任何图形库。
Add-Type -AssemblyName System.Drawing

$out = Join-Path $PSScriptRoot 'draworld.ico'
$sizes = 16, 32, 48, 64, 128, 256
$pngs = @()

function New-RoundRect([int]$size) {
  $pad = [int]($size * 0.06)
  $r = [int]($size * 0.26)
  $rect = New-Object System.Drawing.Rectangle($pad, $pad, ($size - $pad * 2), ($size - $pad * 2))
  $p = New-Object System.Drawing.Drawing2D.GraphicsPath
  $d = $r * 2
  $p.AddArc($rect.X, $rect.Y, $d, $d, 180, 90)
  $p.AddArc($rect.Right - $d, $rect.Y, $d, $d, 270, 90)
  $p.AddArc($rect.Right - $d, $rect.Bottom - $d, $d, $d, 0, 90)
  $p.AddArc($rect.X, $rect.Bottom - $d, $d, $d, 90, 90)
  $p.CloseFigure()
  return @{ Path = $p; Rect = $rect }
}

foreach ($size in $sizes) {
  $bmp = New-Object System.Drawing.Bitmap($size, $size, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAliasGridFit
  $g.Clear([System.Drawing.Color]::Transparent)

  $geo = New-RoundRect $size
  # 深紫 → 品红的斜向渐变，和画界的界面配色一致
  $brush = New-Object System.Drawing.Drawing2D.LinearGradientBrush(
    $geo.Rect,
    [System.Drawing.Color]::FromArgb(255, 46, 38, 84),
    [System.Drawing.Color]::FromArgb(255, 126, 96, 220),
    45.0)
  $g.FillPath($brush, $geo.Path)

  # 一支斜放的笔：白色笔杆 + 彩色笔尖
  $w = $size
  $penW = [Math]::Max(1.5, $w * 0.085)
  $pen = New-Object System.Drawing.Pen([System.Drawing.Color]::FromArgb(235, 255, 255, 255), $penW)
  $pen.StartCap = [System.Drawing.Drawing2D.LineCap]::Round
  $pen.EndCap = [System.Drawing.Drawing2D.LineCap]::Round
  $g.DrawLine($pen, ($w * 0.30), ($w * 0.72), ($w * 0.66), ($w * 0.26))

  $tip = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(255, 255, 214, 102))
  $g.FillEllipse($tip, ($w * 0.245), ($w * 0.665), ($w * 0.115), ($w * 0.115))

  # 右下角一点青色，暗示调色盘
  if ($size -ge 32) {
    $dot = New-Object System.Drawing.SolidBrush([System.Drawing.Color]::FromArgb(225, 96, 226, 226))
    $g.FillEllipse($dot, ($w * 0.60), ($w * 0.62), ($w * 0.16), ($w * 0.16))
  }

  $ms = New-Object System.IO.MemoryStream
  $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
  $pngs += , @{ Size = $size; Bytes = $ms.ToArray() }

  $g.Dispose(); $bmp.Dispose(); $ms.Dispose()
}

# 拼 ICO：header(6) + 每张 16 字节目录 + PNG 数据
$fs = [System.IO.File]::Create($out)
$bw = New-Object System.IO.BinaryWriter($fs)
$bw.Write([UInt16]0)            # reserved
$bw.Write([UInt16]1)            # type = icon
$bw.Write([UInt16]$pngs.Count)  # count

$offset = 6 + 16 * $pngs.Count
foreach ($p in $pngs) {
  $dim = if ($p.Size -ge 256) { 0 } else { $p.Size }
  $bw.Write([Byte]$dim)          # width（0 表示 256）
  $bw.Write([Byte]$dim)          # height
  $bw.Write([Byte]0)             # palette
  $bw.Write([Byte]0)             # reserved
  $bw.Write([UInt16]1)           # planes
  $bw.Write([UInt16]32)          # bit count
  $bw.Write([UInt32]$p.Bytes.Length)
  $bw.Write([UInt32]$offset)
  $offset += $p.Bytes.Length
}
foreach ($p in $pngs) { $bw.Write($p.Bytes) }
$bw.Flush(); $bw.Dispose(); $fs.Dispose()

"ICO=$out  $((Get-Item $out).Length) bytes  sizes=$($sizes -join ',')"
