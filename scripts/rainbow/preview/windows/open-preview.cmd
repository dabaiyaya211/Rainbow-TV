@echo off
rem RainbowTV web preview: start it if it is not running, wait until it answers, then open the browser.
wsl.exe -d @DISTRO@ -u @USER@ -- bash -c "export XDG_RUNTIME_DIR=/run/user/@UID@; systemctl --user start rainbow-tv-preview"
set /a n=0
:wait
curl.exe -s -f -o NUL --noproxy "*" http://localhost:41780/api/health && goto open
set /a n+=1
if %n% GEQ 60 goto fail
timeout /t 1 /nobreak >NUL
goto wait
:open
start "" http://localhost:41780/
exit /b 0
:fail
echo The preview did not start within 60 seconds. Please tell the CEO.
pause
exit /b 1
