@echo off
chcp 65001 >nul
title Photo Filter - Build Tool

echo ============================================
echo   Photo Filter — HYA Studio
echo   Build Script
echo ============================================
echo.

where node >nul 2>&1
if errorlevel 1 (
    echo [LOI] Chua co Node.js. Tai tai: https://nodejs.org
    pause & exit /b 1
)
echo [OK] Node.js: & node --version

echo.
echo [1/3] Cai dat dependencies...
call npm install
if errorlevel 1 ( echo [LOI] npm install that bai & pause & exit /b 1 )

echo.
echo [2/3] Dang dong goi...
call npm run build
if errorlevel 1 ( echo [LOI] Build that bai & pause & exit /b 1 )

echo.
echo ============================================
echo   HOAN THANH!  →  dist\Photo Filter Setup 1.0.0.exe
echo ============================================
explorer dist
pause
