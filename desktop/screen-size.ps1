# 取主屏工作区（物理像素）。必须先声明 DPI aware，否则 150% 缩放下拿到的是被除过的逻辑值。
Add-Type @'
using System;
using System.Runtime.InteropServices;
public class DpiAwareShim { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); }
'@
[DpiAwareShim]::SetProcessDPIAware() | Out-Null
Add-Type -AssemblyName System.Windows.Forms
$wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
Write-Output ("{0}x{1}" -f $wa.Width, $wa.Height)
