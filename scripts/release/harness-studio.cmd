@echo off
setlocal
for %%I in ("%~dp0..") do set "HS=%%~fI"
rem Update and uninstall end by replacing or removing this folder, this file included. The program (bin/manage.mjs) checks and prepares
rem everything and says with its exit code to go on. Windows can hold the folder for a moment after the program stopped, so an update tries
rem for a while, and then opens the program.
rem "(goto)" then ends this file, and the rest of its line runs without it.
if /i "%~1"=="update" "%HS%\runtime\node.exe" "%HS%\app\bin\manage.mjs" update "%HS%" && ((goto) 2>nul & cd /d "%USERPROFILE%" & (for /l %%i in (1,1,20) do @(if exist "%HS%.new" ((if exist "%HS%" move "%HS%" "%HS%.old" >nul 2>nul) & (if not exist "%HS%" move "%HS%.new" "%HS%" >nul 2>nul) & (if exist "%HS%.new" ping -n 2 127.0.0.1 >nul)))) & (if exist "%HS%.new" ((if not exist "%HS%" move "%HS%.old" "%HS%" >nul) & rmdir /s /q "%HS%.new" & echo   Nothing was changed: some program still uses %HS% Close the AI apps connected to it and run the update again.) else (rmdir /s /q "%HS%.old" & echo   Harness-Studio is up to date. Opening it...)) & "%HS%\runtime\node.exe" "%HS%\app\bin\harness-studio.mjs" & ver >nul) || exit /b 1
if /i "%~1"=="uninstall" "%HS%\runtime\node.exe" "%HS%\app\bin\manage.mjs" uninstall "%HS%" && ((goto) 2>nul & cd /d "%USERPROFILE%" & rmdir /s /q "%HS%" & echo   Harness-Studio was removed.) || exit /b 1
"%HS%\runtime\node.exe" "%HS%\app\bin\harness-studio.mjs" %*
