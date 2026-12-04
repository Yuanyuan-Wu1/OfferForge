"""导入面经 · 第一步：抓帖子。

流程：确保 Chrome 在运行（没开就用默认用户配置最小化启动）→ 后台调用 `claude -p --chrome`，
让 Claude 通过 Claude in Chrome 扩展在你自己的 Chrome 里打开帖子、读出正文和图片地址 →
Python 下载图片到 runtime/imports/<帖子ID>/，页面展示正文和图片。

Claude 用的是本机 Claude Code 登录的 Claude 订阅（Pro）：
- 子进程去掉所有 ANTHROPIC_* / CLAUDE* 环境变量；
- `--setting-sources project,local` 不加载 ~/.claude/settings.json（那里的 env 可能把模型指到别的接口）。
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
import time
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlparse

ROOT = Path(__file__).resolve().parent
RUNTIME_DIR = ROOT / "runtime"  # Claude 子进程的工作目录（没有 CLAUDE.md），以及下载的图片
IMPORTS_DIR = RUNTIME_DIR / "imports"
CST = timezone(timedelta(hours=8))
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"

CHROME_CANDIDATES = [
    Path(os.environ.get("PROGRAMFILES", r"C:\Program Files")) / "Google/Chrome/Application/chrome.exe",
    Path(os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)")) / "Google/Chrome/Application/chrome.exe",
    Path(os.environ.get("LOCALAPPDATA", "")) / "Google/Chrome/Application/chrome.exe",
]

# 小红书：页面里的 __INITIAL_STATE__ 就有正文、发布时间和原图地址
XHS_JS = (
    "JSON.stringify(Object.values(window.__INITIAL_STATE__.note.noteDetailMap).map(x=>x.note)"
    ".filter(n=>n&&n.noteId).map(n=>({noteId:n.noteId,title:n.title,desc:n.desc,time:n.time,"
    "images:(n.imageList||[]).map(i=>i.urlDefault||i.url)})))"
)

PROMPT = """你是 OfferLib 的抓取助手，只负责把一篇面经帖子的正文和图片地址取出来，不分析内容。

帖子链接：{url}

步骤：
1. 如果你没有 Chrome 浏览器工具（名字含 claude-in-chrome），立刻只输出：{{"ok": false, "error": "no_browser"}}
2. 新开一个标签页打开链接，等页面加载完。
3. 用 javascript 工具读取内容：
   - 小红书（xiaohongshu.com / xhslink.com / rednote.com）：执行
     {xhs_js}
     取第一条。
   - 其他平台（如牛客 nowcoder.com）：自己写 JS 读出帖子标题、正文纯文本（保留换行）、正文里的图片地址、发布时间。
   - 页面要求登录、出现验证码，或内容为空：不要绕过，输出 ok=false 并在 error 里写清楚看到了什么。
4. 关闭你打开的标签页。
5. 最终回复只输出一个 JSON 代码块，不要有其他文字：
```json
{{"ok": true, "platform": "小红书", "postId": "帖子ID", "title": "标题", "desc": "正文原文", "time": "发布时间（毫秒时间戳或页面上的日期文字）", "images": ["图片地址", "..."]}}
```
正文和图片地址必须原样照抄，不要删改、不要总结。"""


class ImportError_(Exception):
    pass


def find_chrome() -> Path | None:
    for p in CHROME_CANDIDATES:
        if p.is_file():
            return p
    found = shutil.which("chrome")
    return Path(found) if found else None


def find_claude() -> Path | None:
    """优先用 npm 包里的 claude.exe（直接起进程，不经过 cmd.exe，中文参数不会被转码）。"""
    found = shutil.which("claude")
    if not found:
        return None
    p = Path(found)
    exe = p.parent / "node_modules/@anthropic-ai/claude-code/bin/claude.exe"
    return exe if exe.is_file() else p


def chrome_running() -> bool:
    try:
        out = subprocess.run(
            ["tasklist", "/FI", "IMAGENAME eq chrome.exe", "/NH"],
            capture_output=True, timeout=10, creationflags=subprocess.CREATE_NO_WINDOW,
        ).stdout.decode("gbk", "ignore")
    except (OSError, subprocess.TimeoutExpired):
        return False
    return "chrome.exe" in out.lower()


def clean_env() -> dict:
    env = {k: v for k, v in os.environ.items() if not re.match(r"^(ANTHROPIC_|CLAUDE|MCP_)", k)}
    env["PYTHONIOENCODING"] = "utf-8"
    return env


def post_id(url: str) -> str:
    m = re.search(r"/(?:explore|discovery/item|item)/([0-9a-f]{16,32})", url)
    if m:
        return m.group(1)
    m = re.search(r"nowcoder\.com/(?:discuss|feed/main/detail)/([0-9a-zA-Z]+)", url)
    if m:
        return m.group(1)
    return re.sub(r"[^0-9A-Za-z]+", "_", urlparse(url).path).strip("_")[-40:] or uuid.uuid4().hex[:12]


def to_date(t) -> str:
    """小红书的 time 是毫秒时间戳；其他平台可能是日期文字。统一成 Asia/Shanghai 的 YYYY-MM-DD。"""
    if isinstance(t, (int, float)) or (isinstance(t, str) and t.isdigit()):
        v = float(t)
        if v > 1e11:
            v /= 1000
        return datetime.fromtimestamp(v, CST).strftime("%Y-%m-%d")
    m = re.search(r"(\d{4})[-/年.](\d{1,2})[-/月.](\d{1,2})", str(t or ""))
    return f"{m.group(1)}-{int(m.group(2)):02d}-{int(m.group(3)):02d}" if m else ""


def extract_json(text: str) -> dict:
    m = re.search(r"```(?:json)?\s*(\{.*\})\s*```", text, re.S)
    raw = m.group(1) if m else text[text.find("{"): text.rfind("}") + 1]
    try:
        return json.loads(raw)
    except (ValueError, json.JSONDecodeError):
        raise ImportError_("Claude 没有返回可解析的结果") from None


class Importer:
    """同一时间只跑一个任务；任务状态存在内存里，前端轮询。"""

    def __init__(self, model: str = "sonnet", timeout: int = 300) -> None:
        self.model = model
        self.timeout = timeout
        self.jobs: dict[str, dict] = {}
        self.lock = threading.Lock()
        self.current: str | None = None

    def status(self) -> dict:
        return {"claude": bool(find_claude()), "chrome": bool(find_chrome()), "busy": self.current is not None}

    def start(self, url: str) -> dict:
        url = url.strip()
        if not re.match(r"^https?://", url):
            raise ImportError_("请输入以 http:// 或 https:// 开头的帖子链接")
        with self.lock:
            if self.current:
                raise ImportError_("上一个导入还没结束")
            jid = uuid.uuid4().hex[:12]
            self.current = jid
            self.jobs[jid] = {"id": jid, "url": url, "state": "running", "steps": [], "result": None, "error": None,
                              "started": time.time(), "rate": None}
        threading.Thread(target=self._run, args=(jid,), daemon=True).start()
        return {"id": jid}

    def get(self, jid: str) -> dict:
        job = self.jobs.get(jid)
        if not job:
            raise ImportError_("任务不存在（服务可能重启过）")
        return {**job, "elapsed": round(time.time() - job["started"], 1)}

    def _step(self, jid: str, text: str) -> None:
        self.jobs[jid]["steps"].append({"t": round(time.time() - self.jobs[jid]["started"], 1), "text": text})

    def _run(self, jid: str) -> None:
        job = self.jobs[jid]
        try:
            self._ensure_chrome(jid)
            data = self._ask_claude(jid, job["url"])
            if data.get("error") == "no_browser":
                self._step(jid, "Claude 没连上 Chrome 扩展，5 秒后重试一次")
                time.sleep(5)
                data = self._ask_claude(jid, job["url"])
            if not data.get("ok"):
                err = data.get("error") or "抓取失败"
                if err == "no_browser":
                    err = "Claude 连不上 Chrome：确认 Chrome 已装好 Claude in Chrome 扩展，并用同一个 Claude 账号登录"
                raise ImportError_(err)
            job["result"] = self._finish(jid, job["url"], data)
            job["state"] = "done"
            self._step(jid, "完成")
        except ImportError_ as e:
            job["state"], job["error"] = "error", str(e)
            self._step(jid, f"失败：{e}")
        except Exception as e:  # noqa: BLE001 - 后台线程，任何异常都要反馈到页面
            job["state"], job["error"] = "error", f"{type(e).__name__}: {e}"
            self._step(jid, f"出错：{e}")
        finally:
            self.current = None

    def _ensure_chrome(self, jid: str) -> None:
        if chrome_running():
            self._step(jid, "Chrome 已在运行")
            return
        chrome = find_chrome()
        if not chrome:
            raise ImportError_("没找到 Chrome（chrome.exe）")
        self._step(jid, "Chrome 没开，正在最小化启动（默认用户配置，带登录状态和扩展）")
        subprocess.Popen([str(chrome), "--start-minimized"], creationflags=subprocess.DETACHED_PROCESS | subprocess.CREATE_NO_WINDOW,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(6)  # 等扩展的后台脚本起来
        self._step(jid, "Chrome 已启动")

    def _ask_claude(self, jid: str, url: str) -> dict:
        claude = find_claude()
        if not claude:
            raise ImportError_("没找到 claude 命令行（Claude Code）")
        RUNTIME_DIR.mkdir(exist_ok=True)
        cmd = [str(claude), "-p", "--chrome", "--setting-sources", "project,local", "--model", self.model,
               "--allowedTools", "mcp__claude-in-chrome", "--output-format", "stream-json", "--verbose", "--max-turns", "20"]
        self._step(jid, f"调用 Claude（{self.model}）打开帖子")
        proc = subprocess.Popen(cmd, cwd=RUNTIME_DIR, env=clean_env(), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW)
        prompt = PROMPT.format(url=url, xhs_js=XHS_JS)
        proc.stdin.write(prompt.encode("utf-8"))
        proc.stdin.close()
        timer = threading.Timer(self.timeout, proc.kill)
        timer.start()
        final = None
        try:
            for raw in proc.stdout:
                try:
                    ev = json.loads(raw.decode("utf-8", "replace"))
                except json.JSONDecodeError:
                    continue
                final = self._on_event(jid, ev) or final
            proc.wait()
        finally:
            timer.cancel()
        if final is None:
            err = proc.stderr.read().decode("utf-8", "replace").strip()[-300:]
            raise ImportError_(f"Claude 没有正常结束（{'超时' if proc.returncode else err or '无输出'}）")
        if final.get("is_error"):
            msg = str(final.get("result") or "")
            if "login" in msg.lower():
                msg = "Claude Code 没有登录 Claude 订阅账号：在终端运行 claude auth login"
            raise ImportError_(msg or "Claude 返回错误")
        return extract_json(str(final.get("result") or ""))

    def _on_event(self, jid: str, ev: dict) -> dict | None:
        t = ev.get("type")
        if t == "system" and ev.get("subtype") == "init":
            n = len([x for x in ev.get("tools", []) if "claude-in-chrome" in x])
            self._step(jid, f"Claude 已启动（模型 {ev.get('model')}，Chrome 工具 {n} 个）")
        elif t == "assistant":
            for c in ev.get("message", {}).get("content", []):
                if c.get("type") == "tool_use":
                    name = c["name"].split("__")[-1]
                    detail = c.get("input", {}).get("url") or c.get("input", {}).get("action") or ""
                    self._step(jid, f"Claude 调用 {name} {detail}".strip())
        elif t == "rate_limit_event":
            self.jobs[jid]["rate"] = ev.get("rate_limit_info")
        elif t == "result":
            self._step(jid, f"Claude 结束：{ev.get('num_turns')} 轮，{round((ev.get('duration_ms') or 0) / 1000)} 秒")
            return ev
        return None

    def _finish(self, jid: str, url: str, data: dict) -> dict:
        pid = str(data.get("postId") or post_id(url))
        pid = re.sub(r"[^0-9A-Za-z_-]+", "_", pid)[:64] or post_id(url)
        folder = IMPORTS_DIR / pid
        folder.mkdir(parents=True, exist_ok=True)
        images = [u for u in data.get("images") or [] if isinstance(u, str) and u.startswith("http")]
        saved = []
        for i, u in enumerate(images, 1):
            self._step(jid, f"下载图片 {i}/{len(images)}")
            try:
                req = urllib.request.Request(u, headers={"User-Agent": UA, "Referer": f"{urlparse(url).scheme}://{urlparse(url).netloc}/"})
                with urllib.request.urlopen(req, timeout=20) as r:
                    body = r.read()
                    ctype = r.headers.get("Content-Type", "")
                ext = ".png" if "png" in ctype else ".webp" if "webp" in ctype else ".gif" if "gif" in ctype else ".jpg"
                name = f"{i:02d}{ext}"
                (folder / name).write_bytes(body)
                saved.append({"src": f"/api/import/asset?post={pid}&name={name}", "remote": u, "bytes": len(body)})
            except Exception as e:  # noqa: BLE001
                saved.append({"src": u, "remote": u, "error": str(e)})
        result = {
            "postId": pid,
            "platform": data.get("platform") or "",
            "title": data.get("title") or "",
            "desc": data.get("desc") or "",
            "date": to_date(data.get("time")),
            "url": url,
            "images": saved,
        }
        (folder / "post.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
        return result

    @staticmethod
    def asset(pid: str, name: str) -> Path | None:
        if not re.fullmatch(r"[0-9A-Za-z_-]{1,64}", pid) or not re.fullmatch(r"\d{2}\.(jpg|png|webp|gif)", name):
            return None
        p = IMPORTS_DIR / pid / name
        return p if p.is_file() else None
