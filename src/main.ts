import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/diary.css";
import "./styles/theme-neon.css";

import {
  applyReviewOpsToMarkdown, buildLibraryTree, cacheFolderForOffline, compactPendingOps, createStorageAdapter, DEFAULT_PROFILES_DATA,
  DEFAULT_WORKSPACE_CONFIG, detectDocKind, emptyDiaryProject, getCachedLibraryText, idbGet, idbSet, idbUpdate, isMockLLM,
  libraryFile, libraryFiles, libraryParent, loadCompanionLLM, loadDeviceSettings, LLMError, mergeCompanionLLM, mergeActivityData, mergeDiaryProjects,
  mergeMultiBankLibraries, normalizeDiaryProject, normalizeProfilesData, normalizeWorkspaceConfig, normalizeLibraryPath,
  parseDocNote, parseKnowledge, presetFields, readTextCached, resolveLibraryLink, saveCompanionLLM, saveDeviceSettings, saveLibraryText,
  type ActivityData, type ActivityEvent, type DeviceSettings, type DiaryProject, type LLMSettings, type ProfilesStoreData,
  type LibraryTreeFile, type RemoteFile, type ReviewOp, type StorageAdapter, type SyncStatusInfo, type WorkspaceConfig,
} from "./core";
import {
  debounce, errText, esc, isRouteEnabled, renderShell, toast, updateShell,
  type AppContext, type AppState, type DataReason, type LibraryDocument, type ModuleInstance, type ModuleMount, type Route, type RouteId,
} from "./shell/shell";
import { mountQuestions } from "./modules/questions/index";
import { mountCards } from "./modules/questions/cards";
import { mountImporter } from "./modules/questions/importer";
import { mountProjects } from "./modules/projects/index";
import { mountDiary } from "./modules/diary/index";
import { mountSettings } from "./modules/settings/index";

const SETTINGS_KEY = "offerforge.settings.v1";
const PENDING_KEY = "offerforge.pendingReviewOps";
const CACHE_KEY = "offerforge.cache.v1";
const BANNER_KEY = "offerforge.bannerDismissed";

const MODULES: Record<RouteId, ModuleMount> = {
  questions: mountQuestions,
  cards: mountCards,
  import: mountImporter,
  projects: mountProjects,
  diary: mountDiary,
  settings: mountSettings,
};

interface CacheShape {
  key: string;
  savedAt: string;
  workspace: WorkspaceConfig;
  files?: LibraryTreeFile[];
  remoteKnowledgeText?: string;
  knowledgeSha?: string;
  postsText?: string;
  postsSha?: string;
  profiles: ProfilesStoreData;
  activity: ActivityData | null;
}

/* ───────────── 设置与首启探测 ───────────── */

function isLocalhost(): boolean {
  return ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);
}

async function detectCompanion(base = ""): Promise<boolean> {
  if (!isLocalhost() && !base) return false;
  try {
    const res = await fetch(base.replace(/\/+$/, "") + "/api/health", { cache: "no-store", signal: AbortSignal.timeout(1500) });
    if (!res.ok) return false;
    const data = await res.json() as { app?: string };
    return data?.app === "OfferForge" || data?.app === "OfferLib";
  } catch {
    return false;
  }
}

function modeKey(s: DeviceSettings): string {
  if (s.storageMode === "github") return `github:${s.github.ownerRepo.trim().toLowerCase()}@${s.github.branch.trim()}`;
  if (s.storageMode === "local") return `local:${s.localCompanion.baseUrl.trim() || location.origin}`;
  return "demo";
}

/** GitHub 模式但未填仓库时退回演示数据，避免空白页 */
function effectiveSettings(s: DeviceSettings): DeviceSettings {
  if (s.storageMode === "github" && !s.github.ownerRepo.trim()) return { ...s, storageMode: "demo" };
  return s;
}

function applyTheme(s: DeviceSettings): void {
  const root = document.documentElement;
  const theme = s.ui.theme;
  const resolved = theme === "auto" ? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light") : theme;
  root.dataset.theme = resolved;
  root.dataset.themePref = theme;
  root.style.setProperty("--font-scale", String(Math.min(1.3, Math.max(0.8, s.ui.fontScale || 1))));
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (meta) meta.content = getComputedStyle(root).getPropertyValue("--bg").trim() || "#0f141d";
}

/* ───────────── 状态 ───────────── */

const firstRun = (() => { try { return !localStorage.getItem(SETTINGS_KEY); } catch { return true; } })();
const initialSettings = loadDeviceSettings();

const state: AppState = {
  settings: initialSettings,
  adapter: createStorageAdapter(effectiveSettings(initialSettings)),
  workspace: structuredClone(DEFAULT_WORKSPACE_CONFIG),
  libraryTree: [],
  docCache: new Map(),
  reviewLib: mergeMultiBankLibraries([]),
  browseLib: mergeMultiBankLibraries([]),
  profiles: structuredClone(DEFAULT_PROFILES_DATA),
  activity: null,
  diary: emptyDiaryProject(),
  pendingOps: [],
  loading: true,
  loadError: "",
  companionDetected: false,
  online: typeof navigator === "undefined" ? true : navigator.onLine,
  syncing: false,
  lastSyncMessage: "",
};

const listeners = new Set<(reason: DataReason) => void>();
let loadSeq = 0;
let flushing = false;
let inflight = new Set<string>();
let catalog: LibraryTreeFile[] = [];
let libraryRevision = 0;

const key = () => modeKey(effectiveSettings(state.settings));
const diaryKey = () => `offerforge.diary.${key()}`;
const activityKey = () => `offerforge.activity.${key()}`;

function classifyFile(ws: WorkspaceConfig, file: LibraryTreeFile, text: string): LibraryDocument {
  const primary = file.repoPath === bankPath(ws);
  let kind = file.repoPath === normalizeLibraryPath(ws.paths.posts) ? "posts-index" : detectDocKind(file.relPath, text);
  const count = primary || kind === "card-bank" ? parseKnowledge(text).questions.length : undefined;
  if (primary && (count || /^\s*(?:# [^\r\n]+\s*)?$/.test(text))) kind = "card-bank";
  return { sha: file.sha, text, kind, questionCount: kind === "card-bank" ? count : undefined };
}

const bankPath = (ws: WorkspaceConfig) => normalizeLibraryPath(ws.paths.knowledge);

function treeFor(ws: WorkspaceConfig, files: LibraryTreeFile[], docs: Map<string, LibraryDocument>) {
  const inRoot = files.flatMap(file => libraryFile(ws.library!.root, file.repoPath, file.sha, file.size) ?? []);
  const meta = new Map(inRoot.map(file => [file.relPath, docs.get(file.repoPath) ?? {
    kind: file.repoPath === bankPath(ws) ? "card-bank"
      : file.repoPath === normalizeLibraryPath(ws.paths.posts) ? "posts-index" : detectDocKind(file.relPath),
  }]));
  return buildLibraryTree(inRoot, ws.library!, meta);
}

function rebuildLibrary(): void {
  const ws = state.workspace;
  const docs = state.docCache;
  state.libraryTree = treeFor(ws, catalog, docs);
  const files = libraryFiles(state.libraryTree);
  const pending = pendingByFile(state.pendingOps, bankPath(ws));
  const postsPath = normalizeLibraryPath(ws.paths.posts);
  const indexes = catalog.filter(file => docs.get(file.repoPath)?.kind === "posts-index")
    .sort((a, b) => Number(b.repoPath === postsPath) - Number(a.repoPath === postsPath));
  const banks = files.flatMap(file => {
    const doc = docs.get(file.repoPath);
    if (doc?.kind !== "card-bank") return [];
    const postsFiles = indexes.filter(index => index.repoPath === postsPath || libraryParent(index.repoPath) === libraryParent(file.repoPath))
      .map(index => ({ repoPath: index.repoPath, text: docs.get(index.repoPath)!.text }));
    return [{ ...file, knowledgeText: applyReviewOpsToMarkdown(doc.text, pending.get(file.repoPath) ?? []).text, postsFiles }];
  });
  state.reviewLib = mergeMultiBankLibraries(banks.filter(bank => bank.reviewable), bankPath(ws));
  state.browseLib = banks.every(bank => bank.reviewable) ? state.reviewLib : mergeMultiBankLibraries(banks, bankPath(ws));
}

function pendingByFile(ops: ReviewOp[], fallback: string): Map<string, ReviewOp[]> {
  const groups = new Map<string, ReviewOp[]>();
  for (const op of ops) {
    const path = op.targetPath ?? fallback;
    const group = groups.get(path) ?? [];
    group.push(op);
    groups.set(path, group);
  }
  return groups;
}

async function readLibraryDocs(adapter: StorageAdapter, scope: string, ws: WorkspaceConfig, files: LibraryTreeFile[],
  available: Map<string, LibraryDocument>, fetchReview: boolean): Promise<Map<string, LibraryDocument>> {
  const docs = new Map<string, LibraryDocument>();
  const read = async (file: LibraryTreeFile) => {
    const text = await readTextCached(adapter, scope, file);
    docs.set(file.repoPath, classifyFile(ws, file, text));
  };
  await Promise.all(files.map(async file => {
    const previous = available.get(file.repoPath);
    if (previous?.sha === file.sha) docs.set(file.repoPath, previous);
    else {
      const text = await getCachedLibraryText(scope, file);
      if (text !== undefined) docs.set(file.repoPath, classifyFile(ws, file, text));
    }
  }));
  if (!fetchReview) return docs;
  const tree = () => libraryFiles(treeFor(ws, files, docs));
  const eager = async (nodes: LibraryTreeFile[]) => {
    const missing = nodes.filter(file => !docs.has(file.repoPath));
    for (let i = 0; i < missing.length; i += 6) await Promise.all(missing.slice(i, i + 6).map(read));
  };
  await eager(tree().filter(file => file.reviewable));
  const banks = tree().filter(file => file.reviewable && file.kind === "card-bank");
  const dirs = new Set(banks.map(file => libraryParent(file.repoPath)));
  const postsPath = normalizeLibraryPath(ws.paths.posts);
  const primaryEnabled = banks.some(bank => bank.repoPath === bankPath(ws));
  await eager(tree().filter(file => file.kind === "posts-index" &&
    (dirs.has(libraryParent(file.repoPath)) || primaryEnabled && file.repoPath === postsPath)));
  // A legacy workspace can keep its paired index outside the library directory.
  if (primaryEnabled && !libraryFile(ws.library!.root, postsPath, "", 0)) {
    const external = files.find(file => file.repoPath === postsPath);
    if (external) await eager([external]);
    else {
      const remote = await adapter.readText(postsPath);
      const file = remote && libraryFile("", postsPath, remote.sha, remote.size);
      if (file) {
        files.push(file);
        docs.set(postsPath, classifyFile(ws, file, remote.text));
        await saveLibraryText(scope, postsPath, remote.sha, remote.text).catch(() => undefined);
      }
    }
  }
  return docs;
}

function updateLibraryFiles(files: RemoteFile[]): void {
  libraryRevision++;
  for (const remote of files) {
    const path = remote.path;
    const file = libraryFile(state.workspace.library!.root, path, remote.sha, remote.size) ??
      (path === normalizeLibraryPath(state.workspace.paths.posts) ? libraryFile("", path, remote.sha, remote.size) : undefined);
    if (!file) continue;
    catalog = [...catalog.filter(entry => entry.repoPath !== path), file];
    state.docCache.set(path, classifyFile(state.workspace, file, remote.text));
    void saveLibraryText(key(), path, remote.sha, remote.text).catch(() => undefined);
  }
  rebuildLibrary();
}

function notify(reason: DataReason): void {
  for (const fn of [...listeners]) {
    try { fn(reason); } catch (error) { console.error(error); }
  }
  updateShell(ctx);
  renderBanner();
}

async function readPendingMap(): Promise<Record<string, ReviewOp[]>> {
  const raw = await idbGet<Record<string, ReviewOp[]> | ReviewOp[]>(PENDING_KEY).catch(() => undefined);
  if (Array.isArray(raw)) return {};
  return raw && typeof raw === "object" ? raw : {};
}

async function updateStoredPending(scope: string, update: (ops: ReviewOp[]) => ReviewOp[]): Promise<void> {
  await idbUpdate<Record<string, ReviewOp[]>>(PENDING_KEY, current => {
    const map = current && !Array.isArray(current) ? current : {};
    const batch = update(map[scope] ?? []);
    if (batch.length) map[scope] = batch;
    else delete map[scope];
    return map;
  }).catch(() => undefined);
}

async function saveCache(): Promise<void> {
  const cache: CacheShape = {
    key: key(), savedAt: new Date().toISOString(), workspace: state.workspace,
    files: catalog, profiles: state.profiles, activity: state.activity,
  };
  await idbSet(`${CACHE_KEY}.${cache.key}`, cache).catch(() => undefined);
}

const parseJSON = (text: string | undefined): unknown => {
  if (!text) return undefined;
  try { return JSON.parse(text.replace(/^﻿/, "")); } catch { return undefined; }
};

function asActivity(raw: unknown): ActivityData | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as { since?: unknown; events?: unknown };
  if (!Array.isArray(value.events)) return null;
  return { since: typeof value.since === "string" ? value.since : "", events: value.events as ActivityEvent[] };
}

async function loadAll(silent = false): Promise<void> {
  const seq = ++loadSeq;
  const k = key();
  const adapter = state.adapter;
  const revision = libraryRevision;
  state.loading = true;
  if (!silent) updateShell(ctx);

  // 1) 本机缓存：秒开 + 离线可用
  const [cached, pendingMap, localDiary, localActivity] = await Promise.all([
    idbGet<CacheShape>(`${CACHE_KEY}.${k}`).then(cached => cached ?? idbGet<CacheShape>(CACHE_KEY)).catch(() => undefined),
    readPendingMap(),
    idbGet<DiaryProject>(diaryKey()).catch(() => undefined),
    idbGet<ActivityData>(activityKey()).catch(() => undefined),
  ]);
  if (seq !== loadSeq) return;
  if (!silent && !catalog.length) state.pendingOps = pendingMap[k] ?? [];
  if (cached?.key === k && !silent) {
    const ws = normalizeWorkspaceConfig(cached.workspace);
    const files = cached.files ?? [];
    if (!cached.files) {
      for (const [path, sha, text] of [
        [ws.paths.knowledge, cached.knowledgeSha, cached.remoteKnowledgeText],
        [ws.paths.posts, cached.postsSha, cached.postsText],
      ]) {
        if (sha === undefined || text === undefined || (!sha && !text)) continue;
        const repoPath = normalizeLibraryPath(path!);
        const size = new TextEncoder().encode(text).length;
        const file = libraryFile(ws.library!.root, repoPath, sha, size) ?? libraryFile("", repoPath, sha, size);
        if (!file) continue;
        files.push(file);
        await saveLibraryText(k, file.repoPath, sha, text).catch(() => undefined);
      }
    }
    const docs = await readLibraryDocs(adapter, k, ws, files, state.docCache, false);
    if (seq !== loadSeq) return;
    if (libraryRevision === revision) {
      state.workspace = ws;
      catalog = files;
      state.docCache = docs;
      state.profiles = cached.profiles;
      state.activity = cached.activity;
      if (localDiary) state.diary = normalizeDiaryProject(localDiary);
      rebuildLibrary();
      notify("all");
    }
  }

  // 2) 远端最新
  try {
    const ws = await adapter.loadWorkspace();
    const paths = ws.paths;
    const [files, profFile, actFile, diaryFile] = await Promise.all([
      adapter.listTree(ws.library!.root), adapter.readText(paths.profiles),
      adapter.readText(paths.activity).catch(() => null), adapter.readText(paths.diaryState).catch(() => null),
    ]);
    const docs = await readLibraryDocs(adapter, k, ws, files, state.docCache, true);
    if (seq !== loadSeq) return;
    let remoteActivity = asActivity(parseJSON(actFile?.text));
    if (!remoteActivity && adapter.mode === "local") {
      try {
        const res = await fetch(ctx.companionBase() + "/api/activity", { cache: "no-store" });
        if (res.ok) remoteActivity = asActivity(await res.json());
      } catch { /* 旧版本地伴侣没有活动日志 */ }
    }
    if (seq !== loadSeq) return;
    if (libraryRevision === revision) {
      for (const file of files) {
        const doc = state.docCache.get(file.repoPath);
        if (doc?.sha === file.sha) docs.set(file.repoPath, doc);
      }
      state.workspace = ws;
      catalog = files;
      state.docCache = docs;
    }
    state.profiles = normalizeProfilesData(parseJSON(profFile?.text) ?? DEFAULT_PROFILES_DATA);
    state.activity = localActivity || remoteActivity ? mergeActivityData(localActivity, remoteActivity) : null;

    const remoteDiary = diaryFile ? normalizeDiaryProject(parseJSON(diaryFile.text)) : null;
    const merged = localDiary && remoteDiary ? mergeDiaryProjects(localDiary, remoteDiary)
      : normalizeDiaryProject(localDiary ?? remoteDiary ?? emptyDiaryProject());
    state.diary = merged;
    await idbSet(diaryKey(), merged).catch(() => undefined);
    const mergedText = JSON.stringify(merged, null, 2) + "\n";
    if (localDiary && (!diaryFile || diaryFile.text.replace(/^﻿/, "") !== mergedText) && merged.entries.length) schedulePushDiary();
    if (localActivity?.events.length) schedulePushActivity();

    state.loadError = "";
    rebuildLibrary();
    await saveCache();
  } catch (error) {
    if (seq !== loadSeq) return;
    state.loadError = errText(error);
    if (!silent) toast(`加载失败：${state.loadError}（已使用本机缓存）`, "error");
  } finally {
    if (seq === loadSeq) {
      state.loading = false;
      notify("all");
    }
  }
  if (state.pendingOps.length) void flushOps();
}

/* ───────────── 复习操作队列 ───────────── */

const scheduleFlush = debounce(() => { void flushOps(); }, 1200);

async function flushOps(): Promise<boolean> {
  if (flushing || !state.pendingOps.length) return true;
  if (!navigator.onLine) { updateShell(ctx); return false; }
  flushing = true;
  const batch = [...state.pendingOps];
  inflight = new Set(batch.map(op => op.opId));
  const adapter = state.adapter, scope = key();
  updateShell(ctx);
  let failed = false;
  let applied = 0;
  try {
    for (const [path, ops] of pendingByFile(batch, bankPath(state.workspace))) {
      if (adapter !== state.adapter) return false;
      try {
        const result = await adapter.applyReviewOps(path, ops);
        const done = new Set(ops.map(op => op.opId));
        const persisted = updateStoredPending(scope, pending => pending.filter(op => !done.has(op.opId)));
        if (adapter !== state.adapter) { await persisted; return false; }
        state.pendingOps = state.pendingOps.filter(op => !done.has(op.opId));
        updateLibraryFiles([{ path, text: result.mergedText, sha: result.sha,
          size: new TextEncoder().encode(result.mergedText).length }]);
        await persisted;
        if (adapter !== state.adapter) return false;
        await saveCache();
        applied += result.appliedCount;
        if (result.warnings.length) toast(result.warnings.slice(0, 2).join("；"), "warn");
      } catch (error) {
        if (adapter !== state.adapter) return false;
        failed = true;
        state.lastSyncMessage = errText(error);
        toast(`复习记录暂存本机，稍后重试：${errText(error)}`, "warn");
      }
    }
    if (!failed) state.lastSyncMessage = applied ? `已同步 ${applied} 条复习记录` : "复习记录已是最新";
    return !failed;
  } finally {
    const hasNewOps = state.pendingOps.some(op => !inflight.has(op.opId));
    inflight = new Set();
    flushing = false;
    notify("library");
    if (hasNewOps) scheduleFlush();
  }
}

/* ───────────── 日记 / 活动日志 同步 ───────────── */

let diaryReplace = false;
const schedulePushDiary = debounce(() => { void pushDiary(); }, 1500);

async function pushDiary(): Promise<void> {
  const adapter = state.adapter;
  const path = state.workspace.paths.diaryState;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const remote = await adapter.readText(path);
      const replace = diaryReplace;
      const merged = remote && !replace ? mergeDiaryProjects(state.diary, parseJSON(remote.text)) : normalizeDiaryProject(state.diary);
      const text = JSON.stringify(merged, null, 2) + "\n";
      if (!remote || remote.text.replace(/^﻿/, "") !== text) {
        await adapter.writeText(path, text, "OfferForge: update diary", remote ? remote.sha : undefined);
      }
      if (adapter !== state.adapter) return;
      diaryReplace = false;
      state.diary = merged;
      await idbSet(diaryKey(), merged).catch(() => undefined);
      notify("diary");
      return;
    } catch (error) {
      if (attempt === 2) {
        toast(`日记已保存在本机，同步到仓库失败：${errText(error)}`, "warn");
        updateShell(ctx);
      }
    }
  }
}

const schedulePushActivity = debounce(() => { void pushActivity(); }, 2000);

async function pushActivity(): Promise<void> {
  const adapter = state.adapter;
  const path = state.workspace.paths.activity;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const remote = await adapter.readText(path);
      const merged = mergeActivityData(state.activity, asActivity(parseJSON(remote?.text)));
      const text = JSON.stringify(merged, null, 2) + "\n";
      if (!remote || remote.text.replace(/^﻿/, "") !== text) {
        await adapter.writeText(path, text, "OfferForge: update activity", remote ? remote.sha : undefined);
      }
      if (adapter !== state.adapter) return;
      state.activity = merged;
      await idbSet(activityKey(), merged).catch(() => undefined);
      return;
    } catch {
      if (attempt === 2) return;
    }
  }
}

/* ───────────── 路由 ───────────── */

function parseRoute(): Route {
  const raw = location.hash.replace(/^#\/?/, "");
  const [pathPart, query = ""] = raw.split("?");
  const [first = "", sub = ""] = pathPart.split("/");
  const id = (first in MODULES ? first : "questions") as RouteId;
  return { id, sub: decodeURIComponent(sub), params: new URLSearchParams(query) };
}

let current: { id: RouteId; instance: ModuleInstance } | null = null;

function render(): void {
  let route = parseRoute();
  if (!isRouteEnabled(state.workspace, route.id)) {
    const fallback = (["questions", "projects", "diary", "settings"] as RouteId[]).find(id => isRouteEnabled(state.workspace, id)) ?? "settings";
    route = { id: fallback, sub: "", params: new URLSearchParams() };
  }
  const view = document.getElementById("view");
  if (!view) return;
  if (current && current.id === route.id && current.instance.update) {
    current.instance.update(route);
  } else {
    current?.instance.destroy?.();
    view.innerHTML = "";
    view.className = `view view-${route.id}`;
    try {
      current = { id: route.id, instance: MODULES[route.id](view, ctx, route) };
    } catch (error) {
      console.error(error);
      view.innerHTML = `<div class="empty-state"><h2>页面出错了</h2><p>${esc(errText(error))}</p></div>`;
      current = { id: route.id, instance: {} };
    }
    document.getElementById("appMain")?.scrollTo({ top: 0 });
    window.scrollTo({ top: 0 });
  }
  updateShell(ctx);
}

/* ───────────── 顶部引导横幅 ───────────── */

function renderBanner(): void {
  const host = document.getElementById("bannerHost");
  if (!host) return;
  let dismissed = "";
  try { dismissed = sessionStorage.getItem(BANNER_KEY) || ""; } catch { /* ignore */ }
  const mode = effectiveSettings(state.settings).storageMode;
  let html = "";
  if (mode === "demo" && state.companionDetected && dismissed !== "companion") {
    html = `<div class="onboard-banner" data-banner="companion"><span>🖥️ 检测到本机 OfferForge 本地伴侣</span>
      <button class="link-btn" data-banner-act="use-local">切换到本地伴侣模式 →</button>
      <button class="icon-btn sm" data-banner-close aria-label="关闭">×</button></div>`;
  } else if (mode === "demo" && dismissed !== "demo") {
    html = `<div class="onboard-banner" data-banner="demo"><span>✨ 正在体验演示数据</span>
      <button class="link-btn" data-banner-act="connect">连接你的 GitHub 私有库开始使用 →</button>
      <button class="icon-btn sm" data-banner-close aria-label="关闭">×</button></div>`;
  } else if (state.loadError && !state.loading) {
    html = `<div class="onboard-banner warn"><span>⚠️ ${esc(state.loadError)}</span>
      <button class="link-btn" data-banner-act="settings">检查设置 →</button></div>`;
  }
  if (host.innerHTML !== html) host.innerHTML = html;
}

function bindBanner(): void {
  const host = document.getElementById("bannerHost");
  host?.addEventListener("click", e => {
    const target = e.target as HTMLElement;
    const close = target.closest("[data-banner-close]");
    if (close) {
      const which = target.closest<HTMLElement>("[data-banner]")?.dataset.banner ?? "";
      try { sessionStorage.setItem(BANNER_KEY, which); } catch { /* ignore */ }
      renderBanner();
      return;
    }
    const act = target.closest<HTMLElement>("[data-banner-act]")?.dataset.bannerAct;
    if (act === "connect" || act === "settings") ctx.navigate("settings", "storage");
    if (act === "use-local") {
      void ctx.applySettings({ ...state.settings, storageMode: "local", localCompanion: { ...state.settings.localCompanion, baseUrl: "" } });
    }
  });
}

/* ───────────── 上下文 ───────────── */

const ctx: AppContext = {
  state,
  route: parseRoute,
  navigate(id, sub = "", params) {
    const query = params ? new URLSearchParams(params).toString() : "";
    const hash = `#/${id}${sub ? "/" + encodeURIComponent(sub) : ""}${query ? "?" + query : ""}`;
    if (location.hash === hash) render();
    else location.hash = hash;
  },
  subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  notify,
  toast,
  reload: loadAll,
  storageScope: key,
  async syncNow() {
    if (state.syncing) return;
    state.syncing = true;
    updateShell(ctx);
    try {
      const flushed = await flushOps();
      await Promise.all([pushDiary(), pushActivity()]);
      if (state.adapter.syncNow) {
        const res = await state.adapter.syncNow();
        state.lastSyncMessage = res.message;
        if (!res.ok) toast(res.message, "warn");
      }
      await loadAll(true);
      toast(flushed ? (state.lastSyncMessage || "已同步到最新") : "部分内容暂存本机，稍后会自动重试", flushed ? "ok" : "warn");
    } catch (error) {
      toast(`同步失败：${errText(error)}`, "error");
    } finally {
      state.syncing = false;
      updateShell(ctx);
    }
  },
  async queueReviewOp(op) {
    const fallback = bankPath(state.workspace);
    const adapter = state.adapter, scope = key(), lockedIds = inflight;
    op = { ...op, targetPath: op.targetPath ?? fallback };
    const append = (pending: ReviewOp[]) => compactPendingOps(
      pending.map(item => item.targetPath ? item : { ...item, targetPath: fallback }), op, { lockedIds });
    state.pendingOps = append(state.pendingOps);
    await updateStoredPending(scope, append);
    if (adapter !== state.adapter) return;
    rebuildLibrary();
    notify("library");
    scheduleFlush();
  },
  lockedOpIds: () => new Set(inflight),
  libraryLinkResolver(sourcePath) {
    return href => {
      const target = resolveLibraryLink(sourcePath, href);
      if (target && libraryFile(state.workspace.library!.root, target.repoPath, "", 0) && catalog.some(file => file.repoPath === target.repoPath)) {
        const params = new URLSearchParams({ file: target.repoPath });
        if (target.anchor) params.set("anchor", target.anchor);
        return { href: `#/questions?${params}`, internal: true };
      }
      return { href, internal: false };
    };
  },
  async openLibraryFile(path) {
    const adapter = state.adapter, scope = key(), ws = state.workspace;
    const file = catalog.find(entry => entry.repoPath === path);
    if (!file) return;
    let doc = state.docCache.get(path);
    if (doc?.sha !== file.sha) {
      doc = classifyFile(ws, file, await readTextCached(adapter, scope, file));
      if (adapter !== state.adapter || !catalog.some(entry => entry.repoPath === path && entry.sha === file.sha)) return;
      state.docCache.set(path, doc);
      rebuildLibrary();
    }
    if (doc.kind === "doc" || doc.kind === "posts-index") doc.parsedDoc ??= parseDocNote(doc.text, file.relPath, path);
    if (doc.kind === "card-bank") {
      const siblings = libraryFiles(state.libraryTree).filter(index => index.kind === "posts-index" &&
        (libraryParent(index.repoPath) === libraryParent(path) || path === bankPath(ws) && index.repoPath === ws.paths.posts));
      await Promise.all(siblings.filter(index => !state.docCache.has(index.repoPath)).map(index => ctx.openLibraryFile(index.repoPath)));
    }
    if (adapter !== state.adapter) return;
    notify("library");
    return doc;
  },
  async cacheLibraryFolder(nodes, onProgress) {
    const adapter = state.adapter, scope = key();
    await cacheFolderForOffline(adapter, scope, nodes, onProgress);
    if (adapter !== state.adapter) return;
    const files = catalog;
    const docs = await readLibraryDocs(adapter, scope, state.workspace, files, state.docCache, false);
    if (adapter !== state.adapter || files !== catalog) return;
    for (const [path, doc] of docs) state.docCache.set(path, doc);
    rebuildLibrary();
    notify("library");
  },
  updateLibraryFiles(files) {
    updateLibraryFiles(files);
    void saveCache();
    notify("library");
  },
  async saveProfiles(data) {
    const normalized = normalizeProfilesData({ ...data, updatedAt: new Date().toISOString() });
    await state.adapter.writeText(state.workspace.paths.profiles, JSON.stringify(normalized, null, 2) + "\n", "OfferForge: update project profiles");
    state.profiles = normalized;
    await saveCache();
    notify("profiles");
  },
  async saveWorkspace(cfg) {
    const adapter = state.adapter, scope = key();
    const previous = state.workspace;
    cfg = normalizeWorkspaceConfig(cfg);
    const rootChanged = previous.library?.root !== cfg.library?.root;
    libraryRevision++;
    state.workspace = cfg;
    rebuildLibrary();
    notify("workspace");
    try { await adapter.saveWorkspace(cfg); }
    catch (error) {
      if (adapter === state.adapter && state.workspace === cfg) {
        libraryRevision++;
        state.workspace = previous;
        rebuildLibrary();
        notify("workspace");
      }
      throw error;
    }
    if (adapter !== state.adapter || state.workspace !== cfg) return;
    await saveCache();
    try {
      const files = rootChanged ? await adapter.listTree(cfg.library!.root) : catalog.slice();
      const revision = libraryRevision;
      const docs = await readLibraryDocs(adapter, scope, cfg, files, state.docCache, true);
      if (adapter !== state.adapter || state.workspace !== cfg) return;
      // Preserve file revisions written by a review or import while new scope files were loading.
      if (revision !== libraryRevision) {
        for (const file of catalog) {
          const i = files.findIndex(entry => entry.repoPath === file.repoPath);
          if (i >= 0) files[i] = file;
          else files.push(file);
        }
      }
      for (const file of files) {
        const doc = state.docCache.get(file.repoPath);
        if (doc?.sha === file.sha) docs.set(file.repoPath, doc);
      }
      catalog = files;
      state.docCache = docs;
      rebuildLibrary();
      await saveCache();
    } finally {
      if (adapter === state.adapter) { notify("library"); render(); }
    }
  },
  async saveDiary(project, opts) {
    const next = normalizeDiaryProject({ ...project, updatedAt: Date.now() });
    state.diary = next;
    if (opts?.replace) diaryReplace = true;
    await idbSet(diaryKey(), next).catch(() => undefined);
    notify("diary");
    schedulePushDiary();
  },
  async recordActivity(events) {
    if (!events.length) return;
    const since = state.activity?.since || events[0].date;
    state.activity = mergeActivityData(state.activity, { since, events });
    await idbSet(activityKey(), state.activity).catch(() => undefined);
    notify("activity");
    schedulePushActivity();
  },
  async applySettings(next, opts) {
    const prevKey = key();
    const prevLLM = JSON.stringify(state.settings.llm);
    state.settings = next;
    saveDeviceSettings(next);
    if (state.companionDetected && JSON.stringify(next.llm) !== prevLLM) {
      // 模型配置同时写进本地伴侣的 secrets.json，换端口、换浏览器后启动时再读回来
      if (!await saveCompanionLLM(state.settings.localCompanion.baseUrl, next.llm)) toast("模型配置未能写入本地伴侣，只保存在了本机浏览器", "warn");
    }
    applyTheme(next);
    if (opts?.reconnect || key() !== prevKey) {
      state.adapter = createStorageAdapter(effectiveSettings(next));
      state.workspace = structuredClone(DEFAULT_WORKSPACE_CONFIG);
      catalog = [];
      libraryRevision++;
      state.docCache = new Map();
      state.pendingOps = [];
      state.profiles = structuredClone(DEFAULT_PROFILES_DATA);
      state.activity = null;
      state.diary = emptyDiaryProject();
      rebuildLibrary();
      notify("settings");
      await loadAll();
      render();
    } else {
      notify("settings");
    }
  },
  syncInfo(): SyncStatusInfo {
    const base = state.adapter.getStatus();
    const pending = state.pendingOps.length;
    if (!state.online) return { ...base, state: "offline", label: pending ? `离线 · ${pending} 待同步` : "离线", detail: "网络不可用，复习记录会暂存本机", pendingOps: pending };
    if (state.syncing || flushing || state.loading) return { ...base, state: "syncing", label: "同步中…", pendingOps: pending };
    if (base.state === "error" || (state.loadError && base.mode !== "demo")) {
      return { ...base, state: "error", label: "同步异常", detail: base.lastError || state.loadError, pendingOps: pending };
    }
    if (pending) return { ...base, state: "pending", label: `${pending} 条待同步`, pendingOps: pending };
    if (base.state === "pending") return { ...base, label: "待推送" };
    if (base.mode === "demo") return { ...base, label: "本机演示" };
    return { ...base, state: base.state === "disabled" ? "disabled" : "idle", label: base.state === "disabled" ? "同步已关闭" : "已同步" };
  },
  resolveLLM(): LLMSettings {
    const llm = state.settings.llm;
    if (isMockLLM(llm)) return llm;
    if (!llm.apiKey.trim() || !llm.baseUrl.trim() || !llm.model.trim()) {
      if (effectiveSettings(state.settings).storageMode === "demo") return { ...llm, ...presetFields("mock") };
      throw new LLMError("请先在「设置 → 模型配置」填写接口地址、模型和 API Key");
    }
    return llm;
  },
  companionBase: () => state.settings.localCompanion.baseUrl.trim().replace(/\/+$/, ""),
};

/* ───────────── 启动 ───────────── */

function bindShell(): void {
  // 导航委托严格限定在导航容器内，绝不拦截 <main> 内的交互元素
  document.querySelectorAll<HTMLElement>("#navRail, #mobileTabs").forEach(nav => {
    nav.addEventListener("click", e => {
      const btn = (e.target as HTMLElement).closest<HTMLElement>("[data-nav]");
      if (!btn || !nav.contains(btn)) return;
      ctx.navigate(btn.dataset.nav as RouteId);
    });
  });
  document.getElementById("syncPill")?.addEventListener("click", () => { void ctx.syncNow(); });
  document.getElementById("refreshBtn")?.addEventListener("click", () => { void ctx.syncNow(); });
  document.getElementById("searchTrigger")?.addEventListener("click", () => ctx.navigate("questions", "", { focus: "search" }));
  document.addEventListener("keydown", e => {
    const target = e.target as HTMLElement;
    const typing = target.closest("input, textarea, select, [contenteditable='true']");
    if (typing || e.altKey) return;
    if ((e.key === "/" && !e.ctrlKey && !e.metaKey) || (e.key.toLowerCase() === "k" && (e.ctrlKey || e.metaKey))) {
      if (!state.workspace.modules.questions) return;
      e.preventDefault();
      ctx.navigate("questions", "", { focus: "search" });
    }
  });
  window.addEventListener("hashchange", render);
  window.addEventListener("online", () => { state.online = true; updateShell(ctx); void flushOps(); schedulePushDiary(); });
  window.addEventListener("offline", () => { state.online = false; updateShell(ctx); });
  matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => applyTheme(state.settings));
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !state.loading && state.online) {
      if (state.pendingOps.length) void flushOps();
    }
  });
}

function registerServiceWorker(): void {
  if (!("serviceWorker" in navigator)) return;
  const devServer = isLocalhost() && location.port === "5173";
  if (devServer) return;
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => undefined);
  });
}

async function boot(): Promise<void> {
  applyTheme(state.settings);
  const app = document.getElementById("app");
  if (!app) return;
  renderShell(app);
  bindShell();
  bindBanner();
  render();

  // 首启：本机 + 本地伴侣在线 → 自动选择本地伴侣；否则演示模式
  if (isLocalhost()) {
    state.companionDetected = await detectCompanion(state.settings.localCompanion.baseUrl);
    if (firstRun && state.companionDetected && state.settings.storageMode === "demo") {
      state.settings = { ...state.settings, storageMode: "local", localCompanion: { ...state.settings.localCompanion, baseUrl: "" } };
      saveDeviceSettings(state.settings);
      state.adapter = createStorageAdapter(state.settings);
      toast("已检测到本地伴侣，自动切换到本地模式", "ok");
    }
    if (state.companionDetected) {
      const base = state.settings.localCompanion.baseUrl;
      const saved = await loadCompanionLLM(base);
      const merged = mergeCompanionLLM(state.settings, saved);
      if (merged) {
        state.settings = merged;
        saveDeviceSettings(merged);
        notify("settings");
      } else if (saved && !saved.apiKey && state.settings.llm.apiKey && state.settings.llm.rememberKey) {
        await saveCompanionLLM(base, state.settings.llm); // 旧版只存在浏览器里的 Key：迁移到 secrets.json
      }
    }
  }
  await loadAll();
  render();

  // 本地伴侣：定期刷新 Git 同步状态
  setInterval(() => {
    const adapter = state.adapter as unknown as { refreshStatus?: () => Promise<unknown> };
    if (state.adapter.mode === "local" && adapter.refreshStatus && document.visibilityState === "visible") {
      adapter.refreshStatus().then(() => updateShell(ctx)).catch(() => updateShell(ctx));
    }
    if (state.pendingOps.length && state.online) void flushOps();
  }, 30_000);
}

registerServiceWorker();
void boot();
