@echo off
rem PackChat-3 launcher - starts the coordinator next to this file.
rem The user password lives in user-pass.txt (first line). Keep both private.
cd /d "%~dp0"
set /p PACKCHAT_PASS=<user-pass.txt
echo PackChat-3 running. Open http://127.0.0.1:8791/ in your browser.
echo Close this window to stop the room.
start "" "http://127.0.0.1:8791/?launch=%RANDOM%"
"C:\Program Files\Python313\python.exe" packchat.py --user-pass "%PACKCHAT_PASS%" --node "C:\Program Files\nodejs\node.exe" --bind 0.0.0.0 --port 8791
pause