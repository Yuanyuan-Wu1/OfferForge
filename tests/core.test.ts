import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addDays, analyzeGitHubRepoProfile, applyImportToMarkdown, applyReviewOpsToMarkdown, base64ToUtf8, buildCompactIndex,
  buildDailyStudyDigest, buildDeck, buildFirstPassDeck, buildLibrary, buildProfileCollectionPrompt, buildTrackAPrompt,
  chatJSON, compactPendingOps, createStorageAdapter, dailyCounts, DEFAULT_DEVICE_SETTINGS, DEFAULT_WORKSPACE_CONFIG,
  DEMO_ACTIVITY, DEMO_DIARY_PROJECT, DEMO_KNOWLEDGE_MD, DEMO_POSTS_MD, DEMO_PROFILES, DEMO_PROJECT_DOCS, DEMO_WORKSPACE,
  detectLegacyWorkspace, emptyDiaryProject, encodePath, extractJSON, forecast, generateKnowledgeList, GitHubStorageAdapter,
  GitHubSyncError, gradeCardAnswer, heatmapGrid, idbClear, idbDel, idbGet, idbSet, isMockLLM, llmUsage, loadDeviceSettings,
  LocalCompanionAdapter, mergeActivityData, mergeDiaryProjects, newOpId, nextStatus, normalizeDiaryProject,
  normalizeProfilesData, normalizeWorkspaceConfig, parsePastedProfile, parseProject, pointStats, presetFields,
  projectExams, render, renderProjectPage, reviewLine, runTrackBStage1, runTrackBStage2, saveDeviceSettings,
  schedule, slug, streak, testLLMConnection, utf8ToBase64,
  buildLibraryTree, cacheFolderForOffline, collect, detectDocKind, getCachedLibraryText, libraryFile, libraryFiles,
  mergeMultiBankLibraries, normalizeLibraryConfig, parseDocNote, rangeOf, readTextCached, resolveLibraryLink, resolveReviewable, setReviewRule,
  appendToTrash, markDeletedInPosts, parseTrash, relinkInPosts, removeQuestionFromMarkdown, removeTrashEntry,
  restoreQuestionToMarkdown, TRASH_FILE,
  type ChatMessage, type DeviceSettings, type FetchImpl, type ImportNewQuestionDraft, type ImportStage1Result,
  type LibraryTreeFile, type ProjectSourceConfig, type ReviewOp,
} from "../src/core";

const date = "2026-11-27";
const qid = "真题-Java-01";
const lib = buildLibrary(DEMO_KNOWLEDGE_MD, DEMO_POSTS_MD);
const sampleDraft: ImportNewQuestionDraft = {
  tempId: "new-1", ask: "何时用虚拟线程？", title: "如何选择虚拟线程？", section: "1.1 Java", chain: "线程",
};
const generated = { ...sampleDraft, points: ["区分阻塞 I/O 和 CPU 密集", "维持外部资源并发限制", "测量吞吐和延迟"],
  answer: "适合大量阻塞 I/O。\n\n- 资源池仍需限制并发。\n- 先用压测验证。" };
const stage1: ImportStage1Result = {
  postTitle: "后端三面", postDate: "2026-11-28", matched: [
    { existingId: qid, ask: "为什么拆成两条链？" },
    { existingId: qid, ask: lib.byId.get(qid)!.title },
  ], newQuestions: [sampleDraft], skipped: [{ ask: "地点", reason: "非技术" }], summary: "重点是 Java 并发。",
};
const operation = (overrides: Partial<ReviewOp> = {}): ReviewOp => ({
  opId: "review-1", type: "append", qid, line: "2026-11-29 1/3，漏：② 索引｜③ 移动",
  status: "❌", prevStatus: "✅", createdAt: "2026-11-29T12:00:00Z", ...overrides,
});
const response = (value: unknown, status = 200) => Response.json(value, { status });
const completion = (content: unknown) => response({
  choices: [{ message: { content: typeof content === "string" ? content : JSON.stringify(content) } }],
  model: "served-model", usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
});
const llm = { ...DEFAULT_DEVICE_SETTINGS.llm, apiKey: "test-llm-token" };
const mockLLM = { ...DEFAULT_DEVICE_SETTINGS.llm, ...presetFields("mock") };
const github = { ...DEFAULT_DEVICE_SETTINGS.github, ownerRepo: "https://github.com/example/notes.git", branch: "main", token: "test-github-token" };
const body = (init?: RequestInit) => JSON.parse(String(init?.body ?? "{}"));
const headers = (init?: RequestInit) => new Headers(init?.headers);
const textFile = (path: string, text: string, sha = "blob-1") => ({
  type: "file", path, sha, size: new TextEncoder().encode(text).length, content: utf8ToBase64(text), encoding: "base64",
});

afterEach(async () => {
  await idbClear();
  vi.unstubAllGlobals();
});

describe("workspace settings and local storage", () => {
  it("clones IDB fallback values and supports deletion and clearing", async () => {
    const value = { state: ["one"] };
    await idbSet("value", value);
    value.state.push("two");
    const read = await idbGet<typeof value>("value");
    expect(read).toEqual({ state: ["one"] });
    read?.state.push("three");
    expect(await idbGet("value")).toEqual({ state: ["one"] });
    await idbSet("other", true);
    await idbDel("value");
    expect(await idbGet("value")).toBeUndefined();
    await idbClear();
    expect(await idbGet("other")).toBeUndefined();
  });

  it("stores credentials per session when requested and removes stale session copies", () => {
    function mockStorage(): Pick<Storage, "setItem" | "getItem" | "removeItem"> {
      const map = new Map<string, string>();
      return { setItem: (key, value) => { map.set(key, value); }, getItem: key => map.get(key) ?? null, removeItem: key => { map.delete(key); } };
    }
    vi.stubGlobal("localStorage", mockStorage());
    vi.stubGlobal("sessionStorage", mockStorage());
    const settings: DeviceSettings = {
      ...DEFAULT_DEVICE_SETTINGS, github: { ...github, rememberToken: false }, llm: { ...llm, rememberKey: false },
    };
    saveDeviceSettings(settings);
    expect(localStorage.getItem("offerforge.settings.v1")).not.toContain("test-github-token");
    expect(localStorage.getItem("offerforge.settings.v1")).not.toContain("test-llm-token");
    expect(loadDeviceSettings()).toEqual(settings);
    saveDeviceSettings({ ...settings, github: { ...github, rememberToken: true }, llm: { ...llm, rememberKey: true } });
    expect(sessionStorage.getItem("offerforge.settings.v1.token")).toBeNull();
    expect(sessionStorage.getItem("offerforge.settings.v1.apiKey")).toBeNull();
    expect(loadDeviceSettings().github.token).toBe(github.token);
    expect(presetFields("deepseek").model).toBe("deepseek-flash");
    expect(isMockLLM(mockLLM)).toBe(true);
  });

  it("normalizes partial manifests and probes the legacy paths in order", async () => {
    const config = normalizeWorkspaceConfig({ name: " Test ", modules: { diary: false }, paths: { posts: "alt.md" } });
    expect(config).toMatchObject({ name: "Test", modules: { questions: true, diary: false },
      paths: { posts: "alt.md", knowledge: DEFAULT_WORKSPACE_CONFIG.paths.knowledge } });
    const probes: string[] = [];
    expect((await detectLegacyWorkspace(async path => {
      probes.push(path);
      return !path.includes("/");
    })).paths).toMatchObject({ knowledge: "真题-按知识点.md", posts: "真题-按帖子.md" });
    expect(probes).toEqual(["题库/面经/真题-按知识点.md", "真题/真题-按知识点.md", "真题-按知识点.md"]);
  });
});

describe("multi-directory knowledge library", () => {
  const file = (relPath: string, sha = "a"): LibraryTreeFile => ({ relPath, repoPath: `library/${relPath}`,
    name: relPath.split("/").at(-1)!, sha, size: 20 });

  it("derives legacy roots and honors exact, nearest-parent, root, and smart default rules", async () => {
    expect(normalizeLibraryConfig(undefined, { knowledge: "questions/knowledge.md" })).toEqual({
      root: "questions", defaultReviewable: false, reviewRules: { "knowledge.md": true },
    });
    expect((await detectLegacyWorkspace(async path => path.startsWith("题库/面经/"))).library).toEqual({
      root: "题库", defaultReviewable: false, reviewRules: { "面经/真题-按知识点.md": true },
    });
    expect(normalizeLibraryConfig(undefined, { knowledge: "knowledge.md" }).root).toBe("");
    const cfg = normalizeLibraryConfig({ root: "/library/", reviewRules: {
      "/八股笔记/": true, "八股笔记\\AI": false, "八股笔记/AI/Agent.md": true, "八股笔记/AI/按帖子.md": true,
    } }, { knowledge: "library/knowledge.md" });
    expect(resolveReviewable("/八股笔记\\AI/Redis.md/", "card-bank", cfg)).toEqual({
      reviewable: false, inherited: true, matchedRule: "八股笔记/AI",
    });
    expect(resolveReviewable("八股笔记/AI/Agent.md", "doc", cfg)).toEqual({
      reviewable: true, inherited: false, explicitRule: true, matchedRule: "八股笔记/AI/Agent.md",
    });
    expect(resolveReviewable("八股笔记/AI/按帖子.md", "posts-index", cfg)).toEqual({ reviewable: false, inherited: true });
    expect(resolveReviewable("knowledge.md", "card-bank", cfg).reviewable).toBe(true);
    expect(resolveReviewable("other.md", "doc", cfg).reviewable).toBe(false);
    expect(resolveReviewable("other.md", "card-bank", setReviewRule(cfg, "/", false)).reviewable).toBe(false);
    const reset = setReviewRule(cfg, "八股笔记/AI/Agent.md", null);
    expect(cfg.reviewRules["八股笔记/AI/Agent.md"]).toBe(true);
    expect(resolveReviewable("八股笔记/AI/Agent.md", "doc", reset)).toMatchObject({ reviewable: false, inherited: true });
  });

  it("builds a sorted multilingual tree and updates file kinds after content is known", () => {
    const cfg = { root: "library", defaultReviewable: false, reviewRules: { AI: true }, order: ["wiki", "AI/Agent.md"] };
    const files = ["AI/10.md", "AI/2.md", "AI/Agent.md", "AI/Nested/00.md", "wiki/intro.MD", "root.md", ".hidden/write.md",
      "AI/.secret.md", "AI/image.jpg"].map(path => file(path));
    const tree = buildLibraryTree(files, cfg, new Map([["AI/Agent.md", { kind: "card-bank", questionCount: 2 }]]));
    expect(tree.map(node => node.name)).toEqual(["wiki", "AI", "root.md"]);
    expect(tree[1]).toMatchObject({ repoPath: "library/AI", reviewable: true, inherited: false });
    expect(tree[1].children?.map(node => node.name)).toEqual(["Agent.md", "Nested", "2.md", "10.md"]);
    expect(libraryFiles(tree)).toHaveLength(6);
    expect(tree[1].children?.[0]).toMatchObject({ kind: "card-bank", questionCount: 2, inherited: true });
    expect(tree[1].children?.[1].children?.[0]).toMatchObject({ matchedRule: "AI", reviewable: true });
    expect(detectDocKind("SomeBank.md", DEMO_KNOWLEDGE_MD)).toBe("card-bank");
    expect(detectDocKind("InterviewSources.md", DEMO_POSTS_MD)).toBe("posts-index");
    expect(detectDocKind("真题-按帖子.md")).toBe("posts-index");
    expect(detectDocKind("knowledge.md")).toBe("card-bank");
    expect(detectDocKind("knowledge.md", "# General note\n## Notes")).toBe("doc");
  });

  it("splits note sections and answer blocks while preserving fenced code and resolving Markdown links", () => {
    const text = "\ufeff# Redis\r\n\r\nIntro\r\n## 基础\r\n### Redis-01\r\nPrompt\r\n````md\r\n### Literal\r\n```\r\n````\r\n" +
      "#### 我的原话（初稿）\r\nFirst\r\n#### 纠错要点\r\nFix\r\n#### 口述版\r\nModel\r\n### Redis-01\r\n#### 解析\r\nAlt\r\n## End\r\n[Outline](../00-题目大纲.md#导读)";
    const note = parseDocNote(text, "AI/Redis.md", "library/AI/Redis.md");
    expect(note).toMatchObject({ title: "Redis", introMarkdown: "Intro", rawMarkdown: text });
    expect(note.sections.map(section => section.id)).toEqual(["基础", "redis-01", "redis-01-1", "end"]);
    expect(note.sections[1]).toMatchObject({ hasReciteBlocks: true, promptMarkdown: "Prompt\n````md\n### Literal\n```\n````",
      answerBlocks: [{ label: "我的原话（初稿）", markdown: "First" }, { label: "纠错要点", markdown: "Fix" }, { label: "口述版", markdown: "Model" }] });
    expect(note.sections[2].answerBlocks).toEqual([{ label: "解析", markdown: "Alt" }]);
    expect(resolveLibraryLink(note.repoPath, "../00-题目大纲.md#导读")).toEqual({ repoPath: "library/00-题目大纲.md", anchor: "导读" });
    expect(resolveLibraryLink(note.repoPath, "../Space%20Name.md")?.repoPath).toBe("library/Space Name.md");
    expect(resolveLibraryLink(note.repoPath, "../../../outside.md")).toBeUndefined();
    expect(resolveLibraryLink(note.repoPath, "//example.invalid/file.md")).toBeUndefined();
    expect(render("- [Open](notes.md)", href => ({ href: `#/questions?file=${href}`, internal: true })))
      .toContain('href="#/questions?file=notes.md" class="qref"');
  });

  it("keeps duplicate anchors distinct, rebases posts, and confines review and activity counts", () => {
    const primary = "library/interviews/knowledge.md", secondary = "library/other/bank.md";
    const postsFiles = [{ repoPath: "library/interviews/posts.md", text:
      `## 2026-11-26 Interview\n1. From first → [question](knowledge.md#${qid})\n2. From second → [question](../other/bank.md#${qid})` }];
    const banks = [
      { repoPath: primary, relPath: "interviews/knowledge.md", knowledgeText: DEMO_KNOWLEDGE_MD, postsFiles },
      { repoPath: secondary, relPath: "other/bank.md", knowledgeText: DEMO_KNOWLEDGE_MD, postsFiles },
    ];
    const merged = mergeMultiBankLibraries(banks, primary);
    expect(merged.questions).toHaveLength(16);
    expect(merged.byId.size).toBe(16);
    expect(merged.posts).toHaveLength(1);
    const duplicate = merged.questions.find(q => q.sourcePath === secondary && q.sourceId === qid)!;
    expect(duplicate.id).not.toBe(qid);
    expect(merged.byId.get(qid)).toMatchObject({ sourcePath: primary, freq: 1, asks: [{ post: 0, ask: "From first" }] });
    expect(duplicate).toMatchObject({ freq: 1, asks: [{ post: 0, ask: "From second" }], path: ["other/bank", "1. 后端开发", "1.1 Java"] });
    const firstOnly = mergeMultiBankLibraries([banks[0]], primary);
    expect(firstOnly.tree).toEqual(lib.tree);
    expect(Object.values(buildDeck(firstOnly.questions)).flat().every(q => q.sourcePath === primary)).toBe(true);
    expect(firstOnly.posts[0].sections.flatMap(section => section.items).map(item => item.ids[0])).toEqual([qid, duplicate.id]);
    const secondOnly = mergeMultiBankLibraries([banks[1]], primary);
    expect(secondOnly.byId.has(duplicate.id)).toBe(true);
    const events = { since: date, events: [qid, duplicate.id].map(id => ({ date, id, at: date, type: "graded" as const })) };
    expect(collect(firstOnly, events, [], rangeOf("day", date)).learned.map(item => item.id)).toEqual([qid]);
    expect(dailyCounts(firstOnly, events, []).get(date)?.learned).toBe(1);
    const pending = operation({ targetPath: primary });
    expect(compactPendingOps([pending], operation({ type: "undo", opId: "undo", targetPath: secondary }))).toHaveLength(2);
  });

  it("routes Track B dedupe matches back to the secondary bank and its relative link", () => {
    const original = "library/extra/bank.md";
    const id = `${encodeURIComponent(original)}::${qid}`;
    const result = applyImportToMarkdown(DEMO_KNOWLEDGE_MD, DEMO_POSTS_MD,
      { ...stage1, matched: [{ existingId: id, ask: "How does it split?" }], newQuestions: [] }, [], "knowledge.md",
      new Map([[original, { text: DEMO_KNOWLEDGE_MD, file: "../extra/bank.md", matches: [{ id, anchor: qid }] }]]));
    expect(result.matchedIds).toEqual([id]);
    expect(result.knowledgeText).toBe(DEMO_KNOWLEDGE_MD);
    expect(result.bankTexts?.get(original)).toContain("How does it split?");
    expect(result.postsText).toContain(`(../extra/bank.md#${qid})`);
  });

  it("uses one cache read per revision, isolates scope, and reopens an offline-cached folder", async () => {
    const revisions = new Map([["library/AI/a.md", "a"], ["library/AI/Nested/b.md", "a"]]);
    const adapter = createStorageAdapter(DEFAULT_DEVICE_SETTINGS);
    const read = vi.spyOn(adapter, "readText").mockImplementation(async path => {
      const sha = revisions.get(path);
      return sha ? { path, sha, text: sha + path, size: 20 } : null;
    });
    const first = file("AI/a.md");
    const second = file("AI/Nested/b.md");
    expect(await Promise.all([readTextCached(adapter, "scope1", first), readTextCached(adapter, "scope1", first)]))
      .toEqual(["alibrary/AI/a.md", "alibrary/AI/a.md"]);
    expect(read).toHaveBeenCalledTimes(1);
    await readTextCached(adapter, "scope2", first);
    expect(read).toHaveBeenCalledTimes(2);
    await expect(readTextCached(adapter, "scope1", { ...first, sha: "b" })).rejects.toThrow("文档已更新");
    expect(await getCachedLibraryText("scope1", { ...first, sha: "b" })).toBeUndefined();
    revisions.set(first.repoPath, "b");
    const tree = buildLibraryTree([{ ...first, sha: "b" }, second], DEMO_WORKSPACE.library!);
    const progress = vi.fn();
    await cacheFolderForOffline(adapter, "scope1", tree, progress);
    expect(progress.mock.calls).toEqual([[0, 2], [1, 2], [2, 2]]);
    expect(read).toHaveBeenCalledTimes(5);
    read.mockRejectedValue(new Error("offline"));
    expect(await readTextCached(adapter, "scope1", second)).toBe("alibrary/AI/Nested/b.md");
    expect(await readTextCached(adapter, "scope1", { ...first, sha: "b" })).toBe("blibrary/AI/a.md");
    expect(read).toHaveBeenCalledTimes(5);
    expect(libraryFile("library", "library2/AI.md", "sha", 0)).toBeUndefined();
  });
});

describe("legacy Markdown, project, and study ports", () => {
  it("parses the full demo library and cross-references posts", () => {
    expect(lib.questions).toHaveLength(8);
    expect(lib.posts).toHaveLength(2);
    expect(lib.checks).toEqual([]);
    expect(lib.byId.get(qid)).toMatchObject({ path: ["1. 后端开发", "1.1 Java"], freq: 1, posts: [0],
      lastReview: { date, score: 3, total: 3 }, points: expect.any(Array) });
    expect(slug("**链路** `Foo.Bar`")).toBe("链路-foobar");
    expect(render("# Hi\n\n<thing> **ok**\n\n| A | B |\n| -- | -- |\n| 1 | 2 |")).toContain("<td>2</td>");
    expect(render("<thing> **ok**")).toBe("<p>&lt;thing&gt; <strong>ok</strong></p>");
    expect(render("1. one\n   - two")).toContain("<ul><li>two</li></ul>");
  });

  it("schedules reviewed cards and offers imported pending cards separately", () => {
    const question = lib.byId.get(qid)!;
    expect(schedule(question.reviews)).toMatchObject({ level: 2, interval: 4, due: "2026-12-01" });
    expect(addDays("2024-02-28", 1)).toBe("2024-02-29");
    const deck = buildDeck(lib.questions, date);
    expect(deck.fresh.map(q => q.id)).toContain("真题-Redis-01");
    expect(deck.later.map(q => q.id)).toContain(qid);
    expect(buildFirstPassDeck(lib.questions).map(q => q.status)).toEqual(["⏳", "⏳"]);
    expect(forecast(lib.questions, 7, date)[4].n).toBeGreaterThan(0);
    expect(nextStatus("✅", 0, 3)).toBe("❌");
    expect(reviewLine(date, ["hit", "miss", "wrong"], ["a", "b", "c"], "✅", "❌"))
      .toBe(date + " 1/3，漏：② b｜错：③ c；✅ → ❌");
    expect(pointStats(lib.byId.get("真题-MySQL-02")!)[2]).toMatchObject({ tries: 1, wrong: 1 });
  });

  it("renders project layers, exams, galleries and configured page URLs", () => {
    const parsed = parseProject(DEMO_PROJECT_DOCS[0]);
    expect(parsed.items.map(item => item.layers.length)).toEqual([3, 2]);
    expect(parsed.anchors.get("1-订单与库存预留")).toMatchObject({ key: "1" });
    expect(projectExams([parsed])[0]).toMatchObject({ date: "2026-11-26", exam: { id: "L1.1" } });
    expect(renderProjectPage(parsed, parsed.items[0], 2, true)).toContain("exam-card");
    const config: ProjectSourceConfig = { id: "gallery", name: "Images", root: "docs", layout: "sections",
      pages: [{ title: "Interactive", file: "docs/demo.html" }],
      sections: [{ name: "Gallery", gallery: [{ title: "Figures", files: ["a.png"] }] }] };
    const gallery = parseProject({
      config, files: {}, assets: ["a.png"], pageUrl: i => "/pages/" + i, assetUrl: path => "/assets/" + path,
    });
    expect(renderProjectPage(gallery, gallery.items[0], 0, false)).toContain('src="/pages/0"');
    expect(renderProjectPage(gallery, gallery.items[1], 0, false)).toContain('src="/assets/a.png"');
  });

  it("builds a DiaryLens-ready digest and calendar signal", () => {
    const digest = buildDailyStudyDigest(lib, DEMO_ACTIVITY, "2026-11-26");
    expect(digest).toMatchObject({ fullHitCount: 1, reviewedCount: 1, newlyGradedCount: 1, importedPosts: ["订单平台二面"] });
    expect(digest.markdownSnippet).toContain("### OfferForge 学习记录");
    expect(digest.topics).toContain("1.3 MySQL");
    const counts = dailyCounts(lib, DEMO_ACTIVITY, projectExams([parseProject(DEMO_PROJECT_DOCS[0])]));
    expect(counts.get("2026-11-26")).toEqual({ review: 1, learned: 1, exam: 1, total: 3 });
    expect(streak(counts, date)).toBe(4);
    expect(heatmapGrid(counts, 1, date)[0][6].future).toBe(true);
  });
});

describe("review operation replay", () => {
  it("preserves mixed newlines and BOM, supports idempotent append and undo", () => {
    const original = "\ufeff" + DEMO_KNOWLEDGE_MD.replaceAll("\n", "\r\n").replace("# OfferForge 题库\r\n", "# OfferForge 题库\n");
    const op = operation();
    const first = applyReviewOpsToMarkdown(original, [op]);
    expect(first.appliedCount).toBe(1);
    expect(first.text).toContain("\ufeff# OfferForge 题库\n\r\n##");
    expect(first.text).toContain("- 复习：" + op.line + "\r\n- 得分点");
    expect(applyReviewOpsToMarkdown(first.text, [op])).toMatchObject({ text: first.text, skippedCount: 1 });
    const undo = operation({ opId: newOpId(), type: "undo" });
    expect(applyReviewOpsToMarkdown(first.text, [undo]).text).toBe(original);
    expect(compactPendingOps([op], undo)).toEqual([]);
    expect(compactPendingOps([op], undo, { lockedIds: [op.opId] })).toEqual([op, undo]);
  });

  it("retains newer remote status when replaying an older review", () => {
    const old = operation({ line: "2026-11-20 0/3" });
    const result = applyReviewOpsToMarkdown(DEMO_KNOWLEDGE_MD, [old, operation({ qid: "missing" })]);
    expect(result.warnings).toHaveLength(2);
    expect(buildLibrary(result.text, "").byId.get(qid)?.status).toBe("✅");
  });
});

describe("browser-direct LLM", () => {
  it("extracts fenced JSON, retries malformed output, and accounts for token use", async () => {
    expect(extractJSON('before {"ok":true} after')).toEqual({ ok: true });
    const before = llmUsage.calls;
    const fetchImpl = vi.fn<FetchImpl>().mockResolvedValueOnce(completion("invalid")).mockResolvedValueOnce(completion("```json\n{\"ok\":true}\n```"));
    const messages: ChatMessage[] = [{ role: "user", content: "输出 JSON" }];
    expect(await chatJSON(llm, messages, { fetchImpl })).toEqual({ ok: true });
    expect(body(fetchImpl.mock.calls[1][1]).messages).toHaveLength(3);
    expect(headers(fetchImpl.mock.calls[0][1]).get("Authorization")).toBe("Bearer test-llm-token");
    expect(llmUsage.calls - before).toBe(2);
  });

  it("normalizes grading by point index and disables JSON mode for knowledge lists", async () => {
    const fetchImpl = vi.fn<FetchImpl>()
      .mockResolvedValueOnce(completion({ points: [{ i: 2, verdict: "wrong", evidence: "wrong term" }], summary: "Review" }))
      .mockResolvedValueOnce(completion("并发控制：核心线程；拒绝策略"))
      .mockResolvedValueOnce(response({ data: [{ id: "deepseek-flash" }] }));
    const grade = await gradeCardAnswer(llm, { title: "Test", points: ["first", "second"], answer: "wrong term",
      profile: DEMO_PROFILES.profiles[0], fetchImpl });
    expect(grade.points.map(point => point.verdict)).toEqual(["miss", "wrong"]);
    expect(grade).toMatchObject({ model: "served-model", tokens: 15 });
    expect(body(fetchImpl.mock.calls[0][1]).messages[1].content).toContain("excludedTech");
    const list = await generateKnowledgeList(llm, { label: "本周", items: [{ path: "Java", title: "线程池" }], fetchImpl });
    expect(list.text).toBe("并发控制：核心线程；拒绝策略");
    expect(body(fetchImpl.mock.calls[1][1])).not.toHaveProperty("response_format");
    expect(await testLLMConnection(llm, { fetchImpl })).toContain("deepseek-flash");
  });
});

describe("moving questions to the trash", () => {
  const bank = "library/面经/真题-按知识点.md";
  const postsPath = "library/面经/真题-按帖子.md";

  it("cuts one block, unlinks it from posts, and keeps BOM, CRLF and the rest of the library intact", () => {
    const knowledge = "\ufeff" + DEMO_KNOWLEDGE_MD.replaceAll("\n", "\r\n");
    const before = buildLibrary(knowledge, DEMO_POSTS_MD);
    const target = before.questions[0];
    const removed = removeQuestionFromMarkdown(knowledge, target.id)!;
    expect(removed.block[0]).toBe(`<a id="${target.id}"></a>`);
    expect(removed.block[1]).toMatch(new RegExp(`^##### ${target.id} `));
    expect(removed.text.startsWith("\ufeff")).toBe(true);
    expect(removed.text.replaceAll("\r\n", "")).not.toContain("\n");
    expect(removed.text).not.toContain("\r\n\r\n\r\n");
    const posts = markDeletedInPosts(DEMO_POSTS_MD, postsPath, bank, target.id);
    expect(posts).toContain(`~~${target.id}~~（已删除）`);
    expect(markDeletedInPosts(DEMO_POSTS_MD, postsPath, "other/bank.md", target.id)).toBe(DEMO_POSTS_MD);
    const after = buildLibrary(removed.text, posts);
    expect(after.byId.has(target.id)).toBe(false);
    expect(after.questions.map(q => q.id)).toEqual(before.questions.slice(1).map(q => q.id));
    expect(after.checks.filter(c => c.includes(target.id))).toEqual([]);
    expect(removeQuestionFromMarkdown(removed.text, target.id)).toBeNull();
  });

  it("appends a restorable entry and keeps the trash folder out of the library", () => {
    const block = ['<a id="真题-X-01"></a>', "##### 真题-X-01 题干", "- 状态：⏳"];
    const entry = { id: "真题-X-01", title: "题干", sourcePath: bank, location: ["1. 后端", "1.1 Java"], block, deletedAt: new Date(2026, 11, 20, 9, 5) };
    const once = appendToTrash("", entry);
    expect(once).toMatch(/^# 回收站/);
    expect(once).toContain("## 2026-12-20 09:05 真题-X-01 题干\n\n- 原文件：library/面经/真题-按知识点.md\n- 原位置：1. 后端 › 1.1 Java\n\n" + block.join("\n") + "\n");
    const twice = appendToTrash(once, { ...entry, id: "真题-X-02" });
    expect(twice.startsWith(once.trimEnd())).toBe(true);
    expect(twice.match(/^---$/gm)).toHaveLength(2);
    expect(libraryFile("", TRASH_FILE, "sha", 1)).toBeUndefined();
    expect(libraryFile("", "trashy/notes.md", "sha", 1)).toBeDefined();
  });

  it("restores a deleted question to its section, relinks posts, and empties the trash entry", () => {
    const before = buildLibrary(DEMO_KNOWLEDGE_MD, DEMO_POSTS_MD);
    const target = before.questions[0];
    const removed = removeQuestionFromMarkdown(DEMO_KNOWLEDGE_MD, target.id)!;
    const posts = markDeletedInPosts(DEMO_POSTS_MD, postsPath, bank, target.id);
    let trash = appendToTrash("", { id: target.id, title: target.title, sourcePath: bank, location: target.path,
      block: removed.block, deletedAt: new Date(2026, 11, 20, 9, 5) });
    trash = appendToTrash(trash, { id: "真题-X-01", title: "另一题", sourcePath: bank, location: [],
      block: ['<a id="真题-X-01"></a>', "##### 真题-X-01 另一题", "- 状态：⏳"], deletedAt: new Date(2026, 11, 20, 9, 6) });
    const [entry, other] = parseTrash(trash);
    expect(entry).toMatchObject({ id: target.id, title: target.title, sourcePath: bank, location: target.path, block: removed.block });

    const restored = restoreQuestionToMarkdown(removed.text, entry);
    expect(restored).toMatchObject({ id: target.id, placed: true });
    const relinked = relinkInPosts(posts, postsPath, bank, entry.id, restored.id);
    expect(relinked).toBe(DEMO_POSTS_MD);
    const after = buildLibrary(restored.text, relinked);
    expect(after.byId.get(target.id)).toMatchObject({ path: target.path, reviews: target.reviews, answer: target.answer });
    expect(after.questions.map(q => q.id).sort()).toEqual(before.questions.map(q => q.id).sort());
    expect(after.checks).toEqual(before.checks);

    const left = removeTrashEntry(trash, entry.key)!;
    expect(parseTrash(left).map(e => e.id)).toEqual(["真题-X-01"]);
    expect(left.match(/^---$/gm)).toHaveLength(1);
    const empty = removeTrashEntry(left, other.key)!;
    expect(parseTrash(empty)).toEqual([]);
    expect(empty).toMatch(/^# 回收站[\s\S]*原位置。\n$/);
  });

  it("renumbers a restored question whose ID was reused and falls back to the end of the file", () => {
    const block = ['<a id="真题-Java-01"></a>', "##### 真题-Java-01 旧题", "- 状态：⏳"];
    const restored = restoreQuestionToMarkdown(DEMO_KNOWLEDGE_MD, { id: "真题-Java-01", location: ["不存在的小节"], block });
    expect(restored.placed).toBe(false);
    expect(restored.id).not.toBe("真题-Java-01");
    expect(restored.text.trimEnd().endsWith(`##### ${restored.id} 旧题\n- 状态：⏳`)).toBe(true);
    const lib = buildLibrary(restored.text, "");
    expect(lib.byId.get(restored.id)?.title).toBe("旧题");
    expect(lib.checks.filter(c => c.includes("重复"))).toEqual([]);
  });
});

describe("Track B import and project profiles", () => {
  it("normalizes Stage 1 output and generates selected drafts five at a time", async () => {
    const fetchImpl = vi.fn<FetchImpl>(async (_, init) => {
      const payload = body(init);
      const input = JSON.parse(payload.messages[1].content);
      expect(input.profiles).toContain('"excludedTech":["Kafka","Redis","Kubernetes"]');
      if ("rawText" in input) return completion({
        postTitle: "AI title", postDate: "2026-02-30", matched: [
          { existingId: qid, ask: "valid" }, { existingId: "bogus", ask: "bad" },
        ], newQuestions: Array.from({ length: 7 }, (_, i) =>
          ({ tempId: "duplicate", ask: "Question " + i, section: "1.1 Java", projectId: "invalid", selected: i !== 1 })),
      });
      expect(input.drafts.length).toBeLessThanOrEqual(5);
      return completion({ drafts: input.drafts.map((draft: ImportNewQuestionDraft) =>
        ({ tempId: draft.tempId, points: generated.points, answer: generated.answer })).reverse() });
    });
    expect(buildCompactIndex(lib)).toContain(qid + " | 1.1 Java | ");
    const stage = await runTrackBStage1(llm, { rawText: "pasted", postTitle: "Manual", postDate: date, lib, profiles: DEMO_PROFILES, fetchImpl });
    expect(stage).toMatchObject({ postTitle: "Manual", postDate: date, matched: [{ existingId: qid }], skipped: [{ ask: "bad" }] });
    expect(new Set(stage.newQuestions.map(d => d.tempId)).size).toBe(7);
    expect(stage.newQuestions[0].projectId).toBeUndefined();
    const onProgress = vi.fn();
    const output = await runTrackBStage2(llm, { drafts: stage.newQuestions, profiles: DEMO_PROFILES, fetchImpl, onProgress });
    expect(output).toHaveLength(6);
    expect(output[0].points).toEqual(generated.points);
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(onProgress.mock.calls).toEqual([[0, 6], [5, 6], [6, 6]]);
    expect(buildTrackAPrompt(DEMO_PROFILES, DEMO_WORKSPACE)).toContain("excludedTech");
  });

  it("updates frequency once, deduplicates variants, inserts within the target chain, and preserves BOM and line endings", () => {
    const knowledge = "\ufeff" + DEMO_KNOWLEDGE_MD.replace("### 1.3 MySQL", "#### 链：线程\n\n（暂无）\n\n### 1.3 MySQL").replaceAll("\n", "\r\n");
    const posts = "\ufeff" + DEMO_POSTS_MD;
    const result = applyImportToMarkdown(knowledge, posts, stage1, [generated]);
    expect(result).toMatchObject({ addedIds: ["真题-Java-03"], matchedIds: [qid], warnings: [] });
    expect(result.knowledgeText.startsWith("\ufeff")).toBe(true);
    expect(result.knowledgeText.replaceAll("\r\n", "")).not.toContain("\n");
    expect(result.postsText.startsWith("\ufeff")).toBe(true);
    expect(result.postsText).not.toContain("\r");
    expect(result.knowledgeText).not.toContain("（暂无）");
    expect(result.knowledgeText).toContain("2026-11-28 后端三面（出现 2 次）");
    const imported = buildLibrary(result.knowledgeText, result.postsText);
    expect(imported.checks).toEqual([]);
    expect(imported.byId.get(qid)?.variants).toEqual(["为什么拆成两条链？"]);
    expect(imported.byId.get("真题-Java-03")).toMatchObject({ h4: "线程", status: "⏳", answer: generated.answer });
    expect(imported.posts.at(-1)?.sections.flatMap(s => s.items).map(i => i.ids[0])).toEqual([qid, qid, "真题-Java-03"]);
    expect(imported.posts.at(-1)?.summary).toBe(stage1.summary);
    expect(applyImportToMarkdown(result.knowledgeText, result.postsText, { ...stage1, newQuestions: [] }, [])
      .knowledgeText).toBe(result.knowledgeText);
  });

  it("creates a new section and retains a custom knowledge link in otherwise empty files", () => {
    const draft = { ...generated, section: "2.7 时间系统", chain: undefined };
    const result = applyImportToMarkdown("\ufeff", "", { ...stage1, matched: [], newQuestions: [draft] }, [draft], "../notes/my library.md");
    expect(result.knowledgeText).toContain("### 2.7 时间系统");
    expect(result.postsText).toContain("../notes/my%20library.md#真题-时间系统-01");
    expect(buildLibrary(result.knowledgeText, result.postsText).questions).toHaveLength(1);
  });

  it("parses pasted profiles and prefers evidence-backed technology", () => {
    expect(buildProfileCollectionPrompt()).toContain("excludedTech");
    const profile = parsePastedProfile('{"name":"Sample","techStack":["MySQL","Redis"],"excludedTech":["Redis"]}');
    expect(profile).toMatchObject({ id: "sample", techStack: ["MySQL"], excludedTech: ["Redis"], source: { kind: "ai_paste" } });
    const markdown = parsePastedProfile("# 项目画像：测试项目\n## 技术栈\n- TypeScript\n## 核心链路\n- 发货：事务发件箱");
    expect(markdown.coreFlows).toEqual([{ name: "发货", detail: "事务发件箱" }]);
    expect(normalizeProfilesData({ profiles: [profile, null, profile] }).profiles).toEqual([profile]);
  });

  it("samples only approved repository paths, truncates files, and uses separate credentials", async () => {
    const paths = ["README.md", "docs/overview.md", "package.json", "src/index.ts", "src/service.ts", "src/worker.ts", "src/db.ts", ".env"];
    const seen: string[] = [];
    const fetchImpl = vi.fn<FetchImpl>(async (url, init) => {
      const path = decodeURIComponent(new URL(String(url)).pathname);
      seen.push(path);
      if (String(url).startsWith("https://api.github.com/")) {
        expect(headers(init).get("Authorization")).toBe("Bearer test-github-token");
        if (path.endsWith("/teams/dispatch")) return response({ default_branch: "main" });
        if (path.includes("/git/trees/")) return response({ tree: paths.map(path => ({ path, type: "blob" })) });
        const file = path.split("/contents/")[1];
        return response(textFile(file, Array.from({ length: 302 }, (_, i) => "line " + i).join("\n")));
      }
      expect(headers(init).get("Authorization")).toBe("Bearer test-llm-token");
      const input = JSON.parse(body(init).messages[1].content);
      if (input.candidates) return completion({ files: [".env", "src/worker.ts"] });
      expect(input.source).toHaveLength(4);
      expect(input.source[0].text.split("\n")).toHaveLength(300);
      return completion({ name: "Dispatch", summary: "MySQL transactions", techStack: ["MySQL"], excludedTech: ["Kafka"] });
    });
    const progress = vi.fn();
    const profile = await analyzeGitHubRepoProfile("https://github.com/teams/dispatch", llm, { githubToken: "test-github-token", fetchImpl, onProgress: progress });
    expect(profile).toMatchObject({ source: { kind: "github_url" }, techStack: ["MySQL"], excludedTech: ["Kafka"] });
    expect(seen.some(path => path.endsWith("/.env"))).toBe(false);
    expect(progress).toHaveBeenCalledTimes(3);
  });
});

describe("cross-device data merges", () => {
  it("merges diary dates, daily refs, task IDs, and weekly reports without duplicates", () => {
    const local = normalizeDiaryProject(DEMO_DIARY_PROJECT);
    const remote = normalizeDiaryProject({
      ...emptyDiaryProject(local.createdAt), updatedAt: local.updatedAt + 1,
      entries: [{ ...local.entries[0], paras: [...local.entries[0].paras].reverse(), importedAt: local.entries[0].importedAt + 1 },
        { date: "2026-11-28", paras: ["补充笔记"], importedAt: local.updatedAt + 1 }],
      days: { [date]: { mood: 5, analyzedAt: local.updatedAt + 1 } },
      weekly: { ...local.weekly, "2026-11-30": { title: "复盘", generatedAt: local.updatedAt + 1 } },
      tasks: [{ ...local.tasks[0], segments: [{ name: "周末复习", refs: { "2026-11-28": [0, 0] } }] }],
      daily: [{ ...local.daily[0], paras: [0] }],
      categories: [{ id: "reading", name: "阅读", mode: "bars", color: "green" }],
    });
    const merged = mergeDiaryProjects(local, remote);
    expect(merged.entries).toHaveLength(6);
    expect(merged.days[date].mood).toBe(5);
    expect(Object.keys(merged.weekly)).toHaveLength(2);
    expect(merged.categories).toHaveLength(3);
    expect(merged.tasks[0].segments.find(segment => segment.name === "Java 基础")?.refs["2026-11-23"]).toEqual([1]);
    expect(merged.daily[0].paras).toEqual([0, 1]);
    expect(mergeDiaryProjects(remote, local)).toEqual(merged);
    expect(mergeDiaryProjects(merged, merged)).toEqual(merged);
  });

  it("chooses the latest event for a shared identity and unions its question IDs", () => {
    const activity = { since: "2026-11-01", events: [
      { type: "post" as const, date, at: "2026-11-27T10:00:00Z", title: "Topic", ids: ["a"] },
    ] };
    const remote = { since: date, events: [
      { ...activity.events[0], at: "2026-11-27T11:00:00Z", ids: ["b", "b"] },
      { type: "question" as const, date, at: "2026-11-27T11:00:00Z", id: "a", title: "Topic" },
    ] };
    const result = mergeActivityData(activity, remote);
    expect(result.since).toBe("2026-11-01");
    expect(result.events).toHaveLength(2);
    expect(result.events[0]).toMatchObject({ ids: ["a", "b"], at: remote.events[0].at });
    expect(mergeActivityData(remote, activity)).toEqual(result);
  });
});

describe("storage adapters", () => {
  it("encodes Unicode paths and preserves BOM with chunked Base64", () => {
    const text = "\ufeff" + "中文\r\n".repeat(20_000);
    expect(base64ToUtf8(utf8ToBase64(text))).toBe(text);
    expect(encodePath("真题/file name.md")).toBe("%E7%9C%9F%E9%A2%98/file%20name.md");
  });

  it("detects GitHub legacy layout and replays review operations after a conflict", async () => {
    let writes = 0, reads = 0;
    const fetchImpl = vi.fn<FetchImpl>(async (url, init) => {
      const path = decodeURIComponent(new URL(String(url)).pathname);
      if (!path.endsWith("真题/真题-按知识点.md")) return response({ message: "not found" }, 404);
      if (init?.method === "PUT") {
        writes++;
        if (writes === 1) return response({ message: "sha mismatch" }, 409);
        if (writes === 2) return response({ message: "sha validation failed" }, 422);
        expect(body(init).sha).toBe("sha-4");
        expect(base64ToUtf8(body(init).content)).toContain("- 复习：" + operation().line);
        return response({ content: { sha: "updated" }, commit: { sha: "commit" } });
      }
      return response(textFile("真题/真题-按知识点.md", DEMO_KNOWLEDGE_MD, "sha-" + ++reads));
    });
    const adapter = new GitHubStorageAdapter(github, { fetchImpl });
    const cfg = await adapter.loadWorkspace();
    expect(cfg.paths.knowledge).toBe("真题/真题-按知识点.md");
    expect(await adapter.applyReviewOps(cfg.paths.knowledge, [operation()])).toMatchObject({ appliedCount: 1, sha: "updated", pushed: true });
    expect(adapter.getStatus().lastCommit).toBe("commit");
    expect(writes).toBe(3);
  });

  it("reads large files from blobs and updates a branch without force", async () => {
    const topic = "\ufeff" + "学".repeat(350_000);
    const fetchImpl = vi.fn<FetchImpl>(async (url, init) => {
      const path = new URL(String(url)).pathname.replace("/repos/example/notes", "");
      if (path === "/contents/large.md") {
        expect(headers(init).get("Accept")).toBe("application/vnd.github.object+json");
        return response({ type: "file", sha: "large-old", size: 1_050_003, encoding: "none" });
      }
      if (path === "/git/blobs/large-old") return response({ encoding: "base64", content: utf8ToBase64(topic) });
      if (path === "/git/ref/heads/main") return response({ object: { sha: "head" } });
      if (path === "/git/commits/head") return response({ tree: { sha: "base-tree" } });
      if (path === "/git/blobs") {
        expect(init?.method).toBe("POST");
        expect(base64ToUtf8(body(init).content)).toBe(topic + "\n");
        return response({ sha: "new-blob" });
      }
      if (path === "/git/trees") {
        expect(body(init)).toMatchObject({ base_tree: "base-tree", tree: [{ path: "large.md", sha: "new-blob" }] });
        return response({ sha: "new-tree" });
      }
      if (path === "/git/commits") return response({ sha: "new-commit" });
      if (path === "/git/refs/heads/main") {
        expect(body(init)).toEqual({ sha: "new-commit", force: false });
        return response({});
      }
      throw new Error("Unexpected request: " + path);
    });
    const adapter = new GitHubStorageAdapter(github, fetchImpl);
    expect((await adapter.readText("large.md"))?.text).toBe(topic);
    await expect(adapter.writeText("large.md", topic + "\n", "update", "stale")).rejects.toMatchObject({ status: 409 });
    await expect(adapter.writeText("large.md", topic + "\n", "update", "large-old")).resolves.toEqual({ sha: "new-blob", commitSha: "new-commit" });
  });

  it("lists GitHub Markdown from one recursive request per workspace load", async () => {
    const branch = "work/notes";
    let revision = "first";
    const fetchImpl = vi.fn<FetchImpl>(async url => {
      const path = new URL(String(url));
      if (path.pathname.endsWith("/contents/workspace.json")) return response(textFile("workspace.json", JSON.stringify(DEMO_WORKSPACE)));
      expect(path.pathname).toBe("/repos/example/notes/git/trees/work%2Fnotes");
      expect(path.search).toBe("?recursive=1");
      return response({ tree: [
        { type: "blob", path: "library/AI/笔记.MD", sha: revision, size: 17 },
        { type: "blob", path: "library/.private/note.md", sha: "hidden", size: 1 },
        { type: "blob", path: "library2/note.md", sha: "outside", size: 1 },
        { type: "blob", path: "library/AI/image.png", sha: "image", size: 1 },
        { type: "blob", mode: "120000", path: "library/AI/link.md", sha: "symlink", size: 1 },
        { type: "tree", path: "library/AI/file.md", sha: "tree" },
      ] });
    });
    const adapter = new GitHubStorageAdapter({ ...github, branch }, fetchImpl);
    const first = await Promise.all([adapter.listTree("library"), adapter.listTree("library/AI")]);
    expect(first).toEqual([[{ repoPath: "library/AI/笔记.MD", relPath: "AI/笔记.MD", name: "笔记.MD", sha: "first", size: 17 }],
      [{ repoPath: "library/AI/笔记.MD", relPath: "笔记.MD", name: "笔记.MD", sha: "first", size: 17 }]]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    revision = "second";
    await adapter.loadWorkspace();
    expect((await adapter.listTree("library"))[0].sha).toBe("second");
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("initializes a workspace idempotently and leaves existing files intact", async () => {
    const files = new Map<string, string>();
    const fetchImpl = vi.fn<FetchImpl>(async (url, init) => {
      const path = decodeURIComponent(new URL(String(url)).pathname).replace("/repos/example/notes", "");
      if (!path) return response({ default_branch: "main", private: true });
      if (path === "/contents") return files.size ? response([...files.keys()].map(path => ({ path, type: "file", name: path }))) : response({ message: "This repository is empty." }, 409);
      const file = path.replace("/contents/", "");
      if (init?.method === "PUT") {
        expect(body(init)).not.toHaveProperty("sha");
        files.set(file, base64ToUtf8(body(init).content));
        return response({ content: { sha: "new" } }, 201);
      }
      return files.has(file) ? response(textFile(file, files.get(file)!)) : response({}, 404);
    });
    const adapter = new GitHubStorageAdapter({ ...github, branch: "" }, { fetchImpl });
    expect(await adapter.testConnection()).toMatchObject({ ok: true, repoEmpty: true });
    expect((await adapter.initSkeleton("Shared")).created).toEqual([
      "workspace.json", "questions/knowledge.md", "questions/posts.md", "profile/projects.json", "diary/lens-state.json", "meta/activity.json",
    ]);
    expect(await adapter.loadWorkspace()).toMatchObject({ name: "Shared", library: { root: "questions", defaultReviewable: false,
      reviewRules: { "knowledge.md": true } } });
    expect((await adapter.initSkeleton("Different")).created).toEqual([]);
    expect((await adapter.loadWorkspace()).name).toBe("Shared");
  });

  it("loads private project documents and emits token-free asset URLs", async () => {
    const project: ProjectSourceConfig = { id: "test", name: "Test", root: "proj", layout: "chapters",
      pages: [{ title: "Overview", file: "proj/overview.html" }], layers: [{ label: "Outline", file: "outline.md" }] };
    const fetchImpl = vi.fn<FetchImpl>(async url => {
      const path = new URL(String(url)).pathname.replace("/repos/example/notes", "");
      if (!path) return response({ private: true, default_branch: "main" });
      if (path === "/contents/proj") return response(["outline.md", "overview.html", "preview.svg"]
        .map(name => ({ name, path: "proj/" + name, type: "file" })));
      if (path.endsWith("outline.md")) return response(textFile("proj/outline.md", "## Outline"));
      return response(textFile(path.replace("/contents/", ""), path.endsWith(".svg") ? "<svg/>" : "<title>Overview</title>"));
    });
    const adapter = new GitHubStorageAdapter(github, fetchImpl);
    const doc = await adapter.loadProjectDoc(project);
    expect(doc.files["outline.md"]).toBe("## Outline");
    expect(doc.assetUrl("preview.svg")).toMatch(/^blob:/);
    expect(doc.pageUrl(0)).toMatch(/^blob:/);
    expect(doc.pageUrl(0)).not.toContain(github.token);
    const missing = new GitHubStorageAdapter(github, async () => response({ message: "denied" }, 403));
    await expect(missing.loadWorkspace()).rejects.toBeInstanceOf(GitHubSyncError);
  });

  it("calls the companion with scoped query strings, write header, and expected digest", async () => {
    const fetchImpl = vi.fn<FetchImpl>(async (url, init) => {
      const path = new URL(String(url));
      if (path.pathname === "/api/workspace") return response(DEMO_WORKSPACE);
      if (path.pathname === "/api/list") return response({ entries: [] });
      if (path.pathname === "/api/tree") {
        expect(path.searchParams.get("path")).toBe("题库/面经");
        return response({ files: [{ relPath: "笔记.md", repoPath: "题库/面经/笔记.md", name: "笔记.md", sha: "digest", size: 3 }] });
      }
      if (path.pathname === "/api/project") return response({ files: DEMO_PROJECT_DOCS[0].files, assets: ["a.png"] });
      if (path.pathname === "/api/sync/status") return response({ enabled: true, lastAction: "ready" });
      if (path.pathname === "/api/sync/push") return response({ ok: true, pushed: true, message: "pushed", status: { enabled: true, lastCommit: "commit" } });
      if (path.pathname === "/api/file") {
        expect(path.searchParams.get("path") ?? body(init).path).toBe(DEMO_WORKSPACE.paths.knowledge);
        if (init?.method !== "POST") return response({ text: DEMO_KNOWLEDGE_MD, sha: "before", path: DEMO_WORKSPACE.paths.knowledge });
        expect(headers(init).get("X-OfferLib")).toBe("1");
        expect(body(init).expectedSha).toBe("before");
        return response({ sha: "after" });
      }
      return response({}, 404);
    });
    const adapter = new LocalCompanionAdapter({ baseUrl: "http://localhost:8790/", autoRefresh: true }, { fetchImpl });
    expect(await adapter.testConnection()).toMatchObject({ ok: true, questionCount: 8 });
    expect(await adapter.listTree("题库/面经")).toEqual([{ relPath: "笔记.md", repoPath: "题库/面经/笔记.md", name: "笔记.md", sha: "digest", size: 3 }]);
    expect(await adapter.applyReviewOps(DEMO_WORKSPACE.paths.knowledge, [operation()])).toMatchObject({ sha: "after" });
    expect((await adapter.loadProjectDoc(DEMO_WORKSPACE.projects[0])).assetUrl("a.png")).toContain("/api/project-asset?");
    expect(await adapter.syncNow()).toMatchObject({ updated: true });
    expect(adapter.getStatus().lastCommit).toBe("commit");
  });

  it("persists demo imports, reviews, profiles, diary, and project docs across instances", async () => {
    const adapter = createStorageAdapter(DEFAULT_DEVICE_SETTINGS);
    const workspace = await adapter.loadWorkspace();
    const tree = buildLibraryTree(await adapter.listTree(workspace.library!.root), workspace.library!);
    const docs = libraryFiles(tree);
    expect(docs.map(file => [file.relPath, file.kind, file.reviewable])).toEqual([
      ["面经/真题-按帖子.md", "posts-index", false], ["面经/真题-按知识点.md", "card-bank", true],
      ["八股笔记/AI/Agent架构笔记.md", "doc", false], ["八股笔记/Redis原理精讲.md", "doc", false], ["wiki/分布式一致性速查.md", "doc", false],
    ]);
    await adapter.saveWorkspace({ ...workspace, library: setReviewRule(workspace.library!, "八股笔记/AI", true) });
    expect(await adapter.testConnection()).toMatchObject({ questionCount: 8 });
    const first = await runTrackBStage1(DEFAULT_DEVICE_SETTINGS, { rawText: "1. 如何选择虚拟线程？", postDate: date, lib, profiles: [] });
    const drafts = await runTrackBStage2(DEFAULT_DEVICE_SETTINGS, { drafts: first.newQuestions, profiles: [] });
    const result = applyImportToMarkdown(DEMO_KNOWLEDGE_MD, DEMO_POSTS_MD, first, drafts);
    await adapter.writeText(workspace.paths.knowledge, result.knowledgeText, "import");
    await adapter.writeText(workspace.paths.posts, result.postsText, "import");
    await adapter.applyReviewOps(workspace.paths.knowledge, [operation()]);
    await adapter.writeText(workspace.paths.profiles, '{"profiles":[]}', "profiles");
    await adapter.writeText(workspace.paths.diaryState, '{"entries":[]}', "diary");
    const reopened = createStorageAdapter(DEFAULT_DEVICE_SETTINGS);
    expect((await reopened.loadWorkspace()).library?.reviewRules["八股笔记/AI"]).toBe(true);
    expect((await reopened.readText(workspace.paths.knowledge))?.text).toContain(operation().line);
    expect((await reopened.readText(workspace.paths.posts))?.text).toContain(result.addedIds[0]);
    expect((await reopened.readText(workspace.paths.profiles))?.text).toBe('{"profiles":[]}');
    expect((await reopened.readText(workspace.paths.diaryState))?.text).toBe('{"entries":[]}');
    expect(parseProject(await reopened.loadProjectDoc(workspace.projects[0])).items).toHaveLength(2);
  });
});
