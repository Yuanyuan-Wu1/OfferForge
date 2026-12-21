from __future__ import annotations

import argparse
import hashlib
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.parse import urlencode

import server
from git_sync import GitSyncManager, check_app_update, merge_knowledge_reviews


KNOWLEDGE = "真题-按知识点.md"
BASE = (
    '\ufeff<a id="redis"></a>\r\n##### Redis\r\n- 状态：🟡\r\n'
    '- 答案：original\r\n- 复习：2026-12-30 answer example\r\n'
)
PHONE = BASE.replace("- 状态：🟡", "- 状态：✅\r\n- 复习：2026-12-07 2/2")
DESKTOP = BASE.replace("- 状态：🟡", "- 状态：❌").replace("original", "desktop answer") + (
    '\r\n---\r\n<a id="new"></a>\r\n##### New\r\n- 状态：🟡\r\n- 答案：new question\r\n'
)
MERGED = DESKTOP.replace("- 状态：❌", "- 状态：✅\r\n- 复习：2026-12-07 2/2")


def git(cwd: Path, *args: str) -> str:
    result = subprocess.run(["git", *args], cwd=cwd, capture_output=True, timeout=15)
    if result.returncode:
        raise AssertionError(result.stderr.decode("utf-8", errors="replace"))
    return result.stdout.decode("utf-8")


def write(path: Path, content: str) -> None:
    path.write_bytes(content.encode("utf-8"))


class MergeTests(unittest.TestCase):
    def test_conflict_free_merge_preserves_bom_crlf_and_local_edits(self):
        # The phone can supply LF while the desktop keeps CRLF and a BOM.
        remote = PHONE.replace("\r\n", "\n").lstrip("\ufeff")
        self.assertEqual(merge_knowledge_reviews(BASE, DESKTOP, remote), (MERGED, 1))
        self.assertEqual(merge_knowledge_reviews(BASE, MERGED, remote), (MERGED, 0))

    def test_older_phone_review_keeps_newer_status_and_inserts_before_points(self):
        base = BASE.replace("- 答案：", "- 得分点（2）：first｜second\r\n- 答案：").replace("\r\n", "\n")
        desktop = base.replace("🟡", "❌\n- 复习：2026-12-08 0/2")
        phone = base.replace("🟡", "✅\n- 复习：2026-12-07 2/2")
        expected = desktop.replace("- 得分点", "- 复习：2026-12-07 2/2\n- 得分点")
        self.assertEqual(merge_knowledge_reviews(base, desktop, phone), (expected, 1))


@unittest.skipUnless(shutil.which("git"), "Git is required")
class GitSyncTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.remote = self.root / "remote.git"
        self.desktop = self.root / "desktop"
        self.phone = self.root / "phone"
        git(self.root, "init", "--bare", "-b", "main", str(self.remote))
        self.clone(self.desktop)
        write(self.desktop / KNOWLEDGE, BASE)
        write(self.desktop / "posts.md", "posts\n")
        git(self.desktop, "add", ".")
        git(self.desktop, "commit", "-m", "initial notes")
        git(self.desktop, "push", "-u", "origin", "main")
        self.clone(self.phone)

    def clone(self, target):
        git(self.root, "clone", "-c", "core.autocrlf=false", str(self.remote), str(target))
        git(target, "config", "user.email", "test@example.invalid")
        git(target, "config", "user.name", "OfferLib Test")

    def manager(self, **options):
        config = dict(notesDir=str(self.desktop), knowledgeFile=KNOWLEDGE, postsFile="posts.md",
                      sync={"pollSeconds": 0.04, "debounceSeconds": 0.18, "reviewDebounceSeconds": 0.04,
                            "remotePollSeconds": 0.5, **options})
        self.library = server.Library(config)
        manager = GitSyncManager(config, self.library, app_root=self.root)

        def stop():
            manager.stop()
            if manager.thread is not None:
                manager.thread.join(timeout=15)

        self.addCleanup(stop)
        return manager

    def phone_commit(self, text=PHONE):
        write(self.phone / KNOWLEDGE, text)
        git(self.phone, "add", ".")
        git(self.phone, "commit", "-m", "phone review")
        git(self.phone, "push", "origin", "main")

    def wait_for(self, predicate, timeout=12):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if predicate():
                return
            time.sleep(0.04)
        self.fail("timed out waiting for the watcher")

    def test_startup_pulls_remote_changes_without_echo(self):
        self.phone_commit()
        manager = self.manager()
        manager.start()
        self.assertEqual((self.desktop / KNOWLEDGE).read_bytes(), PHONE.encode())
        self.assertTrue(manager.status()["lastPullAt"])
        self.wait_for(lambda: manager.status()["lastAction"] == "已是最新版本")
        self.assertIsNone(manager.status()["lastPushAt"])
        self.assertFalse(manager.status()["pendingChanges"])
        self.assertEqual(git(self.desktop, "rev-parse", "HEAD"), git(self.phone, "rev-parse", "HEAD"))

    def test_watcher_debounces_push_and_polls_for_phone_reviews(self):
        manager = self.manager(debounceSeconds=0.6)
        manager.start()
        write(self.desktop / "posts.md", "desktop\n")
        self.wait_for(lambda: manager.status()["pendingChanges"])
        self.assertIsNone(manager.status()["lastPushAt"])
        self.wait_for(lambda: manager.status()["lastPushAt"] is not None)
        pushed_at = manager.status()["lastPushAt"]
        git(self.phone, "pull", "--ff-only")
        self.assertEqual((self.phone / "posts.md").read_text(), "desktop\n")
        self.phone_commit()
        remote_head = git(self.remote, "rev-parse", "HEAD")
        self.wait_for(lambda: (self.desktop / KNOWLEDGE).read_bytes() == PHONE.encode())
        time.sleep(0.75)
        self.assertEqual(manager.status()["lastPushAt"], pushed_at)
        self.assertFalse(manager.status()["pendingChanges"])
        self.assertEqual(git(self.remote, "rev-parse", "HEAD"), remote_head)

    def test_conflicting_reviews_rebase_on_remote_with_both_sides_intact(self):
        write(self.desktop / KNOWLEDGE, DESKTOP)
        write(self.desktop / "desktop.md", "desktop-only\n")
        write(self.phone / "phone.md", "phone-only\n")
        self.phone_commit()
        manager = self.manager()
        pulled = manager.pull_latest()
        self.assertTrue(pulled["ok"], pulled)
        self.assertTrue(pulled["merged"], pulled)
        self.assertEqual((self.desktop / KNOWLEDGE).read_bytes(), MERGED.encode())
        self.assertEqual((self.desktop / "desktop.md").read_text(), "desktop-only\n")
        self.assertEqual((self.desktop / "phone.md").read_text(), "phone-only\n")
        self.assertEqual(git(self.desktop, "status", "--porcelain"), "")
        self.assertEqual(git(self.desktop, "rev-list", "--parents", "-1", "HEAD").split()[1:],
                         [git(self.phone, "rev-parse", "HEAD").strip()])
        result = manager.flush()
        self.assertTrue(result["pushed"], result)
        self.assertEqual(git(self.desktop, "rev-parse", "HEAD"), git(self.remote, "rev-parse", "HEAD"))

    def test_conflict_with_remote_answer_edit_aborts_without_data_loss(self):
        write(self.desktop / KNOWLEDGE, DESKTOP)
        self.phone_commit(PHONE.replace("original", "phone answer"))
        manager = self.manager()
        result = manager.sync_push()
        self.assertFalse(result["ok"], result)
        self.assertEqual((self.desktop / KNOWLEDGE).read_bytes(), DESKTOP.encode())
        self.assertEqual(git(self.desktop, "status", "--porcelain"), "")
        self.assertFalse((self.desktop / ".git" / "rebase-merge").exists())

    def test_conflicting_reviews_merge_in_multiple_banks(self):
        nested = "题库/面经/补充.md"
        (self.desktop / nested).parent.mkdir(parents=True)
        write(self.desktop / nested, BASE)
        git(self.desktop, "add", "--", nested)
        git(self.desktop, "commit", "-m", "add secondary bank")
        git(self.desktop, "push", "origin", "main")
        git(self.phone, "pull", "--ff-only", "origin", "main")
        for path in (KNOWLEDGE, nested):
            write(self.desktop / path, DESKTOP)
            write(self.phone / path, PHONE)
        git(self.phone, "add", "-A")
        git(self.phone, "commit", "-m", "phone reviews both banks")
        git(self.phone, "push", "origin", "main")
        result = self.manager(watchScope="repo", watchGlobs=["**/*"]).sync_push()
        self.assertTrue(result["ok"] and result["merged"] and result["pushed"], result)
        for path in (KNOWLEDGE, nested):
            self.assertEqual((self.desktop / path).read_bytes(), MERGED.encode())
        self.assertEqual(git(self.desktop, "status", "--porcelain"), "")

    def test_flush_commits_only_watched_files_even_with_binary_staged(self):
        manager = self.manager(debounceSeconds=1000)
        manager.start()
        write(self.desktop / KNOWLEDGE, DESKTOP)
        write(self.desktop / ".offerlib-tmp.md", "temporary\n")
        (self.desktop / "image.png").write_bytes(b"\x00")
        git(self.desktop, "add", "image.png")
        manager.notify_review_write()
        result = manager.flush()
        self.assertTrue(result["committed"] and result["pushed"], result)
        self.assertEqual(git(self.desktop, "diff", "--cached", "--name-only").strip(), "image.png")
        self.assertNotIn("image.png", git(self.remote, "ls-tree", "--name-only", "HEAD"))
        self.assertNotIn(".offerlib-tmp.md", git(self.remote, "ls-tree", "--name-only", "HEAD"))
        self.assertIn("card review", git(self.remote, "log", "-1", "--format=%s"))
        self.assertFalse(manager.status()["pendingChanges"])

    def test_app_update_fast_forwards_clean_tree_and_skips_dirty_tree(self):
        self.phone_commit()
        write(self.desktop / "posts.md", "dirty\n")
        head = git(self.desktop, "rev-parse", "HEAD")
        skipped = check_app_update(self.desktop)
        self.assertTrue(skipped.get("skipped"), skipped)
        self.assertEqual(git(self.desktop, "rev-parse", "HEAD"), head)
        self.assertEqual((self.desktop / "posts.md").read_text(), "dirty\n")
        git(self.desktop, "restore", "posts.md")
        git(self.desktop, "branch", "--unset-upstream")
        updated = check_app_update(self.desktop)
        self.assertTrue(updated["updated"], updated)
        self.assertEqual(updated["behind"], 1)
        self.assertEqual(git(self.desktop, "rev-parse", "HEAD"), git(self.phone, "rev-parse", "HEAD"))

    def test_non_git_and_missing_remote_degrade_gracefully(self):
        manager = self.manager(remote="missing")
        self.assertEqual(manager.status()["reason"], "no_remote")
        self.desktop = self.root / "outside"
        self.desktop.mkdir()
        manager = self.manager()
        manager.start()
        self.assertFalse(manager.status()["enabled"])
        self.assertEqual(manager.status()["reason"], "notes_not_git_repo")
        self.assertFalse(manager.flush()["ok"])

    def test_retry_preserves_local_commit_after_fetch_failure(self):
        manager = self.manager(pullOnStart=False)
        write(self.desktop / "posts.md", "offline edit\n")
        git(self.desktop, "remote", "set-url", "origin", str(self.root / "missing.git"))
        failed = manager.flush()
        self.assertTrue(failed["committed"], failed)
        self.assertFalse(failed["ok"], failed)
        self.assertTrue(manager.status()["pendingChanges"])
        self.assertEqual(manager.retry_delay, 30)
        git(self.desktop, "remote", "set-url", "origin", str(self.remote))
        retried = manager.flush()
        self.assertTrue(retried["pushed"], retried)
        self.assertFalse(retried["committed"], retried)
        self.assertEqual(manager.retry_delay, 15)

    def test_http_sync_routes_mobile_redirect_and_shutdown(self):
        self.phone_commit()
        with patch.dict(os.environ, OFFERLIB_APP_UPDATE_JSON='{"checked": true}'):
            manager = self.manager()
        handler = server.make_handler(self.library, None, server.ReviewWriter(self.library), None, None, None,
                                      manager, lambda: http.shutdown())
        http = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        thread = threading.Thread(target=http.serve_forever, daemon=True)
        thread.start()

        def close():
            http.shutdown()
            thread.join(timeout=5)
            http.server_close()

        self.addCleanup(close)

        def request(method, path, authorized=True, payload=None):
            with self.subTest(method=method, path=path, authorized=authorized):
                connection = HTTPConnection(*http.server_address, timeout=15)
                try:
                    body = json.dumps(payload).encode("utf-8") if payload is not None else None
                    connection.request(method, path, body=body, headers={"X-OfferLib": "1"} if authorized else {})
                    response = connection.getresponse()
                    body = response.read()
                    if response.getheader("Content-Type", "").startswith("application/json"):
                        body = json.loads(body)
                    return response.status, response.getheader("Location"), body
                finally:
                    connection.close()

        status, _, payload = request("GET", "/api/sync/status")
        self.assertEqual(status, 200)
        self.assertEqual(set(payload), set("configured enabled state reason repoRoot branch remote lastPullAt lastPushAt lastCommit pendingChanges dirtyFiles lastAction lastError appUpdate".split()))
        self.assertEqual(payload["appUpdate"], {"checked": True})
        for path in ("/api/sync/pull", "/api/sync/push", "/api/sync/flush", "/api/shutdown"):
            self.assertEqual(request("POST", path, False)[0], 403)
        _, _, pulled = request("POST", "/api/sync/pull")
        self.assertTrue(pulled["updated"], pulled)
        self.assertEqual(pulled["version"], self.library.version())
        write(self.desktop / KNOWLEDGE, PHONE.replace("- 答案：", "- 得分点（2）：first｜second\r\n- 答案："))
        review = dict(id="redis", line="2026-12-08 1/2", points=2, expectStatus="✅", status="🟡")
        self.assertTrue(request("POST", "/api/review", payload=review)[2]["ok"])
        self.assertTrue(manager.status()["pendingChanges"])
        self.assertTrue(request("POST", "/api/review/undo", payload=dict(review, prevStatus="✅"))[2]["ok"])
        write(self.desktop / "posts.md", "API push\n")
        _, _, pushed = request("POST", "/api/sync/push")
        self.assertTrue(pushed["committed"] and pushed["pushed"], pushed)
        self.assertTrue(request("POST", "/api/sync/flush")[2]["ok"])
        self.assertEqual(request("GET", "/mobile")[:2], (301, "/"))
        self.assertEqual(request("GET", "/mobile/")[:2], (301, "/"))
        write(self.desktop / "posts.md", "API shutdown\n")
        _, _, stopped = request("POST", "/api/shutdown")
        self.assertTrue(stopped["flushed"], stopped)
        thread.join(timeout=5)
        self.assertFalse(thread.is_alive())
        self.assertEqual(git(self.remote, "show", "HEAD:posts.md"), "API shutdown\n")

    def test_repo_watch_scope_syncs_all_files_in_knowledge_base(self):
        sub_notes = self.desktop / "真题"
        sub_notes.mkdir()
        write(sub_notes / KNOWLEDGE, BASE)
        write(sub_notes / "posts.md", "posts\n")
        git(self.desktop, "add", "-A")
        git(self.desktop, "commit", "-m", "move into subdir")
        git(self.desktop, "push", "origin", "main")
        cfg = dict(
            notesDir=str(sub_notes), knowledgeFile=KNOWLEDGE, postsFile="posts.md",
            sync=dict(repoDir=str(self.desktop), watchScope="repo", watchGlobs=["**/*"],
                      branch="main", pollSeconds=0.1, debounceSeconds=0.1, pullOnStart=False),
        )
        manager = GitSyncManager(cfg, server.Library(cfg), self.root)
        self.assertTrue(manager.status()["enabled"])
        (self.desktop / "项目精讲").mkdir()
        (self.desktop / "项目文档").mkdir()
        write(self.desktop / "项目精讲" / "demo.html", "<h1>hi</h1>\n")
        write(self.desktop / "项目文档" / "doc.md", "# doc\n")
        pushed = manager.flush()
        self.assertTrue(pushed["ok"] and pushed["pushed"], pushed)
        self.assertEqual(git(self.remote, "show", "HEAD:项目精讲/demo.html"), "<h1>hi</h1>\n")
        self.assertEqual(git(self.remote, "show", "HEAD:项目文档/doc.md"), "# doc\n")

    def test_diary_and_activity_json_conflicts_auto_merge(self):
        cfg = dict(
            notesDir=str(self.desktop), knowledgeFile=KNOWLEDGE, postsFile="posts.md",
            sync=dict(repoDir=str(self.desktop), watchScope="repo", watchGlobs=["**/*"],
                      branch="main", pollSeconds=0.1, debounceSeconds=0.1, pullOnStart=False),
        )
        manager = GitSyncManager(cfg, server.Library(cfg), self.root)

        # 1. Add/add conflict: phone creates empty shells while desktop creates real diary + activity
        (self.phone / "diary").mkdir()
        (self.phone / "meta").mkdir()
        write(self.phone / "diary/lens-state.json", json.dumps({
            "version": 1, "name": "我的日记", "entries": [], "categories": [], "categoriesLocked": False,
            "tasks": [], "daily": [], "days": {}, "weekly": {}, "createdAt": 200, "updatedAt": 200,
        }, ensure_ascii=False))
        write(self.phone / "meta/activity.json", json.dumps({"since": "", "events": []}, ensure_ascii=False))
        git(self.phone, "add", "-A")
        git(self.phone, "commit", "-m", "phone init empty diary and activity")
        git(self.phone, "push", "origin", "main")

        (self.desktop / "diary").mkdir()
        (self.desktop / "meta").mkdir()
        write(self.desktop / "diary/lens-state.json", json.dumps({
            "version": 1, "name": "我的日记",
            "entries": [{"date": "2026-12-06", "paras": ["刷了 Redis"], "importedAt": 100}],
            "categories": [{"id": "study", "name": "学习", "mode": "bars", "color": "#2563eb"}],
            "categoriesLocked": True, "tasks": [], "daily": [],
            "days": {"2026-12-06": {"mood": 4, "summary": "状态不错", "analyzedAt": 150}},
            "weekly": {}, "createdAt": 100, "updatedAt": 150,
        }, ensure_ascii=False))
        write(self.desktop / "meta/activity.json", json.dumps({
            "since": "2026-12-06",
            "events": [{"date": "2026-12-06", "at": "2026-12-06T10:00:00", "type": "graded", "id": "redis", "to": "✅"}],
        }, ensure_ascii=False))
        pushed = manager.flush()
        self.assertTrue(pushed["ok"] and pushed["pushed"] and pushed["merged"], pushed)
        remote_diary = json.loads(git(self.remote, "show", "HEAD:diary/lens-state.json"))
        remote_act = json.loads(git(self.remote, "show", "HEAD:meta/activity.json"))
        self.assertEqual([e["date"] for e in remote_diary["entries"]], ["2026-12-06"])
        self.assertTrue(remote_diary["categoriesLocked"])
        self.assertEqual(len(remote_act["events"]), 1)

        # 2. Simultaneous 3-file conflict: knowledge.md + diary/lens-state.json + meta/activity.json
        git(self.phone, "pull", "--rebase", "origin", "main")
        write(self.phone / KNOWLEDGE, PHONE)
        p_diary = json.loads((self.phone / "diary/lens-state.json").read_text(encoding="utf-8"))
        p_diary["entries"][0].update(paras=["手机补记", "刷了 Redis"], importedAt=300)
        p_diary["entries"].append({"date": "2026-12-07", "paras": ["手机打卡"], "importedAt": 300})
        p_diary["updatedAt"] = 300
        write(self.phone / "diary/lens-state.json", json.dumps(p_diary, ensure_ascii=False))
        p_act = json.loads((self.phone / "meta/activity.json").read_text(encoding="utf-8"))
        p_act["events"].append({"date": "2026-12-07", "at": "2026-12-07T09:00:00", "type": "graded", "id": "mysql", "to": "🟡"})
        write(self.phone / "meta/activity.json", json.dumps(p_act, ensure_ascii=False))
        git(self.phone, "add", "-A")
        git(self.phone, "commit", "-m", "phone review + diary + activity")
        git(self.phone, "push", "origin", "main")

        write(self.desktop / KNOWLEDGE, DESKTOP)
        d_diary = json.loads((self.desktop / "diary/lens-state.json").read_text(encoding="utf-8"))
        d_diary["tasks"] = [{"id": "redis", "cat": "study", "name": "Redis", "segments": [
            {"name": "复习", "refs": {"2026-12-06": [0]}},
        ]}]
        d_diary["daily"] = [{"date": "2026-12-06", "cat": "study", "label": "", "tag": "", "paras": [0]}]
        d_diary["entries"].append({"date": "2026-12-05", "paras": ["电脑补记"], "importedAt": 250})
        d_diary["updatedAt"] = 250
        write(self.desktop / "diary/lens-state.json", json.dumps(d_diary, ensure_ascii=False))
        d_act = json.loads((self.desktop / "meta/activity.json").read_text(encoding="utf-8"))
        d_act["events"].append({"date": "2026-12-05", "at": "2026-12-05T18:00:00", "type": "question", "id": "jvm"})
        write(self.desktop / "meta/activity.json", json.dumps(d_act, ensure_ascii=False))
        pushed2 = manager.flush()
        self.assertTrue(pushed2["ok"] and pushed2["pushed"] and pushed2["merged"], pushed2)
        final_diary = json.loads(git(self.remote, "show", "HEAD:diary/lens-state.json"))
        final_act = json.loads(git(self.remote, "show", "HEAD:meta/activity.json"))
        final_md = git(self.remote, "show", f"HEAD:{KNOWLEDGE}")
        self.assertEqual([e["date"] for e in final_diary["entries"]], ["2026-12-05", "2026-12-06", "2026-12-07"])
        self.assertEqual(final_diary["entries"][1]["paras"], ["手机补记", "刷了 Redis"])
        self.assertEqual(final_diary["tasks"][0]["segments"][0]["refs"], {"2026-12-06": [1]})
        self.assertEqual(final_diary["daily"][0]["paras"], [1])
        self.assertEqual(len(final_act["events"]), 3)
        self.assertIn("- 答案：desktop answer\r\n", final_md)
        self.assertIn("- 复习：2026-12-07 2/2\r\n", final_md)
        self.assertIn('<a id="new"></a>', final_md)

class WorkspaceTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.repo = self.root / "repository"
        self.notes = self.repo / "questions"
        self.notes.mkdir(parents=True)
        self.library = server.Library(dict(notesDir=str(self.notes), knowledgeFile="knowledge.md", postsFile="posts.md"))
        self.projects = server.Projects([{
            "id": "legacy-project", "name": "Legacy", "layout": "chapters", "root": str(self.repo / "legacy-docs"),
            "pages": [{"title": "Overview", "file": str(self.repo / "legacy-docs" / "index.html")}],
        }])
        self.manager = Mock(repo=self.repo, lock=threading.RLock(), stopped=threading.Event())
        handler = server.make_handler(self.library, self.projects, server.ReviewWriter(self.library),
                                      None, None, None, self.manager, None)
        self.http = ThreadingHTTPServer(("127.0.0.1", 0), handler)
        self.thread = threading.Thread(target=self.http.serve_forever, daemon=True)
        self.thread.start()
        self.addCleanup(self.http.server_close)
        self.addCleanup(self.thread.join, 5)
        self.addCleanup(self.http.shutdown)

    def request(self, method, path, data=None, authorized=True, origin=None):
        connection = HTTPConnection(*self.http.server_address, timeout=5)
        headers = {"X-OfferLib": "1"} if authorized else {}
        if origin:
            headers["Origin"] = origin
        try:
            connection.request(method, path, body=json.dumps(data).encode("utf-8") if data is not None else None,
                               headers=headers)
            result = connection.getresponse()
            content = result.read()
            if result.getheader("Content-Type", "").startswith("application/json"):
                content = json.loads(content)
            return result.status, content
        finally:
            connection.close()

    def get_path(self, route, path):
        return self.request("GET", route + "?" + urlencode({"path": path}))

    def test_workspace_defaults_and_round_trip(self):
        status, config = self.request("GET", "/api/workspace")
        self.assertEqual(status, 200)
        self.assertEqual(config["schemaVersion"], 1)
        self.assertEqual(config["paths"]["knowledge"], "questions/knowledge.md")
        self.assertEqual(config["library"], {"root": "questions", "defaultReviewable": False, "reviewRules": {"knowledge.md": True}})
        self.assertEqual(config["projects"][0]["root"], "legacy-docs")
        self.assertEqual(config["projects"][0]["pages"][0]["file"], "legacy-docs/index.html")
        config["name"] = "A shared workspace"
        config["library"]["reviewRules"].update({"AI": False, "AI/Agent.md": True})
        self.assertEqual(self.request("POST", "/api/workspace", config, authorized=False)[0], 403)
        self.assertEqual(self.request("POST", "/api/workspace", config, origin="https://example.invalid")[0], 403)
        self.assertEqual(self.request("POST", "/api/workspace", config)[0], 200)
        self.assertEqual(self.request("GET", "/api/workspace"), (200, config))
        self.assertEqual(json.loads((self.repo / "workspace.json").read_text(encoding="utf-8")), config)
        self.manager.notify_review_write.assert_called_once()

    def test_tree_lists_nested_markdown_with_exact_file_digests(self):
        raw = "\ufeff# 题库\r\n第二行\r\n".encode("utf-8")
        for path in ("AI/Agent.MD", "AI/deep/Redis.md", ".hidden/secrets.md", "AI/.hidden.md", "AI/other.txt"):
            target = self.notes / path
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(raw)
        write(self.repo / "outside.md", "different root")
        expected = [{"relPath": path, "repoPath": "questions/" + path, "name": Path(path).name,
                     "sha": hashlib.sha256(raw).hexdigest(), "size": len(raw)} for path in ("AI/Agent.MD", "AI/deep/Redis.md")]
        self.assertEqual(self.get_path("/api/tree", "questions"), (200, {"files": expected}))
        self.assertEqual(self.get_path("/api/tree", "questions/AI/deep")[1]["files"][0]["relPath"], "Redis.md")
        self.assertEqual(self.get_path("/api/tree", "questions/missing"), (200, {"files": []}))
        self.assertEqual(len(self.get_path("/api/tree", "")[1]["files"]), 3)
        for path in ("../outside", "questions/../../outside", str(self.root), "questions\\..", ".git", "questions/AI:stream",
                     "questions/NUL", "questions/NUL.md", "questions/\x00file"):
            with self.subTest(path=path):
                self.assertIn(self.get_path("/api/tree", path)[0], (400, 403))

    def test_review_and_undo_target_the_supplied_bank_with_the_same_anchor(self):
        text = BASE.replace("- 答案：", "- 得分点（2）：first｜second\r\n- 答案：")
        write(self.notes / "knowledge.md", text)
        nested = self.notes / "AI" / "额外题库.md"
        nested.parent.mkdir()
        write(nested, text)
        review = {"id": "redis", "file": "questions/AI/额外题库.md", "line": "2026-12-07 2/2", "points": 2,
                  "expectStatus": "🟡", "status": "✅"}
        for bad in ("../outside.md", "questions/NUL.md", "questions/AI/额外题库.md:stream", "questions/AI", "questions/unknown.md"):
            with self.subTest(file=bad):
                self.assertIn(self.request("POST", "/api/review", dict(review, file=bad))[0], (400, 403, 404))
        self.assertEqual(self.request("POST", "/api/review", review)[0], 200)
        self.assertEqual((self.notes / "knowledge.md").read_bytes(), text.encode())
        self.assertIn("- 复习：2026-12-07 2/2\r\n- 得分点".encode(), nested.read_bytes())
        self.assertEqual(self.request("POST", "/api/review/undo", dict(review, prevStatus="🟡"))[0], 200)
        self.assertEqual(nested.read_bytes(), text.encode())
        self.assertEqual(self.manager.notify_review_write.call_count, 2)

    def test_file_round_trip_sha_and_directory_listing(self):
        path = "questions/中文.md"
        text = "\ufeff# 题库\r\n第二行\r\n"
        raw = text.encode("utf-8")
        self.assertEqual(self.get_path("/api/file", path)[0], 404)
        status, result = self.request("POST", "/api/file", {"path": path, "text": text, "expectedSha": ""})
        sha = hashlib.sha256(raw).hexdigest()
        self.assertEqual((status, result), (200, {"ok": True, "sha": sha, "size": len(raw)}))
        self.assertEqual((self.repo / path).read_bytes(), raw)
        self.assertEqual(self.get_path("/api/file", path), (200, {"path": path, "text": text, "sha": sha, "size": len(raw)}))
        self.assertEqual(self.request("POST", "/api/file", {"path": path, "text": "stale", "expectedSha": ""})[0], 409)
        self.assertEqual(self.get_path("/api/list", "questions"), (200, {
            "entries": [{"name": "中文.md", "path": path, "type": "file", "size": len(raw)}],
        }))
        self.assertEqual(self.request("GET", "/api/list")[1]["entries"][0]["type"], "dir")
        self.assertEqual(self.get_path("/api/list", "missing")[0], 404)
        self.manager.notify_review_write.assert_called_once()

    def test_traversal_and_unmarked_writes_are_rejected(self):
        outside = self.root / "outside.md"
        write(outside, "outside")
        for path in ("../outside.md", "questions/../../outside.md", str(outside), "questions\\..\\..\\outside.md",
                     ".git/config", "questions/notes.md:stream", "questions/NUL"):
            with self.subTest(path=path):
                self.assertIn(self.get_path("/api/file", path)[0], (400, 403))
                self.assertIn(self.get_path("/api/list", path)[0], (400, 403))
                self.assertIn(self.request("POST", "/api/file", {"path": path, "text": "overwritten"})[0], (400, 403))
        self.assertEqual(self.request("POST", "/api/file", {"path": "new.md", "text": ""}, authorized=False)[0], 403)
        self.assertEqual(outside.read_text(), "outside")
        self.manager.notify_review_write.assert_not_called()

    def test_symlink_cannot_leave_workspace(self):
        outside = self.root / "outside"
        outside.mkdir()
        write(outside / "data.md", "outside")
        try:
            (self.repo / "link").symlink_to(outside, target_is_directory=True)
        except OSError:
            if os.name != "nt":
                raise
            # Junctions exercise the same resolved-path boundary without Windows symlink privileges.
            subprocess.run(["cmd.exe", "/d", "/c", "mklink", "/J", str(self.repo / "link"), str(outside)],
                           check=True, capture_output=True, timeout=5)
        self.assertEqual(self.get_path("/api/file", "link/data.md")[0], 403)
        self.assertEqual(self.request("POST", "/api/file", {"path": "link/data.md", "text": "bad"})[0], 403)
        self.assertNotIn("link", [entry["name"] for entry in self.request("GET", "/api/list")[1]["entries"]])

    def test_projects_registered_in_workspace_are_served(self):
        folder = self.repo / "project"
        (folder / "docs").mkdir(parents=True)
        write(folder / "docs" / "outline.md", "## 1. Inventory")
        write(folder / "demo.html", "<title>Demo</title>")
        workspace_project = {"id": "new", "name": "New", "layout": "chapters", "root": "project",
                             "layers": [{"label": "Outline", "file": "docs/outline.md"}],
                             "pages": [{"title": "Demo", "file": "project/demo.html"}]}
        self.assertEqual(self.request("POST", "/api/workspace", {"projects": [workspace_project]})[0], 200)
        self.assertEqual(self.request("GET", "/api/project?id=new")[1]["files"], {"docs/outline.md": "## 1. Inventory"})
        self.assertEqual(self.request("GET", "/api/project-page?id=new&i=0"), (200, b"<title>Demo</title>"))
        self.assertEqual(self.request("GET", "/api/project-asset?id=new&path=demo.html"), (200, b"<title>Demo</title>"))
        self.assertEqual(self.request("GET", "/api/project-asset?id=new&path=../workspace.json")[0], 404)

    def test_static_serves_dist_routes_and_build_hint(self):
        dist = self.root / "dist"
        with patch.object(server, "ROOT", self.root):
            status, body = self.request("GET", "/")
            self.assertEqual(status, 503)
            self.assertIn("npm run build".encode(), body)
            dist.mkdir()
            write(dist / "index.html", "<head><title>OfferForge</title></head>")
            self.assertEqual(self.request("GET", "/"), (200, b"<head><title>OfferForge</title></head>"))
            self.assertEqual(self.request("GET", "/diary/day"), (200, b'<head><base href="/"><title>OfferForge</title></head>'))
            self.assertEqual(self.request("GET", "/legacy/")[0], 301)
            self.assertEqual(self.request("GET", "/mobile/")[0], 301)
            self.assertEqual(self.request("GET", "/api/missing")[0], 404)
            self.assertEqual(self.request("GET", "/missing.js")[0], 404)

    def test_config_falls_back_to_example_then_defaults(self):
        config_path = self.root / "config.json"
        with patch.object(server, "CONFIG_PATH", config_path):
            args = argparse.Namespace(notes=None, port=None)
            self.assertEqual(server.load_config(args), server.DEFAULT_CONFIG)
            write(self.root / "config.example.json", '{"notesDir": "notes", "port": 4321}')
            config = server.load_config(args)
            self.assertEqual(config["port"], 4321)
            self.assertEqual(Path(config["notesDir"]), self.root / "notes")
