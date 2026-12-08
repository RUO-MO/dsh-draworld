# 抓一个真实窗口的截图（不是 headless），用来证明独立应用窗口确实开出来了。
# 用法：pwsh -File shot-window.ps1 -TitleLike '画界' -Out 'D:\...\app-window.png'
param(
  [string]$TitleLike = '画界',
  [string]$Out = 'D:\dsh-plugins\dsh-draworld\desktop\.app-window.png',
  [int]$WaitSeconds = 0,
  # 要截哪个进程的窗口：独立壳是 msedge，DSH 里是 DeepSeek Harness
  [string]$ProcessName = 'msedge'
)

Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms

Add-Type @'
using System;
using System.Runtime.InteropServices;
public class Win32Win {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
}
'@

# 不声明 DPI aware 的话，150% 屏上 GetWindowRect / CopyFromScreen 都用被除过的坐标，截出来只有左上角一块
[Win32Win]::SetProcessDPIAware() | Out-Null

$deadline = (Get-Date).AddSeconds([Math]::Max(5, $WaitSeconds))
$proc = $null
while ((Get-Date) -lt $deadline) {
  $proc = Get-Process $ProcessName -ErrorAction SilentlyContinue |
    Where-Object { $_.MainWindowTitle -like "*$TitleLike*" } |
    Select-Object -First 1
  if ($proc) { break }
  Start-Sleep -Milliseconds 500
}

if (-not $proc) {
  "没找到标题包含「$TitleLike」的窗口"
  Get-Process $ProcessName -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle } | ForEach-Object { "候选: $($_.MainWindowTitle)" }
  exit 1
}

"窗口: $($proc.Id) 「$($proc.MainWindowTitle)」"

[Win32Win]::ShowWindow($proc.MainWindowHandle, 9) | Out-Null   # SW_RESTORE
[Win32Win]::SetForegroundWindow($proc.MainWindowHandle) | Out-Null
Start-Sleep -Milliseconds 900

$r = New-Object Win32Win+RECT
[Win32Win]::GetWindowRect($proc.MainWindowHandle, [ref]$r) | Out-Null
$w = $r.Right - $r.Left
$h = $r.Bottom - $r.Top
if ($w -le 0 -or $h -le 0) { '窗口尺寸取不到'; exit 1 }

$bmp = New-Object System.Drawing.Bitmap($w, $h)
$g = [System.Drawing.Graphics]::FromImage($bmp)
$hdc = $g.GetHdc()
# PW_RENDERFULLCONTENT(2)：直接从窗口取内容，别的窗口挡在前面也不影响。
# 之前用 CopyFromScreen 抓到的其实是压在「画界」上面的另一个程序的画面。
$ok = [Win32Win]::PrintWindow($proc.MainWindowHandle, $hdc, 2)
$g.ReleaseHdc($hdc)
if (-not $ok -or $bmp.GetPixel([int]($w/2), [int]($h/2)).A -eq 0) {
  "PrintWindow 没拿到内容，回退抓屏"
  [Win32Win]::SetWindowPos($proc.MainWindowHandle, [IntPtr]::new(-1), 0, 0, $w, $h, 0x0040) | Out-Null  # HWND_TOPMOST
  Start-Sleep -Milliseconds 700
  $g.CopyFromScreen($r.Left, $r.Top, 0, 0, (New-Object System.Drawing.Size($w, $h)))
}
$bmp.Save($Out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()
"SHOT=$Out  ${w}x${h}  printwindow=$ok"
