' 画界 桌面版 —— 静默启动（不弹黑框），双击这个 .vbs 即可。
Option Explicit
Dim sh, fso, here
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
here = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = here
sh.Run "node """ & here & "\desktop\launch.mjs""", 0, False
