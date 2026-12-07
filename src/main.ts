import "./styles/tokens.css";
import "./styles/app.css";
import "./styles/diary.css";

import {
  applyReviewOpsToMarkdown, buildLibrary, compactPendingOps, createStorageAdapter, DEFAULT_PROFILES_DATA,
  DEFAULT_WORKSPACE_CONFIG, emptyDiaryProject, idbGet, idbSet, isMockLLM, loadDeviceSettings, LLMError,
  mergeActivityData, mergeDiaryProjects, normalizeDiaryProject, normalizeProfilesData, presetFields, saveDeviceSettings,
  type ActivityData, type ActivityEvent, type DeviceSettings, type DiaryProject, type LLMSettings, type ProfilesStoreData,
  type ReviewOp, type SyncStatusInfo, type WorkspaceConfig,
} from "./core";
import {
  debounce, errText, esc, isRouteEnabled, renderShell, toast, updateShell,
  type AppContext, type AppState, type DataReason, type ModuleInstance, type ModuleMount, type Route, type RouteId,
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
  remoteKnowledgeText: string;
  knowledgeSha: string;
  postsText: string;
  postsSha: string;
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
  remoteKnowledgeText: "",
  knowledgeSha: "",
  knowledgeText: "",
  postsText: "",
  postsSha: "",
  lib: buildLibrary("", ""),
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

const key = () => modeKey(effectiveSettings(state.settings));
const diaryKey = () => `offerforge.diary.${key()}`;
const activityKey = () => `offerforge.activity.${key()}`;

function rebuildLibrary(): void {
  state.knowledgeText = state.pendingOps.length
    ? applyReviewOpsToMarkdown(state.remoteKnowledgeText, state.pendingOps).text
    : state.remoteKnowledgeText;
  state.lib = buildLibrary(state.knowledgeText, state.postsText);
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

async function persistPending(): Promise<void> {
  const map = await readPendingMap();
  if (state.pendingOps.length) map[key()] = state.pendingOps;
  else delete map[key()];
  await idbSet(PENDING_KEY, map).catch(() => undefined);
}

async function saveCache(): Promise<void> {
  const cache: CacheShape = {
    key: key(), savedAt: new Date().toISOString(), workspace: state.workspace,
    remoteKnowledgeText: state.remoteKnowledgeText, knowledgeSha: state.knowledgeSha,
    postsText: state.postsText, postsSha: state.postsSha, profiles: state.profiles, activity: state.activity,
  };
  await idbSet(CACHE_KEY, cache).catch(() => undefined);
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
  state.loading = true;
  if (!silent) updateShell(ctx);

  // 1) 本机缓存：秒开 + 离线可用
  const [cached, pendingMap, localDiary, localActivity] = await Promise.all([
    idbGet<CacheShape>(CACHE_KEY).catch(() => undefined),
    readPendingMap(),
    idbGet<DiaryProject>(diaryKey()).catch(() => undefined),
    idbGet<ActivityData>(activityKey()).catch(() => undefined),
  ]);
  if (seq !== loadSeq) return;
  state.pendingOps = pendingMap[k] ?? [];
  if (cached?.key === k && !silent) {
    state.workspace = cached.workspace;
    state.remoteKnowledgeText = cached.remoteKnowledgeText;
    state.knowledgeSha = cached.knowledgeSha;
    state.postsText = cached.postsText;
    state.postsSha = cached.postsSha;
    state.profiles = cached.profiles;
    state.activity = cached.activity;
    if (localDiary) state.diary = normalizeDiaryProject(localDiary);
    rebuildLibrary();
    notify("all");
  }

  // 2) 远端最新
  try {
    const adapter = state.adapter;
    const ws = await adapter.loadWorkspace();
    const paths = ws.paths;
    const [kFile, pFile, profFile, actFile, diaryFile] = await Promise.all([
      adapter.readText(paths.knowledge), adapter.readText(paths.posts), adapter.readText(paths.profiles),
      adapter.readText(paths.activity).catch(() => null), adapter.readText(paths.diaryState).catch(() => null),
    ]);
    if (seq !== loadSeq) return;
    let remoteActivity = asActivity(parseJSON(actFile?.text));
    if (!remoteActivity && adapter.mode === "local") {
      try {
        const res = await fetch(ctx.companionBase() + "/api/activity", { cache: "no-store" });
        if (res.ok) remoteActivity = asActivity(await res.json());
      } catch { /* 旧版本地伴侣没有活动日志 */ }
    }
    state.workspace = ws;
    state.remoteKnowledgeText = kFile?.text ?? "";
    state.knowledgeSha = kFile?.sha ?? "";
    state.postsText = pFile?.text ?? "";
    state.postsSha = pFile?.sha ?? "";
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
  const adapter = state.adapter;
  updateShell(ctx);
  try {
    const result = await adapter.applyReviewOps(state.workspace.paths.knowledge, batch);
    if (adapter !== state.adapter) return false;
    state.remoteKnowledgeText = result.mergedText;
    state.knowledgeSha = result.sha;
    const done = new Set(batch.map(op => op.opId));
    state.pendingOps = state.pendingOps.filter(op => !done.has(op.opId));
    await persistPending();
    await saveCache();
    if (result.warnings.length) toast(result.warnings.slice(0, 2).join("；"), "warn");
    state.lastSyncMessage = result.pushed ? `已同步 ${result.appliedCount} 条复习记录` : "复习记录已是最新";
    return true;
  } catch (error) {
    state.lastSyncMessage = errText(error);
    toast(`复习记录暂存本机，稍后重试：${errText(error)}`, "warn");
    return false;
  } finally {
    inflight = new Set();
    flushing = false;
    rebuildLibrary();
    notify("library");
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
    state.pendingOps = compactPendingOps(state.pendingOps, op, { lockedIds: inflight });
    await persistPending();
    rebuildLibrary();
    notify("library");
    scheduleFlush();
  },
  lockedOpIds: () => new Set(inflight),
  setLibrary(next) {
    state.remoteKnowledgeText = next.knowledgeText;
    state.knowledgeSha = next.knowledgeSha;
    state.postsText = next.postsText;
    state.postsSha = next.postsSha;
    rebuildLibrary();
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
    await state.adapter.saveWorkspace(cfg);
    state.workspace = cfg;
    await saveCache();
    notify("workspace");
    render();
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
    state.settings = next;
    saveDeviceSettings(next);
    applyTheme(next);
    if (opts?.reconnect || key() !== prevKey) {
      state.adapter = createStorageAdapter(effectiveSettings(next));
      state.workspace = structuredClone(DEFAULT_WORKSPACE_CONFIG);
      state.remoteKnowledgeText = state.postsText = "";
      state.knowledgeSha = state.postsSha = "";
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
