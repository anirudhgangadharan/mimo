@echo off
cd /d "%~dp0"
echo ========================================================
echo Starting Continuous 10ms Kinematics Studio...
echo ========================================================
where electron >nul 2>nul
if %errorlevel% == 0 (
    echo Starting with Electron...
    npm start
) else (
    echo Electron CLI not in PATH. Starting lightweight zero-overhead Web Studio...
    start http://localhost:3838
    node web-server.js
)
pause
