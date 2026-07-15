@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo [ERROR] This tool requires Node.js 22 or newer.
  echo Please install Node.js 22 LTS from https://nodejs.org/
  echo.
  pause
  exit /b 1
)

for /f "tokens=1 delims=." %%v in ('node -p "process.versions.node"') do set NODE_MAJOR=%%v
if %NODE_MAJOR% LSS 22 (
  echo.
  echo [ERROR] Detected Node.js %NODE_MAJOR%. This tool requires Node.js 22 or newer.
  echo Please install Node.js 22 LTS from https://nodejs.org/
  echo.
  pause
  exit /b 1
)

if not exist node_modules (
  echo.
  echo [ERROR] node_modules is missing. Please keep the whole extracted folder together.
  echo.
  pause
  exit /b 1
)

echo.
echo Starting Facebook bulk upload console...
echo Open http://127.0.0.1:8787 if the browser does not open automatically.
echo Keep this window open while using the console.
echo.

start "" "http://127.0.0.1:8787"
node --experimental-sqlite server.mjs
pause
