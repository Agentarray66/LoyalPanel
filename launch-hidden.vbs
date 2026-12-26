' Hidden launcher used by the desktop shortcuts.
' Usage: wscript.exe launch-hidden.vbs [open|stop|restart]
Option Explicit
Dim shell, action, root, cmd
Set shell = CreateObject("WScript.Shell")
action = "open"
If WScript.Arguments.Count > 0 Then action = WScript.Arguments(0)
root = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
cmd = "node.exe """ & root & "src\launcher.cjs"" " & action
shell.Run cmd, 0, False
