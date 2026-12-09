@echo off
cd /d "%~dp0"
echo Starting BioGate Biometric Access Control System...
start http://127.0.0.1:5000
py app.py
pause
