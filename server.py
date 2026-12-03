"""OfferLib 本地服务：只读地提供两份 Markdown 题库和前端页面。

用法：
    python server.py            # 读取 config.json
    python server.py --open     # 启动后自动打开浏览器
    python server.py --notes "D:/path/to/真题" --port 8765

只用 Python 标准库，不需要安装任何依赖。服务只绑定 127.0.0.1。
唯一的写操作是卡片复习的 /api/review：在对应题目下追加一行「- 复习：」并更新「状态」，
其余内容一个字节都不改（保留 BOM 和 CRLF 换行）。
"""

from __future__ import annotations

import argparse
import json
import mimetypes
import os
import re
import sys
import tempfile
import threading
import webbrowser
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

ROOT = Path(__file__).resolve().parent
WEB_DIR = ROOT / "web"
CONFIG_PATH = ROOT / "config.json"

DEFAULT_CONFIG = {
    "notesDir": r"E:\study files\code\github\BaGU\笔记\真题",
    "knowledgeFile": "真题-按知识点.md",
    "postsFile": "真题-按帖子.md",
    "port": 8765,
}


def load_config(args: argparse.Namespace) -> dict:
    config = dict(DEFAULT_CONFIG)
    if CONFIG_PATH.exists():
        config.update(json.loads(CONFIG_PATH.read_text(encoding="utf-8")))
    if args.notes:
        config["notesDir"] = args.notes
    if args.port:
        config["port"] = args.port
    return config


class Library:
    """读取笔记目录下的两份 Markdown，并提供变更检测用的版本号。"""

    def __init__(self, config: dict) -> None:
        self.notes_dir = Path(config["notesDir"])
        self.files = {
            "knowledge": self.notes_dir / config["knowledgeFile"],
            "posts": self.notes_dir / config["postsFile"],
        }

    def version(self) -> str:
        parts = []
        for key, path in self.files.items():
            try:
                stat = path.stat()
                parts.append(f"{key}:{stat.st_mtime_ns}:{stat.st_size}")
            except FileNotFoundError:
                parts.append(f"{key}:missing")
        return "|".join(parts)

    def snapshot(self) -> dict:
        result = {
            "version": self.version(),
            "loadedAt": datetime.now().isoformat(timespec="seconds"),
            "notesDir": str(self.notes_dir),
            "files": {},
            "errors": [],
        }
        for key, path in self.files.items():
            try:
                text = path.read_text(encoding="utf-8-sig")
                mtime = datetime.fromtimestamp(path.stat().st_mtime).isoformat(timespec="seconds")
                result["files"][key] = {"name": path.name, "mtime": mtime, "text": text}
            except FileNotFoundError:
                result["errors"].append(f"找不到文件：{path}")
            except UnicodeDecodeError:
                result["errors"].append(f"不是 UTF-8 编码：{path}")
        return result


STATUSES = {"✅", "🟡", "❌"}
FIELD_RE = re.compile(r"^- (来源|原问法|状态|项目|复习|得分点(?:（\d+）)?|答案)：")


class ReviewError(Exception):
    def __init__(self, status: HTTPStatus, message: str) -> None:
        super().__init__(message)
        self.status = status


class ReviewWriter:
    """卡片复习的写回：只动一道题的「复习」和「状态」两类字段行。"""

    def __init__(self, library: Library) -> None:
        self.path = library.files["knowledge"]
        self.lock = threading.Lock()

    def _read(self) -> tuple[bytes, list[str], str]:
        raw = self.path.read_bytes()
        bom = b"\xef\xbb\xbf" if raw.startswith(b"\xef\xbb\xbf") else b""
        text = raw[len(bom):].decode("utf-8")
        newline = "\r\n" if "\r\n" in text else "\n"
        return bom, text.split(newline), newline

    def _write(self, bom: bytes, lines: list[str], newline: str) -> None:
        data = bom + newline.join(lines).encode("utf-8")
        fd, tmp = tempfile.mkstemp(prefix=".offerlib-", dir=str(self.path.parent))
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            os.replace(tmp, self.path)
        except BaseException:
            if os.path.exists(tmp):
                os.unlink(tmp)
            raise

    @staticmethod
    def _locate(lines: list[str], qid: str) -> dict:
        anchor = f'<a id="{qid}"></a>'
        try:
            start = next(i for i, l in enumerate(lines) if l.strip() == anchor)
        except StopIteration:
            raise ReviewError(HTTPStatus.NOT_FOUND, f"找不到题目 {qid}")
        end = len(lines)
        for i in range(start + 2, len(lines)):
            if lines[i].startswith(("<a id=", "#")) or lines[i].strip() == "---":
                end = i
                break
        info = {"status": None, "points": None, "reviews": []}
        for i in range(start + 1, end):
            m = FIELD_RE.match(lines[i])
            if not m:
                continue
            key = m.group(1)
            if key == "答案":
                break
            if key == "状态":
                info["status"] = i
            elif key == "复习":
                info["reviews"].append(i)
            elif key.startswith("得分点"):
                info["points"] = i
        if info["status"] is None or info["points"] is None:
            raise ReviewError(HTTPStatus.CONFLICT, f"{qid} 缺少「状态」或「得分点」行")
        return info

    def append(self, body: dict) -> None:
        qid, line, n = body.get("id", ""), body.get("line", ""), body.get("points")
        expect, new_status = body.get("expectStatus"), body.get("status")
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2} .+", line) or "\n" in line or "\r" in line:
            raise ReviewError(HTTPStatus.BAD_REQUEST, "复习记录格式不对")
        if new_status not in STATUSES:
            raise ReviewError(HTTPStatus.BAD_REQUEST, "状态只能是 ✅ 🟡 ❌")
        with self.lock:
            bom, lines, nl = self._read()
            info = self._locate(lines, qid)
            m = re.match(r"^- 得分点（(\d+)）", lines[info["points"]])
            if not m or int(m.group(1)) != n:
                raise ReviewError(HTTPStatus.CONFLICT, f"{qid} 的得分点已经变了，请刷新后重来")
            cur = lines[info["status"]].split("：", 1)[1].strip()
            if cur != expect:
                raise ReviewError(HTTPStatus.CONFLICT, f"{qid} 的状态已经变成 {cur}，请刷新后重来")
            lines[info["status"]] = f"- 状态：{new_status}"
            lines.insert(info["points"], f"- 复习：{line}")  # 复习行紧挨在得分点之前，也就是已有复习行之后
            self._write(bom, lines, nl)

    def undo(self, body: dict) -> None:
        qid, line, prev, cur_expect = body.get("id", ""), body.get("line", ""), body.get("prevStatus"), body.get("status")
        if prev not in STATUSES:
            raise ReviewError(HTTPStatus.BAD_REQUEST, "状态只能是 ✅ 🟡 ❌")
        with self.lock:
            bom, lines, nl = self._read()
            info = self._locate(lines, qid)
            if not info["reviews"] or lines[info["reviews"][-1]] != f"- 复习：{line}":
                raise ReviewError(HTTPStatus.CONFLICT, f"{qid} 的最后一条复习记录不是这次写入的，没有撤销")
            cur = lines[info["status"]].split("：", 1)[1].strip()
            if cur != cur_expect:
                raise ReviewError(HTTPStatus.CONFLICT, f"{qid} 的状态已经变成 {cur}，没有撤销")
            lines[info["status"]] = f"- 状态：{prev}"
            del lines[info["reviews"][-1]]
            self._write(bom, lines, nl)


PROJECTS_PATH = ROOT / "projects.json"
ASSET_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".html"}
ASSET_SKIP_DIRS = {"walkthrough", "node_modules", ".git"}


class Projects:
    """读取 projects.json 里登记的项目学习文档（只读）。"""

    def __init__(self) -> None:
        self.items = []
        if PROJECTS_PATH.exists():
            self.items = json.loads(PROJECTS_PATH.read_text(encoding="utf-8"))
        self.by_id = {p["id"]: p for p in self.items}

    def md_files(self, project: dict) -> list[Path]:
        root = Path(project["root"])
        return sorted(root.glob("*.md")) if root.is_dir() else []

    def version(self) -> str:
        parts = []
        for p in self.items:
            for f in self.md_files(p):
                stat = f.stat()
                parts.append(f"{p['id']}/{f.name}:{stat.st_mtime_ns}:{stat.st_size}")
        return "|".join(parts)

    def listing(self) -> list[dict]:
        return [
            {k: p.get(k) for k in ("id", "name", "subtitle")} | {"exists": Path(p["root"]).is_dir()}
            for p in self.items
        ]

    def load(self, pid: str) -> dict | None:
        project = self.by_id.get(pid)
        if not project:
            return None
        root = Path(project["root"])
        files, assets = {}, []
        for f in self.md_files(project):
            files[f.name] = f.read_text(encoding="utf-8-sig")
        if root.is_dir():
            for f in root.rglob("*"):
                rel = f.relative_to(root)
                if f.is_file() and f.suffix.lower() in ASSET_EXTS and not (set(rel.parts[:-1]) & ASSET_SKIP_DIRS):
                    assets.append(rel.as_posix())
        return {"config": project, "files": files, "assets": sorted(assets)}

    def asset(self, pid: str, rel: str) -> Path | None:
        project = self.by_id.get(pid)
        if not project:
            return None
        root = Path(project["root"]).resolve()
        target = (root / rel).resolve()
        if root not in target.parents or not target.is_file() or target.suffix.lower() not in ASSET_EXTS:
            return None
        return target


def make_handler(library: Library, projects: Projects, writer: ReviewWriter):
    class Handler(BaseHTTPRequestHandler):
        server_version = "OfferLib/1.0"

        def log_message(self, fmt: str, *args) -> None:  # 只记录错误，避免轮询刷屏
            if args and str(args[1]).startswith(("4", "5")):
                sys.stderr.write("[%s] %s\n" % (self.log_date_time_string(), fmt % args))

        def send_json(self, payload: dict) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def send_json_status(self, status: HTTPStatus, payload: dict) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self) -> None:  # noqa: N802
            path = urlparse(self.path).path
            actions = {"/api/review": writer.append, "/api/review/undo": writer.undo}
            if path not in actions:
                return self.send_error(HTTPStatus.NOT_FOUND)
            # 防止其他网页跨站写入：要求自定义请求头（跨站请求会先被预检拦下），并核对 Origin
            origin = self.headers.get("Origin")
            host = self.headers.get("Host", "")
            if self.headers.get("X-OfferLib") != "1" or (origin and urlparse(origin).netloc != host):
                return self.send_json_status(HTTPStatus.FORBIDDEN, {"error": "拒绝跨站写入"})
            try:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(min(length, 64 * 1024)).decode("utf-8"))
                actions[path](body)
            except ReviewError as e:
                return self.send_json_status(e.status, {"error": str(e)})
            except (ValueError, json.JSONDecodeError):
                return self.send_json_status(HTTPStatus.BAD_REQUEST, {"error": "请求格式不对"})
            except OSError as e:
                return self.send_json_status(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"写入失败：{e}"})
            return self.send_json({"ok": True, "version": library.version()})

        def do_GET(self) -> None:  # noqa: N802
            url = urlparse(self.path)
            path = unquote(url.path)
            query = {k: v[0] for k, v in parse_qs(url.query).items()}
            if path == "/api/data":
                return self.send_json(library.snapshot())
            if path == "/api/health":
                return self.send_json({"app": "OfferLib", "pid": os.getpid()})
            if path == "/api/version":
                return self.send_json({"version": library.version() + "||" + projects.version()})
            if path == "/api/projects":
                return self.send_json({"projects": projects.listing()})
            if path == "/api/project":
                data = projects.load(query.get("id", ""))
                if data is None:
                    return self.send_error(HTTPStatus.NOT_FOUND)
                return self.send_json(data)
            if path == "/api/project-asset":
                target = projects.asset(query.get("id", ""), query.get("path", ""))
                if target is None:
                    return self.send_error(HTTPStatus.NOT_FOUND)
                return self.send_file(target, cache=True)
            self.serve_static(path)

        def serve_static(self, path: str) -> None:
            rel = "index.html" if path in ("", "/") else path.lstrip("/")
            target = (WEB_DIR / rel).resolve()
            if WEB_DIR not in target.parents or not target.is_file():
                self.send_error(HTTPStatus.NOT_FOUND)
                return
            self.send_file(target)

        def send_file(self, target: Path, cache: bool = False) -> None:
            body = target.read_bytes()
            ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype in ("application/javascript",):
                ctype += "; charset=utf-8"
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", ctype)
            self.send_header("Cache-Control", "max-age=300" if cache else "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    return Handler


def main() -> None:
    parser = argparse.ArgumentParser(description="OfferLib 本地题库浏览服务")
    parser.add_argument("--notes", help="笔记目录（覆盖 config.json 的 notesDir）")
    parser.add_argument("--port", type=int, help="端口（覆盖 config.json 的 port）")
    parser.add_argument("--open", action="store_true", help="启动后自动打开浏览器")
    args = parser.parse_args()

    mimetypes.add_type("application/javascript", ".js")
    mimetypes.add_type("text/css", ".css")

    config = load_config(args)
    library = Library(config)
    for path in library.files.values():
        if not path.exists():
            print(f"[警告] 找不到 {path}，页面会显示错误提示。")

    projects = Projects()
    for p in projects.items:
        if not Path(p["root"]).is_dir():
            print(f"[警告] 项目 {p['name']} 的文档目录不存在：{p['root']}")
    mimetypes.add_type("image/svg+xml", ".svg")
    mimetypes.add_type("image/webp", ".webp")
    # Windows 上 SO_REUSEADDR 允许多个进程绑定同一端口，关掉它，重复启动时直接报错
    ThreadingHTTPServer.allow_reuse_address = sys.platform != "win32"
    try:
        server = ThreadingHTTPServer(("127.0.0.1", int(config["port"])), make_handler(library, projects, ReviewWriter(library)))
    except OSError as e:
        print(f"[错误] 端口 {config['port']} 已被占用（OfferLib 可能已在运行）：{e}")
        sys.exit(1)
    url = f"http://127.0.0.1:{config['port']}/"
    print(f"OfferLib 已启动：{url}")
    print(f"笔记目录：{library.notes_dir}")
    print("按 Ctrl+C 停止。")
    if args.open:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
