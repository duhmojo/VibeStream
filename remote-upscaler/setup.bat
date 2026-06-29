@echo off
setlocal
title VibeStream Remote Upscaler - Setup
echo.
echo  VibeStream Remote Upscaler Setup
echo  =================================
echo.

set "INSTALL_DIR=%~dp0"
cd /d "%INSTALL_DIR%"

:: ---- Node.js ----
if exist "node\node.exe" set "PATH=%INSTALL_DIR%node;%PATH%"
where node >nul 2>&1
if %errorlevel% equ 0 goto :node_ok
echo  [..] Downloading portable Node.js...
if not exist "node" mkdir node
curl -fsSL -o node\node.zip "https://nodejs.org/dist/v22.15.0/node-v22.15.0-win-x64.zip"
powershell -Command "Expand-Archive -Force 'node\node.zip' 'node\'"
move "node\node-v22.15.0-win-x64\*" "node\" >nul 2>&1
rmdir "node\node-v22.15.0-win-x64" >nul 2>&1
del "node\node.zip" >nul 2>&1
set "PATH=%INSTALL_DIR%node;%PATH%"
echo  [OK] Node.js installed
goto :node_done
:node_ok
echo  [OK] Node.js found
:node_done
echo.

:: ---- FFmpeg ----
if exist "%INSTALL_DIR%ffmpeg.exe" goto :ffmpeg_ok
where ffmpeg >nul 2>&1
if %errorlevel% equ 0 goto :ffmpeg_ok
echo  [..] Downloading FFmpeg...
curl -fsSL -o ffmpeg.zip "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"
powershell -Command "Expand-Archive -Force 'ffmpeg.zip' 'ffmpeg_tmp'"
for /d %%d in (ffmpeg_tmp\ffmpeg-*) do copy "%%d\bin\ffmpeg.exe" "." >nul 2>&1 & copy "%%d\bin\ffprobe.exe" "." >nul 2>&1
rmdir /s /q ffmpeg_tmp >nul 2>&1
del ffmpeg.zip >nul 2>&1
echo  [OK] FFmpeg installed
goto :ffmpeg_done
:ffmpeg_ok
echo  [OK] FFmpeg found
:ffmpeg_done
echo.

:: ---- Portable Python ----
if exist "python\python.exe" goto :python_ok
echo  [..] Downloading portable Python 3.11...
if not exist "python" mkdir python
curl -fsSL -o python\python.zip "https://www.python.org/ftp/python/3.11.9/python-3.11.9-embed-amd64.zip"
powershell -Command "Expand-Archive -Force 'python\python.zip' 'python\'"
del "python\python.zip" >nul 2>&1
powershell -Command "(Get-Content 'python\python311._pth') -replace '#import site','import site' | Set-Content 'python\python311._pth'"
echo  [..] Installing pip...
curl -fsSL -o python\get-pip.py "https://bootstrap.pypa.io/get-pip.py"
python\python.exe python\get-pip.py --no-warn-script-location >nul 2>&1
del python\get-pip.py >nul 2>&1
echo  [OK] Python installed
goto :python_done
:python_ok
echo  [OK] Python found
:python_done
echo.

:: ---- PyTorch + Real-ESRGAN ----
if exist "python\Lib\site-packages\torch" goto :esrgan_ok
echo  [..] Installing PyTorch with CUDA support...
echo       This will take a few minutes on first run.
echo.
python\python.exe -m pip install --no-warn-script-location torch torchvision --index-url https://download.pytorch.org/whl/cu130
echo.
echo  [..] Installing dependencies...
python\python.exe -m pip install --no-warn-script-location opencv-python-headless numpy
echo.
echo  [OK] Real-ESRGAN installed
goto :esrgan_done
:esrgan_ok
echo  [OK] Real-ESRGAN (CUDA) installed
:esrgan_done
echo.

:: ---- Model weights ----
if not exist "weights" mkdir weights
if exist "weights\realesr-animevideov3.pth" goto :weights_ok
echo  [..] Downloading model weights...
curl -fsSL -o weights\realesr-animevideov3.pth "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-animevideov3.pth"
curl -fsSL -o weights\RealESRGAN_x4plus.pth "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.1.0/RealESRGAN_x4plus.pth"
echo  [OK] Model weights downloaded
goto :weights_done
:weights_ok
echo  [OK] Model weights found
:weights_done
echo.

:: ---- Token ----
for /f "tokens=*" %%i in ('node -e "const c=require('./config.json'); if(!c.token){c.token=require('crypto').randomBytes(16).toString('hex'); require('fs').writeFileSync('config.json',JSON.stringify(c,null,2)); console.log('NEW:'+c.token)} else {console.log('OK:'+c.token)}"') do set "TOKEN_RESULT=%%i"
if "%TOKEN_RESULT:~0,4%"=="NEW:" set "TOKEN=%TOKEN_RESULT:~4%" & echo  [OK] Token generated & goto :token_done
set "TOKEN=%TOKEN_RESULT:~3%"
echo  [OK] Token already configured
:token_done
echo.

:: ---- Verify CUDA ----
python\python.exe -c "import torch; print('  [**] CUDA: ' + (('YES - ' + torch.cuda.get_device_name(0)) if torch.cuda.is_available() else 'NO - will use CPU (slow)'))"

:: ---- Summary ----
for /f "tokens=*" %%i in ('node -e "console.log(require('./config.json').port||7800)"') do set "PORT=%%i"
for /f "tokens=2 delims=:" %%i in ('ipconfig ^| findstr /C:"IPv4"') do if not defined LOCAL_IP set "LOCAL_IP=%%i"
set "LOCAL_IP=%LOCAL_IP: =%"

:: ---- List models ----
echo.
echo  Installed models:
for %%f in (weights\*.pth) do echo    - %%~nf
echo.
echo  To add more models, drop .pth files into the weights\ folder.
echo  Compatible: any RRDBNet or SRVGGNet model (Real-ESRGAN, UltraSharp, Remacri, etc.)

echo.
echo  Setup complete! Run start.bat to launch the upscaler.
echo.
echo  ==========================
echo  URL:    http://%LOCAL_IP%:%PORT%
echo  Token:  %TOKEN%
echo  ==========================
echo.
echo  Enter these in VibeStream Settings ^> Remote Upscaler.
echo  Ensure port %PORT% is allowed through Windows Firewall.
echo.
pause
