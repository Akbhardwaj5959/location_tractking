@echo off
title PinDrop - Live HTTPS Launcher (Cloudflare)
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
    echo Virtual environment .venv not found.
    echo Run: python -m venv .venv
    echo Then: .\.venv\Scripts\python.exe -m pip install -r requirements.txt
    pause
    exit /b 1
)

".venv\Scripts\python.exe" start_tunnel.py
echo.
pause
