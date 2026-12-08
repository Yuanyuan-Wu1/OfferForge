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
            return dict(result, message="OfferLib 已是最新版本")
        if ahead or _git(repo_dir, "status", "--porcelain").stdout:
            return dict(result, skipped=True, message="检测到 OfferLib 有新版本，但本地有未提交改动，已跳过自动更新")
        if upstream.returncode == 0:
            _git(repo_dir, "pull", "--ff-only")
        else:
            _git(repo_dir, "pull", "--ff-only", remote, "main")
        return dict(result, updated=True, message=f"已自动更新 OfferLib 程序（{behind} 个提交）")
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        return dict(result, message="无法检查或更新 OfferLib 程序", error=_error(exc))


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

    def _integrate(self, remote_head: str) -> bool:
        local_head = _output(self.git("rev-parse", "HEAD"))
        base = _output(self.git("merge-base", local_head, remote_head))

        def diff_paths(*args: str) -> set[str]:
            result = self.git("diff", "--name-only", "-z", *args)
            return set(result.stdout.decode("utf-8", errors="surrogateescape").split("\0")) - {""}

        originals = {}
        for path in diff_paths(base, local_head) & diff_paths(base, remote_head):
            target = self.repo / path
            if (target.suffix.lower() == ".md" and self._watched(path) and not target.is_symlink()
                    and target.resolve().is_relative_to(self.watch_root) and target.is_file()):
                originals[path] = target.read_bytes()
        try:
            result = self.git("rebase", "--no-autostash", remote_head, check=False)
        except subprocess.TimeoutExpired:
            self.git("rebase", "--abort", check=False)
            raise
        if not result.returncode:
            return False
        conflicts = diff_paths("--diff-filter=U")
        abort = self.git("rebase", "--abort", check=False)
        if abort.returncode or not conflicts or not conflicts <= originals.keys():
            result.check_returncode()

        def normalize(text: str) -> str:
            return text.replace("\r\n", "\n").lstrip("\ufeff")

        # Let Git combine all other files. Publish the resulting tree with the remote as its sole parent.
        try:
            self.git("merge", "--no-commit", "--no-ff", remote_head, check=False)
            if not (self.repo / _output(self.git("rev-parse", "--git-path", "MERGE_HEAD"))).exists():
                raise ValueError("无法准备笔记合并")
            conflicts = diff_paths("--diff-filter=U")
            if not conflicts or not conflicts <= originals.keys():
                raise ValueError("其他笔记文件也有 Git 冲突，请手动合并")
            merged_files = {}
            for path in sorted(conflicts):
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
            commit = _output(self.git("commit-tree", tree, "-p", remote_head, "-m", "sync(desktop): merge phone reviews"))
            self.git("update-ref", "-m", "OfferLib: merge phone reviews", "HEAD", commit, local_head)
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
            self.thread = threading.Thread(target=self._watch_loop, name="OfferLib Git sync", daemon=True)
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
