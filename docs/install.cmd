@echo off
setlocal EnableExtensions EnableDelayedExpansion

REM Auto-instalador de ClaudToMachine (comando: claudia) para Windows x86_64
REM Alternativa pura para CMD / PowerShell SIN "iex" y SIN restricciones de ExecutionPolicy.
REM
REM Uso en CMD:
REM   curl -fsSL https://tsureapps.github.io/ClaudToMachine/install.cmd -o "%TEMP%\claudia-install.cmd" && "%TEMP%\claudia-install.cmd"
REM Opciones:
REM   --force       Reinstalar incluso si ya existe
REM   --uninstall   Desinstalar claudia.exe

set "REPO_SLUG=TsureAPPS/ClaudToMachine"
set "APP_NAME=ClaudToMachine"
set "ASSET_NAME=claudtomachine-windows-x86_64.exe"
set "EXE_NAME=claudia.exe"
set "LEGACY_EXE=claudtomachine.exe"
set "FORCE=0"
set "UNINSTALL=0"

:parse_args
if "%~1"=="" goto after_args
if /I "%~1"=="--force" set "FORCE=1"
if /I "%~1"=="-f" set "FORCE=1"
if /I "%~1"=="--uninstall" set "UNINSTALL=1"
shift
goto parse_args
:after_args

if defined CTM_INSTALL_DIR (
  set "INSTALL_DIR=%CTM_INSTALL_DIR%"
) else if defined LOCALAPPDATA (
  set "INSTALL_DIR=%LOCALAPPDATA%\%APP_NAME%"
) else (
  set "INSTALL_DIR=%USERPROFILE%\AppData\Local\%APP_NAME%"
)

set "BIN_DEST=%INSTALL_DIR%\%EXE_NAME%"
set "LEGACY_DEST=%INSTALL_DIR%\%LEGACY_EXE%"
set "TMP_FILE=%INSTALL_DIR%\.claudia.tmp.%RANDOM%.exe"
set "DOWNLOAD_URL=https://github.com/%REPO_SLUG%/releases/latest/download/%ASSET_NAME%"

if "%UNINSTALL%"=="1" (
  if exist "%BIN_DEST%" del /f /q "%BIN_DEST%" >nul 2>&1
  if exist "%LEGACY_DEST%" del /f /q "%LEGACY_DEST%" >nul 2>&1
  if exist "%INSTALL_DIR%\version.txt" del /f /q "%INSTALL_DIR%\version.txt" >nul 2>&1
  echo [OK] %APP_NAME% desinstalado de %INSTALL_DIR%.
  exit /b 0
)

where curl.exe >nul 2>&1
if errorlevel 1 (
  echo [ERROR] No se encontro curl.exe en Windows. Descarga el binario manual desde:
  echo   https://github.com/%REPO_SLUG%/releases/latest
  exit /b 1
)

if not exist "%INSTALL_DIR%" mkdir "%INSTALL_DIR%"

echo -^> Descargando %APP_NAME% (%EXE_NAME%) en %BIN_DEST%...
curl.exe -fL --progress-bar "%DOWNLOAD_URL%" -o "%TMP_FILE%"
if errorlevel 1 (
  if exist "%TMP_FILE%" del /f /q "%TMP_FILE%" >nul 2>&1
  echo [ERROR] No se pudo descargar %DOWNLOAD_URL%.
  exit /b 1
)

if not exist "%TMP_FILE%" (
  echo [ERROR] El archivo descargado no existe.
  exit /b 1
)

for %%A in ("%TMP_FILE%") do set "FILE_SIZE=%%~zA"
if !FILE_SIZE! LSS 1024 (
  del /f /q "%TMP_FILE%" >nul 2>&1
  echo [ERROR] El archivo descargado esta vacio o incompleto.
  exit /b 1
)

if exist "%BIN_DEST%.old" del /f /q "%BIN_DEST%.old" >nul 2>&1
if exist "%BIN_DEST%" move /y "%BIN_DEST%" "%BIN_DEST%.old" >nul 2>&1
move /y "%TMP_FILE%" "%BIN_DEST%" >nul 2>&1
if errorlevel 1 (
  echo [ERROR] No se pudo mover el ejecutable a %BIN_DEST% ^(cierra claudia si esta abierto^).
  exit /b 1
)
if exist "%BIN_DEST%.old" del /f /q "%BIN_DEST%.old" >nul 2>&1
if exist "%LEGACY_DEST%" del /f /q "%LEGACY_DEST%" >nul 2>&1

REM Agregar al PATH de usuario si aun no esta presente
set "USER_PATH="
for /f "tokens=2,*" %%A in ('reg query "HKCU\Environment" /v Path 2^>nul ^| find /i "Path"') do set "USER_PATH=%%B"

echo ;!USER_PATH!; | find /I ";%INSTALL_DIR%;" >nul
if errorlevel 1 (
  if defined USER_PATH (
    setx Path "!USER_PATH!;%INSTALL_DIR%" >nul
  ) else (
    setx Path "%INSTALL_DIR%" >nul
  )
  echo [OK] Agregado al PATH de usuario: %INSTALL_DIR%
  echo [!] Abre una nueva terminal para que el comando 'claudia' este disponible.
) else (
  echo [OK] %INSTALL_DIR% ya estaba en tu PATH de usuario.
)

echo.
echo [OK] %APP_NAME% instalado correctamente en %BIN_DEST%
echo -^> Ejecuta 'claudia' para iniciar el chat/servidor ^(escribe /extencion dentro para la extension de Chrome^).
endlocal
exit /b 0
