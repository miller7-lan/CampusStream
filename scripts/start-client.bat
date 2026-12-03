@echo off
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-client.ps1" %*
exit /b %ERRORLEVEL%
