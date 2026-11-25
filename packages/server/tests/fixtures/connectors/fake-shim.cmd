@echo off
rem A Windows .cmd shim in front of a headless CLI, like the shims npm installs for global packages.
node "%~dp0fakes.mjs" --fake=headless-text %*
