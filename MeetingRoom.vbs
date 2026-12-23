Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
dir = fso.GetParentFolderName(WScript.ScriptFullName)
electronExe = dir & "\node_modules\electron\dist\electron.exe"

If Not fso.FileExists(electronExe) Then
  MsgBox "未找到 Electron 运行时，请先在目录中运行 npm install。", vbExclamation, "MeetingRoom"
  WScript.Quit 1
End If

sh.CurrentDirectory = dir
sh.Run """" & electronExe & """ .", 0, False
