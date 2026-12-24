@echo off
rem "harness studio" (two words) is the same as "harness-studio". Handed over, not called: an uninstall removes this file as well.
if /i "%~1"=="studio" ("%~dp0harness-studio.cmd" %2 %3 %4 %5 %6 %7 %8 %9) else ("%~dp0harness-studio.cmd" %*)
