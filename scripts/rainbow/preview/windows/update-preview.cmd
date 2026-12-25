@echo off
rem Update the RainbowTV web preview to the newest GitHub main right now, then open it.
wsl.exe -d @DISTRO@ -u @USER@ -- bash -c "export XDG_RUNTIME_DIR=/run/user/@UID@; systemctl --user start rainbow-tv-preview; @BASE@/bin/update.sh; echo; echo Done."
start "" http://localhost:41780/preview-info.html
timeout /t 5 /nobreak >NUL
