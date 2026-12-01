@echo off
rem Double-click to start Shai Studio on Windows. No installation needed: when this PC has no recent Node.js,
rem a private copy is downloaded into this folder (.runtime) on the first run.
setlocal
cd /d "%~dp0"
set "NODE="
set "MAJOR=0"
where node >nul 2>nul
if not errorlevel 1 for /f %%v in ('node -p "Number(process.versions.node.split(String.fromCharCode(46))[0])"') do set "MAJOR=%%v"
if %MAJOR% GEQ 24 set "NODE=node"
if defined NODE goto run
if exist ".runtime\node\node.exe" goto local
echo First run: downloading Node.js (about 35 MB, one time only) ...
powershell -NoProfile -ExecutionPolicy Bypass -File "scripts\get-node.ps1"
if errorlevel 1 (
  echo Could not download Node.js. Check the internet connection and try again.
  pause
  exit /b 1
)
:local
set "NODE=%~dp0.runtime\node\node.exe"
:run
echo Starting Shai Studio at http://localhost:4477
echo Keep this window open while you work. Close it to stop Shai Studio.
start "" /b cmd /c "timeout /t 4 /nobreak >nul & start "" http://localhost:4477"
"%NODE%" --no-warnings server\main.ts
echo.
echo Shai Studio stopped.
pause
