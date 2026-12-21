"""OfferForge 启动器（用 pythonw 运行，不弹黑窗口）。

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

from git_sync import check_app_update

ROOT = Path(__file__).resolve().parent
LOG_DIR = ROOT / "logs"


def read_config() -> dict:
    try:
        return json.loads((ROOT / "config.json").read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return {}


def port() -> int:
    try:
        return int(read_config().get("port", 8790))
    except (TypeError, ValueError):
        return 8790


BASE = f"http://127.0.0.1:{port()}"


def message(text: str, error: bool = False) -> None:
    """pythonw 没有控制台，用系统消息框提示。"""
    try:
        import ctypes

        ctypes.windll.user32.MessageBoxW(None, text, "OfferForge", 0x10 if error else 0x40)
    except Exception:  # 非 Windows 时退回打印
        print(text)


def health() -> str:
    """返回 'ok'（OfferForge 在跑，附带 pid）、'other'（端口被别的程序/旧版占用）或 'down'。"""
    try:
        with urllib.request.urlopen(BASE + "/api/health", timeout=1) as r:
            data = json.loads(r.read())
            if data.get("app") in ("OfferForge", "OfferLib"):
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


def post(path: str, timeout: float) -> dict:
    request = urllib.request.Request(BASE + path, data=b"{}", headers={"X-OfferLib": "1"}, method="POST")
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return json.load(response)
    except (OSError, ValueError):
        return {}


def start_server(app_update: dict | None = None) -> bool:
    LOG_DIR.mkdir(exist_ok=True)
    env = dict(os.environ, PYTHONIOENCODING="utf-8", PYTHONUNBUFFERED="1",
               OFFERLIB_APP_UPDATE_JSON=json.dumps(app_update, ensure_ascii=False))
    flags = 0
    if sys.platform == "win32":
        flags = subprocess.CREATE_NO_WINDOW | subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP
    with open(LOG_DIR / "server.log", "a", encoding="utf-8") as log:
        log.write(f"\n===== {time.strftime('%Y-%m-%d %H:%M:%S')} 启动 =====\n")
        if app_update is not None:
            log.write(f"[程序更新] {env['OFFERLIB_APP_UPDATE_JSON']}\n")
        log.flush()
        process = subprocess.Popen(
            [python_console_less(), str(ROOT / "server.py")],
            cwd=ROOT, stdout=log, stderr=log, stdin=subprocess.DEVNULL, env=env, creationflags=flags, close_fds=True,
        )
    deadline = time.monotonic() + 40
    while process.poll() is None and time.monotonic() < deadline:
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
APP_ID = "OfferForge.App"
WINDOW_TITLE = "OfferForge"
ICON_PATH = ROOT / "assets" / "offerforge.ico"


def _win32():
    import ctypes
    from ctypes import wintypes

    return ctypes, wintypes


def find_app_windows() -> list[int]:
    """标题含 OfferForge（或旧名 OfferLib）的 Edge/Chromium 顶层窗口。"""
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
        if cls.value.startswith("Chrome_WidgetWin") and title.value.startswith((WINDOW_TITLE, "OfferLib")):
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
        (4, "OfferForge"),  # RelaunchDisplayNameResource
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
    """最大化，并把「还原尺寸」设成整个工作区。

    Edge 按应用记住窗口位置：下次打开时先按还原尺寸画出窗口、再最大化。
    还原尺寸若是半屏，启动时就会先闪一下半屏；设成满屏后，Edge 关闭时记下的就是满屏。
    """
    ctypes, wintypes = _win32()
    user32 = ctypes.windll.user32
    try:  # 与 Edge 一样按物理像素算坐标（Per-Monitor V2）
        user32.SetThreadDpiAwarenessContext(ctypes.c_void_p(-4))
    except (AttributeError, OSError):
        pass

    class MONITORINFO(ctypes.Structure):
        _fields_ = [("cbSize", wintypes.DWORD), ("rcMonitor", wintypes.RECT), ("rcWork", wintypes.RECT), ("dwFlags", wintypes.DWORD)]

    class WINDOWPLACEMENT(ctypes.Structure):
        _fields_ = [("length", wintypes.UINT), ("flags", wintypes.UINT), ("showCmd", wintypes.UINT),
                    ("ptMinPosition", wintypes.POINT), ("ptMaxPosition", wintypes.POINT), ("rcNormalPosition", wintypes.RECT)]

    user32.MonitorFromWindow.restype = ctypes.c_void_p
    mon = user32.MonitorFromWindow(wintypes.HWND(hwnd), 2)  # MONITOR_DEFAULTTONEAREST
    mi = MONITORINFO(cbSize=ctypes.sizeof(MONITORINFO))
    wp = WINDOWPLACEMENT(length=ctypes.sizeof(WINDOWPLACEMENT))
    if user32.GetMonitorInfoW(ctypes.c_void_p(mon), ctypes.byref(mi)) and user32.GetWindowPlacement(wintypes.HWND(hwnd), ctypes.byref(wp)):
        work = mi.rcWork
        # rcNormalPosition 用的是工作区坐标（相对任务栏之外的区域）
        wp.rcNormalPosition = wintypes.RECT(0, 0, work.right - work.left, work.bottom - work.top)
        wp.showCmd = 3  # SW_MAXIMIZE
        if user32.SetWindowPlacement(wintypes.HWND(hwnd), ctypes.byref(wp)):
            return
    user32.ShowWindow(hwnd, 3)  # 兜底：直接最大化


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
    if sys.platform != "win32":
        subprocess.Popen([edge, f"--app={url}"], close_fds=True)
        return
    # 先挂好「窗口显示」事件钩子再启动 Edge：窗口一显示就立刻最大化 + 打标，
    # 抢在 Edge 用默认尺寸（约半屏）画出第一帧之前，避免启动时闪一下半屏。
    with WindowShowHook() as hook:
        subprocess.Popen([edge, f"--app={url}"], close_fds=True)
        hwnd = hook.wait(timeout=10)
    for h in find_app_windows() or ([hwnd] if hwnd else []):  # 兜底：钩子漏掉时补一次
        tag_window(h)
        if not ctypes_is_zoomed(h):
            maximize_window(h)


def ctypes_is_zoomed(hwnd: int) -> bool:
    ctypes, _ = _win32()
    return bool(ctypes.windll.user32.IsZoomed(hwnd))


class WindowShowHook:
    """SetWinEventHook 监听 EVENT_OBJECT_SHOW / NAMECHANGE，捕获新出现的 OfferForge 窗口。"""

    EVENT_OBJECT_SHOW, EVENT_OBJECT_NAMECHANGE = 0x8002, 0x800C

    def __init__(self) -> None:
        self.ctypes, self.wintypes = _win32()
        self.user32 = self.ctypes.windll.user32
        self.before = set(find_app_windows())
        self.found: int | None = None
        self.hooks: list = []

    def _is_target(self, hwnd: int) -> bool:
        u, c = self.user32, self.ctypes
        if not hwnd or hwnd in self.before or u.GetAncestor(hwnd, 2) != hwnd or not u.IsWindowVisible(hwnd):  # GA_ROOT
            return False
        cls = c.create_unicode_buffer(64)
        u.GetClassNameW(hwnd, cls, 64)
        if not cls.value.startswith("Chrome_WidgetWin"):
            return False
        title = c.create_unicode_buffer(256)
        u.GetWindowTextW(hwnd, title, 256)
        # 页面标题加载前，Edge 会先用地址当标题
        return title.value.startswith((WINDOW_TITLE, "OfferLib")) or f"127.0.0.1:{port()}" in title.value

    def __enter__(self):
        c, w = self.ctypes, self.wintypes
        proto = c.WINFUNCTYPE(None, w.HANDLE, w.DWORD, w.HWND, w.LONG, w.LONG, w.DWORD, w.DWORD)

        def on_event(_hook, _event, hwnd, id_object, id_child, _thread, _time):
            if self.found or id_object != 0 or id_child != 0:  # 只看窗口本身（OBJID_WINDOW）
                return
            try:
                if self._is_target(hwnd):
                    self.found = hwnd
                    maximize_window(hwnd)
                    tag_window(hwnd)
            except Exception:
                pass

        self._proc = proto(on_event)  # 保持引用，防止被回收
        self.user32.SetWinEventHook.restype = c.c_void_p
        for ev in (self.EVENT_OBJECT_SHOW, self.EVENT_OBJECT_NAMECHANGE):
            h = self.user32.SetWinEventHook(ev, ev, None, self._proc, 0, 0, 0)  # WINEVENT_OUTOFCONTEXT
            if h:
                self.hooks.append(h)
        return self

    def wait(self, timeout: float) -> int | None:
        """泵消息直到捕获窗口或超时（out-of-context 钩子需要本线程有消息循环）。"""
        c, w, u = self.ctypes, self.wintypes, self.user32
        msg = w.MSG()
        end = time.time() + timeout
        while not self.found and time.time() < end:
            u.MsgWaitForMultipleObjects(0, None, False, 50, 0x04FF)  # QS_ALLINPUT
            while u.PeekMessageW(c.byref(msg), None, 0, 0, 1):  # PM_REMOVE
                u.TranslateMessage(c.byref(msg))
                u.DispatchMessageW(c.byref(msg))
        return self.found

    def __exit__(self, *exc):
        for h in self.hooks:
            self.user32.UnhookWinEvent(self.ctypes.c_void_p(h))
        return False


def launch() -> None:
    state = health()
    if state == "other":
        message(
            f"端口 {port()} 被其他程序占用（可能是旧版 OfferForge/OfferLib 的命令行窗口）。\n"
            "关掉它后再点一次快捷方式；或在 config.json 里换一个 port。",
            error=True,
        )
        return
    if state == "ok":
        post("/api/sync/pull", timeout=5)
    else:
        sync = read_config().get("sync") or {}
        app_update = check_app_update(ROOT) if sync.get("checkAppUpdate", True) else None
        if not start_server(app_update):
            message(f"OfferForge 服务没能启动，请查看日志：\n{LOG_DIR / 'server.log'}", error=True)
            return
    open_window()


def stop() -> None:
    if health() != "ok" or not health.pid:
        message("OfferForge 服务没有在运行。")
        return
    pid = int(health.pid)
    result = post("/api/shutdown", timeout=15)
    deadline = time.monotonic() + 3
    while time.monotonic() < deadline:
        state = health()
        if state == "down":
            detail = f"\n{result['message']}" if result.get("message") else ""
            message("OfferForge 服务已停止。" + detail)
            return
        if state != "ok" or health.pid != pid:
            return
        time.sleep(0.1)
    if sys.platform == "win32":
        subprocess.run(["taskkill", "/PID", str(pid), "/F"], capture_output=True, creationflags=subprocess.CREATE_NO_WINDOW)
    else:
        os.kill(pid, 15)
    time.sleep(0.5)
    message("OfferForge 服务已停止。" if health() == "down" else "停止失败，请在任务管理器里结束 pythonw.exe。", error=health() != "down")


if __name__ == "__main__":
    stop() if "--stop" in sys.argv else launch()
