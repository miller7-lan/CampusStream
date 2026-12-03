@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-host.ps1" %*
exit /b %ERRORLEVEL%
