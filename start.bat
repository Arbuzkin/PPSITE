@echo off
title Jackpot Grid Server + MySQL + phpMyAdmin
cd /d "%~dp0"

set MYSQLD=C:\Users\man2l\scoop\apps\mysql\current\bin\mysqld.exe
set PHPEXE=C:\Users\man2l\scoop\apps\php\current\php.exe
set PMA_DIR=C:\Users\man2l\scoop\apps\phpmyadmin\phpMyAdmin-5.2.3-all-languages

if exist "%MYSQLD%" (
  netstat -ano | findstr ":3306 " >nul || start "MySQL Server" /min "%MYSQLD%" --console
)

if exist "%PHPEXE%" if exist "%PMA_DIR%" (
  netstat -ano | findstr ":8080 " >nul || start "phpMyAdmin" /min "%PHPEXE%" -c "C:\Users\man2l\scoop\apps\php\current\php.ini" -S 127.0.0.1:8080 -t "%PMA_DIR%"
)

timeout /t 2 >nul
echo Starting Jackpot Grid at http://localhost:3000 ...
echo phpMyAdmin: http://127.0.0.1:8080
start "" http://localhost:3000
node server.js
pause
