@echo off
title PinDrop - Consent-Based Live Location Sharing
cd /d "%~dp0"

if not exist ".venv\Scripts\python.exe" (
    echo Virtual environment .venv not found.
    echo Run: python -m venv .venv
    echo Then: .\.venv\Scripts\python.exe -m pip install -r requirements.txt
    pause
    exit /b 1
)

echo =========================================================
echo   PinDrop - Consent-Based Live Location ^& Number Info
echo =========================================================
echo.
echo   Dashboard URL: http://localhost:5000
echo   Browser apne aap 2 second mein khul jayega...
echo.
echo   Dashboard par "Generate Live Share Link" click karein
echo   phir Copy Link ya WhatsApp button se share karein.
echo.
echo   Is window ko band mat karein jab tak app use kar rahe hain.
echo =========================================================
echo.

start "" /min cmd /c "ping -n 3 127.0.0.1 >nul & start http://localhost:5000"
".venv\Scripts\python.exe" app.py
echo.
echo Server stopped.
pause
