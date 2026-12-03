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


# ---------- 任务栏合并 ----------
# Edge 的 --app 窗口没有自己的 AppUserModelID，任务栏会把它和固定的快捷方式分成两个按钮。
# 给窗口打上与快捷方式相同的 ID（见 tools/make_shortcuts.ps1），两者就合成一个按钮。
APP_ID = "OfferLib.App"
WINDOW_TITLE = "OfferLib"
ICON_PATH = ROOT / "assets" / "offerlib-cards.ico"


def _win32():
    import ctypes
    from ctypes import wintypes

    return ctypes, wintypes


def find_app_windows() -> list[int]:
    """标题含 OfferLib 的 Edge/Chromium 顶层窗口。"""
    ctypes, wintypes = _win32()
    user32 = ctypes.windll.user32
    found: list[int] = []

    @ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)
    def cb(hwnd, _):
        if not user32.IsWindowVisible(hwnd):
            return True
        cls = ctypes.create_unicode_buffer(64)
        user32.GetClassNameW(hwnd, cls, 64)
        title = ctypes.create_unicode_buffer(256)
        user32.GetWindowTextW(hwnd, title, 256)
        if cls.value.startswith("Chrome_WidgetWin") and title.value.startswith(WINDOW_TITLE):
            found.append(hwnd)
        return True

    user32.EnumWindows(cb, 0)
    return found


def tag_window(hwnd: int) -> bool:
    """给窗口设置 AppUserModelID 和重新启动信息（IPropertyStore）。"""
    ctypes, wintypes = _win32()

    class GUID(ctypes.Structure):
        _fields_ = [("d1", ctypes.c_uint32), ("d2", ctypes.c_uint16), ("d3", ctypes.c_uint16), ("d4", ctypes.c_ubyte * 8)]

        def __init__(self, s: str):
            import uuid

            u = uuid.UUID(s)
            super().__init__(u.time_low, u.time_mid, u.time_hi_version, (ctypes.c_ubyte * 8)(*u.bytes[8:]))

    class PROPERTYKEY(ctypes.Structure):
        _fields_ = [("fmtid", GUID), ("pid", ctypes.c_uint32)]

    class PROPVARIANT(ctypes.Structure):
        _fields_ = [("vt", ctypes.c_ushort), ("r1", ctypes.c_ushort), ("r2", ctypes.c_ushort), ("r3", ctypes.c_ushort),
                    ("p", ctypes.c_void_p), ("pad", ctypes.c_void_p)]

    iid = GUID("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")  # IID_IPropertyStore
    store = ctypes.c_void_p()
    if ctypes.windll.shell32.SHGetPropertyStoreForWindow(wintypes.HWND(hwnd), ctypes.byref(iid), ctypes.byref(store)) != 0:
        return False
    vtbl = ctypes.cast(ctypes.cast(store, ctypes.POINTER(ctypes.c_void_p))[0], ctypes.POINTER(ctypes.c_void_p))
    HRESULT = ctypes.c_long
    set_value = ctypes.WINFUNCTYPE(HRESULT, ctypes.c_void_p, ctypes.POINTER(PROPERTYKEY), ctypes.POINTER(PROPVARIANT))(vtbl[6])
    commit = ctypes.WINFUNCTYPE(HRESULT, ctypes.c_void_p)(vtbl[7])
    release = ctypes.WINFUNCTYPE(ctypes.c_ulong, ctypes.c_void_p)(vtbl[2])

    fmt = "9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"  # System.AppUserModel.*
    pyw = Path(sys.executable).with_name("pythonw.exe")
    props = [  # 先写重新启动信息，最后写 ID
        (2, f'"{pyw if pyw.exists() else sys.executable}" "{ROOT / "launcher.pyw"}"'),  # RelaunchCommand
        (3, f"{ICON_PATH},0"),  # RelaunchIconResource
        (4, "OfferLib"),  # RelaunchDisplayNameResource
        (5, APP_ID),  # ID
    ]
    ok = True
    keep = []
    for pid, value in props:
        buf = ctypes.create_unicode_buffer(value)
        keep.append(buf)
        key = PROPERTYKEY(GUID(fmt), pid)
        var = PROPVARIANT(31, 0, 0, 0, ctypes.cast(buf, ctypes.c_void_p), None)  # VT_LPWSTR
        ok &= set_value(store, ctypes.byref(key), ctypes.byref(var)) == 0
    commit(store)
    release(store)
    return ok


def maximize_window(hwnd: int) -> None:
    ctypes, _ = _win32()
    ctypes.windll.user32.ShowWindow(hwnd, 3)  # SW_MAXIMIZE


def focus_window(hwnd: int) -> None:
    ctypes, _ = _win32()
    user32 = ctypes.windll.user32
    if user32.IsIconic(hwnd):
        user32.ShowWindow(hwnd, 9)  # SW_RESTORE
    user32.SetForegroundWindow(hwnd)


def open_window() -> None:
    url = BASE + "/"
    if sys.platform == "win32":
        existing = find_app_windows()
        if existing:  # 已经开着：只切到前台，保持任务栏只有一个按钮
            for h in existing:
                tag_window(h)
            focus_window(existing[0])
            return
    edge = find_edge()
    if not edge:
        webbrowser.open(url)
        return
    subprocess.Popen([edge, f"--app={url}", "--start-maximized"], close_fds=True)
    if sys.platform == "win32":
        for _ in range(100):  # 最多等 10 秒，窗口出来就打标
            time.sleep(0.1)
            wins = find_app_windows()
            if wins:
                for h in wins:
                    tag_window(h)
                    maximize_window(h)  # Edge 有时会沿用上次记住的窗口大小，这里再强制最大化一次
                return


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
