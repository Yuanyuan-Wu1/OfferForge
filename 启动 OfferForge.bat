@echo off
rem 调试用：前台运行，能直接看到报错。日常请用 OfferForge.lnk 快捷方式。
chcp 65001 >nul
cd /d "%~dp0"
python server.py --open
pause
