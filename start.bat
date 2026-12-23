@echo off
cd /d "%~dp0" || exit /b 1
set "PATH=%LOCALAPPDATA%\Microsoft\WinGet\Links;%PATH%"

if not exist "main.py" goto missing_main

if not exist ".venv\Scripts\python.exe" (
    echo [ERROR] Virtual environment not found.
    echo Please run install.bat first to set up the environment.
    echo.
    pause
    exit /b 1
)

if not exist ".venv\.livetranslate-ready" (
    echo [ERROR] Virtual environment setup is incomplete.
    echo Please run install.bat again to finish installing and verifying dependencies.
    echo.
    pause
    exit /b 1
)

if /i "%~1"=="--console" goto console
if not exist ".venv\Scripts\pythonw.exe" goto console
start "" ".venv\Scripts\pythonw.exe" main.py
if errorlevel 1 goto console
exit /b 0

:console
echo Starting LiveTranslate...
.venv\Scripts\python.exe main.py
set "EXIT_CODE=%errorlevel%"
if not "%EXIT_CODE%"=="0" (
    echo.
    echo [ERROR] LiveTranslate exited with an error.
    pause
    exit /b %EXIT_CODE%
)
exit /b 0

:missing_main
echo [ERROR] main.py not found in "%CD%".
echo.
pause
exit /b 1
