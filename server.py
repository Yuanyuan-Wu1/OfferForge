"""OfferForge 本地伴侣服务：提供工作区文件、题库复习、Git 自动同步和前端页面。

用法：
    python server.py            # 读取 config.json
    python server.py --open     # 启动后自动打开浏览器
    python server.py --notes "D:/path/to/真题" --port 8790

只用 Python 标准库，不需要安装任何依赖。服务只绑定 127.0.0.1。
卡片复习的 /api/review 在对应题目下追加一行「- 复习：」并更新「状态」（保留 BOM 和 CRLF 换行）。
可选的 Git 同步负责推送笔记改动和拉取手机复习记录。
/api/grade 把卡片上的回答转给 DeepSeek 判分；/api/asr/* 把录音转给阿里云百炼 fun-asr-realtime 识别
（密钥都放在 secrets.json，不进 git）。
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import mimetypes
import os
import re
import socket
import ssl
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
import uuid
import webbrowser
from datetime import datetime
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlparse

from git_sync import GitSyncManager

ROOT = Path(__file__).resolve().parent
CONFIG_PATH = ROOT / "config.json"
SECRETS_PATH = ROOT / "secrets.json"

DEFAULT_CONFIG = {
    "notesDir": str(ROOT / "notes" / "questions"),
    "knowledgeFile": "knowledge.md",
    "postsFile": "posts.md",
    "port": 8790,
}


def load_config(args: argparse.Namespace) -> dict:
    config = dict(DEFAULT_CONFIG)
    for path in (CONFIG_PATH, CONFIG_PATH.with_name("config.example.json")):
        try:
            saved = json.loads(path.read_text(encoding="utf-8-sig"))
            if isinstance(saved, dict):
                config.update(saved)
                if path != CONFIG_PATH and not Path(config["notesDir"]).is_absolute():
                    config["notesDir"] = str(path.parent / config["notesDir"])
                break
        except (OSError, ValueError):
            continue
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

    def _read(self, path: Path) -> tuple[bytes, list[str], str]:
        raw = path.read_bytes()
        bom = b"\xef\xbb\xbf" if raw.startswith(b"\xef\xbb\xbf") else b""
        text = raw[len(bom):].decode("utf-8")
        newline = "\r\n" if "\r\n" in text else "\n"
        return bom, text.split(newline), newline

    @staticmethod
    def _write(path: Path, bom: bytes, lines: list[str], newline: str) -> None:
        atomic_workspace_write(path, bom + newline.join(lines).encode("utf-8"))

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

    def append(self, body: dict, file: Path | None = None) -> None:
        path = self.path if file is None else file
        qid, line, n = body.get("id", ""), body.get("line", ""), body.get("points")
        expect, new_status = body.get("expectStatus"), body.get("status")
        if not re.fullmatch(r"\d{4}-\d{2}-\d{2} .+", line) or "\n" in line or "\r" in line:
            raise ReviewError(HTTPStatus.BAD_REQUEST, "复习记录格式不对")
        if new_status not in STATUSES:
            raise ReviewError(HTTPStatus.BAD_REQUEST, "状态只能是 ✅ 🟡 ❌")
        with self.lock:
            bom, lines, nl = self._read(path)
            info = self._locate(lines, qid)
            m = re.match(r"^- 得分点（(\d+)）", lines[info["points"]])
            if not m or int(m.group(1)) != n:
                raise ReviewError(HTTPStatus.CONFLICT, f"{qid} 的得分点已经变了，请刷新后重来")
            cur = lines[info["status"]].split("：", 1)[1].strip()
            if cur != expect:
                raise ReviewError(HTTPStatus.CONFLICT, f"{qid} 的状态已经变成 {cur}，请刷新后重来")
            lines[info["status"]] = f"- 状态：{new_status}"
            lines.insert(info["points"], f"- 复习：{line}")  # 复习行紧挨在得分点之前，也就是已有复习行之后
            self._write(path, bom, lines, nl)

    def undo(self, body: dict, file: Path | None = None) -> None:
        path = self.path if file is None else file
        qid, line, prev, cur_expect = body.get("id", ""), body.get("line", ""), body.get("prevStatus"), body.get("status")
        if prev not in STATUSES:
            raise ReviewError(HTTPStatus.BAD_REQUEST, "状态只能是 ✅ 🟡 ❌")
        with self.lock:
            bom, lines, nl = self._read(path)
            info = self._locate(lines, qid)
            if not info["reviews"] or lines[info["reviews"][-1]] != f"- 复习：{line}":
                raise ReviewError(HTTPStatus.CONFLICT, f"{qid} 的最后一条复习记录不是这次写入的，没有撤销")
            cur = lines[info["status"]].split("：", 1)[1].strip()
            if cur != cur_expect:
                raise ReviewError(HTTPStatus.CONFLICT, f"{qid} 的状态已经变成 {cur}，没有撤销")
            lines[info["status"]] = f"- 状态：{prev}"
            del lines[info["reviews"][-1]]
            self._write(path, bom, lines, nl)

GRADE_SYSTEM = """你是面试复习的判分助手。用户在复习一道后端 / AI 面试题，下面给出题目、标准得分点和用户的回答。
你的任务：逐条判断每个得分点在用户回答里是「hit（答出）」「miss（没提到）」还是「wrong（提到了但说错）」。

【关于语音识别】用户的回答多半来自语音识别，中英混杂（中文叙述夹英文术语、类名、命令）。识别会出错：
英文术语被听成发音相近的英文词或中文谐音，中文被听成同音字。判分时按以下规则处理：
1. 只纠正「读音相同或相近」的识别错误，而且纠正成和原词读音对应的那个词（不是纠正成得分点里的术语）。
   例：look → lock，Cloud → Claude，卡斯 → CAS，锁升机 → 锁升级，red is → Redis，围了泰 → volatile，县城 → 线程。
2. 纠正后的词和得分点要求的术语如果是不同概念，那就是用户真的说成了这个词，不能替用户换成正确术语：
   例：县城 → 线程（读音纠正），但得分点要求的是「事务」—— 用户说的是线程，属于概念说错，按 wrong 或 miss 判，并在 reason 里点明。
   读音不像的词更不能纠正：说的是 lock，得分点要求 volatile，就是没答出或答错。
3. 拿不准是识别错误还是真的说错 → 不替用户圆，判 miss，并在 reason 里写出原词，方便用户复核。
4. 你做的每一处纠正都要列进 corrections（from 是识别出的原词，to 是读音对应的词）。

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


KNOWLEDGE_SYSTEM = """你帮用户把一段时间里学过、复习过的面试八股题整理成「知识点清单」，用户会复制去发笔记，越省字越好。
输入是若干道题：【所属章节】题目，以及这道题的得分点（得分点只用来帮你理解考点，不要往清单里抄答案）。

输出格式（严格遵守，纯文本，不要 Markdown、不要编号、不要任何解释）：
- 按主题分块，一块一行，块与块之间空一行；同一主题的题合并成一块，一块通常 2～8 个知识点。
- 每块写成「块标题：知识点；知识点；知识点」，冒号和分号都用中文全角。
- 块标题：只写本块的主题名，几个主题用中文逗号连，如「RocketMQ架构，顺序消息」「HashMap扩容，锁」，不要加「Java并发」这类章节前缀。
- 知识点：把「问的是什么」压成一个考点短语，一般 4～15 个字，像目录条目，不是答案。
  - 一道题通常只写 1 个知识点，题目本身包含几个明显不同的问法时最多拆 2～3 个。
  - 只有关键结论很短（不超过 8 个字）时才放进括号，如「为什么用NameServer（无状态+相互独立）」「@Transactional失效4个原因」；不要在括号里罗列步骤和细节。
- 去掉「请问」「是什么」「有哪些」「如何」这类虚词；英文术语保持原样。

示例：
RocketMQ架构，顺序消息：三特性/优势（异步/解耦/削峰）；核心组件；为什么用NameServer（无状态+相互独立）不用ZooKeeper（强一致）；Topic/队列/消费组关系；全局有序/分区有序；顺序消费一直失败怎么处理

Spring声明式事务：@Transactional如何生效（AOP+代理）；编程式/声明式事务；@Transactional失效4个原因；传播行为（REQUIRES_NEW和NESTED）"""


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
        data = self._chat(cfg, GRADE_SYSTEM, user, json_mode=True, max_tokens=8000)
        try:
            content = data["choices"][0]["message"]["content"]
            result = json.loads(content[content.index("{"): content.rindex("}") + 1])
        except (KeyError, IndexError, ValueError):
            raise GradeError("DeepSeek 返回的内容不是预期的 JSON")
        return self._normalize_grade(result, points, data, cfg)

    def _chat(self, cfg: dict, system: str, user: str, json_mode: bool, max_tokens: int) -> dict:
        # 注意：deepseek-flash 是推理模型，max_tokens 同时包含思考（reasoning_content）和正文，要给足
        payload = {
            "model": cfg["deepseekModel"],
            "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
            "temperature": 0,
            "max_tokens": max_tokens,
        }
        if json_mode:
            payload["response_format"] = {"type": "json_object"}
        req = urllib.request.Request(
            cfg["deepseekBaseUrl"].rstrip("/") + "/chat/completions",
            data=json.dumps(payload, ensure_ascii=False).encode("utf-8"),
            headers={"Content-Type": "application/json", "Authorization": "Bearer " + cfg["deepseekApiKey"]},
        )
        try:
            with urllib.request.urlopen(req, timeout=120) as r:
                return json.loads(r.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:300]
            raise GradeError(f"DeepSeek 返回 {e.code}：{detail}")
        except (urllib.error.URLError, TimeoutError, ValueError) as e:
            raise GradeError(f"连不上 DeepSeek：{e}")

    def knowledge_list(self, body: dict) -> dict:
        """把一段时间学过 / 复习过的题整理成简约的知识点清单（格式见 KNOWLEDGE_SYSTEM）。"""
        cfg = self.settings()
        if not cfg["deepseekApiKey"]:
            raise GradeError(f"还没有配置 DeepSeek API key：在 {self.path} 里填 deepseekApiKey")
        items = [i for i in body.get("items") or [] if isinstance(i, dict)][:120]
        if not items:
            raise GradeError("这段时间没有学过或复习过的题")
        lines = []
        for i in items:
            lines.append(f"【{i.get('path', '')}】{i.get('title', '')}")
            pts = [str(p) for p in i.get("points") or []]
            if pts:
                lines.append("  得分点：" + "｜".join(pts))
        user = f"范围：{body.get('label', '')}，共 {len(items)} 道题。\n\n" + "\n".join(lines)
        data = self._chat(cfg, KNOWLEDGE_SYSTEM, user[:24000], json_mode=False, max_tokens=16000)
        try:
            choice = data["choices"][0]
            text = (choice["message"].get("content") or "").strip()
        except (KeyError, IndexError, AttributeError):
            raise GradeError("DeepSeek 没有返回内容")
        if not text:
            why = "输出长度到了上限（推理模型的思考也算在内）" if choice.get("finish_reason") == "length" else f"finish_reason={choice.get('finish_reason')}"
            raise GradeError(f"DeepSeek 返回了空内容：{why}，可以减少范围后重试")
        text = re.sub(r"^```\w*\n|\n```$", "", text).strip()
        usage = data.get("usage") or {}
        return {"text": text, "model": data.get("model", cfg["deepseekModel"]), "tokens": usage.get("total_tokens")}

    @staticmethod
    def _normalize_grade(result: dict, points: list, data: dict, cfg: dict) -> dict:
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


class AsrError(Exception):
    pass


ASR_WORDS_PATH = ROOT / "asr-words.txt"
EN_TERM = re.compile(r"[A-Za-z][A-Za-z0-9]*(?:[_.\-/][A-Za-z0-9]+)*(?: [A-Z][A-Za-z0-9]*)*")


def load_asr_words(path: Path = ASR_WORDS_PATH) -> tuple[list[str], list[tuple[str, str]]]:
    """asr-words.txt：每行一个热词；「错 => 对」是识别后的固定纠正；# 开头是注释。"""
    hotwords, fixes = [], []
    if path.exists():
        for line in path.read_text(encoding="utf-8-sig").splitlines():
            line = line.split("#", 1)[0].strip()
            if "=>" in line:
                wrong, right = (s.strip() for s in line.split("=>", 1))
                if wrong and right:
                    fixes.append((wrong, right))
            elif line and line not in hotwords:
                hotwords.append(line)
    return hotwords, fixes


def en_terms(text: str) -> list[str]:
    """从题目和得分点里取英文术语（Read View、trx_id、ReentrantLock、RC），用来规整识别结果的大小写和空格。"""
    out = []
    for m in EN_TERM.finditer(text or ""):
        t = m.group(0)
        if len(t) >= 2 and t not in out:
            out.append(t)
    return sorted(out, key=len, reverse=True)


def normalize_transcript(text: str, terms: list[str], fixes: list[tuple[str, str]]) -> str:
    """识别结果后处理：英文术语恢复成得分点里的写法（readview / read view → Read View），再套固定纠正表。"""
    for term in terms:
        # 按分隔符和驼峰拆开：ReentrantLock → Reentrant Lock，能匹配 reentrant lock / reentrantlock
        parts = [w for p in re.split(r"[\s_.\-/]+", term) for w in re.findall(r"[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+", p)]
        if not parts:
            continue
        pattern = r"(?<![A-Za-z0-9])" + r"[\s_.\-/]*".join(re.escape(p) for p in parts) + r"(?![A-Za-z0-9])"
        text = re.sub(pattern, lambda _m, t=term: t, text, flags=re.IGNORECASE)
    for wrong, right in fixes:
        text = text.replace(wrong, right)
    return text


def read_secrets(path: Path) -> dict:
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
        return data if isinstance(data, dict) else {}
    except (ValueError, OSError):
        return {}


LLM_FIELDS = ("preset", "baseUrl", "model", "apiKey")
_secrets_lock = threading.Lock()


def read_llm_settings(path: Path) -> dict:
    """前端「模型配置」存在 secrets.json 的 llm 字段里，换端口、换浏览器都不丢。"""
    llm = read_secrets(path).get("llm")
    return {k: str(llm.get(k, "")) for k in LLM_FIELDS if isinstance(llm, dict) and isinstance(llm.get(k), str)}


def write_llm_settings(path: Path, body: dict) -> dict:
    llm = {k: str(body[k]).strip() for k in LLM_FIELDS if isinstance(body.get(k), str)}
    with _secrets_lock:
        data = read_secrets(path)
        if llm.get("apiKey"):
            data["llm"] = llm
        else:
            data.pop("llm", None)  # 清空 Key（或不记住）时一并删除
        tmp = path.with_name(path.name + ".tmp")
        tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp, path)
    return {"ok": True, "saved": bool(llm.get("apiKey"))}


class WebSocket:
    """够用的 WebSocket 客户端（RFC 6455，只用标准库）：握手、带掩码发送、收文本帧、回 pong。"""

    def __init__(self, url: str, headers: dict, timeout: float = 15) -> None:
        u = urlparse(url)
        port = u.port or (443 if u.scheme == "wss" else 80)
        sock = socket.create_connection((u.hostname, port), timeout=timeout)
        if u.scheme == "wss":
            sock = ssl.create_default_context().wrap_socket(sock, server_hostname=u.hostname)
        self.sock = sock
        self.send_lock = threading.Lock()
        key = base64.b64encode(os.urandom(16)).decode()
        lines = [f"GET {u.path or '/'}{'?' + u.query if u.query else ''} HTTP/1.1", f"Host: {u.netloc}",
                 "Upgrade: websocket", "Connection: Upgrade", f"Sec-WebSocket-Key: {key}", "Sec-WebSocket-Version: 13"]
        lines += [f"{k}: {v}" for k, v in headers.items()]
        sock.sendall(("\r\n".join(lines) + "\r\n\r\n").encode())
        resp = b""
        while b"\r\n\r\n" not in resp:
            chunk = sock.recv(4096)
            if not chunk:
                break
            resp += chunk
        head, _, rest = resp.partition(b"\r\n\r\n")
        status = head.split(b"\r\n", 1)[0].decode("latin-1")
        if " 101 " not in status + " ":
            raise AsrError(f"连接识别服务失败：{status} {rest[:200].decode('utf-8', 'replace')}")
        self.buf = rest

    def _recv_exact(self, n: int) -> bytes:
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise AsrError("识别服务断开了连接")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def _send_frame(self, opcode: int, data: bytes) -> None:
        n = len(data)
        head = bytes([0x80 | opcode])
        if n < 126:
            head += bytes([0x80 | n])
        elif n < 65536:
            head += bytes([0x80 | 126]) + n.to_bytes(2, "big")
        else:
            head += bytes([0x80 | 127]) + n.to_bytes(8, "big")
        mask = os.urandom(4)
        masked = bytes(b ^ mask[i % 4] for i, b in enumerate(data)) if n < 4096 else _xor_mask(data, mask)
        with self.send_lock:
            self.sock.sendall(head + mask + masked)

    def send_text(self, obj: dict) -> None:
        self._send_frame(0x1, json.dumps(obj, ensure_ascii=False).encode("utf-8"))

    def send_binary(self, data: bytes) -> None:
        self._send_frame(0x2, data)

    def recv_text(self) -> str | None:
        """返回下一条文本消息；对方关闭连接时返回 None。"""
        parts, opcode = [], None
        while True:
            b1, b2 = self._recv_exact(2)
            op, fin, n = b1 & 0x0F, b1 & 0x80, b2 & 0x7F
            if n == 126:
                n = int.from_bytes(self._recv_exact(2), "big")
            elif n == 127:
                n = int.from_bytes(self._recv_exact(8), "big")
            mask = self._recv_exact(4) if b2 & 0x80 else None
            data = self._recv_exact(n)
            if mask:
                data = _xor_mask(data, mask)
            if op == 0x8:
                return None
            if op == 0x9:
                self._send_frame(0xA, data)
                continue
            if op == 0xA:
                continue
            if op in (0x1, 0x2):
                opcode, parts = op, [data]
            elif op == 0x0:
                parts.append(data)
            if fin and opcode is not None:
                return b"".join(parts).decode("utf-8", "replace")

    def close(self) -> None:
        try:
            self._send_frame(0x8, b"")
        except (OSError, AsrError):
            pass
        try:
            self.sock.close()
        except OSError:
            pass


def _xor_mask(data: bytes, mask: bytes) -> bytes:
    n = len(data)
    key = int.from_bytes((mask * (n // 4 + 1))[:n], "big")
    return (int.from_bytes(data, "big") ^ key).to_bytes(n, "big")


class AsrSession:
    """一次录音 = 一个 fun-asr-realtime 任务：浏览器边录边把 16k PCM 推过来，这里转发给云端，随时可取当前文字。"""

    def __init__(self, ws: WebSocket, task_id: str, context: str) -> None:
        self.ws, self.task_id, self.context = ws, task_id, context
        self.sentences: dict[int, str] = {}
        self.started, self.finished = threading.Event(), threading.Event()
        self.error = ""
        self.seconds = 0
        self.touched = time.time()
        threading.Thread(target=self._reader, daemon=True).start()

    def _reader(self) -> None:
        try:
            while True:
                raw = self.ws.recv_text()
                if raw is None:
                    if not self.finished.is_set():
                        self.error = self.error or "识别服务提前关闭了连接"
                    break
                msg = json.loads(raw)
                header, payload = msg.get("header") or {}, msg.get("payload") or {}
                event = header.get("event")
                if event == "task-started":
                    self.started.set()
                elif event == "result-generated":
                    s = (payload.get("output") or {}).get("sentence") or {}
                    if s.get("heartbeat"):
                        continue
                    self.sentences[int(s.get("sentence_id") or 0)] = s.get("text") or ""
                    if s.get("sentence_end"):
                        self.seconds = max(self.seconds, int(((payload.get("usage") or {}).get("duration")) or 0))
                elif event == "task-finished":
                    break
                elif event == "task-failed":
                    self.error = f"{header.get('error_code', '')}：{header.get('error_message', '')}"
                    break
        except (OSError, ValueError, AsrError) as e:
            if not self.finished.is_set():
                self.error = self.error or f"识别连接出错：{e}"
        finally:
            self.started.set()
            self.finished.set()
            self.ws.close()

    def text(self) -> str:
        return "".join(self.sentences[k] for k in sorted(self.sentences))

    def feed(self, pcm: bytes) -> None:
        self.touched = time.time()
        if self.error:
            raise AsrError(self.error)
        if pcm and not self.finished.is_set():
            for i in range(0, len(pcm), 32000):  # 一帧最多 1 秒音频
                self.ws.send_binary(pcm[i:i + 32000])

    def finish(self, timeout: float = 20) -> str:
        if not self.finished.is_set():
            try:
                self.ws.send_text({"header": {"action": "finish-task", "task_id": self.task_id, "streaming": "duplex"},
                                   "payload": {"input": {}}})
            except (OSError, AsrError):
                pass
            self.finished.wait(timeout)
        if self.error:
            raise AsrError(self.error)
        return self.text()

    def cancel(self) -> None:
        self.finished.set()
        self.ws.close()


class Asr:
    """阿里云百炼 fun-asr-realtime 语音识别。密钥和 DeepSeek 一样放在 secrets.json，每次都重新读。

    - 每道题把题目和得分点作为「上下文增强」传给模型（上限 400 字）；
    - asr-words.txt 里的术语同步成云端「预编译热词表」，内容变了自动更新（两次更新至少隔 5 分钟）；
    - 识别结果再做英文术语大小写规整和固定纠正（normalize_transcript）。
    """

    DEFAULTS = {
        "dashscopeApiKey": "",
        "asrModel": "fun-asr-realtime",
        "dashscopeWsUrl": "wss://dashscope.aliyuncs.com/api-ws/v1/inference",
        "dashscopeHttpUrl": "https://dashscope.aliyuncs.com/api/v1/services/audio/asr/customization",
    }

    def __init__(self, secrets_path: Path) -> None:
        self.path = secrets_path
        self.vocab_path = secrets_path.with_name("asr-vocab.json")  # 云端热词表的 id 和内容指纹（本机状态，不进 git）
        self.sessions: dict[str, AsrSession] = {}
        self.lock = threading.Lock()
        self.vocab_lock = threading.Lock()
        self.vocab_error = ""
        threading.Thread(target=self._reaper, daemon=True).start()

    def settings(self) -> dict:
        cfg = dict(self.DEFAULTS)
        cfg.update({k: v for k, v in read_secrets(self.path).items() if k in self.DEFAULTS and v})
        cfg["dashscopeApiKey"] = (cfg["dashscopeApiKey"] or os.environ.get("DASHSCOPE_API_KEY", "")).strip()
        return cfg

    def status(self) -> dict:
        cfg = self.settings()
        vocab = read_secrets(self.vocab_path)
        hotwords, fixes = load_asr_words()
        return {"configured": bool(cfg["dashscopeApiKey"]), "model": cfg["asrModel"], "secretsFile": str(self.path),
                "hotwords": len(hotwords), "fixes": len(fixes), "vocabularyId": vocab.get("vocabulary_id", ""),
                "vocabError": self.vocab_error}

    # ---- 热词表 ----
    @staticmethod
    def _vocab_items(words: list[str]) -> list[dict]:
        items = []
        for w in words:
            ascii_only = all(ord(c) < 128 for c in w)
            if (ascii_only and len(w.split()) > 7) or (not ascii_only and len(w) > 15):
                continue  # 超出热词长度限制
            items.append({"text": w, "weight": 4, "lang": "en" if ascii_only else "zh"})
        return items[:2000]

    def _customization(self, cfg: dict, body: dict) -> dict:
        req = urllib.request.Request(
            cfg["dashscopeHttpUrl"], data=json.dumps({"model": "speech-biasing", "input": body}, ensure_ascii=False).encode("utf-8"),
            headers={"Content-Type": "application/json", "Authorization": "Bearer " + cfg["dashscopeApiKey"]},
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as r:
                return json.loads(r.read().decode("utf-8")).get("output") or {}
        except urllib.error.HTTPError as e:
            raise AsrError(f"热词表接口返回 {e.code}：{e.read().decode('utf-8', 'replace')[:300]}")
        except (urllib.error.URLError, TimeoutError, ValueError) as e:
            raise AsrError(f"热词表接口调用失败：{e}")

    def sync_vocabulary(self, cfg: dict) -> None:
        """asr-words.txt 和云端热词表不一致时创建或更新（在后台线程里跑，失败不影响识别）。"""
        if not self.vocab_lock.acquire(blocking=False):
            return
        try:
            hotwords, _ = load_asr_words()
            items = self._vocab_items(hotwords)
            digest = hashlib.sha1(json.dumps([cfg["asrModel"], items], ensure_ascii=False).encode("utf-8")).hexdigest()
            state = read_secrets(self.vocab_path)
            if state.get("digest") == digest and state.get("vocabulary_id"):
                return
            if not items:
                return
            vid = state.get("vocabulary_id")
            if vid and state.get("target_model") == cfg["asrModel"]:
                if time.time() - float(state.get("updated") or 0) < 300:
                    return  # 官方要求两次更新至少间隔 5 分钟，下次再同步
                self._customization(cfg, {"action": "update_vocabulary", "vocabulary_id": vid, "vocabulary": items})
            else:
                vid = self._customization(cfg, {"action": "create_vocabulary", "target_model": cfg["asrModel"],
                                                "prefix": "offerlib", "vocabulary": items}).get("vocabulary_id")
                if not vid:
                    raise AsrError("创建热词表没有返回 vocabulary_id")
            self.vocab_path.write_text(json.dumps({"vocabulary_id": vid, "target_model": cfg["asrModel"], "digest": digest,
                                                  "updated": time.time(), "count": len(items)}, ensure_ascii=False, indent=2),
                                      encoding="utf-8")
            self.vocab_error = ""
        except AsrError as e:
            self.vocab_error = str(e)
        finally:
            self.vocab_lock.release()

    # ---- 一次录音 ----
    def start(self, title: str, points: list[str]) -> dict:
        cfg = self.settings()
        if not cfg["dashscopeApiKey"]:
            raise AsrError(f"还没有配置阿里云百炼 API key：在 {self.path} 里填 dashscopeApiKey")
        threading.Thread(target=self.sync_vocabulary, args=(cfg,), daemon=True).start()
        state = read_secrets(self.vocab_path)
        context = "\n".join([title, *points])
        params = {"format": "pcm", "sample_rate": 16000, "max_sentence_silence": 2000}
        if state.get("vocabulary_id") and state.get("target_model") == cfg["asrModel"]:
            params["vocabulary_id"] = state["vocabulary_id"]
        task_id = uuid.uuid4().hex
        try:
            ws = WebSocket(cfg["dashscopeWsUrl"], {"Authorization": "Bearer " + cfg["dashscopeApiKey"]})
            session = AsrSession(ws, task_id, context)
            ws.send_text({
                "header": {"action": "run-task", "task_id": task_id, "streaming": "duplex"},
                "payload": {"task_group": "audio", "task": "asr", "function": "recognition", "model": cfg["asrModel"],
                            "parameters": params,
                            "input": {"context": [{"role": "user", "content": [{"type": "input_text", "text": context[:400]}]}]}},
            })
        except (OSError, ssl.SSLError) as e:
            raise AsrError(f"连不上识别服务：{e}")
        if not session.started.wait(10) or session.error:
            session.cancel()
            raise AsrError(session.error or "识别服务没有响应")
        if session.finished.is_set():
            raise AsrError(session.error or "识别任务启动后立即结束了")
        with self.lock:
            self.sessions[task_id] = session
        return {"id": task_id}

    def _get(self, sid: str) -> AsrSession:
        with self.lock:
            s = self.sessions.get(sid)
        if not s:
            raise AsrError("录音会话已失效，请重新开始录音")
        return s

    @staticmethod
    def _normalize(s: AsrSession, raw: str) -> str:
        hotwords, fixes = load_asr_words()
        terms = sorted(dict.fromkeys(en_terms(s.context) + [w for w in hotwords if w.isascii()]), key=len, reverse=True)
        return normalize_transcript(raw, terms, fixes)

    def feed(self, sid: str, pcm: bytes) -> dict:
        s = self._get(sid)
        s.feed(pcm)
        return {"text": self._normalize(s, s.text())}

    def stop(self, sid: str) -> dict:
        s = self._get(sid)
        try:
            raw = s.finish()
        finally:
            with self.lock:
                self.sessions.pop(sid, None)
        return {"text": self._normalize(s, raw), "raw": raw, "seconds": s.seconds}

    def cancel(self, sid: str) -> dict:
        with self.lock:
            s = self.sessions.pop(sid, None)
        if s:
            s.cancel()
        return {"ok": True}

    def _reaper(self) -> None:
        while True:
            time.sleep(30)
            with self.lock:
                stale = [k for k, s in self.sessions.items() if time.time() - s.touched > 120]
                dead = [self.sessions.pop(k) for k in stale]
            for s in dead:
                s.cancel()


GRADED = {"✅", "🟡", "❌"}
ALL_STATUS_RE = re.compile("✅|🟡|❌|⏳|⏸|📝")
Q_HEAD_RE = re.compile(r"^#####\s+(\S+)\s+(.*)$")
POST_HEAD_RE = re.compile(r"^##\s+(.*)$")
POST_ITEM_RE = re.compile(r"^\d+\.\s+")
POST_ID_RE = re.compile(r"\]\([^)]*#([^)\s]+)\)")


def parse_for_activity(knowledge: str, posts: str) -> dict:
    """只取活动日志需要的：每道题的状态和复习行数，每篇帖子引用的题号。"""
    questions, cur = {}, None
    for line in knowledge.replace("\r", "").split("\n"):
        m = Q_HEAD_RE.match(line)
        if m:
            cur = questions.setdefault(m.group(1), {"status": "", "reviews": 0})
            continue
        if line.startswith("#"):
            cur = None
        elif cur is not None and line.startswith("- 状态："):
            found = ALL_STATUS_RE.findall(line)
            cur["status"] = found[-1] if found else ""
        elif cur is not None and line.startswith("- 复习："):
            cur["reviews"] += 1
    post_map, title = {}, None
    for line in posts.replace("\r", "").split("\n"):
        m = POST_HEAD_RE.match(line)
        if m:
            title = m.group(1).strip()
            post_map.setdefault(title, [])
        elif title and POST_ITEM_RE.match(line):
            for qid in POST_ID_RE.findall(line):
                qid = unquote(qid)
                if qid not in post_map[title]:
                    post_map[title].append(qid)
    return {"questions": questions, "posts": post_map}


def diff_activity(prev: dict, cur: dict, date: str, at: str) -> list[dict]:
    """两次快照之间发生了什么：新帖子、新题、首次批改（状态从未批改变成 ✅🟡❌）。"""
    events = []
    for title, ids in cur["posts"].items():
        if title not in prev["posts"]:
            events.append({"date": date, "at": at, "type": "post", "title": title, "ids": ids})
    for qid, q in cur["questions"].items():
        old = prev["questions"].get(qid)
        if old is None:
            events.append({"date": date, "at": at, "type": "question", "id": qid, "status": q["status"]})
        was = old["status"] if old else ""
        if q["status"] in GRADED and was not in GRADED:
            events.append({"date": date, "at": at, "type": "graded", "id": qid, "from": was, "to": q["status"]})
    return events


class ActivityLog:
    """OfferForge 自己记的活动日志（activity.json，不进 git）：md 里没有日期的事——导入了哪篇面经、新增了哪些题、
    哪些题第一次被批改——靠定时对比两份 Markdown 的快照发现，日期取文件的修改时间。复习有日期，直接读 md，不在这里记。"""

    POLL_SECONDS = 15

    def __init__(self, library: Library, path: Path = ROOT / "activity.json") -> None:
        self.library = library
        self.path = path
        self.lock = threading.Lock()
        self.data = read_secrets(path) or {}
        self.data.setdefault("events", [])
        self.seen_version = ""
        self.check()
        threading.Thread(target=self._loop, daemon=True).start()

    def _loop(self) -> None:
        while True:
            time.sleep(self.POLL_SECONDS)
            try:
                self.check()
            except Exception as e:  # 后台线程不能因为一次读文件失败就退出
                sys.stderr.write(f"[活动日志] 检查失败：{e}\n")

    def check(self) -> None:
        version = self.library.version()
        if version == self.seen_version:
            return
        with self.lock:
            try:
                texts = {k: p.read_text(encoding="utf-8-sig") for k, p in self.library.files.items()}
                mtime = max(p.stat().st_mtime for p in self.library.files.values())
            except (OSError, UnicodeDecodeError):
                return
            cur = parse_for_activity(texts["knowledge"], texts["posts"])
            prev = self.data.get("snapshot")
            changed = prev != cur
            if prev:
                when = datetime.fromtimestamp(mtime)
                new = diff_activity(prev, cur, when.strftime("%Y-%m-%d"), when.isoformat(timespec="seconds"))
                self.data["events"].extend(new)
            else:
                self.data["since"] = datetime.now().isoformat(timespec="seconds")  # 第一次运行只记基线
            self.data["snapshot"] = cur
            self.seen_version = version
            if changed or not prev:
                self._save()

    def _save(self) -> None:
        fd, tmp = tempfile.mkstemp(dir=str(self.path.parent), prefix=".activity-", suffix=".json")
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(self.data, f, ensure_ascii=False, indent=1)
        os.replace(tmp, self.path)

    def payload(self) -> dict:
        self.check()
        with self.lock:
            return {"since": self.data.get("since", ""), "events": list(self.data["events"])}


PROJECTS_PATH = ROOT / "projects.json"
ASSET_EXTS = {".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg", ".html"}
ASSET_SKIP_DIRS = {"walkthrough", "node_modules", ".git"}


class Projects:
    """读取 projects.json 里登记的项目学习文档（只读）。"""

    def __init__(self, items: list[dict] | None = None) -> None:
        if items is None:
            items = json.loads(PROJECTS_PATH.read_text(encoding="utf-8-sig")) if PROJECTS_PATH.exists() else []
        self.items = items
        self.by_id = {p["id"]: p for p in items}

    def md_files(self, project: dict) -> list[Path]:
        root = Path(project["root"])
        if not root.is_dir():
            return []
        base = root.resolve()
        files = set(root.glob("*.md"))
        sources = [project.get(key) for key in ("layers", "sections")]
        for source in (item for group in sources if isinstance(group, list) for item in group):
            if isinstance(source, dict) and isinstance(source.get("file"), str):
                files.add(root / source["file"])
        return sorted(file for file in files if file.suffix.lower() == ".md" and file.is_file()
                      and file.is_relative_to(root) and base in file.resolve().parents)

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
            files[f.relative_to(root).as_posix()] = f.read_text(encoding="utf-8-sig")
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

    def page(self, pid: str, index: str) -> Path | None:
        """projects.json 里 pages 登记的独立 HTML（可在项目目录之外，只认登记过的文件）。"""
        project = self.by_id.get(pid)
        if not project or not index.isdigit():
            return None
        pages = project.get("pages") or []
        i = int(index)
        if i >= len(pages):
            return None
        target = Path(pages[i]["file"])
        if not target.is_file() or target.suffix.lower() != ".html":
            return None
        return target



WORKSPACE_ROUTES = {"/api/workspace", "/api/file", "/api/list", "/api/tree"}
WORKSPACE_BODY_LIMIT = 32 * 1024 * 1024
WINDOWS_DEVICE = re.compile(r"^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)", re.IGNORECASE)


def workspace_path(root: Path, rel, allow_root: bool = False) -> Path:
    if not isinstance(rel, str) or "\x00" in rel:
        raise ReviewError(HTTPStatus.BAD_REQUEST, "无效的工作区路径")
    if rel.startswith(("/", "\\")) or "\\" in rel or ":" in rel:
        raise ReviewError(HTTPStatus.FORBIDDEN, "路径必须在工作区中")
    parts = Path(rel).parts
    if any(part in ("..",) or part.casefold() == ".git" or part.endswith((".", " "))
           or WINDOWS_DEVICE.match(part) for part in parts):
        raise ReviewError(HTTPStatus.FORBIDDEN, "路径必须在工作区中")
    try:
        target = root.joinpath(*parts).resolve()
        resolved = target.relative_to(root)
    except (OSError, RuntimeError, ValueError):
        raise ReviewError(HTTPStatus.FORBIDDEN, "路径必须在工作区中")
    if any(part.casefold() == ".git" for part in resolved.parts) or (target == root and not allow_root):
        raise ReviewError(HTTPStatus.FORBIDDEN, "路径必须在工作区中")
    return target


def atomic_workspace_write(target: Path, data: bytes) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".offerlib-", suffix=".tmp", dir=target.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
        os.replace(tmp, target)
    finally:
        Path(tmp).unlink(missing_ok=True)


def workspace_tree(root: Path, rel: str) -> list[dict]:
    target = workspace_path(root, rel, allow_root=True)
    if any(part.startswith(".") for part in (*Path(rel).parts, *target.relative_to(root).parts)):
        return []
    files = []
    for directory, folders, names in os.walk(target):
        parent = Path(directory)

        def allowed(name: str) -> bool:
            candidate = parent / name
            if name.startswith(".") or candidate.is_symlink():
                return False
            try:
                return workspace_path(root, candidate.relative_to(root).as_posix()) == candidate
            except ReviewError:
                return False

        folders[:] = sorted(name for name in folders if allowed(name))
        for name in sorted(names):
            file = parent / name
            if file.suffix.lower() != ".md" or not allowed(name) or not file.is_file():
                continue
            data = file.read_bytes()
            files.append({"relPath": file.relative_to(target).as_posix(), "repoPath": file.relative_to(root).as_posix(),
                          "name": name, "sha": hashlib.sha256(data).hexdigest(), "size": len(data)})
    return files


def make_handler(library: Library, projects: Projects, writer: ReviewWriter, grader: Grader, asr: Asr,
                 activity: ActivityLog, git_sync: GitSyncManager, shutdown_fn):
    repo_root = (git_sync.repo or library.notes_dir).resolve()

    def manifest():
        target = workspace_path(repo_root, "workspace.json")
        if not target.is_file():
            return None
        value = json.loads(target.read_text(encoding="utf-8-sig"))
        if not isinstance(value, dict):
            raise ValueError("workspace.json 必须是 JSON 对象")
        return value

    def portable_path(value: str) -> str:
        path = Path(value).resolve()
        return path.relative_to(repo_root).as_posix() if path.is_relative_to(repo_root) else str(path)

    def workspace():
        config = manifest()
        if config is not None:
            return config
        registered = [] if projects is None else [
            dict(project, root=portable_path(project["root"]),
                 **({"pages": [dict(page, file=portable_path(page["file"])) for page in project["pages"]]}
                    if project.get("pages") else {}))
            for project in projects.items
        ]
        paths = {key: portable_path(path) for key, path in library.files.items()}
        knowledge = Path(paths["knowledge"])
        root = knowledge.parent
        if root.name == "面经" and root.parent.name == "题库":
            root = root.parent
        return {
            "schemaVersion": 1, "name": repo_root.name or "OfferForge",
            "modules": {"questions": True, "projects": True, "diary": True},
            "paths": {**paths,
                      "profiles": "profile/projects.json", "diaryState": "diary/lens-state.json",
                      "diaryEntriesDir": "diary/entries", "activity": "meta/activity.json"},
            "projects": registered,
            "library": {"root": "" if root == Path(".") else root.as_posix(), "defaultReviewable": False,
                        "reviewRules": {knowledge.relative_to(root).as_posix(): True}},
        }

    def active_projects():
        existing = {p["id"]: p for p in projects.items} if projects is not None else {}
        try:
            config = manifest()
        except (OSError, ValueError, ReviewError):
            return Projects(list(existing.values()))
        registered = (config or {}).get("projects")
        for item in registered if isinstance(registered, list) else []:
            if not isinstance(item, dict) or not isinstance(item.get("id"), str):
                continue
            legacy = existing.get(item["id"])
            try:
                root = Path(item.get("root", ""))
                if root.is_absolute() and legacy and root.resolve() == Path(legacy["root"]).resolve():
                    resolved = root.resolve()
                else:
                    resolved = workspace_path(repo_root, item.get("root"), allow_root=True)
                pages = []
                for page in item.get("pages") or []:
                    file = Path(page["file"])
                    if file.is_absolute() and legacy and any(
                        file.resolve() == Path(entry["file"]).resolve() for entry in (legacy.get("pages") or [])
                    ):
                        absolute = file.resolve()
                    else:
                        absolute = workspace_path(repo_root, page["file"])
                    pages.append(dict(page, file=str(absolute)))
            except (KeyError, OSError, ReviewError, TypeError, ValueError):
                continue
            existing[item["id"]] = dict(item, root=str(resolved), pages=pages)
        return Projects(list(existing.values()))

    class Handler(BaseHTTPRequestHandler):
        server_version = "OfferForge/1.0"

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
            actions = {"/api/review": writer.append, "/api/review/undo": writer.undo, "/api/grade": None, "/api/summary/points": None}
            sync_actions = {"/api/sync/pull": git_sync.pull_latest, "/api/sync/push": git_sync.sync_push,
                            "/api/sync/flush": git_sync.sync_push}
            if (path not in actions and path not in sync_actions and path not in {"/api/shutdown", "/api/workspace", "/api/file", "/api/llm-settings"}
                    and not path.startswith("/api/asr/")):
                return self.send_error(HTTPStatus.NOT_FOUND)
            # 防止其他网页跨站写入：要求自定义请求头（跨站请求会先被预检拦下），并核对 Origin
            origin = self.headers.get("Origin")
            host = self.headers.get("Host", "")
            if self.headers.get("X-OfferForge") != "1" and self.headers.get("X-OfferLib") != "1" or (origin and urlparse(origin).netloc != host):
                self.send_json_status(HTTPStatus.FORBIDDEN, {"error": "拒绝跨站写入"})
                # Windows can reset the socket on close if a rejected request still has unread bytes.
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    if 0 < length <= 64 * 1024:
                        self.connection.settimeout(1)
                        self.rfile.read(length)
                except (OSError, ValueError):
                    pass
                return
            if path in WORKSPACE_ROUTES:
                return self.write_workspace(path)
            if path == "/api/llm-settings":
                try:
                    length = int(self.headers.get("Content-Length", "0"))
                    body = json.loads(self.rfile.read(min(length, 64 * 1024)).decode("utf-8"))
                    if not isinstance(body, dict):
                        raise ValueError("请求体必须为 JSON 对象")
                    return self.send_json(write_llm_settings(grader.path, body))
                except (ValueError, OSError) as ex:
                    return self.send_json_status(HTTPStatus.BAD_REQUEST, {"error": str(ex)})
            if path.startswith("/api/asr/"):
                return self.handle_asr(path, {k: v[0] for k, v in parse_qs(urlparse(self.path).query).items()})
            if path in sync_actions:
                result = sync_actions[path]()
                return self.send_json(dict(result, version=library.version(), status=git_sync.status()))
            if path == "/api/shutdown":
                git_sync.stop()
                flushed = git_sync.flush()
                try:
                    return self.send_json({"ok": True, "flushed": flushed["ok"], "message": flushed["message"]})
                finally:
                    threading.Timer(0.1, shutdown_fn).start()
            try:
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(min(length, 1024 * 1024)).decode("utf-8"))
                if path == "/api/grade":
                    return self.send_json(grader.grade(body))
                if path == "/api/summary/points":
                    return self.send_json(grader.knowledge_list(body))
                if not isinstance(body, dict):
                    raise ValueError("请求体必须为 JSON 对象")
                with git_sync.lock:
                    if git_sync.stopped.is_set():
                        return self.send_json_status(HTTPStatus.SERVICE_UNAVAILABLE, {"error": "OfferForge 正在关闭"})
                    if "file" in body:
                        file = workspace_path(repo_root, body["file"])
                        if Path(body["file"]).suffix.lower() != ".md" or file.suffix.lower() != ".md":
                            raise ReviewError(HTTPStatus.BAD_REQUEST, "复习文件必须是 Markdown")
                        if not file.is_file():
                            raise ReviewError(HTTPStatus.NOT_FOUND, "找不到复习文件")
                        actions[path](body, file)
                    else:
                        actions[path](body)
                    git_sync.notify_review_write()
            except GradeError as e:
                return self.send_json_status(HTTPStatus.BAD_GATEWAY, {"error": str(e)})
            except ReviewError as e:
                return self.send_json_status(e.status, {"error": str(e)})
            except (ValueError, json.JSONDecodeError):
                return self.send_json_status(HTTPStatus.BAD_REQUEST, {"error": "请求格式不对"})
            except OSError as e:
                return self.send_json_status(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"写入失败：{e}"})
            return self.send_json({"ok": True, "version": library.version()})

        def write_workspace(self, route: str) -> None:
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length > WORKSPACE_BODY_LIMIT:
                    return self.send_json_status(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"error": "工作区文件过大"})
                if length <= 0:
                    raise ValueError("请求体为空")
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                if not isinstance(body, dict):
                    raise ValueError("请求体必须为 JSON 对象")
                with git_sync.lock:
                    if git_sync.stopped.is_set():
                        return self.send_json_status(HTTPStatus.SERVICE_UNAVAILABLE, {"error": "OfferForge 正在关闭"})
                    if route == "/api/workspace":
                        target = workspace_path(repo_root, "workspace.json")
                        data = (json.dumps(body, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
                    else:
                        target = workspace_path(repo_root, body.get("path"))
                        if not isinstance(body.get("text"), str):
                            raise ValueError("text 必须为字符串")
                        data = body["text"].encode("utf-8")
                        expected = body.get("expectedSha")
                        if target.is_dir():
                            raise ValueError("路径指向目录")
                        if expected is not None and not isinstance(expected, str):
                            raise ValueError("expectedSha 必须为字符串")
                        if expected is not None:
                            current = hashlib.sha256(target.read_bytes()).hexdigest() if target.is_file() else ""
                            if current != expected:
                                return self.send_json_status(HTTPStatus.CONFLICT, {"error": "文件已更新"})
                    atomic_workspace_write(target, data)
                    git_sync.notify_review_write()
            except ReviewError as e:
                return self.send_json_status(e.status, {"error": str(e)})
            except ValueError as e:
                return self.send_json_status(HTTPStatus.BAD_REQUEST, {"error": str(e)})
            except OSError as e:
                return self.send_json_status(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"写入失败：{e}"})
            return self.send_json({"ok": True, "sha": hashlib.sha256(data).hexdigest(), "size": len(data)})

        def read_workspace(self, route: str, query: dict) -> None:
            try:
                if route == "/api/workspace":
                    target = workspace_path(repo_root, "workspace.json")
                    if target.is_file():
                        return self.send_file(target)
                    return self.send_json(workspace())
                if route == "/api/tree":
                    return self.send_json({"files": workspace_tree(repo_root, query.get("path", ""))})
                rel = query.get("path", "" if route == "/api/list" else None)
                target = workspace_path(repo_root, rel, allow_root=route == "/api/list")
                if route == "/api/file" and target.is_file():
                    data = target.read_bytes()
                    return self.send_json({"path": Path(rel).as_posix(), "text": data.decode("utf-8"),
                                           "sha": hashlib.sha256(data).hexdigest(), "size": len(data)})
                if route == "/api/list" and target.is_dir():
                    entries = []
                    for child in sorted(target.iterdir(), key=lambda entry: entry.name.casefold()):
                        path = (Path(rel) / child.name).as_posix()
                        try:
                            child = workspace_path(repo_root, path)
                        except ReviewError:
                            continue
                        if child.is_dir():
                            entries.append({"name": Path(path).name, "path": path, "type": "dir", "size": 0})
                        elif child.is_file():
                            entries.append({"name": Path(path).name, "path": path, "type": "file", "size": child.stat().st_size})
                    return self.send_json({"entries": entries})
                return self.send_json_status(HTTPStatus.NOT_FOUND, {"error": "找不到工作区文件"})
            except ReviewError as e:
                return self.send_json_status(e.status, {"error": str(e)})
            except FileNotFoundError:
                return self.send_json_status(HTTPStatus.NOT_FOUND, {"error": "找不到工作区文件"})
            except (OSError, ValueError) as e:
                return self.send_json_status(HTTPStatus.INTERNAL_SERVER_ERROR, {"error": f"读取失败：{e}"})

        def handle_asr(self, path: str, query: dict) -> None:
            """录音会话：start（题目 + 得分点）→ 多次 chunk（16k 16bit 单声道 PCM 原始字节）→ stop 取最终文字。"""
            try:
                length = int(self.headers.get("Content-Length", "0"))
                if length > 4 * 1024 * 1024:
                    return self.send_json_status(HTTPStatus.REQUEST_ENTITY_TOO_LARGE, {"error": "音频分块太大"})
                data = self.rfile.read(length)
                if path == "/api/asr/chunk":
                    return self.send_json(asr.feed(query.get("id", ""), data))
                body = json.loads(data.decode("utf-8") or "{}")
                if path == "/api/asr/start":
                    return self.send_json(asr.start(str(body.get("title") or ""), [str(p) for p in body.get("points") or []]))
                if path == "/api/asr/stop":
                    return self.send_json(asr.stop(str(body.get("id") or "")))
                if path == "/api/asr/cancel":
                    return self.send_json(asr.cancel(str(body.get("id") or "")))
                return self.send_error(HTTPStatus.NOT_FOUND)
            except AsrError as e:
                return self.send_json_status(HTTPStatus.BAD_GATEWAY, {"error": str(e)})
            except (ValueError, json.JSONDecodeError):
                return self.send_json_status(HTTPStatus.BAD_REQUEST, {"error": "请求格式不对"})

        def do_GET(self) -> None:  # noqa: N802
            url = urlparse(self.path)
            path = unquote(url.path)
            query = {k: v[0] for k, v in parse_qs(url.query).items()}
            if path in WORKSPACE_ROUTES:
                return self.read_workspace(path, query)
            if path == "/api/data":
                return self.send_json(library.snapshot())
            if path == "/api/grade/status":
                return self.send_json(grader.status())
            if path == "/api/llm-settings":
                # 含密钥：要求自定义请求头（跨站读取会被预检拦下），且只认本机地址的 Host（防 DNS 重绑定）
                host = self.headers.get("Host", "").rsplit(":", 1)[0].strip("[]")
                if self.headers.get("X-OfferForge") != "1" or host not in {"127.0.0.1", "localhost", "::1"}:
                    return self.send_json_status(HTTPStatus.FORBIDDEN, {"error": "拒绝跨站读取"})
                return self.send_json(read_llm_settings(grader.path))
            if path == "/api/activity":
                return self.send_json(activity.payload())
            if path == "/api/asr/status":
                return self.send_json(asr.status())
            if path == "/api/health":
                return self.send_json({"app": "OfferForge", "legacyApp": "OfferLib", "pid": os.getpid()})
            if path == "/api/sync/status":
                return self.send_json(git_sync.status())
            if path == "/api/version":
                return self.send_json({"version": library.version() + "||" + projects.version()})
            if path == "/api/projects":
                return self.send_json({"projects": active_projects().listing()})
            if path == "/api/project":
                data = active_projects().load(query.get("id", ""))
                if data is None:
                    return self.send_error(HTTPStatus.NOT_FOUND)
                return self.send_json(data)
            if path == "/api/project-asset":
                project_id, rel = query.get("id", ""), query.get("path", "")
                target = active_projects().asset(project_id, rel)
                if target is None:
                    return self.send_error(HTTPStatus.NOT_FOUND)
                sandbox = target.suffix.lower() in {".html", ".svg"} and (
                    projects is None or target != projects.asset(project_id, rel))
                return self.send_file(target, cache=True, sandbox=sandbox)
            if path == "/api/project-page":
                project_id, index = query.get("id", ""), query.get("i", "")
                target = active_projects().page(project_id, index)
                if target is None:
                    return self.send_error(HTTPStatus.NOT_FOUND)
                legacy = projects.page(project_id, index) if projects is not None else None
                return self.send_file(target, sandbox=legacy is None or target.resolve() != legacy.resolve())
            if path == "/api" or path.startswith("/api/"):
                return self.send_error(HTTPStatus.NOT_FOUND)
            self.serve_static(path)

        def serve_static(self, path: str) -> None:
            if path in ("/mobile", "/legacy") or path.startswith(("/mobile/", "/legacy/")):
                # 旧版独立手机页 / legacy 页已并入同一个响应式应用，旧书签统一跳回首页
                self.send_response(HTTPStatus.MOVED_PERMANENTLY)
                self.send_header("Location", "/")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            root = (ROOT / "dist").resolve()
            if not (root / "index.html").is_file():
                body = ("还没有构建前端：请在 OfferForge 目录运行 npm install && npm run build，然后刷新页面。\n"
                        "Frontend not built: run `npm install && npm run build` in the OfferForge folder, then reload this page.\n").encode("utf-8")
                self.send_response(HTTPStatus.SERVICE_UNAVAILABLE)
                self.send_header("Content-Type", "text/plain; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            rel = path.lstrip("/") or "index.html"
            try:
                target = workspace_path(root, rel)
            except ReviewError:
                return self.send_error(HTTPStatus.NOT_FOUND)
            if not target.is_file():
                if Path(rel).suffix:
                    return self.send_error(HTTPStatus.NOT_FOUND)
                target = root / "index.html"
                return self.send_file(target, spa=True)
            self.send_file(target)

        def send_file(self, target: Path, cache: bool = False, sandbox: bool = False, spa: bool = False) -> None:
            body = target.read_bytes()
            if spa and not re.search(rb"<base\b", body, flags=re.IGNORECASE):
                # Vite's relative asset paths must resolve from the app root on nested routes.
                body = re.sub(rb"<head\s*>", rb'\g<0><base href="/">', body, count=1, flags=re.IGNORECASE)
            ctype = mimetypes.guess_type(target.name)[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype in ("application/javascript",):
                ctype += "; charset=utf-8"
            self.send_response(HTTPStatus.OK)
            self.send_header("Content-Type", ctype)
            if sandbox:
                self.send_header("Content-Security-Policy", "sandbox allow-scripts")
            self.send_header("Cache-Control", "max-age=300" if cache else "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

    return Handler


def main() -> None:
    parser = argparse.ArgumentParser(description="OfferForge 本地伴侣服务")
    parser.add_argument("--notes", help="笔记目录（覆盖 config.json 的 notesDir）")
    parser.add_argument("--port", type=int, help="端口（覆盖 config.json 的 port）")
    parser.add_argument("--open", action="store_true", help="启动后自动打开浏览器")
    parser.add_argument("--secrets", help="DeepSeek 配置文件（默认 secrets.json）")
    args = parser.parse_args()

    mimetypes.add_type("application/javascript", ".js")
    mimetypes.add_type("text/css", ".css")
    mimetypes.add_type("application/manifest+json", ".webmanifest")

    config = load_config(args)
    library = Library(config)
    git_sync = GitSyncManager(config, library, app_root=ROOT)
    for path in library.files.values():
        if not path.exists():
            print(f"[警告] 找不到 {path}，页面会显示错误提示。")

    if not (ROOT / "dist" / "index.html").is_file():
        print("[警告] 还没有构建前端（dist/ 不存在）：请先运行 npm install && npm run build。")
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

    def shutdown() -> None:
        server.shutdown()

    try:
        handler = make_handler(library, projects, ReviewWriter(library), grader, Asr(grader.path),
                               ActivityLog(library), git_sync, shutdown)
        server = ThreadingHTTPServer(("127.0.0.1", int(config["port"])), handler)
    except OSError as e:
        if getattr(e, "winerror", None) == 10013:
            print(f"[错误] 端口 {config['port']} 被 Windows 保留（Hyper-V/WSL 的 winnat 端口段），"
                  f"请在 config.json 里换一个 port（可用 `netsh interface ipv4 show excludedportrange protocol=tcp` 查看保留段）：{e}")
        else:
            print(f"[错误] 端口 {config['port']} 已被占用（OfferForge 可能已在运行）：{e}")
        sys.exit(1)
    url = f"http://127.0.0.1:{config['port']}/"
    print(f"OfferForge 已启动：{url}")
    print(f"笔记目录：{library.notes_dir}")
    print("按 Ctrl+C 停止。")
    try:
        git_sync.start()
        if args.open:
            threading.Timer(0.6, lambda: webbrowser.open(url)).start()
        server.serve_forever()
    except KeyboardInterrupt:
        git_sync.stop()
        git_sync.flush()
        print("\n已停止。")
    finally:
        git_sync.stop()
        server.server_close()


if __name__ == "__main__":
    main()
