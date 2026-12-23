@echo off
setlocal EnableExtensions
rem MeetingRoom Desktop Client Launcher (MOCK mode)
cd /d "%~dp0"
set "ELECTRON_EXE=%~dp0node_modules\electron\dist\electron.exe"

if not exist "%ELECTRON_EXE%" (
  echo [MeetingRoom] Installing desktop runtime...
  call npm install
  if errorlevel 1 (
    pause
    exit /b 1
  )
)

start "" "%ELECTRON_EXE%" . --mock
exit /b 0
