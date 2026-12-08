import type {
  ActivityData, ActivityEvent, DeviceSettings, DiaryProject, LibraryData, LibraryDocKind, LibraryNode, LLMSettings, ParsedDocNote, ProfilesStoreData,
  RemoteFile, ReviewOp, StorageAdapter, SyncStatusInfo, WorkspaceConfig,
} from "../core";

/* ───────────── 共享类型 ───────────── */

export type RouteId = "questions" | "cards" | "import" | "projects" | "diary" | "settings";

export interface Route {
  id: RouteId;
  sub: string;
  params: URLSearchParams;
}

export type DataReason = "all" | "library" | "profiles" | "diary" | "workspace" | "activity" | "settings" | "sync";

export interface LibraryDocument {
  sha: string;
  text: string;
  kind: LibraryDocKind;
  questionCount?: number;
  parsedDoc?: ParsedDocNote;
}

export interface AppState {
  settings: DeviceSettings;
  adapter: StorageAdapter;
  workspace: WorkspaceConfig;
  libraryTree: LibraryNode[];
  docCache: Map<string, LibraryDocument>;
  reviewLib: LibraryData;
  browseLib: LibraryData;
  profiles: ProfilesStoreData;
  activity: ActivityData | null;
  diary: DiaryProject;
  pendingOps: ReviewOp[];
  loading: boolean;
  loadError: string;
  companionDetected: boolean;
  online: boolean;
  syncing: boolean;
  lastSyncMessage: string;
}

export interface ModuleInstance {
  update?(route: Route): void;
  destroy?(): void;
}

export type ModuleMount = (root: HTMLElement, ctx: AppContext, route: Route) => ModuleInstance;

export interface AppContext {
  state: AppState;
  route(): Route;
  navigate(id: RouteId, sub?: string, params?: Record<string, string>): void;
  subscribe(fn: (reason: DataReason) => void): () => void;
  notify(reason: DataReason): void;
  toast(message: string, kind?: ToastKind): void;
  reload(silent?: boolean): Promise<void>;
  storageScope(): string;
  syncNow(): Promise<void>;
  queueReviewOp(op: ReviewOp): Promise<void>;
  lockedOpIds(): Set<string>;
  openLibraryFile(repoPath: string): Promise<LibraryDocument | undefined>;
  libraryLinkResolver(sourcePath: string): (href: string) => { href: string; internal: boolean };
  cacheLibraryFolder(nodes: LibraryNode[], onProgress?: (done: number, total: number) => void): Promise<void>;
  updateLibraryFiles(files: RemoteFile[]): void;
  saveProfiles(data: ProfilesStoreData): Promise<void>;
  saveWorkspace(cfg: WorkspaceConfig): Promise<void>;
  saveDiary(project: DiaryProject, opts?: { replace?: boolean }): Promise<void>;
  recordActivity(events: ActivityEvent[]): Promise<void>;
  applySettings(next: DeviceSettings, opts?: { reconnect?: boolean }): Promise<void>;
  syncInfo(): SyncStatusInfo;
  /** 返回可用的模型设置；演示模式未填 Key 时自动退回规则模拟；否则未配置时抛错 */
  resolveLLM(): LLMSettings;
  companionBase(): string;
}

/* ───────────── 通用工具 ───────────── */

export const esc = (value: unknown): string => String(value ?? "")
  .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

export const errText = (error: unknown): string => error instanceof Error ? error.message : String(error);

/** 取可用模型设置；未配置时弹出提示并返回 null */
export function llmOrToast(ctx: AppContext): LLMSettings | null {
  try {
    return ctx.resolveLLM();
  } catch (error) {
    ctx.toast(errText(error), "error");
    return null;
  }
}

export function fmtTime(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function debounce<A extends unknown[]>(fn: (...args: A) => void, ms: number): (...args: A) => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (...args: A) => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

export async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch { ok = false; }
    ta.remove();
    return ok;
  }
}

export function downloadText(filename: string, text: string, type = "application/json"): void {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function pickFiles(accept: string, multiple = false): Promise<File[]> {
  return new Promise(resolve => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = multiple;
    input.addEventListener("change", () => resolve([...(input.files ?? [])]), { once: true });
    input.click();
  });
}

export const STATUS_META: Record<string, { label: string; cls: string }> = {
  "❌": { label: "答错", cls: "st-bad" },
  "🟡": { label: "有小问题", cls: "st-warn" },
  "⏳": { label: "待首刷", cls: "st-todo" },
  "⏸": { label: "未作答", cls: "st-idle" },
  "✅": { label: "答对", cls: "st-ok" },
  "📝": { label: "手撕题", cls: "st-code" },
};

export function statusBadge(status: string): string {
  const meta = STATUS_META[status];
  return `<span class="status-badge ${meta?.cls ?? "st-idle"}" title="${esc(meta?.label ?? "未知状态")}">${esc(status || "?")}<span class="sb-label">${esc(meta?.label ?? "")}</span></span>`;
}

/* ───────────── Toast ───────────── */

export type ToastKind = "info" | "ok" | "warn" | "error";

export function toast(message: string, kind: ToastKind = "info"): void {
  let host = document.getElementById("toastHost");
  if (!host) {
    host = document.createElement("div");
    host.id = "toastHost";
    host.setAttribute("role", "status");
    host.setAttribute("aria-live", "polite");
    document.body.appendChild(host);
  }
  const el = document.createElement("div");
  el.className = `toast toast-${kind}`;
  el.textContent = message;
  host.appendChild(el);
  requestAnimationFrame(() => el.classList.add("show"));
  const ttl = kind === "error" ? 6000 : 3200;
  setTimeout(() => {
    el.classList.remove("show");
    setTimeout(() => el.remove(), 300);
  }, ttl);
}

/* ───────────── Modal / Sheet ───────────── */

export interface ModalHandle {
  el: HTMLElement;
  body: HTMLElement;
  close(): void;
}

export function openModal(opts: { title: string; html: string; wide?: boolean; onClose?: () => void; className?: string }): ModalHandle {
  const wrap = document.createElement("div");
  wrap.className = "modal-wrap";
  wrap.innerHTML = `<div class="modal ${opts.wide ? "modal-wide" : ""} ${opts.className ?? ""}" role="dialog" aria-modal="true" aria-label="${esc(opts.title)}">
    <div class="modal-head"><h2>${esc(opts.title)}</h2><button class="icon-btn" data-modal-close aria-label="关闭">${ICONS.close}</button></div>
    <div class="modal-body"></div></div>`;
  const body = wrap.querySelector<HTMLElement>(".modal-body")!;
  body.innerHTML = opts.html;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    wrap.classList.remove("show");
    document.removeEventListener("keydown", onKey);
    setTimeout(() => wrap.remove(), 200);
    opts.onClose?.();
  };
  const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") close(); };
  wrap.addEventListener("click", e => {
    const target = e.target as HTMLElement;
    if (target === wrap || target.closest("[data-modal-close]")) close();
  });
  document.addEventListener("keydown", onKey);
  document.body.appendChild(wrap);
  requestAnimationFrame(() => wrap.classList.add("show"));
  return { el: wrap, body, close };
}

export function confirmDialog(message: string, okText = "确定", danger = false): Promise<boolean> {
  return new Promise(resolve => {
    let answered = false;
    const m = openModal({
      title: "请确认",
      html: `<p class="confirm-text">${esc(message)}</p><div class="row-actions end">
        <button class="btn" data-act="no">取消</button><button class="btn ${danger ? "danger" : "primary"}" data-act="yes">${esc(okText)}</button></div>`,
      onClose: () => { if (!answered) resolve(false); },
    });
    m.body.addEventListener("click", e => {
      const act = (e.target as HTMLElement).closest<HTMLElement>("[data-act]")?.dataset.act;
      if (!act) return;
      answered = true;
      resolve(act === "yes");
      m.close();
    });
  });
}

/* ───────────── 图标（内联 SVG，无外部依赖） ───────────── */

const svg = (d: string) => `<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;

export const ICONS = {
  questions: svg('<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5z"/><path d="M4 20.5A2.5 2.5 0 0 0 6.5 23H20v-5"/><path d="M9 8h7M9 12h5"/>'),
  cards: svg('<rect x="3" y="6" width="14" height="15" rx="2"/><path d="M7 3h12a2 2 0 0 1 2 2v12"/><path d="M7 12h6M7 16h4"/>'),
  import: svg('<path d="M12 3v12"/><path d="m7 10 5 5 5-5"/><path d="M5 21h14"/>'),
  projects: svg('<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M8 13h8"/>'),
  diary: svg('<path d="M6 3h11a2 2 0 0 1 2 2v16l-4-2-4 2-4-2-3 2V5a2 2 0 0 1 2-2z"/><path d="M9 8h6M9 12h6"/>'),
  settings: svg('<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.6 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.6a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>'),
  sync: svg('<path d="M21 12a9 9 0 0 1-15.5 6.2L3 16"/><path d="M3 12a9 9 0 0 1 15.5-6.2L21 8"/><path d="M21 3v5h-5M3 21v-5h5"/>'),
  search: svg('<circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/>'),
  close: svg('<path d="M18 6 6 18M6 6l12 12"/>'),
  back: svg('<path d="m15 18-6-6 6-6"/>'),
  mic: svg('<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>'),
  sparkle: svg('<path d="M12 3l1.8 4.6L18 9.5l-4.2 1.9L12 16l-1.8-4.6L6 9.5l4.2-1.9z"/><path d="M19 15l.8 2 2 .8-2 .8-.8 2-.8-2-2-.8 2-.8z"/>'),
  copy: svg('<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'),
  menu: svg('<path d="M4 6h16M4 12h16M4 18h16"/>'),
  filter: svg('<path d="M3 5h18l-7 8v6l-4 2v-8z"/>'),
};

/* ───────────── 外壳渲染 ───────────── */

export const NAV_ITEMS: Array<{ id: RouteId; label: string; module?: "questions" | "projects" | "diary" }> = [
  { id: "questions", label: "题库", module: "questions" },
  { id: "cards", label: "卡片", module: "questions" },
  { id: "import", label: "导入", module: "questions" },
  { id: "projects", label: "项目", module: "projects" },
  { id: "diary", label: "日记", module: "diary" },
  { id: "settings", label: "设置" },
];

export function isRouteEnabled(ws: WorkspaceConfig, id: RouteId): boolean {
  const item = NAV_ITEMS.find(x => x.id === id);
  return !item?.module || ws.modules[item.module] !== false;
}

const MODE_LABEL: Record<string, string> = { demo: "演示模式", github: "GitHub", local: "本地伴侣" };

export function renderShell(root: HTMLElement): void {
  const navButtons = (cls: string) => NAV_ITEMS.map(item =>
    `<button type="button" class="${cls}" data-nav="${item.id}" aria-label="${item.label}">${ICONS[item.id]}<span>${item.label}</span></button>`).join("");
  root.innerHTML = `
  <div class="app-shell">
    <header class="topbar">
      <a class="brand" href="#/questions" aria-label="OfferForge 首页">
        <img src="./icon.png" alt="" width="28" height="28"><span class="brand-name">Offer<b>Forge</b></span>
      </a>
      <span class="mode-badge" id="modeBadge"></span>
      <span class="ws-name" id="wsName"></span>
      <div class="topbar-spacer"></div>
      <button type="button" class="search-trigger" id="searchTrigger" aria-label="搜索题目">${ICONS.search}<span>搜索题目</span><kbd>/</kbd></button>
      <div class="sync-wrap">
        <button type="button" class="sync-pill" id="syncPill" aria-label="同步状态，点击立即同步"><i class="dot"></i><span class="sync-label">加载中</span></button>
        <div class="sync-pop" id="syncPop" role="tooltip"></div>
      </div>
      <button type="button" class="icon-btn" id="refreshBtn" aria-label="立即同步并刷新" title="立即同步并刷新">${ICONS.sync}</button>
    </header>
    <nav class="nav-rail" id="navRail" aria-label="主导航">${navButtons("rail-btn")}</nav>
    <main class="app-main" id="appMain">
      <div id="bannerHost"></div>
      <div id="view" class="view"></div>
    </main>
    <nav class="mobile-tabs" id="mobileTabs" aria-label="主导航">${navButtons("tab-btn")}</nav>
  </div>`;
}

export function updateShell(ctx: AppContext): void {
  const { state } = ctx;
  const route = ctx.route();
  document.querySelectorAll<HTMLElement>("#navRail [data-nav], #mobileTabs [data-nav]").forEach(btn => {
    const id = btn.dataset.nav as RouteId;
    btn.classList.toggle("active", id === route.id);
    btn.toggleAttribute("hidden", !isRouteEnabled(state.workspace, id));
    if (id === route.id) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  });
  const badge = document.getElementById("modeBadge");
  if (badge) {
    badge.textContent = MODE_LABEL[state.settings.storageMode] ?? state.settings.storageMode;
    badge.dataset.mode = state.settings.storageMode;
  }
  const ws = document.getElementById("wsName");
  if (ws) ws.textContent = state.workspace.name;
  const search = document.getElementById("searchTrigger");
  search?.toggleAttribute("hidden", !state.workspace.modules.questions);

  const info = ctx.syncInfo();
  const pill = document.getElementById("syncPill");
  if (pill) {
    pill.dataset.state = info.state;
    const label = pill.querySelector(".sync-label");
    if (label) label.textContent = info.label;
    pill.title = `${info.label}${info.detail ? " · " + info.detail : ""}`;
  }
  const pop = document.getElementById("syncPop");
  if (pop) {
    const rows: Array<[string, string]> = [
      ["模式", MODE_LABEL[info.mode] ?? info.mode],
      ...(info.repoLabel ? [["仓库", info.repoLabel] as [string, string]] : []),
      ["状态", info.detail || info.label],
      ["待同步复习", String(state.pendingOps.length)],
      ["最近拉取", fmtTime(info.lastPullAt)],
      ["最近推送", fmtTime(info.lastPushAt)],
      ...(info.lastCommit ? [["提交", info.lastCommit.slice(0, 8)] as [string, string]] : []),
      ...(info.lastError ? [["错误", info.lastError] as [string, string]] : []),
    ];
    pop.innerHTML = `<dl>${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl><p class="muted">点击状态胶囊立即同步</p>`;
  }
  document.getElementById("refreshBtn")?.classList.toggle("spinning", state.syncing);
}
