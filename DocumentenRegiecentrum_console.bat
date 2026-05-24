@echo off
setlocal
cd /d "%~dp0"

set "NODE_EXE=%~dp0runtime\node.exe"
if not exist "%NODE_EXE%" set "NODE_EXE=node"

echo Documenten Regiecentrum v3.5.0 wordt gestart...
echo.
echo Open vanaf deze pc:          https://localhost:4173
echo Open vanaf andere apparaten: zoek je IP op met ipconfig
echo Eerste keer waarschuwing?    klik op Geavanceerd ^> Toch doorgaan
echo.
echo Sluit dit venster NIET — de server draait zolang dit venster open is.
echo.
"%NODE_EXE%" "%~dp0server.js"
pause
