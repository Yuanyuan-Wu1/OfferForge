// 手机端同步的合并引擎与 GitHub 客户端测试：node --test tests/test_mobile_merge.mjs
import { test } from "node:test";
import assert from "node:assert/strict";

import { applyReviewOpsToMarkdown, compactPendingOps } from "../web/mobile/review-merge.js";
import { utf8ToBase64, base64ToUtf8, GitHubSyncClient, encodePath, buildCommitMessage } from "../web/mobile/github-sync.js";
import { buildLibrary } from "../web/parser.js";

const NOTE = [
  "# 真题",
  "",
  "## 1. Java",
  "",
  "### 集合",
  "",
  '<a id="J-01"></a>',
  "##### J-01 HashMap 的扩容过程",
  "- 来源：2026-11-01 某厂一面（出现 1 次）",
  "- 状态：❌",
  "- 复习：2026-11-20 1/3，漏：② 懒加载｜③ 迁移；🟡 → ❌",
  "- 得分点（3）：初始容量 16｜第一次 put 懒加载｜迁移时 hash & oldCap",
  "- 答案：",
  "  扩容时容量翻倍。",
  "  - 复习：这一行在答案里，不算字段",
  "",
  '<a id="J-02"></a>',
  "##### J-02 ConcurrentHashMap 怎么保证线程安全",
  "- 来源：2026-11-02 某厂二面（出现 1 次）",
  "- 状态：🟡",
  "- 得分点（2）：CAS + synchronized｜volatile 读",
  "- 答案：",
  "  桶头加锁。",
  "",
  "---",
  "",
  "## 2. Redis",
  "",
  '<a id="R-01"></a>',
  "##### R-01 Redis 为什么快",
  "- 来源：2026-11-03 某厂一面（出现 1 次）",
  "- 状态：✅",
  "- 复习：2026-12-05 2/2 全中",
  "- 得分点（2）：内存｜IO 多路复用",
  "- 答案：内存 + 单线程 + epoll。",
  "",
];

const LF = NOTE.join("\n");
const CRLF_BOM = "﻿" + NOTE.join("\r\n");

const op = (o) => ({ opId: Math.random().toString(36).slice(2), createdAt: "2026-12-07T08:00:00Z", ...o });
const appendJ01 = op({ type: "append", qid: "J-01", line: "2026-12-07 3/3 全中；❌ → ✅", status: "✅", prevStatus: "❌" });

function linesOf(text) {
  return text.replace(/^﻿/, "").split(/\r?\n/);
}

test("append：保留 BOM 与 CRLF，复习行插在得分点之前，并更新状态", () => {
  const r = applyReviewOpsToMarkdown(CRLF_BOM, [appendJ01]);
  assert.equal(r.appliedCount, 1);
  assert.equal(r.skippedCount, 0);
  assert.ok(r.text.startsWith("﻿"), "BOM 被保留");
  assert.ok(!/[^\r]\n/.test(r.text), "所有换行仍是 CRLF");
  const ls = linesOf(r.text);
  const pts = ls.indexOf("- 得分点（3）：初始容量 16｜第一次 put 懒加载｜迁移时 hash & oldCap");
  assert.equal(ls[pts - 1], "- 复习：2026-12-07 3/3 全中；❌ → ✅");
  assert.equal(ls[pts - 2], "- 复习：2026-11-20 1/3，漏：② 懒加载｜③ 迁移；🟡 → ❌");
  assert.equal(ls[ls.indexOf("##### J-01 HashMap 的扩容过程") + 2], "- 状态：✅");

  // 期望结果 = 原文只多一行、改一行，其余逐字节一致
  const expected = CRLF_BOM.replace("- 状态：❌\r\n", "- 状态：✅\r\n").replace(
    "- 得分点（3）",
    "- 复习：2026-12-07 3/3 全中；❌ → ✅\r\n- 得分点（3）",
  );
  assert.equal(r.text, expected);
  // 其他题和答案完全不动
  assert.ok(r.text.includes("- 状态：🟡\r\n- 得分点（2）：CAS"));
  assert.ok(r.text.includes("  - 复习：这一行在答案里，不算字段\r\n"));

  const lib = buildLibrary(r.text, "");
  const q = lib.byId.get("J-01");
  assert.equal(q.status, "✅");
  assert.equal(q.reviews.length, 2);
});

test("append：LF 文件、无 BOM 时同样只改目标行", () => {
  const r = applyReviewOpsToMarkdown(LF, [appendJ01]);
  assert.ok(!r.text.startsWith("﻿"));
  assert.ok(!r.text.includes("\r"));
  assert.equal(r.text.length, LF.length + "- 复习：2026-12-07 3/3 全中；❌ → ✅\n".length);
});

test("append：没有得分点时插在答案之前；都没有时追加在字段末尾", () => {
  const noPoints = LF.replace("- 得分点（2）：CAS + synchronized｜volatile 读\n", "");
  const r1 = applyReviewOpsToMarkdown(noPoints, [op({ type: "append", qid: "J-02", line: "2026-12-07 1/2，漏：② volatile", status: "🟡" })]);
  assert.ok(r1.text.includes("- 状态：🟡\n- 复习：2026-12-07 1/2，漏：② volatile\n- 答案："));

  const tail = "<a id=\"X-1\"></a>\n##### X-1 标题\n- 状态：❌";
  const r2 = applyReviewOpsToMarkdown(tail, [op({ type: "append", qid: "X-1", line: "2026-12-07 0/1", status: "❌" })]);
  assert.equal(r2.text, tail + "\n- 复习：2026-12-07 0/1");
});

test("幂等：同一条 append 重复应用不会产生重复记录", () => {
  const once = applyReviewOpsToMarkdown(CRLF_BOM, [appendJ01]);
  const twice = applyReviewOpsToMarkdown(once.text, [appendJ01]);
  assert.equal(twice.text, once.text);
  assert.equal(twice.appliedCount, 0);
  assert.equal(twice.skippedCount, 1);
  const both = applyReviewOpsToMarkdown(CRLF_BOM, [appendJ01, { ...appendJ01, opId: "dup" }]);
  assert.equal(both.text, once.text);
  assert.equal(both.appliedCount, 1);
  assert.equal(both.skippedCount, 1);
});

test("无冲突合并：电脑端改了答案、新增了题，手机端的复习照样干净地合进去", () => {
  // 手机拉到的是旧版本；电脑端随后修改答案并新增一道题
  const desktop = LF.replace("  扩容时容量翻倍。", "  扩容时容量翻倍，并重新分配桶（电脑端补充）。").replace(
    "---\n",
    '<a id="J-03"></a>\n##### J-03 新题：LinkedHashMap 实现 LRU\n- 来源：2026-12-06 某厂三面（出现 1 次）\n- 状态：⏳\n- 答案：accessOrder=true。\n\n---\n',
  );
  const r = applyReviewOpsToMarkdown(desktop, [appendJ01]);
  assert.equal(r.appliedCount, 1);
  assert.ok(r.text.includes("扩容时容量翻倍，并重新分配桶（电脑端补充）。"));
  assert.ok(r.text.includes("##### J-03 新题：LinkedHashMap 实现 LRU"));
  assert.ok(r.text.includes("- 复习：2026-12-07 3/3 全中；❌ → ✅\n- 得分点（3）"));
  const expected = desktop
    .replace("- 状态：❌\n", "- 状态：✅\n")
    .replace("- 得分点（3）", "- 复习：2026-12-07 3/3 全中；❌ → ✅\n- 得分点（3）");
  assert.equal(r.text, expected);
  const lib = buildLibrary(r.text, "");
  assert.equal(lib.questions.length, 4);
  assert.equal(lib.byId.get("J-03").status, "⏳");
});

test("状态保护：远端已有更新日期的复习时，补上较早的手机记录但不回退状态", () => {
  // 电脑端 12-08 已复习 J-01 并标为 ✅；手机离线时（12-07）做的是 1/3 ❌
  const remote = LF.replace("- 状态：❌", "- 状态：✅").replace("- 得分点（3）", "- 复习：2026-12-08 3/3 全中；❌ → ✅\n- 得分点（3）");
  const older = op({ type: "append", qid: "J-01", line: "2026-12-07 1/3，漏：② 懒加载｜③ 迁移", status: "❌" });
  const r = applyReviewOpsToMarkdown(remote, [older]);
  assert.equal(r.appliedCount, 1);
  const j01 = buildLibrary(r.text, "").byId.get("J-01");
  assert.equal(j01.status, "✅", "状态没有被回退成 ❌");
  assert.equal(j01.reviews.length, 3);
  assert.ok(r.text.includes("- 复习：2026-12-07 1/3，漏：② 懒加载｜③ 迁移\n- 得分点（3）"), "记录仍然补上");
  assert.ok(r.warnings.some((w) => w.includes("2026-12-08")));

  // 同一天的复习可以更新状态
  const sameDay = applyReviewOpsToMarkdown(remote, [op({ type: "append", qid: "J-01", line: "2026-12-08 0/3", status: "❌" })]);
  assert.ok(sameDay.text.includes("- 状态：❌\n"));
});

test("undo：删除最后一条匹配的复习并恢复状态；不匹配时不动", () => {
  const appended = applyReviewOpsToMarkdown(CRLF_BOM, [appendJ01]).text;
  const undo = op({ type: "undo", qid: "J-01", line: appendJ01.line, prevStatus: "❌", status: "✅" });
  const r = applyReviewOpsToMarkdown(appended, [undo]);
  assert.equal(r.appliedCount, 1);
  assert.equal(r.text, CRLF_BOM, "撤销后逐字节回到原文");

  // 已经撤销过：再撤销是空操作
  const again = applyReviewOpsToMarkdown(CRLF_BOM, [undo]);
  assert.equal(again.text, CRLF_BOM);
  assert.equal(again.skippedCount, 1);

  // append + undo 在同一批里重放 = 原文
  const pair = applyReviewOpsToMarkdown(CRLF_BOM, [appendJ01, undo]);
  assert.equal(pair.text, CRLF_BOM);

  // 之后电脑端又加了一条复习：撤销不能删掉别人的记录
  const later = appended.replace("- 得分点（3）", "- 复习：2026-12-08 2/3；✅ → 🟡\r\n- 得分点（3）");
  const blocked = applyReviewOpsToMarkdown(later, [undo]);
  assert.equal(blocked.text, later);
});

test("compactPendingOps：撤销还没推送的 append 时直接在本地抵消", () => {
  const a = op({ type: "append", qid: "J-01", line: "L1", status: "✅" });
  const b = op({ type: "append", qid: "J-02", line: "L2", status: "🟡" });
  let ops = compactPendingOps([], a);
  ops = compactPendingOps(ops, b);
  assert.deepEqual(ops.map((o) => o.opId), [a.opId, b.opId]);

  const undoB = op({ type: "undo", qid: "J-02", line: "L2", prevStatus: "🟡", status: "🟡" });
  const compacted = compactPendingOps(ops, undoB);
  assert.deepEqual(compacted.map((o) => o.opId), [a.opId]);
  assert.equal(ops.length, 2, "不修改原数组");

  // 已经推送（不在队列里）的 append：撤销需要排队推送
  const undoX = op({ type: "undo", qid: "J-09", line: "LX", prevStatus: "❌", status: "✅" });
  assert.deepEqual(compactPendingOps(compacted, undoX).map((o) => o.type), ["append", "undo"]);

  // 正在推送中的 append 不能抵消，只能排一条 undo
  const locked = compactPendingOps(ops, undoB, { lockedIds: new Set([b.opId]) });
  assert.deepEqual(locked.map((o) => o.type), ["append", "append", "undo"]);

  // 同一个 opId 不重复入队
  assert.equal(compactPendingOps(ops, a).length, 2);
});

test("utf8ToBase64 / base64ToUtf8：中文、emoji、BOM 与大文本往返一致", () => {
  const samples = ["", "a", "中文", "✅🟡❌①②", "﻿# 标题\r\n- 状态：✅\r\n", "𠮷𝄞 surrogate pairs"];
  for (const s of samples) {
    assert.equal(base64ToUtf8(utf8ToBase64(s)), s);
  }
  assert.equal(utf8ToBase64("中文"), Buffer.from("中文", "utf8").toString("base64"));
  assert.equal(utf8ToBase64("﻿x"), Buffer.from([0xef, 0xbb, 0xbf, 0x78]).toString("base64"));

  const big = ("﻿" + NOTE.join("\r\n") + "✅🟡❌①②").repeat(600);
  assert.ok(Buffer.byteLength(big, "utf8") > 300 * 1024);
  const b64 = utf8ToBase64(big);
  assert.equal(b64, Buffer.from(big, "utf8").toString("base64"));
  assert.equal(base64ToUtf8(b64), big);
  // GitHub 返回的 base64 每 60 字符一个换行
  assert.equal(base64ToUtf8(b64.replace(/(.{60})/g, "$1\n")), big);
});

test("encodePath：中文逐段编码，保留 /", () => {
  assert.equal(encodePath("真题-按知识点.md"), "%E7%9C%9F%E9%A2%98-%E6%8C%89%E7%9F%A5%E8%AF%86%E7%82%B9.md");
  assert.equal(encodePath("/notes/面经 A/真题.md"), "notes/%E9%9D%A2%E7%BB%8F%20A/%E7%9C%9F%E9%A2%98.md");
});

// ---------- GitHub 客户端（mock fetch） ----------
function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
  };
}

function mockGitHub(initialText) {
  const remote = { text: initialText, sha: "sha-0", n: 0 };
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null, headers: init.headers, cache: init.cache });
    const u = new URL(url);
    if ((init.method || "GET") === "GET" && u.pathname.includes("/contents/")) {
      return jsonResponse(200, { type: "file", path: decodeURIComponent(u.pathname.split("/contents/")[1]), sha: remote.sha, size: remote.text.length, encoding: "base64", content: utf8ToBase64(remote.text).replace(/(.{60})/g, "$1\n") });
    }
    if (init.method === "PUT") {
      const body = JSON.parse(init.body);
      if (remote.beforePut) remote.beforePut(remote);
      if (body.sha !== remote.sha) return jsonResponse(409, { message: `is at ${remote.sha} but expected ${body.sha}` });
      remote.text = base64ToUtf8(body.content);
      remote.sha = `sha-${++remote.n}`;
      return jsonResponse(200, { content: { sha: remote.sha }, commit: { sha: `commit-${remote.n}` } });
    }
    return jsonResponse(404, { message: "Not Found" });
  };
  return { remote, calls, fetchImpl };
}

const CONFIG = { ownerRepo: "me/notes", token: "ghp_test", branch: "main" };

test("pushPendingOps：409 冲突后自动重新拉取、重新合并并成功提交", async () => {
  const gh = mockGitHub(CRLF_BOM);
  let conflicted = false;
  // 第一次 PUT 之前，电脑端抢先推送了一个修改（改答案 + 新增复习 J-02）
  gh.remote.beforePut = (r) => {
    if (conflicted) return;
    conflicted = true;
    r.text = r.text
      .replace("  桶头加锁。", "  桶头加锁（电脑端补充）。")
      .replace("- 得分点（2）：CAS", "- 复习：2026-12-07 2/2 全中；🟡 → ✅\r\n- 得分点（2）：CAS")
      .replace("- 状态：🟡", "- 状态：✅");
    r.sha = "sha-desktop";
  };
  const client = new GitHubSyncClient(CONFIG);
  const res = await client.pushPendingOps([appendJ01], { fetchImpl: gh.fetchImpl });

  assert.equal(res.ok, true);
  assert.equal(res.pushed, true);
  assert.equal(res.appliedCount, 1);
  assert.equal(res.commitSha, "commit-1");
  assert.equal(res.sha, "sha-1");
  assert.equal(res.mergedText, gh.remote.text);

  const methods = gh.calls.map((c) => c.method);
  assert.deepEqual(methods, ["GET", "PUT", "GET", "PUT"]);
  assert.equal(gh.calls[3].body.sha, "sha-desktop", "第二次提交基于电脑端的新 sha");
  assert.equal(gh.calls[3].body.branch, "main");
  assert.match(gh.calls[3].body.message, /^Mobile review: 1 review \(J-01\)/);

  // 两边的修改都在，且 BOM / CRLF 不变
  const t = gh.remote.text;
  assert.ok(t.startsWith("﻿"));
  assert.ok(!/[^\r]\n/.test(t));
  assert.ok(t.includes("桶头加锁（电脑端补充）。"));
  assert.ok(t.includes("- 复习：2026-12-07 2/2 全中；🟡 → ✅\r\n- 得分点（2）"));
  assert.ok(t.includes("- 状态：✅\r\n- 复习：2026-11-20"));
  assert.ok(t.includes("- 复习：2026-12-07 3/3 全中；❌ → ✅\r\n- 得分点（3）"));

  // 请求头与路径编码
  const get = gh.calls[0];
  assert.equal(get.headers.Authorization, "Bearer ghp_test");
  assert.equal(get.headers.Accept, "application/vnd.github+json");
  assert.equal(get.headers["X-GitHub-Api-Version"], "2022-11-28");
  assert.equal(get.cache, "no-store");
  assert.ok(get.url.startsWith("https://api.github.com/repos/me/notes/contents/%E7%9C%9F%E9%A2%98/%E7%9C%9F%E9%A2%98-%E6%8C%89%E7%9F%A5%E8%AF%86%E7%82%B9.md?ref=main"));
});

test("pushPendingOps：远端已包含全部操作时不提交", async () => {
  const gh = mockGitHub(applyReviewOpsToMarkdown(LF, [appendJ01]).text);
  const client = new GitHubSyncClient(CONFIG, { fetchImpl: gh.fetchImpl });
  const res = await client.pushPendingOps([appendJ01]);
  assert.equal(res.ok, true);
  assert.equal(res.pushed, false);
  assert.equal(res.appliedCount, 0);
  assert.equal(res.sha, "sha-0");
  assert.deepEqual(gh.calls.map((c) => c.method), ["GET"]);
});

test("pushPendingOps：持续冲突时在 maxRetries 次后报错", async () => {
  const gh = mockGitHub(LF);
  gh.remote.beforePut = (r) => {
    r.sha = `sha-moving-${Math.random()}`;
  };
  const client = new GitHubSyncClient(CONFIG, { fetchImpl: gh.fetchImpl });
  await assert.rejects(client.pushPendingOps([appendJ01], { maxRetries: 2 }), /重试 2 次仍冲突/);
  assert.equal(gh.calls.filter((c) => c.method === "PUT").length, 2);
});

test("错误信息：401 / 403 / 404 / 网络离线都给出可读的中文提示", async () => {
  const fail = (status) => async () => jsonResponse(status, { message: "x" });
  const client = new GitHubSyncClient(CONFIG);
  await assert.rejects(client.pullLibrary({ fetchImpl: fail(401) }), /Token 无效或已过期/);
  await assert.rejects(client.pullLibrary({ fetchImpl: fail(403) }), /Contents 的 Read and write/);
  await assert.rejects(client.pullLibrary({ fetchImpl: fail(404) }), /仓库 \/ 分支 \/ 文件路径不存在/);
  await assert.rejects(
    client.pullLibrary({
      fetchImpl: async () => {
        throw new TypeError("Failed to fetch");
      },
    }),
    /网络/,
  );
});

test("fetchFile：超过 1MB 时自动改用 Git Blobs API；pullLibrary 帖子文件缺失时返回空串", async () => {
  const text = "﻿" + LF;
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes("/git/blobs/")) return jsonResponse(200, { sha: "big-sha", encoding: "base64", content: utf8ToBase64(text) });
    if (url.includes(encodePath("真题/真题-按帖子.md"))) return jsonResponse(404, { message: "Not Found" });
    return jsonResponse(200, { type: "file", path: "真题/真题-按知识点.md", sha: "big-sha", size: 2_000_000, encoding: "none", content: "" });
  };
  const client = new GitHubSyncClient(CONFIG, { fetchImpl });
  const lib = await client.pullLibrary();
  assert.equal(lib.knowledgeText, text);
  assert.equal(lib.knowledgeSha, "big-sha");
  assert.equal(lib.postsText, "");
  assert.ok(calls.some((u) => u.endsWith("/repos/me/notes/git/blobs/big-sha")));

  const t = await client.testConnection();
  assert.equal(t.ok, true);
  assert.equal(t.questionHint, 3);
  assert.equal(t.hasPosts, false);
});

test("buildCommitMessage：英文标题 + 每条记录明细", () => {
  const msg = buildCommitMessage([appendJ01, op({ type: "undo", qid: "R-01", line: "2026-12-05 2/2 全中" })]);
  assert.match(msg, /^Mobile review: 1 review, 1 undo \(J-01, R-01\)\n\n- J-01: /);
  assert.match(msg, /- undo R-01: 2026-12-05 2\/2 全中$/);
});
