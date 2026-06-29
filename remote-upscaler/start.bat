@echo off
setlocal
title VibeStream Remote Upscaler
cd /d "%~dp0"

:: Use portable node/python if present
if exist "node\node.exe" set "PATH=%~dp0node;%PATH%"
if exist "python\python.exe" set "PATH=%~dp0python;%PATH%"
set "PATH=%~dp0;%PATH%"

:: Read port and token from config
for /f "tokens=*" %%i in ('node -e "const c=require('./config.json'); console.log(c.port||7800)"') do set "PORT=%%i"
for /f "tokens=*" %%i in ('node -e "const c=require('./config.json'); console.log(c.token||'')"') do set "TOKEN=%%i"

:: Get local IP
for /f "tokens=2 delims=:" %%i in ('ipconfig ^| findstr /C:"IPv4"') do if not defined LOCAL_IP set "LOCAL_IP=%%i"
set "LOCAL_IP=%LOCAL_IP: =%"

echo.
echo  VibeStream Remote Upscaler
echo  ==========================
echo.
echo  URL:    http://%LOCAL_IP%:%PORT%
echo  Token:  %TOKEN%
echo.
echo  Enter these in VibeStream Settings ^> Remote Upscaler.
echo  Ensure port %PORT% is allowed through Windows Firewall.
echo.
node upscale-server.js
pause
