Dim ws, appdir
Set ws = CreateObject("WScript.Shell")
appdir = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
ws.Run "powershell.exe -STA -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & appdir & "tray.ps1""", 0, False
