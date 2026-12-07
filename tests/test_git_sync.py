from __future__ import annotations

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
from unittest.mock import patch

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
        web = self.root / "web"
        (web / "mobile").mkdir(parents=True)
        write(web / "mobile" / "index.html", "<title>Mobile</title>")
        web_patch = patch.object(server, "WEB_DIR", web)
        web_patch.start()
        self.addCleanup(web_patch.stop)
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
        self.assertEqual(request("GET", "/mobile")[:2], (302, "/mobile/"))
        self.assertEqual(request("GET", "/mobile/")[2], b"<title>Mobile</title>")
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
