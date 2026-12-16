@echo off
chcp 65001 >nul
title 메일 보관 - 이 창을 닫으면 꺼집니다
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 24 이상을 설치한 뒤 다시 실행하세요. https://nodejs.org
  pause
  exit /b 1
)
if not exist node_modules (
  echo 처음 실행이라 필요한 구성 요소를 설치합니다...
  call npm ci
  if errorlevel 1 goto :failed
)
node src\server.ts
pause
exit /b 0
:failed
pause
exit /b 1
