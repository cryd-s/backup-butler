@echo off
title Backup - Wiederherstellen
set UV_THREADPOOL_SIZE=16
"%~dp0programm\node.exe" "%~dp0programm\program.mjs"
if errorlevel 1 pause
