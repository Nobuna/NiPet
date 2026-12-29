@echo off
rem ---------------------------------------------------------------
rem Desktop Pet launcher.
rem
rem NOTE: keep this file ASCII-only. A .bat containing UTF-8 Chinese
rem gets parsed with the OEM code page (936 on zh-CN Windows), and a
rem mangled multi-byte sequence can swallow the brackets of an
rem "if ... ( ... )" block. When that happens the start command
rem receives a garbage argument such as "desktop-pet\(" and Electron
rem pops up "Unable to find Electron app". ASCII + goto labels keeps
rem the parser out of trouble.
rem ---------------------------------------------------------------
setlocal
cd /d "%~dp0"

rem Some shells/editors export ELECTRON_RUN_AS_NODE=1, which makes
rem electron.exe behave like plain node and crash on "protocol is
rem undefined". Clear it.
set "ELECTRON_RUN_AS_NODE="

for %%I in ("%~dp0.") do set "APPDIR=%%~fI"
set "ELECTRON=%APPDIR%\node_modules\electron\dist\electron.exe"

if exist "%ELECTRON%" goto run

echo [pet] First run, installing dependencies...
call npm install
if not exist "%ELECTRON%" goto download

:run
if not exist "%ELECTRON%" goto fail
start "" "%ELECTRON%" "%APPDIR%"
exit /b 0

:download
if not exist "%APPDIR%\node_modules\electron\install.js" goto fail
echo [pet] Downloading the Electron runtime...
set "ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/"
call node "%APPDIR%\node_modules\electron\install.js"
goto run

:fail
echo.
echo [pet] Electron is still missing. Check your network and try again.
pause
exit /b 1
