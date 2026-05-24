@echo off
:: Start het Documenten Regiecentrum systray-icoontje
:: Plaats dit bestand naast tray.ps1 en DocumentenRegiecentrum.exe
powershell -STA -WindowStyle Hidden -ExecutionPolicy Bypass -File "%~dp0tray.ps1"
