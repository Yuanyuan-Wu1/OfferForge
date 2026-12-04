"""导入面经：抓帖子 → Claude 分析、去重合并、写答案 → 写入两份 Markdown。

1. 查重：URL 里的帖子 ID 已经在「0. 面经来源」表里，直接结束，不花额度。
2. 抓取：确保浏览器在运行（默认 Edge，config.json 的 browser 可改成 chrome；没开就用默认用户配置最小化启动）
   → `claude -p --chrome`（claudeModel，默认 sonnet）在你自己的浏览器里读出正文、发布时间和图片地址
   → Python 下载图片到 runtime/imports/<帖子ID>/。
3. 分析写入：备份两份 Markdown 到 runtime/backups/<任务ID>/，生成题库索引，
   在 agent/ 目录下调用 `claude -p`（claudeAnalyzeModel，默认 opus；规则在 agent/CLAUDE.md），
   识图、拆题、合并去重、新题直接写得分点和答案（状态 ❌），用 Edit 改两份 Markdown。
4. 校验：新题号在两份文件里都存在、锚点和标题一致、答案是最后一个字段。
5. 撤销：导入后文件没再被改过，就能一键恢复备份。

Claude 用的是本机 Claude Code 登录的 Claude 订阅（Pro），不走 API：
- 子进程去掉所有 ANTHROPIC_* / CLAUDE* 环境变量；
- `--setting-sources project,local` 不加载 ~/.claude/settings.json（那里的 env 可能把模型指到别的接口）。
"""

from __future__ import annotations

import hashlib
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

from import_writer import WriteError, apply_import

ROOT = Path(__file__).resolve().parent
AGENT_DIR = ROOT / "agent"  # 分析写入的工作目录：CLAUDE.md 在这里
RUNTIME_DIR = ROOT / "runtime"  # 抓取的工作目录（没有 CLAUDE.md），以及图片、备份、任务记录
IMPORTS_DIR = RUNTIME_DIR / "imports"
BACKUP_DIR = RUNTIME_DIR / "backups"
JOBS_DIR = RUNTIME_DIR / "jobs"
CST = timezone(timedelta(hours=8))
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"

_PF = os.environ.get("PROGRAMFILES", r"C:\Program Files")
_PF86 = os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)")
_LOCAL = os.environ.get("LOCALAPPDATA", "")
BROWSERS = {
    "edge": {"name": "Edge", "exe": "msedge.exe", "paths": [Path(b) / "Microsoft/Edge/Application/msedge.exe" for b in (_PF86, _PF, _LOCAL)]},
    "chrome": {"name": "Chrome", "exe": "chrome.exe", "paths": [Path(b) / "Google/Chrome/Application/chrome.exe" for b in (_PF, _PF86, _LOCAL)]},
}

# 小红书：页面里的 __INITIAL_STATE__ 就有正文、发布时间和原图地址
XHS_JS = (
    "JSON.stringify(Object.values(window.__INITIAL_STATE__.note.noteDetailMap).map(x=>x.note)"
    ".filter(n=>n&&n.noteId).map(n=>({noteId:n.noteId,title:n.title,desc:n.desc,time:n.time,"
    "images:(n.imageList||[]).map(i=>i.urlDefault||i.url)})))"
)

FETCH_PROMPT = """你是 OfferLib 的抓取助手，只负责把一篇面经帖子的正文和图片地址取出来，不分析内容。

帖子链接：{url}

步骤：
1. 如果你没有浏览器工具（名字含 claude-in-chrome），立刻只输出：{{"ok": false, "error": "no_browser"}}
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

ANALYZE_PROMPT = """【导入】

严格按 CLAUDE.md 执行：§3 导入（§3.6 输出格式）、§2 格式契约、§4.4～§4.6 得分点 / 项目 / 答案（注意篇幅）、§5 最终回复。
你**不改任何文件**，最后只输出 §3.6 的 JSON，由 OfferLib 写入。

建议的步骤（尽量少轮次）：
1. 同一轮里并行 Read 全部图片和两张项目卡；按 §3.3.1 先判断问法的前提在用户项目里成不成立。
2. 对照下面的索引完成拆题、去重、定插入位置；只有拿不准是不是同一题时，才用 Grep + Read（offset/limit，30 行以内）看那一道已有题。
3. 直接输出 JSON。

## 文件（只读）
- 按知识点文档：{knowledge}（共 {k_lines} 行，不要整篇读）
- 项目卡：{cards}
- 项目仓库（只读，只按项目卡给的代码位置定点读，或 Grep 依赖文件确认用没用某技术）：{repos}

## 帖子
- 链接：{url}
- 帖子 ID：{pid}
- 平台：{platform}
- 发布日期：{date}
- 标题：{title}
- 正文：
<<<
{desc}
>>>
- 图片（共 {n_images} 张，按帖子顺序）：
{images}

## 按知识点文档索引
题目行格式：`L行号 题号 [状态 出现次数] 题干 ／ 原问法`；`####` 是链标题，`###` 是小节标题。
{index}

各模块当前最大题号（新题号 = 最大题号 + 1，依次递增）：{maxids}
"""

FIELD_ORDER = ["来源", "原问法", "状态", "项目", "复习", "得分点", "答案"]


class ImportError_(Exception):
    pass


def find_browser(key: str) -> Path | None:
    b = BROWSERS[key]
    for p in b["paths"]:
        if p.is_file():
            return p
    found = shutil.which(b["exe"])
    return Path(found) if found else None


def find_claude() -> Path | None:
    """优先用 npm 包里的 claude.exe（直接起进程，不经过 cmd.exe，中文参数不会被转码）。"""
    found = shutil.which("claude")
    if not found:
        return None
    p = Path(found)
    exe = p.parent / "node_modules/@anthropic-ai/claude-code/bin/claude.exe"
    return exe if exe.is_file() else p


def browser_running(key: str) -> bool:
    exe = BROWSERS[key]["exe"]
    try:
        out = subprocess.run(
            ["tasklist", "/FI", f"IMAGENAME eq {exe}", "/NH"],
            capture_output=True, timeout=10, creationflags=subprocess.CREATE_NO_WINDOW,
        ).stdout.decode("gbk", "ignore")
    except (OSError, subprocess.TimeoutExpired):
        return False
    return exe in out.lower()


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


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


# ---------- 题库索引与校验（只读解析，规则同 web/parser.js） ----------

def knowledge_index(text: str) -> tuple[str, dict]:
    """按文档顺序列出章节标题和题目（带行号），并统计各模块最大题号。"""
    lines = text.splitlines()
    out: list[str] = []
    maxids: dict[str, int] = {}
    i = 0
    while i < len(lines):
        line = lines[i]
        n = i + 1
        m = re.match(r"^(#{2,4}) (.+)$", line)
        if m:
            out.append(f"L{n} {m.group(1)} {m.group(2).strip()}")
        elif line.strip() == "（暂无）":
            out.append(f"L{n} （暂无）")
        elif re.match(r"^\| \d{4}-\d{2}-\d{2} \|", line):
            out.append(f"L{n} 来源表：{line.strip()[:80]}")
        else:
            h = re.match(r"^##### (真题-(\S+?)-(\d+)) (.*)$", line)
            if h:
                qid, mod, num, title = h.group(1), h.group(2), int(h.group(3)), h.group(4).strip()
                maxids[mod] = max(maxids.get(mod, 0), num)
                status, freq, ask = "", "", ""
                j = i + 1
                while j < len(lines) and not lines[j].startswith("#") and not lines[j].startswith("<a id="):
                    f = re.match(r"^- (来源|原问法|状态)：\s?(.*)$", lines[j])
                    if f:
                        if f.group(1) == "状态":
                            status = f.group(2).strip()
                        elif f.group(1) == "来源":
                            fm = re.search(r"出现\s*(\d+)\s*次", f.group(2))
                            freq = f"出现{fm.group(1)}" if fm else ""
                        else:
                            ask = f.group(2).strip()
                    if lines[j].startswith("- 答案："):
                        break
                    j += 1
                out.append(f"L{n} {qid} [{status} {freq}] {title}" + (f" ／ {ask[:120]}" if ask else ""))
        i += 1
    return "\n".join(out), maxids


def posts_index(text: str) -> str:
    lines = text.splitlines()
    out = [f"L{i + 1} {l}" for i, l in enumerate(lines) if re.match(r"^## \d{4}-\d{2}-\d{2} ", l)]
    out.append(f"（文件共 {len(lines)} 行，最后一行：{lines[-1][:60] if lines else ''}）")
    return "\n".join(out)


def question_blocks(text: str) -> dict[str, dict]:
    lines = text.splitlines()
    blocks: dict[str, dict] = {}
    for i, line in enumerate(lines):
        h = re.match(r"^##### (真题-\S+) ", line)
        if not h:
            continue
        qid = h.group(1)
        anchor_ok = i > 0 and lines[i - 1].strip() == f'<a id="{qid}"></a>'
        fields = []
        j = i + 1
        while j < len(lines) and not re.match(r"^(#{1,5} |<a id=)", lines[j]):
            f = re.match(r"^- (来源|原问法|状态|项目|复习|得分点(?:（\d+）)?|答案)：", lines[j])
            if f:
                fields.append(re.sub(r"（\d+）", "", f.group(1)))
            j += 1
        blocks[qid] = {"anchor": anchor_ok, "fields": fields, "dup": qid in blocks}
    return blocks


def verify(knowledge: str, posts: str, added: list[str]) -> list[str]:
    problems = []
    blocks = question_blocks(knowledge)
    refs = set(re.findall(r"\]\(真题-按知识点\.md#(真题-[^)\s]+)\)", posts))
    for qid in added:
        b = blocks.get(qid)
        if not b:
            problems.append(f"{qid}：按知识点文档里找不到")
            continue
        if not b["anchor"]:
            problems.append(f"{qid}：标题上一行不是对应的锚点")
        if b["dup"]:
            problems.append(f"{qid}：题号重复")
        order = [FIELD_ORDER.index(f) for f in b["fields"]]
        if order != sorted(order):
            problems.append(f"{qid}：字段顺序不对（{'→'.join(b['fields'])}）")
        if "状态" not in b["fields"]:
            problems.append(f"{qid}：缺少状态行")
        if qid not in refs:
            problems.append(f"{qid}：按帖子文档没有引用它")
    for qid in sorted(refs - set(blocks)):
        problems.append(f"按帖子文档引用了不存在的 {qid}")
    return problems


# ---------- 任务 ----------

class Importer:
    """同一时间只跑一个任务；任务状态存在内存里并落盘到 runtime/jobs/，前端轮询。"""

    def __init__(self, library, model: str = "sonnet", analyze_model: str = "opus", browser: str = "edge", effort: str = "medium", repos: list | None = None) -> None:
        self.library = library  # server.Library：files["knowledge"] / files["posts"] / notes_dir
        self.model = model
        self.analyze_model = analyze_model
        self.effort = effort if effort in ("low", "medium", "high", "xhigh", "max") else "medium"
        self.browser = browser if browser in BROWSERS else "edge"
        self.bname = BROWSERS[self.browser]["name"]
        self.repos = [Path(r) for r in (repos or [])]  # 项目仓库：只读，按项目卡给的代码位置定点查
        self.jobs: dict[str, dict] = {}
        self.lock = threading.Lock()
        self.current: str | None = None

    # ----- 对外接口 -----

    def status(self) -> dict:
        return {
            "claude": bool(find_claude()), "browser": self.bname, "browserFound": bool(find_browser(self.browser)),
            "busy": self.current is not None, "model": self.model, "analyzeModel": self.analyze_model,
        }

    def start(self, url: str) -> dict:
        url = url.strip()
        if not re.match(r"^https?://", url):
            raise ImportError_("请输入以 http:// 或 https:// 开头的帖子链接")
        with self.lock:
            if self.current:
                raise ImportError_("上一个导入还没结束")
            jid = datetime.now().strftime("%Y%m%d-%H%M%S-") + uuid.uuid4().hex[:4]  # 本机时间，和备份目录对得上
            self.current = jid
            self.jobs[jid] = {"id": jid, "url": url, "state": "running", "stage": "check", "steps": [], "post": None,
                              "result": None, "checks": [], "error": None, "started": time.time(), "rate": None,
                              "usage": None, "undo": None}
        threading.Thread(target=self._run, args=(jid,), daemon=True).start()
        return {"id": jid}

    def get(self, jid: str) -> dict:
        job = self.jobs.get(jid) or self._load(jid)
        if not job:
            raise ImportError_("任务不存在")
        end = job.get("ended") or time.time()
        return {**job, "elapsed": round(end - job["started"], 1)}

    def undo(self, jid: str) -> dict:
        job = self.jobs.get(jid) or self._load(jid)
        if not job or not job.get("undo"):
            raise ImportError_("这次导入没有可撤销的备份")
        if job["undo"].get("done"):
            raise ImportError_("已经撤销过了")
        files = self._files()
        for key, info in job["undo"]["files"].items():
            if sha(files[key]) != info["after"]:
                raise ImportError_(f"{files[key].name} 在导入之后又被改过（比如卡片复习写入），不能自动撤销。备份在 {info['backup']}")
        for key, info in job["undo"]["files"].items():
            shutil.copyfile(info["backup"], files[key])
        job["undo"]["done"] = True
        self._step(jid, "已撤销：两份 Markdown 恢复到导入前")
        self._save(jid)
        return {"ok": True}

    # ----- 流程 -----

    def _files(self) -> dict[str, Path]:
        return {"knowledge": self.library.files["knowledge"], "posts": self.library.files["posts"]}

    def _step(self, jid: str, text: str) -> None:
        self.jobs[jid]["steps"].append({"t": round(time.time() - self.jobs[jid]["started"], 1), "text": text})

    def _run(self, jid: str) -> None:
        job = self.jobs[jid]
        try:
            self._check_duplicate(jid, job["url"])
            job["stage"] = "fetch"
            job["post"] = self._fetch(jid, job["url"])
            self._check_duplicate(jid, job["url"], job["post"]["postId"])
            job["stage"] = "analyze"
            self._analyze(jid)
            job["state"] = "done"
            self._step(jid, "完成")
        except ImportError_ as e:
            job["state"], job["error"] = "error", str(e)
            self._step(jid, f"失败：{e}")
        except Exception as e:  # noqa: BLE001 - 后台线程，任何异常都要反馈到页面
            job["state"], job["error"] = "error", f"{type(e).__name__}: {e}"
            self._step(jid, f"出错：{e}")
        finally:
            job["ended"] = time.time()
            self.current = None
            self._save(jid)

    def _check_duplicate(self, jid: str, url: str, pid: str | None = None) -> None:
        pid = pid or post_id(url)
        text = self._files()["knowledge"].read_text(encoding="utf-8")
        table = [l for l in text.splitlines() if re.match(r"^\| \d{4}-\d{2}-\d{2} \|", l)]
        hit = next((l for l in table if pid in l), None)
        if hit:
            self.jobs[jid]["duplicate"] = True
            raise ImportError_(f"重复帖：这篇已经导入过了（{hit.split('|')[1].strip()} {hit.split('|')[2].strip()}）")
        if not pid.startswith(("http", "_")):
            self._step(jid, f"查重：帖子 {pid} 没导入过")

    # 抓取

    def _fetch(self, jid: str, url: str) -> dict:
        self._ensure_browser(jid)
        args = ["--chrome", "--model", self.model, "--allowedTools", "mcp__claude-in-chrome", "--max-turns", "20"]
        prompt = FETCH_PROMPT.format(url=url, xhs_js=XHS_JS)
        self._step(jid, f"调用 Claude（{self.model}）在 {self.bname} 里打开帖子")
        data = extract_json(self._claude(jid, args, prompt, RUNTIME_DIR, 300))
        if data.get("error") == "no_browser":
            self._step(jid, f"Claude 没连上 {self.bname} 里的扩展，5 秒后重试一次")
            time.sleep(5)
            data = extract_json(self._claude(jid, args, prompt, RUNTIME_DIR, 300))
        if not data.get("ok"):
            err = data.get("error") or "抓取失败"
            if err == "no_browser":
                err = f"Claude 连不上 {self.bname}：确认 {self.bname} 已装好 Claude in Chrome 扩展，并登录了同一个 Claude 账号"
            raise ImportError_(err)
        return self._save_post(jid, url, data)

    def _ensure_browser(self, jid: str) -> None:
        name = self.bname
        if browser_running(self.browser):
            self._step(jid, f"{name} 已在运行")
            return
        exe = find_browser(self.browser)
        if not exe:
            raise ImportError_(f"没找到 {name}（{BROWSERS[self.browser]['exe']}）")
        self._step(jid, f"{name} 没开，正在最小化启动（默认用户配置，带登录状态和扩展）")
        subprocess.Popen([str(exe), "--start-minimized"], creationflags=subprocess.DETACHED_PROCESS | subprocess.CREATE_NO_WINDOW,
                         stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        time.sleep(6)  # 等扩展的后台脚本起来
        self._step(jid, f"{name} 已启动")

    def _save_post(self, jid: str, url: str, data: dict) -> dict:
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
                saved.append({"src": f"/api/import/asset?post={pid}&name={name}", "path": str(folder / name), "remote": u, "bytes": len(body)})
            except Exception as e:  # noqa: BLE001
                saved.append({"src": u, "remote": u, "error": str(e)})
        post = {
            "postId": pid, "platform": data.get("platform") or "", "title": data.get("title") or "",
            "desc": data.get("desc") or "", "date": to_date(data.get("time")), "url": url, "images": saved,
        }
        (folder / "post.json").write_text(json.dumps(post, ensure_ascii=False, indent=2), encoding="utf-8")
        return post

    # 分析写入

    def _analyze(self, jid: str) -> None:
        job = self.jobs[jid]
        post = job["post"]
        if not post["desc"].strip() and not any(not i.get("error") for i in post["images"]):
            raise ImportError_("正文为空，图片也没下载成功，没有可分析的内容")
        if not post["date"]:
            raise ImportError_("没取到帖子发布日期")
        files = self._files()
        # 按字节读再解码：read_text 会把 CRLF 转成 LF，写回去就改了换行
        knowledge = files["knowledge"].read_bytes().decode("utf-8")
        posts = files["posts"].read_bytes().decode("utf-8")
        backup = BACKUP_DIR / jid
        backup.mkdir(parents=True, exist_ok=True)
        for path in files.values():
            shutil.copyfile(path, backup / path.name)
        before = {k: sha(p) for k, p in files.items()}
        self._step(jid, f"已备份两份 Markdown 到 runtime/backups/{jid}/")

        index, maxids = knowledge_index(knowledge)
        notes = self.library.notes_dir
        cards = "、".join(str(p) for p in sorted((notes / "项目卡").glob("*.md"))) or "（没有）"
        images = [i for i in post["images"] if not i.get("error")]
        repos = [r for r in self.repos if r.is_dir()]
        prompt = ANALYZE_PROMPT.format(
            knowledge=files["knowledge"], cards=cards, k_lines=len(knowledge.splitlines()),
            url=post["url"], pid=post["postId"], platform=post["platform"], date=post["date"], title=post["title"],
            desc=post["desc"].strip() or "（正文为空，题目在图片里）", n_images=len(images),
            images="\n".join(f"{k}. {i['path']}" for k, i in enumerate(images, 1)) or "（无）",
            repos="、".join(str(r) for r in repos) or "（没有）", index=index, maxids="、".join(f"{m}-{n:02d}" for m, n in sorted(maxids.items())),
        )
        (backup / "prompt.md").write_text(prompt, encoding="utf-8")
        # 导入时 Claude 只读：识图、查项目卡、必要时看一两道已有题；写文件由 import_writer 完成
        args = [
            "--model", self.analyze_model, "--effort", self.effort, "--max-turns", "30",
            "--allowedTools", "Read,Grep,Glob",
            "--disallowedTools", "Bash,Edit,MultiEdit,Write,NotebookEdit,WebFetch,WebSearch,Task,Agent",
            "--add-dir", str(notes), "--add-dir", str(IMPORTS_DIR / post["postId"]),
        ] + [a for r in repos for a in ("--add-dir", str(r))]
        self._step(jid, f"调用 Claude（{self.analyze_model}，{self.effort}）识图、拆题、去重合并、写答案")
        text = self._claude(jid, args, prompt, AGENT_DIR, 1800)
        (backup / "result.txt").write_text(text, encoding="utf-8")
        result = extract_json(text)
        job["result"] = result
        if result.get("duplicate"):
            raise ImportError_("Claude 判断这是重复帖，没有改动文件")
        if not result.get("ok", True):
            raise ImportError_(result.get("error") or "Claude 没有完成导入")

        # 写入：Claude 运行期间文件被改过（比如卡片复习）就不写，免得覆盖
        if any(sha(p) != before[k] for k, p in files.items()):
            raise ImportError_("Claude 分析期间两份 Markdown 被改过（比如做了卡片复习），没有写入；请重新导入")
        try:
            k2, p2, report = apply_import(knowledge, posts, result, post["url"], post["platform"])
        except WriteError as e:
            raise ImportError_(f"写入失败，文件没有改动：{e}") from None
        files["knowledge"].write_bytes(k2.encode("utf-8"))
        files["posts"].write_bytes(p2.encode("utf-8"))
        job["undo"] = {"files": {k: {"backup": str(backup / p.name), "after": sha(p)} for k, p in files.items()}}
        result["added"], result["merged"] = report["added"], report["merged"]
        result["summary"] = (result.get("post") or {}).get("summary", "")
        result["skipped"] = (result.get("post") or {}).get("skipped", "")
        result["post"] = {"id": post["postId"], **(result.get("source") or {})}
        result["post"]["title"] = result["post"].get("name", "")
        job["checks"] += report["problems"]
        added = [a["id"] for a in report["added"]]
        job["checks"] += [c for c in verify(k2, p2, added) if c not in job["checks"]]
        if post["postId"] not in k2:
            job["checks"].append("来源表里没有这篇帖子的 ID")
        self._step(jid, f"写入：新增 {len(added)} 题，合并 {len(report['merged'])} 题，"
                        + (f"发现 {len(job['checks'])} 个问题" if job["checks"] else "格式检查通过"))

    # ----- 调用 claude -p -----

    def _claude(self, jid: str, args: list[str], prompt: str, cwd: Path, timeout: int) -> str:
        claude = find_claude()
        if not claude:
            raise ImportError_("没找到 claude 命令行（Claude Code）")
        cwd.mkdir(parents=True, exist_ok=True)
        cmd = [str(claude), "-p", "--setting-sources", "project,local", "--output-format", "stream-json", "--verbose", *args]
        proc = subprocess.Popen(cmd, cwd=cwd, env=clean_env(), stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW)
        proc.stdin.write(prompt.encode("utf-8"))
        proc.stdin.close()
        killed = threading.Event()

        def kill() -> None:
            killed.set()
            proc.kill()

        timer = threading.Timer(timeout, kill)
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
            raise ImportError_(f"Claude 没有正常结束（{'超时' if killed.is_set() else err or '无输出'}）")
        if final.get("is_error") or final.get("subtype") not in (None, "success"):
            msg = str(final.get("result") or final.get("subtype") or "")
            if "login" in msg.lower():
                msg = "Claude Code 没有登录 Claude 订阅账号：在终端运行 claude auth login"
            elif "max_turns" in msg:
                msg = "Claude 轮数用完了还没做完（文件可能已改了一部分，可以撤销）"
            raise ImportError_(msg or "Claude 返回错误")
        return str(final.get("result") or "")

    def _on_event(self, jid: str, ev: dict) -> dict | None:
        job = self.jobs[jid]
        t = ev.get("type")
        if t == "system" and ev.get("subtype") == "init":
            n = len([x for x in ev.get("tools", []) if "claude-in-chrome" in x])
            self._step(jid, f"Claude 已启动（模型 {ev.get('model')}" + (f"，浏览器工具 {n} 个）" if n else "）"))
        elif t == "assistant":
            for c in ev.get("message", {}).get("content", []):
                if c.get("type") == "tool_use":
                    self._step(jid, "Claude " + describe_tool(c["name"], c.get("input") or {}))
                elif c.get("type") == "text" and c.get("text", "").strip() and not c["text"].lstrip().startswith(("```", "{")):
                    self._step(jid, "Claude：" + c["text"].strip().replace("\n", " ")[:160])
        elif t == "rate_limit_event":
            job["rate"] = ev.get("rate_limit_info")
        elif t == "result":
            u = ev.get("usage") or {}
            job["usage"] = {k: (job.get("usage") or {}).get(k, 0) + (u.get(k) or 0)
                            for k in ("input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens")}
            self._step(jid, f"Claude 结束：{ev.get('num_turns')} 轮，{round((ev.get('duration_ms') or 0) / 1000)} 秒")
            return ev
        return None

    # ----- 任务记录 -----

    def _save(self, jid: str) -> None:
        JOBS_DIR.mkdir(parents=True, exist_ok=True)
        (JOBS_DIR / f"{jid}.json").write_text(json.dumps(self.jobs[jid], ensure_ascii=False, indent=1), encoding="utf-8")

    def _load(self, jid: str) -> dict | None:
        if not re.fullmatch(r"[0-9a-zA-Z-]{1,40}", jid or ""):
            return None
        p = JOBS_DIR / f"{jid}.json"
        if not p.is_file():
            return None
        self.jobs[jid] = json.loads(p.read_text(encoding="utf-8"))
        return self.jobs[jid]

    @staticmethod
    def asset(pid: str, name: str) -> Path | None:
        if not re.fullmatch(r"[0-9A-Za-z_-]{1,64}", pid) or not re.fullmatch(r"\d{2}\.(jpg|png|webp|gif)", name):
            return None
        p = IMPORTS_DIR / pid / name
        return p if p.is_file() else None


def describe_tool(name: str, inp: dict) -> str:
    short = name.split("__")[-1]
    path = inp.get("file_path") or inp.get("path") or ""
    fname = Path(path).name if path else ""
    if short == "Read":
        return f"读取 {fname}" + (f"（第 {inp['offset']} 行起）" if inp.get("offset") else "")
    if short in ("Edit", "MultiEdit"):
        return f"修改 {fname}"
    if short == "Grep":
        return f"搜索「{str(inp.get('pattern'))[:40]}」"
    if short == "Glob":
        return f"查找文件 {inp.get('pattern')}"
    if short == "navigate":
        return f"打开 {str(inp.get('url'))[:80]}"
    return f"调用 {short}"
