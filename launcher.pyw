"""OfferLib 启动器（用 pythonw 运行，不弹黑窗口）。

    pythonw launcher.pyw          服务没在跑就后台启动，然后用 Edge 应用窗口打开
    pythonw launcher.pyw --stop   停止后台服务

服务输出写到 logs/server.log。
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path

ROOT = Path(__file__).resolve().parent
LOG_DIR = ROOT / "logs"
WINDOW_SIZE = "1440,900"


def port() -> int:
    try:
        return int(json.loads((ROOT / "config.json").read_text(encoding="utf-8-sig")).get("port", 8765))
    except (OSError, ValueError):
        return 8765


BASE = f"http://127.0.0.1:{port()}"


def message(text: str, error: bool = False) -> None:
    """pythonw 没有控制台，用系统消息框提示。"""
    try:
        import ctypes

        ctypes.windll.user32.MessageBoxW(None, text, "OfferLib", 0x10 if error else 0x40)
    except Exception:  # 非 Windows 时退回打印
        print(text)


def health() -> str:
    """返回 'ok'（OfferLib 在跑，附带 pid）、'other'（端口被别的程序/旧版占用）或 'down'。"""
    try:
        with urllib.request.urlopen(BASE + "/api/health", timeout=1) as r:
            data = json.loads(r.read())
            if data.get("app") == "OfferLib":
                health.pid = data.get("pid")
                return "ok"
            return "other"
    except urllib.error.HTTPError:
        return "other"
    except Exception:
        return "down"


health.pid = None


def python_console_less() -> str:
    exe = Path(sys.executable)
    w = exe.with_name("pythonw.exe")
    return str(w if w.exists() else exe)


def start_server() -> bool:
    LOG_DIR.mkdir(exist_ok=True)
    log = open(LOG_DIR / "server.log", "a", encoding="utf-8")
    log.write(f"\n===== {time.strftime('%Y-%m-%d %H:%M:%S')} 启动 =====\n")
    log.flush()
    env = dict(os.environ, PYTHONIOENCODING="utf-8", PYTHONUNBUFFERED="1")
    flags = 0
    if sys.platform == "win32":
        flags = subprocess.CREATE_NO_WINDOW | subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
    subprocess.Popen(
        [python_console_less(), str(ROOT / "server.py")],
        cwd=ROOT, stdout=log, stderr=log, stdin=subprocess.DEVNULL, env=env, creationflags=flags, close_fds=True,
    )
    for _ in range(50):  # 最多等 5 秒
        time.sleep(0.1)
        if health() == "ok":
            return True
    return False


def find_edge() -> str | None:
    candidates = [
        os.path.expandvars(r"%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"),
        os.path.expandvars(r"%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"),
        os.path.expandvars(r"%LocalAppData%\Microsoft\Edge\Application\msedge.exe"),
    ]
    for c in candidates:
        if os.path.exists(c):
            return c
    return shutil.which("msedge")


def open_window() -> None:
    url = BASE + "/"
    edge = find_edge()
    if edge:
        subprocess.Popen([edge, f"--app={url}", f"--window-size={WINDOW_SIZE}"], close_fds=True)
    else:
        webbrowser.open(url)


def launch() -> None:
    state = health()
    if state == "other":
        message(
            f"端口 {port()} 被其他程序占用（可能是旧版 OfferLib 的命令行窗口）。\n"
            "关掉它后再点一次快捷方式；或在 config.json 里换一个 port。",
            error=True,
        )
        return
    if state == "down" and not start_server():
        message(f"OfferLib 服务没能启动，请查看日志：\n{LOG_DIR / 'server.log'}", error=True)
        return
    open_window()


def stop() -> None:
    if health() != "ok" or not health.pid:
        message("OfferLib 服务没有在运行。")
        return
    pid = int(health.pid)
    if sys.platform == "win32":
        subprocess.run(["taskkill", "/PID", str(pid), "/F"], capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)
    else:
        os.kill(pid, 15)
    time.sleep(0.5)
    message("OfferLib 服务已停止。" if health() == "down" else "停止失败，请在任务管理器里结束 pythonw.exe。", error=health() != "down")


if __name__ == "__main__":
    stop() if "--stop" in sys.argv else launch()
