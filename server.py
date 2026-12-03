"""OfferLib 本地服务：只读地提供两份 Markdown 题库和前端页面。

用法：
    python server.py            # 读取 config.json
    python server.py --open     # 启动后自动打开浏览器
    python server.py --notes "D:/path/to/真题" --port 8765

只用 Python 标准库，不需要安装任何依赖。服务只绑定 127.0.0.1。
唯一的写操作是卡片复习的 /api/review：在对应题目下追加一行「- 复习：」并更新「状态」，
其余内容一个字节都不改（保留 BOM 和 CRLF 换行）。
/api/grade 把卡片上的回答转给 DeepSeek 判分（密钥放在 secrets.json，不进 git）。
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
import urllib.error
import urllib.request
import webbrowser
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

ROOT = Path(__file__).resolve().parent
WEB_DIR = ROOT / "web"
CONFIG_PATH = ROOT / "config.json"
SECRETS_PATH = ROOT / "secrets.json"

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

GRADE_SYSTEM = """你是面试复习的判分助手。用户在复习一道后端 / AI 面试题，下面给出题目、标准得分点和用户的回答。
你的任务：逐条判断每个得分点在用户回答里是「hit（答出）」「miss（没提到）」还是「wrong（提到了但说错）」。

【关于语音识别】用户的回答多半来自语音识别，中英混杂（中文叙述夹英文术语、类名、命令）。识别会出错：
英文术语被听成发音相近的英文词或中文谐音，中文被听成同音字。判分时按以下规则处理：
1. 发音或拼写相近、且放回上下文后能和某个得分点的术语对上 → 按用户本意理解，不因识别错误扣分。
   例：look → lock，Cloud → Claude，卡斯 → CAS，锁升机 → 锁升级，red is → Redis，围了泰 → volatile。
2. 两个词发音不像、或本身就是不同概念 → 不做纠正，按原文判。例：说的是 lock，得分点要求 volatile，就是没答出或答错。
3. 拿不准是识别错误还是真的说错 → 不替用户圆，判 miss，并在 reason 里写出原词，方便用户复核。
4. 你做的每一处纠正都要列进 corrections。

【判分标准】
- hit：用户表达出了这条得分点的核心意思（措辞可以不同、可以更简略，但关键信息不能缺）。
- miss：没提到，或只沾了边、缺少这条的关键信息。
- wrong：提到了，但关键事实说错、概念用反或张冠李戴。
- 只按得分点判，不因为答了得分点之外的内容加分或扣分；得分点之外的明显错误写进 summary。

只输出一个 JSON 对象，不要输出其他内容，格式：
{"points": [{"i": 1, "verdict": "hit", "evidence": "用户原话里的对应片段（没有就留空）", "reason": "一句话理由"}],
 "corrections": [{"from": "识别出的原词", "to": "理解为", "why": "依据"}],
 "summary": "一两句话总评：主要漏了什么、错了什么"}
points 必须按得分点顺序给出全部 N 条，i 从 1 开始。"""


class GradeError(Exception):
    pass


class Grader:
    """调用 DeepSeek（OpenAI 兼容接口）给卡片回答逐条判分。每次请求都重新读 secrets.json，改了不用重启。"""

    def __init__(self, path: Path) -> None:
        self.path = path

    def settings(self) -> dict:
        cfg = {"deepseekApiKey": "", "deepseekModel": "deepseek-flash", "deepseekBaseUrl": "https://api.deepseek.com"}
        if self.path.exists():
            try:
                cfg.update(json.loads(self.path.read_text(encoding="utf-8-sig")))
            except (ValueError, OSError):
                pass
        # secrets.json 里填了就用它；没填再用环境变量 DEEPSEEK_API_KEY
        cfg["deepseekApiKey"] = (cfg["deepseekApiKey"] or os.environ.get("DEEPSEEK_API_KEY", "")).strip()
        return cfg

    def status(self) -> dict:
        cfg = self.settings()
        source = "secrets.json" if self._file_key() else ("环境变量 DEEPSEEK_API_KEY" if cfg["deepseekApiKey"] else "")
        return {"configured": bool(cfg["deepseekApiKey"]), "model": cfg["deepseekModel"], "secretsFile": str(self.path), "keySource": source}

    def _file_key(self) -> str:
        try:
            return json.loads(self.path.read_text(encoding="utf-8-sig")).get("deepseekApiKey", "").strip()
        except (ValueError, OSError, AttributeError):
            return ""

    def grade(self, body: dict) -> dict:
        cfg = self.settings()
        if not cfg["deepseekApiKey"]:
            raise GradeError(f"还没有配置 DeepSeek API key：在 {self.path} 里填 deepseekApiKey")
        title, points, answer = body.get("title", ""), body.get("points") or [], (body.get("answer") or "").strip()
        if not points or not answer:
            raise GradeError("没有得分点或回答为空")
        if len(answer) > 6000:
            answer = answer[:6000]
        user = "\n".join([
            f"题目：{title}",
            f"得分点（共 {len(points)} 条）：",
            *[f"{i + 1}. {p}" for i, p in enumerate(points)],
            "",
            "用户的回答（语音识别或手打）：",
            answer,
        ])
        payload = {
            "model": cfg["deepseekModel"],
            "messages": [{"role": "system", "content": GRADE_SYSTEM}, {"role": "user", "content": user}],
            "temperature": 0,
            "response_format": {"type": "json_object"},
            "max_tokens": 1500,
        }
        req = urllib.request.Request(
            cfg["deepseekBaseUrl"].rstrip("/") + "/chat/completions",
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers={"Content-Type": "application/json", "Authorization": "Bearer " + cfg["deepseekApiKey"]},
        )
        try:
            with urllib.request.urlopen(req, timeout=90) as r:
                data = json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:300]
            raise GradeError(f"DeepSeek 返回 {e.code}：{detail}")
        except (urllib.error.URLError, TimeoutError) as e:
            raise GradeError(f"连不上 DeepSeek：{e}")
        try:
            content = data["choices"][0]["message"]["content"]
            result = json.loads(content[content.index("{"): content.rindex("}") + 1])
        except (KeyError, IndexError, ValueError):
            raise GradeError("DeepSeek 返回的内容不是预期的 JSON")
        # 规整：补齐、校验每条得分点的判定
        by_i = {}
        for p in result.get("points") or []:
            try:
                by_i[int(p.get("i"))] = p
            except (TypeError, ValueError):
                continue
        out = []
        for i in range(1, len(points) + 1):
            p = by_i.get(i, {})
            verdict = p.get("verdict") if p.get("verdict") in ("hit", "miss", "wrong") else "miss"
            out.append({"verdict": verdict, "evidence": str(p.get("evidence") or ""), "reason": str(p.get("reason") or "")})
        corrections = [
            {"from": str(c.get("from") or ""), "to": str(c.get("to") or ""), "why": str(c.get("why") or "")}
            for c in result.get("corrections") or [] if isinstance(c, dict)
        ]
        usage = data.get("usage") or {}
        return {"points": out, "corrections": corrections, "summary": str(result.get("summary") or ""),
                "model": data.get("model", cfg["deepseekModel"]), "tokens": usage.get("total_tokens")}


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


def make_handler(library: Library, projects: Projects, writer: ReviewWriter, grader: Grader):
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
            actions = {"/api/review": writer.append, "/api/review/undo": writer.undo, "/api/grade": None}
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
                if path == "/api/grade":
                    return self.send_json(grader.grade(body))
                actions[path](body)
            except GradeError as e:
                return self.send_json_status(HTTPStatus.BAD_GATEWAY, {"error": str(e)})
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
            if path == "/api/grade/status":
                return self.send_json(grader.status())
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
    parser.add_argument("--secrets", help="DeepSeek 配置文件（默认 secrets.json）")
    args = parser.parse_args()

    mimetypes.add_type("application/javascript", ".js")
    mimetypes.add_type("text/css", ".css")

    config = load_config(args)
    library = Library(config)
    for path in library.files.values():
        if not path.exists():
            print(f"[警告] 找不到 {path}，页面会显示错误提示。")

    grader = Grader(Path(args.secrets) if args.secrets else SECRETS_PATH)
    if not grader.status()["configured"]:
        print(f"[提示] 没有配置 DeepSeek API key，卡片复习的 AI 判分不可用：{grader.path}")
    projects = Projects()
    for p in projects.items:
        if not Path(p["root"]).is_dir():
            print(f"[警告] 项目 {p['name']} 的文档目录不存在：{p['root']}")
    mimetypes.add_type("image/svg+xml", ".svg")
    mimetypes.add_type("image/webp", ".webp")
    # Windows 上 SO_REUSEADDR 允许多个进程绑定同一端口，关掉它，重复启动时直接报错
    ThreadingHTTPServer.allow_reuse_address = sys.platform != "win32"
    try:
        server = ThreadingHTTPServer(("127.0.0.1", int(config["port"])), make_handler(library, projects, ReviewWriter(library), grader))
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
