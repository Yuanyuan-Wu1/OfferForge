"""Git synchronization for the desktop notes library."""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import threading
import time
from datetime import datetime
from fnmatch import fnmatch
from pathlib import Path, PurePosixPath


DEFAULTS = {
    "enabled": True, "repoDir": "", "watchScope": "notes", "remote": "origin", "branch": "",
    "pullOnStart": True, "autoPush": True, "pollSeconds": 3.0,
    "debounceSeconds": 8.0, "reviewDebounceSeconds": 3.0,
    "remotePollSeconds": 300.0, "watchGlobs": ["*.md"], "checkAppUpdate": True,
}
ANCHOR = re.compile(r'<a id="([^"]+)"></a>')
REVIEW = "- 复习："
STATUS = "- 状态："
REVIEW_DATE = re.compile(r"- 复习：(\d{4}-\d{2}-\d{2})(?:\s|$)")


def _lines(text: str) -> list[str]:
    return re.findall(r"[^\n]*\n|[^\n]+$", text)


def _questions(lines: list[str]) -> dict:
    questions = {}
    for start, raw in enumerate(lines):
        anchor = ANCHOR.fullmatch(raw.strip().lstrip("\ufeff"))
        if not anchor:
            continue
        reviews, status, points, answer = {}, None, None, None
        for i in range(start + 1, len(lines)):
            line = lines[i].rstrip("\r\n")
            if line.startswith("<a id=") or line.strip() == "---" or (i > start + 1 and line.startswith("#")):
                break
            if line.startswith("- 答案："):
                answer = i
                break
            if line.startswith(STATUS):
                status = i
            elif line.startswith(REVIEW):
                reviews[line] = None
            elif line.startswith("- 得分点"):
                points = i
        questions[anchor[1]] = (reviews, status, points if points is not None else answer)
    return questions


def _latest(reviews) -> str:
    dates = (REVIEW_DATE.match(line) for line in reviews)
    return max((match[1] for match in dates if match), default="")


def merge_knowledge_reviews(base_text: str, local_text: str, remote_text: str) -> tuple[str, int]:
    """Apply remote review additions in place and count the inserted review lines."""
    base, local, remote = map(_lines, (base_text, local_text, remote_text))
    base_questions, local_questions, remote_questions = map(_questions, (base, local, remote))
    inserts = {}
    for qid, (local_reviews, local_status, insert_at) in local_questions.items():
        if qid not in remote_questions:
            continue
        old_reviews, old_status, _ = base_questions.get(qid, ({}, None, None))
        remote_reviews, remote_status, _ = remote_questions[qid]
        added = [line for line in remote_reviews if line not in old_reviews]
        if insert_at is not None:
            newline = "\r\n" if local[insert_at].endswith("\r\n") or (
                not local[insert_at].endswith("\n") and "\r\n" in local_text
            ) else "\n"
            inserts[insert_at] = [line + newline for line in added if line not in local_reviews]
        if local_status is None or remote_status is None:
            continue
        value = remote[remote_status].rstrip("\r\n")
        if old_status is not None and value == base[old_status].rstrip("\r\n"):
            continue
        local_date = _latest(local_reviews)
        remote_date = _latest(added)
        if not (local_reviews.keys() - old_reviews.keys()) or (remote_date and remote_date >= local_date):
            line = local[local_status]
            local[local_status] = value + line[len(line.rstrip("\r\n")):]
    count = sum(map(len, inserts.values()))
    for i in sorted(inserts, reverse=True):
        local[i:i] = inserts[i]
    return "".join(local), count


def _int_indices(values) -> list[int]:
    if not isinstance(values, list):
        return []
    return sorted({v for v in values if isinstance(v, int) and not isinstance(v, bool) and v >= 0})


def _pick_newer(a: dict, b: dict, time_a: float, time_b: float) -> dict:
    if time_b > time_a:
        return b
    if time_a == time_b and json.dumps(b, sort_keys=True, ensure_ascii=False) > json.dumps(a, sort_keys=True, ensure_ascii=False):
        return b
    return a


def merge_diary_json(local_text: str, remote_text: str) -> str:
    """Date-keyed conflict-free merge for DiaryLens state JSON (mirrors src/core/diary-merge.ts)."""
    a = json.loads(local_text)
    b = json.loads(remote_text)
    if not isinstance(a, dict) or not isinstance(b, dict) or not isinstance(a.get("entries"), list) or not isinstance(b.get("entries"), list):
        raise ValueError("无效的日记状态 JSON")
    a_upd = float(a.get("updatedAt") or 0)
    b_upd = float(b.get("updatedAt") or 0)
    first, second = (b, a) if b_upd > a_upd else (a, b)

    # 1. Entries merged by date (newer importedAt wins)
    entries_by_date: dict[str, dict] = {}
    source_entries = []
    for src in (a, b):
        by_date: dict[str, dict] = {}
        for entry in src.get("entries") or []:
            if not isinstance(entry, dict) or not isinstance(entry.get("date"), str):
                continue
            d = entry["date"]
            for index in (by_date, entries_by_date):
                prev = index.get(d)
                index[d] = entry if prev is None else _pick_newer(
                    prev, entry, float(prev.get("importedAt") or 0), float(entry.get("importedAt") or 0)
                )
        source_entries.append(by_date)
    entries = [entries_by_date[d] for d in sorted(entries_by_date)]

    # Match the web merge: paragraph positions belong to each source entry.
    for src, by_date in zip((a, b), source_entries):
        remaps = {}
        for date, entry in by_date.items():
            old_paras = entry.get("paras")
            new_paras = entries_by_date[date].get("paras")
            if not isinstance(old_paras, list) or not isinstance(new_paras, list) or old_paras == new_paras:
                continue
            positions = {}
            for i, paragraph in enumerate(new_paras):
                if isinstance(paragraph, str):
                    positions.setdefault(paragraph, i)
            remaps[date] = {i: positions[p] for i, p in enumerate(old_paras) if isinstance(p, str) and p in positions}

        for task in src.get("tasks") or []:
            if not isinstance(task, dict):
                continue
            for segment in task.get("segments") or []:
                refs = segment.get("refs") if isinstance(segment, dict) else None
                if not isinstance(refs, dict):
                    continue
                for date in refs.keys() & remaps.keys():
                    indices = sorted({remaps[date][i] for i in _int_indices(refs[date]) if i in remaps[date]})
                    if indices:
                        refs[date] = indices
                    else:
                        del refs[date]

        if remaps and isinstance(src.get("daily"), list):
            daily = []
            for cell in src["daily"]:
                indices = _int_indices(cell.get("paras")) if isinstance(cell, dict) else []
                remap = remaps.get(str(cell.get("date"))) if indices else None
                if remap is None:
                    daily.append(cell)
                    continue
                indices = sorted({remap[i] for i in indices if i in remap})
                if indices:
                    daily.append(dict(cell, paras=indices))
            src["daily"] = daily

    # 2. Categories merged by id
    cats_by_id: dict[str, dict] = {}
    for src in (first, second):
        for cat in src.get("categories") or []:
            if not isinstance(cat, dict) or not cat.get("id"):
                continue
            cid = str(cat["id"])
            if cid not in cats_by_id:
                cats_by_id[cid] = dict(cat)
            elif isinstance(cat.get("tags"), list) or isinstance(cats_by_id[cid].get("tags"), list):
                tags_by_id = {}
                for t in [*(cats_by_id[cid].get("tags") or []), *(cat.get("tags") or [])]:
                    if isinstance(t, dict) and t.get("id") and str(t["id"]) not in tags_by_id:
                        tags_by_id[str(t["id"])] = t
                cats_by_id[cid]["tags"] = list(tags_by_id.values())

    # 3. Tasks merged by id -> segments merged by name -> refs unioned by date
    tasks_by_id: dict[str, dict] = {}
    for src in (first, second):
        for task in src.get("tasks") or []:
            if not isinstance(task, dict) or not task.get("id"):
                continue
            tid = str(task["id"])
            if tid not in tasks_by_id:
                tasks_by_id[tid] = json.loads(json.dumps(task))
                continue
            cur = tasks_by_id[tid]
            segs = {str(s["name"]): s for s in (cur.get("segments") or []) if isinstance(s, dict) and s.get("name")}
            for seg in task.get("segments") or []:
                if not isinstance(seg, dict) or not seg.get("name"):
                    continue
                sname = str(seg["name"])
                if sname not in segs:
                    segs[sname] = json.loads(json.dumps(seg))
                else:
                    refs = dict(segs[sname].get("refs") or {})
                    for d, idxs in (seg.get("refs") or {}).items():
                        refs[d] = _int_indices([*(refs.get(d) or []), *(idxs if isinstance(idxs, list) else [])])
                    segs[sname]["refs"] = {d: refs[d] for d in sorted(refs)}
            cur["segments"] = list(segs.values())

    # 4. Daily cells deduplicated by (date, cat, label, tag)
    daily_map: dict[tuple, dict] = {}
    for src in (first, second):
        for cell in src.get("daily") or []:
            if not isinstance(cell, dict) or not cell.get("date") or not cell.get("cat"):
                continue
            key = (str(cell.get("date")), str(cell.get("cat")), str(cell.get("label") or ""), str(cell.get("tag") or ""))
            if key not in daily_map:
                daily_map[key] = dict(cell, paras=_int_indices(cell.get("paras")))
            else:
                daily_map[key]["paras"] = _int_indices([*daily_map[key]["paras"], *(cell.get("paras") or [])])
    daily = [daily_map[k] for k in sorted(daily_map)]

    # 5. Days & weekly merged by date/week key
    days: dict[str, dict] = {}
    a_days, b_days = a.get("days") or {}, b.get("days") or {}
    for d in sorted(set(a_days) | set(b_days)):
        if d in a_days and d in b_days and isinstance(a_days[d], dict) and isinstance(b_days[d], dict):
            winner = _pick_newer(a_days[d], b_days[d], float(a_days[d].get("analyzedAt") or a_upd), float(b_days[d].get("analyzedAt") or b_upd))
            other = b_days[d] if winner is a_days[d] else a_days[d]
            days[d] = {**other, **winner}
        else:
            days[d] = a_days[d] if d in a_days else b_days[d]

    weekly: dict[str, dict] = {}
    a_wk, b_wk = a.get("weekly") or {}, b.get("weekly") or {}
    for w in sorted(set(a_wk) | set(b_wk)):
        if w in a_wk and w in b_wk and isinstance(a_wk[w], dict) and isinstance(b_wk[w], dict):
            weekly[w] = _pick_newer(a_wk[w], b_wk[w], float(a_wk[w].get("generatedAt") or 0), float(b_wk[w].get("generatedAt") or 0))
        else:
            weekly[w] = a_wk[w] if w in a_wk else b_wk[w]

    created_candidates = [int(v) for v in (a.get("createdAt"), b.get("createdAt")) if isinstance(v, (int, float)) and v > 0]
    name = a.get("name") if len(a.get("entries") or []) > len(b.get("entries") or []) else (first.get("name") or second.get("name") or "我的日记")
    merged = {
        "version": 1,
        "name": name,
        "entries": entries,
        "categories": list(cats_by_id.values()),
        "categoriesLocked": bool(a.get("categoriesLocked")) or bool(b.get("categoriesLocked")),
        "tasks": list(tasks_by_id.values()),
        "daily": daily,
        "days": days,
        "weekly": weekly,
        "createdAt": min(created_candidates) if created_candidates else 0,
        "updatedAt": int(max(a_upd, b_upd)),
    }
    return json.dumps(merged, ensure_ascii=False, indent=2) + "\n"


def merge_activity_json(local_text: str, remote_text: str) -> str:
    """Deduplicated union merge for meta/activity.json (mirrors src/core/activity-merge.ts)."""
    a = json.loads(local_text)
    b = json.loads(remote_text)
    if not isinstance(a, dict) or not isinstance(b, dict):
        raise ValueError("无效的活动日志 JSON")
    by_key: dict[tuple, dict] = {}
    for src in (a, b):
        for ev in src.get("events") or []:
            if not isinstance(ev, dict):
                continue
            key = (str(ev.get("date") or ""), str(ev.get("type") or ""), str(ev.get("id") or ev.get("title") or ""))
            cur = by_key.get(key)
            if cur is None:
                item = dict(ev)
                if isinstance(item.get("ids"), list):
                    item["ids"] = sorted(set(item["ids"]))
                by_key[key] = item
                continue
            winner = ev if str(ev.get("at") or "") > str(cur.get("at") or "") else cur
            merged_ev = dict(winner)
            if isinstance(cur.get("ids"), list) or isinstance(ev.get("ids"), list):
                merged_ev["ids"] = sorted(set([*(cur.get("ids") or []), *(ev.get("ids") or [])]))
            by_key[key] = merged_ev
    sinces = sorted(s for s in (a.get("since"), b.get("since")) if isinstance(s, str) and s)
    events = [ev for _, ev in sorted(by_key.items(), key=lambda pair: (str(pair[1].get("date") or ""), str(pair[1].get("at") or ""), pair[0]))]
    return json.dumps({"since": sinces[0] if sinces else "", "events": events}, ensure_ascii=False, indent=2) + "\n"


def _git(repo: Path, *args: str, check: bool = True) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", "--literal-pathspecs", *args], cwd=repo, capture_output=True,
        stdin=subprocess.DEVNULL, timeout=12, check=check,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        env=dict(os.environ, GIT_TERMINAL_PROMPT="0", GCM_INTERACTIVE="never"),
    )


def _output(result: subprocess.CompletedProcess) -> str:
    return result.stdout.decode("utf-8", errors="surrogateescape").rstrip("\r\n")


def _error(exc: Exception) -> str:
    if isinstance(exc, subprocess.CalledProcessError):
        return exc.stderr.decode("utf-8", errors="replace").strip() or str(exc)
    return str(exc)


def check_app_update(repo_dir: Path, remote: str = "origin") -> dict:
    result = {"checked": False, "updated": False, "behind": 0}
    try:
        _git(repo_dir, "fetch", remote)
        upstream = _git(repo_dir, "rev-parse", "--symbolic-full-name", "@{u}", check=False)
        target = _output(upstream) if upstream.returncode == 0 else f"refs/remotes/{remote}/main"
        ahead, behind = map(int, _output(_git(repo_dir, "rev-list", "--left-right", "--count", f"HEAD...{target}")).split())
        result.update(checked=True, behind=behind)
        if not behind:
            return dict(result, message="OfferForge 已是最新版本")
        if ahead or _git(repo_dir, "status", "--porcelain").stdout:
            return dict(result, skipped=True, message="检测到 OfferForge 有新版本，但本地有未提交改动，已跳过自动更新")
        if upstream.returncode == 0:
            _git(repo_dir, "pull", "--ff-only")
        else:
            _git(repo_dir, "pull", "--ff-only", remote, "main")
        return dict(result, updated=True, message=f"已自动更新 OfferForge 程序（{behind} 个提交）")
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        return dict(result, message="无法检查或更新 OfferForge 程序", error=_error(exc))


def _now() -> str:
    return datetime.now().isoformat(timespec="seconds")


def _glob_matches(parts: tuple, pattern: tuple) -> bool:
    if not pattern:
        return not parts
    if pattern[0] == "**":
        return any(_glob_matches(parts[i:], pattern[1:]) for i in range(len(parts) + 1))
    return bool(parts and fnmatch(parts[0], pattern[0]) and _glob_matches(parts[1:], pattern[1:]))


class GitSyncManager:
    def __init__(self, config: dict, library, app_root: Path) -> None:
        self.options = DEFAULTS | (config.get("sync") or {})
        self.notes_dir = library.notes_dir.resolve()
        self.watch_root = self.notes_dir
        self.repo = None
        self.lock = threading.RLock()
        self.stopped = threading.Event()
        self.thread = None
        self.snapshot = {}
        self._hash_cache = {}
        self.changed_at = self.retry_at = 0.0
        self.retry_delay = 15
        self.review_pending = False
        self.ahead = 0
        self.remote = self.options["remote"]
        self.branch = self.options["branch"]
        try:
            app_update = json.loads(os.environ.get("OFFERLIB_APP_UPDATE_JSON", "null"))
        except ValueError:
            app_update = None
        self.info = dict(
            configured=bool(self.options["enabled"]), enabled=False, state="disabled", reason="",
            repoRoot="", branch=self.branch, remote=self.remote, lastPullAt=None, lastPushAt=None,
            lastCommit="", pendingChanges=False, dirtyFiles=[], lastAction="", lastError="", appUpdate=app_update,
        )
        if not self.options["enabled"]:
            self.info.update(reason="disabled", lastAction="已关闭笔记同步")
            return
        try:
            location = Path(self.options["repoDir"]) if self.options["repoDir"] else self.notes_dir
            if not location.is_absolute():
                location = app_root / location
            self.repo = Path(_output(_git(location, "rev-parse", "--show-toplevel"))).resolve()
            self.notes_dir.relative_to(self.repo)
            self.watch_root = self.repo if self.options.get("watchScope") == "repo" else self.notes_dir
            library.files["knowledge"].resolve().relative_to(self.repo)
        except (OSError, ValueError, subprocess.SubprocessError):
            self.info.update(reason="notes_not_git_repo", lastAction="笔记目录不在可用的 Git 仓库中")
            return
        self.info["repoRoot"] = str(self.repo)
        try:
            current = _output(self.git("symbolic-ref", "--quiet", "--short", "HEAD", check=False))
            self.branch = self.branch or current or "main"
            self.info["branch"] = self.branch
            self.git("remote", "get-url", "--", self.remote)
        except (OSError, subprocess.SubprocessError):
            self.info.update(reason="no_remote", lastAction=f"未配置 Git 远程仓库 {self.remote}")
            return
        if current != self.branch:
            self.info.update(reason="branch_mismatch", lastAction=f"请将笔记仓库切换到 {self.branch} 分支")
            return
        self.info.update(enabled=True, state="idle", lastAction="笔记同步已就绪")

    def git(self, *args: str, check: bool = True) -> subprocess.CompletedProcess:
        return _git(self.repo, *args, check=check)

    def _watched(self, path: str) -> bool:
        repo_scope = self.options.get("watchScope") == "repo"
        try:
            relative = (self.repo / path).relative_to(self.watch_root)
        except ValueError:
            return False
        if not relative.parts or any(part.startswith(".") for part in relative.parts):
            return False
        if not repo_scope and relative.suffix.lower() != ".md":
            return False
        if repo_scope and relative.suffix.lower() == ".tmp":
            return False
        return any(
            _glob_matches(relative.parts, PurePosixPath(pattern).parts)
            for pattern in self.options["watchGlobs"]
        )

    def _file_fingerprint(self, path: Path) -> tuple | None:
        try:
            stat = path.stat()
            if not path.is_file():
                return None
            meta = (stat.st_mtime_ns, stat.st_size)
            cached = self._hash_cache.get(path)
            if cached and cached[0] == meta:
                return (stat.st_mtime_ns, stat.st_size, cached[1])
            digest = hashlib.sha256(path.read_bytes()).digest()
            self._hash_cache[path] = (meta, digest)
            return (stat.st_mtime_ns, stat.st_size, digest)
        except FileNotFoundError:
            return None

    def _snapshot(self) -> dict:
        files = {}
        if self.options.get("watchScope") == "repo":
            for root, dirs, names in os.walk(self.watch_root):
                dirs[:] = [d for d in dirs if not d.startswith(".")]
                root_path = Path(root)
                for name in names:
                    if name.startswith("."):
                        continue
                    path = root_path / name
                    if path.is_symlink():
                        continue
                    rel = path.relative_to(self.repo).as_posix()
                    if not self._watched(rel) or not path.resolve().is_relative_to(self.watch_root):
                        continue
                    fp = self._file_fingerprint(path)
                    if fp is not None:
                        files[path] = fp
            return files
        for pattern in self.options["watchGlobs"]:
            for path in self.watch_root.glob(pattern):
                if (not self._watched(path.relative_to(self.repo).as_posix()) or path.is_symlink()
                        or not path.resolve().is_relative_to(self.watch_root)):
                    continue
                fp = self._file_fingerprint(path)
                if fp is not None:
                    files[path] = fp
        return files

    def _dirty(self) -> list[str]:
        records = self.git("status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames").stdout.split(b"\0")
        paths = (record[3:].decode("utf-8", errors="surrogateescape") for record in records if record)
        return sorted(path for path in paths if self._watched(path) and not (self.repo / path).is_symlink()
                      and (self.repo / path).resolve().is_relative_to(self.watch_root))

    def _check_branch(self) -> None:
        if _output(self.git("symbolic-ref", "--quiet", "--short", "HEAD", check=False)) != self.branch:
            raise ValueError(f"请将笔记仓库切换到 {self.branch} 分支")
        git_dir = Path(_output(self.git("rev-parse", "--absolute-git-dir")))
        names = ("rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer")
        if any((git_dir / name).exists() for name in names):
            raise ValueError("笔记仓库中有未完成的 Git 操作，请先处理")

    def _fetch(self) -> tuple[int, int]:
        self.git("fetch", "--", self.remote, self.branch)
        return tuple(map(int, _output(self.git("rev-list", "--left-right", "--count", "HEAD...FETCH_HEAD")).split()))

    def _commit(self, dirty: list[str]) -> bool:
        if not dirty:
            return False
        self.git("add", "-A", "--", *dirty)
        if not self.git("diff", "--cached", "--name-only", "--", *dirty).stdout:
            return False
        label = "card review" if self.review_pending else f"update {Path(dirty[0]).name}"
        if len(dirty) > 1 and not self.review_pending:
            label += f" (+{len(dirty) - 1})"
        self.git("commit", "--only", "-m", f"sync(desktop): {label} ({_now().replace('T', ' ')})", "--", *dirty)
        return True

    def _json_mergers(self) -> dict[str, str]:
        diary_path, activity_path = "diary/lens-state.json", "meta/activity.json"
        ws_file = self.repo / "workspace.json"
        if ws_file.is_file():
            try:
                paths = (json.loads(ws_file.read_text(encoding="utf-8-sig")) or {}).get("paths") or {}
                if isinstance(paths.get("diaryState"), str) and paths["diaryState"].strip():
                    diary_path = paths["diaryState"].strip().lstrip("/")
                if isinstance(paths.get("activity"), str) and paths["activity"].strip():
                    activity_path = paths["activity"].strip().lstrip("/")
            except (OSError, ValueError):
                pass
        return {diary_path: "diary", activity_path: "activity"}

    def _integrate(self, remote_head: str) -> bool:
        local_head = _output(self.git("rev-parse", "HEAD"))
        base = _output(self.git("merge-base", local_head, remote_head))

        def diff_paths(*args: str) -> set[str]:
            result = self.git("diff", "--name-only", "-z", *args)
            return set(result.stdout.decode("utf-8", errors="surrogateescape").split("\0")) - {""}

        json_mergers = self._json_mergers()
        originals = {}
        auto_mergeable = set(json_mergers)
        for path in diff_paths(base, local_head) & diff_paths(base, remote_head):
            target = self.repo / path
            if (target.suffix.lower() == ".md" and self._watched(path) and not target.is_symlink()
                    and target.resolve().is_relative_to(self.watch_root) and target.is_file()):
                originals[path] = target.read_bytes()
                auto_mergeable.add(path)
        try:
            result = self.git("rebase", "--no-autostash", remote_head, check=False)
        except subprocess.TimeoutExpired:
            self.git("rebase", "--abort", check=False)
            raise
        if not result.returncode:
            return False
        conflicts = diff_paths("--diff-filter=U")
        abort = self.git("rebase", "--abort", check=False)
        if abort.returncode or not conflicts or not conflicts <= auto_mergeable:
            result.check_returncode()

        def normalize(text: str) -> str:
            return text.replace("\r\n", "\n").lstrip("\ufeff")

        # Let Git combine all other files. Publish the resulting tree with the remote as its sole parent.
        try:
            self.git("merge", "--no-commit", "--no-ff", remote_head, check=False)
            if not (self.repo / _output(self.git("rev-parse", "--git-path", "MERGE_HEAD"))).exists():
                raise ValueError("无法准备笔记合并")
            conflicts = diff_paths("--diff-filter=U")
            if not conflicts or not conflicts <= auto_mergeable:
                raise ValueError("其他笔记文件也有 Git 冲突，请手动合并")
            merged_files = {}
            for path in sorted(conflicts):
                if path in json_mergers:
                    local_text = self.git("show", f"{local_head}:{path}").stdout.decode("utf-8")
                    remote_text = self.git("show", f"{remote_head}:{path}").stdout.decode("utf-8")
                    merged_files[path] = (
                        merge_diary_json(local_text, remote_text)
                        if json_mergers[path] == "diary"
                        else merge_activity_json(local_text, remote_text)
                    )
                    continue
                base_text, local_text, remote_text = (
                    self.git("show", f"{ref}:{path}").stdout.decode("utf-8") for ref in (base, local_head, remote_head)
                )
                # Replay validates that the remote changed only existing questions' review metadata.
                replayed, _ = merge_knowledge_reviews(base_text, base_text, remote_text)
                if normalize(replayed) != normalize(remote_text):
                    raise ValueError("知识点文件有复习记录以外的远程冲突，请手动合并")
                original = originals[path].decode("utf-8")
                if normalize(original) == normalize(local_text):
                    local_text = original
                merged_files[path], _ = merge_knowledge_reviews(base_text, local_text, remote_text)
            for path, text in merged_files.items():
                (self.repo / path).write_bytes(text.encode("utf-8"))
            self.git("--literal-pathspecs", "add", "--", *merged_files)
            if self.git("diff", "--name-only").stdout:
                raise ValueError("合并期间笔记再次变更，请重试")
            tree = _output(self.git("write-tree"))
            commit = _output(self.git("commit-tree", tree, "-p", remote_head, "-m", "sync(desktop): merge remote changes"))
            self.git("update-ref", "-m", "OfferForge: merge remote changes", "HEAD", commit, local_head)
        except (OSError, ValueError, subprocess.SubprocessError):
            self.git("merge", "--abort", check=False)
            raise
        self.git("merge", "--quit")
        return True

    def _pending(self) -> None:
        self.changed_at = time.monotonic()
        self.info.update(pendingChanges=True, state="pending")

    def _finish(self, **updates) -> None:
        self.snapshot = self._snapshot()
        dirty = self._dirty()
        self.info.update(state="idle", pendingChanges=False, dirtyFiles=dirty, lastError="",
                         lastCommit=_output(self.git("rev-parse", "--short", "HEAD", check=False)), **updates)
        self.retry_at, self.retry_delay, self.review_pending = 0, 15, False
        if dirty or self.ahead:
            self._pending()

    def _failed(self, result: dict, exc: Exception) -> dict:
        error = _error(exc)
        self.info.update(state="error", lastAction="笔记同步失败", lastError=error)
        return dict(result, ok=False, message=self.info["lastAction"], error=error)

    def pull_latest(self) -> dict:
        result = dict(ok=True, updated=False, pulledCommits=0, merged=False, message="已是最新版本")
        with self.lock:
            if not self.info["enabled"]:
                return dict(result, ok=False, message=self.info["lastAction"], error=self.info["reason"])
            try:
                self._check_branch()
                self.ahead, behind = self._fetch()
                if behind:
                    dirty = self._dirty()
                    if dirty or self.ahead:
                        if self._commit(dirty):
                            self.ahead = max(1, self.ahead)
                            self._pending()
                        result["merged"] = self._integrate(_output(self.git("rev-parse", "FETCH_HEAD")))
                    else:
                        self.git("pull", "--ff-only", "--", self.remote, self.branch)
                    self.ahead = int(_output(self.git("rev-list", "--count", "FETCH_HEAD..HEAD")))
                    result.update(updated=True, pulledCommits=behind, message=f"已拉取笔记更新（{behind} 个提交）")
                    self._finish(lastPullAt=_now(), lastAction=result["message"])
                else:
                    self.info.update(lastPullAt=_now(), lastAction=result["message"], lastError="",
                                     state="pending" if self.info["pendingChanges"] else "idle")
                return result
            except (OSError, ValueError, subprocess.SubprocessError) as exc:
                return self._failed(result, exc)

    def sync_push(self, reason: str = "manual") -> dict:
        result = dict(ok=True, pushed=False, committed=False, merged=False, message="没有需要推送的笔记更新")
        with self.lock:
            if not self.info["enabled"]:
                return dict(result, ok=False, message=self.info["lastAction"], error=self.info["reason"])
            try:
                self._check_branch()
                result["committed"] = self._commit(self._dirty())
                if result["committed"]:
                    self.ahead = max(1, self.ahead)
                self.ahead, behind = self._fetch()
                if behind:
                    if self.ahead:
                        result["merged"] = self._integrate(_output(self.git("rev-parse", "FETCH_HEAD")))
                    else:
                        self.git("pull", "--ff-only", "--", self.remote, self.branch)
                    self.ahead = int(_output(self.git("rev-list", "--count", "FETCH_HEAD..HEAD")))
                    self.info["lastPullAt"] = _now()
                if self.ahead:
                    self.git("push", "--", self.remote, self.branch)
                    self.ahead = 0
                    self.info["lastPushAt"] = _now()
                    result.update(pushed=True, message="已推送笔记更新")
                self._finish(lastAction=result["message"])
                return result
            except (OSError, ValueError, subprocess.SubprocessError) as exc:
                self.info["pendingChanges"] = True
                self.retry_at = time.monotonic() + self.retry_delay
                self.retry_delay = min(self.retry_delay * 2, 300)
                return self._failed(result, exc)

    def flush(self) -> dict:
        return self.sync_push()

    def notify_review_write(self) -> None:
        with self.lock:
            if self.info["enabled"]:
                self.review_pending = True
                self._pending()

    def status(self) -> dict:
        with self.lock:
            if self.info["enabled"]:
                try:
                    self.info["dirtyFiles"] = self._dirty()
                except (OSError, subprocess.SubprocessError) as exc:
                    self.info["lastError"] = _error(exc)
            return dict(self.info)

    def start(self) -> None:
        with self.lock:
            if self.thread is not None or not self.info["enabled"]:
                return
            if self.options["pullOnStart"]:
                self.pull_latest()
            try:
                self.snapshot = self._snapshot()
                # Recover commits left by an earlier offline shutdown.
                tracking = _output(self.git("rev-list", "--count", f"{self.remote}/{self.branch}..HEAD", check=False))
                if tracking.isdigit():
                    self.ahead = int(tracking)
            except (OSError, ValueError, subprocess.SubprocessError) as exc:
                self._failed({}, exc)
            self.thread = threading.Thread(target=self._watch_loop, name="OfferForge Git sync", daemon=True)
            self.thread.start()

    def _watch_loop(self) -> None:
        last_pull = time.monotonic()
        while not self.stopped.wait(self.options["pollSeconds"]):
            with self.lock:
                if self.stopped.is_set():
                    break
                try:
                    snapshot = self._snapshot()
                except (OSError, ValueError) as exc:
                    self._failed({}, exc)
                    continue
                now = time.monotonic()
                if snapshot != self.snapshot:
                    self.snapshot = snapshot
                    self._pending()
                delay = self.options["reviewDebounceSeconds" if self.review_pending else "debounceSeconds"]
                if self.info["pendingChanges"] or self.ahead:
                    if self.options["autoPush"] and now >= max(self.changed_at + delay, self.retry_at):
                        self.sync_push(reason="auto")
                elif now - last_pull >= self.options["remotePollSeconds"]:
                    self.pull_latest()
                    last_pull = time.monotonic()

    def stop(self) -> None:
        self.stopped.set()
