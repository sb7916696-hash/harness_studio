@echo off
setlocal
for %%I in ("%~dp0..") do set "HS=%%~fI"
rem Update and uninstall end by replacing or removing this folder, this file included. The program (bin/manage.mjs) checks and prepares
rem everything and says with its exit code to go on; an update then opens the new version ("ver" keeps its result apart from the move's).
rem "(goto)" then ends this file, and the rest of its line runs without it.
if /i "%~1"=="update" "%HS%\runtime\node.exe" "%HS%\app\bin\manage.mjs" update "%HS%" && ((goto) 2>nul & cd /d "%USERPROFILE%" & (move "%HS%" "%HS%.old" >nul && move "%HS%.new" "%HS%" >nul && rmdir /s /q "%HS%.old" && echo   Harness-Studio is up to date. Opening it... && ("%HS%\runtime\node.exe" "%HS%\app\bin\harness-studio.mjs" & ver >nul)) || echo   Some program still uses this folder: %HS% Close the AI apps connected to it and try again.) || exit /b 1
if /i "%~1"=="uninstall" "%HS%\runtime\node.exe" "%HS%\app\bin\manage.mjs" uninstall "%HS%" && ((goto) 2>nul & cd /d "%USERPROFILE%" & rmdir /s /q "%HS%" & echo   Harness-Studio was removed.) || exit /b 1
"%HS%\runtime\node.exe" "%HS%\app\bin\harness-studio.mjs" %*
