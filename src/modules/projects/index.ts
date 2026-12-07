import {
  decorateOutline, examSummary, parseProject, renderProjectPage,
  type ParsedProject, type ProjectItem, type StorageAdapter,
} from "../../core";
import { debounce, errText, esc, ICONS, type AppContext, type ModuleInstance, type Route } from "../../shell/shell";

/* ───── 解析缓存（供学习总结统计项目考核使用） ───── */

const cache = new Map<string, ParsedProject>();
let cacheOwner: StorageAdapter | null = null;

export function cachedParsedProjects(): ParsedProject[] {
  return [...cache.values()];
}

const pui = {
  projectId: "",
  itemKey: "",
  layer: 0,
  recite: false,
  wide: false,
  search: "",
};

const EXAMPLE = `{
  "projects": [{
    "id": "my-project",
    "name": "我的项目",
    "subtitle": "一句话简介",
    "root": "projects/my-project",
    "layout": "chapters",
    "chapters": [{ "key": "1", "title": "核心链路" }],
    "layers": [
      { "label": "链路大纲", "file": "outline.md", "kind": "outline" },
      { "label": "实现走读", "file": "walkthrough.md" },
      { "label": "考核", "file": "exams.md", "kind": "exam" }
    ]
  }]
}`;

export function mountProjects(root: HTMLElement, ctx: AppContext, route: Route): ModuleInstance {
  const st = ctx.state;
  let loadingId = "";
  let loadError = "";

  function ensureOwner() {
    if (cacheOwner !== st.adapter) {
      cache.clear();
      cacheOwner = st.adapter;
    }
  }

  async function loadProject(id: string, force = false) {
    ensureOwner();
    const cfg = st.workspace.projects.find(p => p.id === id);
    if (!cfg) return;
    if (!force && (cache.has(id) || loadingId === id)) return;
    loadingId = id;
    loadError = "";
    renderAll();
    try {
      const doc = await st.adapter.loadProjectDoc(cfg);
      cache.set(id, parseProject(doc));
    } catch (error) {
      loadError = errText(error);
    } finally {
      loadingId = "";
      if (pui.projectId === id) renderAll();
    }
  }

  function selectProject(id: string) {
    if (pui.projectId !== id) {
      pui.projectId = id;
      pui.itemKey = "";
      pui.layer = 0;
      pui.search = "";
      loadError = "";
    }
    renderAll();
  }

  function listHTML(proj: ParsedProject): string {
    const term = pui.search.trim().toLowerCase();
    const items = proj.items.filter(it => !term || it.searchText.includes(term));
    const groups = new Map<string, ProjectItem[]>();
    for (const it of items) {
      const arr = groups.get(it.section) ?? [];
      arr.push(it);
      groups.set(it.section, arr);
    }
    return `<div class="search-box">${ICONS.search}<input id="projSearch" type="search" placeholder="搜索章节与正文…" value="${esc(pui.search)}"></div>
      ${proj.warnings.length ? `<details class="warn-box small"><summary>⚠️ ${proj.warnings.length} 条提示</summary><ul>${proj.warnings.map(w => `<li>${esc(w)}</li>`).join("")}</ul></details>` : ""}
      ${items.length ? [...groups.entries()].map(([section, list]) => `<div class="proj-group"><h4>${esc(section)}</h4>
        <ul class="proj-items">${list.map(it => `<li><button class="proj-item ${it.key === pui.itemKey ? "active" : ""}" data-item="${esc(it.key)}">
          <span class="pi-title">${it.star ? "⭐ " : ""}${esc(it.title)}</span>
          <span class="pi-meta">${it.layers.length > 1 ? `<span class="muted small">${it.layers.length} 层</span>` : ""}${it.exams.length ? `<span class="small">${examSummary(it.exams)}</span>` : ""}</span>
        </button></li>`).join("")}</ul></div>`).join("") : `<p class="muted empty-line">没有匹配的条目</p>`}`;
  }

  function detailHTML(proj: ParsedProject): string {
    const item = proj.items.find(it => it.key === pui.itemKey);
    if (!item) {
      const exams = proj.items.flatMap(it => it.exams);
      return `<div class="proj-overview">
        <h1>${esc(proj.name)}</h1>${proj.subtitle ? `<p class="muted">${esc(proj.subtitle)}</p>` : ""}
        <div class="tiles"><div class="tile"><span class="tile-v">${proj.items.length}</span><span class="tile-k">条目</span></div>
          <div class="tile"><span class="tile-v">${exams.length}</span><span class="tile-k">考核题</span></div>
          <div class="tile"><span class="tile-v">${exams.filter(e => e.status === "✅").length}</span><span class="tile-k">已讲通</span></div></div>
        ${exams.length ? `<p>考核分布：${examSummary(exams)}</p>` : ""}
        <p class="muted small">从左侧选择一个条目开始阅读。大纲层支持背诵模式（快捷键 R）：遮住 → 后面的关键词，点击即可核对。</p>
      </div>`;
    }
    return `<div class="proj-detail-tools">
        <button class="btn ghost sm detail-back" data-proj-back>${ICONS.back}<span>条目列表</span></button>
        <div class="topbar-spacer"></div>
        <button class="chip ${pui.recite ? "on" : ""}" data-recite title="快捷键 R">🙈 背诵模式</button>
      </div>
      ${renderProjectPage(proj, item, pui.layer, pui.recite, pui.wide)}`;
  }

  function renderAll() {
    ensureOwner();
    const projects = st.workspace.projects;
    if (!projects.length) {
      root.innerHTML = `<div class="mod-head"><h1 class="mod-title">项目深挖</h1></div>
        <div class="empty-state card"><div class="big-icon">${ICONS.projects}</div><h3>还没有配置项目文档</h3>
          <p class="muted">在你的仓库根目录 <code>workspace.json</code> 的 <code>projects</code> 中登记项目学习文档（分层 Markdown、考核记录、截图、交互 HTML 页面），这里就会出现分层阅读器。</p>
          <pre class="code-sample">${esc(EXAMPLE)}</pre>
          <button class="btn" data-go-settings>去设置项目画像</button></div>`;
      return;
    }
    if (!pui.projectId || !projects.some(p => p.id === pui.projectId)) pui.projectId = projects[0].id;
    if (!cache.has(pui.projectId) && loadingId !== pui.projectId && !loadError) {
      const id = pui.projectId;
      queueMicrotask(() => { void loadProject(id); });
    }
    const proj = cache.get(pui.projectId);
    const picker = `<div class="proj-picker" role="tablist">${projects.map(p => `<button class="proj-tab ${p.id === pui.projectId ? "on" : ""}" data-proj="${esc(p.id)}" role="tab">
      <b>${esc(p.name)}</b>${p.subtitle ? `<span class="muted small">${esc(p.subtitle)}</span>` : ""}</button>`).join("")}</div>`;
    let body: string;
    if (loadingId === pui.projectId || (!proj && !loadError)) {
      body = `<div class="skeleton-list">${"<div class='sk'></div>".repeat(5)}</div>`;
    } else if (!proj) {
      body = `<div class="empty-state card"><h3>项目文档加载失败</h3><p class="muted">${esc(loadError)}</p><button class="btn" data-reload-proj>重试</button></div>`;
    } else {
      body = `<div class="proj-layout ${pui.itemKey ? "has-detail" : ""} ${pui.wide ? "wide" : ""}">
        <aside class="proj-list pane">${listHTML(proj)}</aside>
        <section class="proj-detail pane ${pui.recite ? "recite" : ""}" id="projDetail">${detailHTML(proj)}</section>
      </div>`;
    }
    root.innerHTML = `<div class="mod-head"><h1 class="mod-title">项目深挖</h1>
      <button class="btn ghost sm" data-reload-proj title="重新加载文档">${ICONS.sync}<span>刷新</span></button></div>${picker}${body}`;
    const detail = root.querySelector<HTMLElement>("#projDetail");
    if (detail) decorateOutline(detail);
  }

  function renderDetail() {
    const proj = cache.get(pui.projectId);
    const detail = root.querySelector<HTMLElement>("#projDetail");
    const layout = root.querySelector(".proj-layout");
    if (!proj || !detail || !layout) return renderAll();
    layout.classList.toggle("has-detail", !!pui.itemKey);
    layout.classList.toggle("wide", pui.wide);
    detail.classList.toggle("recite", pui.recite);
    detail.innerHTML = detailHTML(proj);
    decorateOutline(detail);
    detail.scrollTop = 0;
    root.querySelectorAll(".proj-item").forEach(b => b.classList.toggle("active", (b as HTMLElement).dataset.item === pui.itemKey));
  }

  function jumpToAnchor(slugId: string): boolean {
    const proj = cache.get(pui.projectId);
    const target = proj?.anchors.get(slugId);
    if (!proj || !target) return false;
    pui.itemKey = target.key;
    pui.layer = target.layer;
    renderDetail();
    if (target.id) {
      const el = root.querySelector<HTMLElement>(`#projDetail [id="${CSS.escape(target.id)}"]`);
      el?.scrollIntoView({ block: "start", behavior: "smooth" });
    }
    return true;
  }

  const onClick = (e: MouseEvent) => {
    const t = e.target as HTMLElement;
    const el = (sel: string) => t.closest<HTMLElement>(sel);
    let x: HTMLElement | null;
    if ((x = el("[data-proj]"))) { selectProject(x.dataset.proj!); return; }
    if ((x = el("[data-item]"))) { pui.itemKey = x.dataset.item!; pui.layer = 0; renderDetail(); return; }
    if ((x = el("[data-layer]"))) { pui.layer = Number(x.dataset.layer) || 0; renderDetail(); return; }
    if (el("[data-proj-home]") || el("[data-proj-back]")) { e.preventDefault(); pui.itemKey = ""; pui.wide = false; renderDetail(); return; }
    if (el("[data-html-wide]")) { pui.wide = !pui.wide; renderDetail(); return; }
    if (el("[data-recite]")) { pui.recite = !pui.recite; renderDetail(); return; }
    if ((x = el("[data-scroll]"))) {
      root.querySelector<HTMLElement>(`#projDetail [id="${CSS.escape(x.dataset.scroll!)}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" });
      return;
    }
    if ((x = el(".hint"))) { x.classList.toggle("show"); return; }
    if (el("[data-reload-proj]")) { if (pui.projectId) void loadProject(pui.projectId, true); return; }
    if (el("[data-go-settings]")) { ctx.navigate("settings", "profiles"); return; }
    const a = el("a[href^='#']") as HTMLAnchorElement | null;
    if (a && !a.getAttribute("href")!.startsWith("#/")) {
      const slugId = decodeURIComponent(a.getAttribute("href")!.slice(1));
      if (jumpToAnchor(slugId)) e.preventDefault();
    }
  };

  const onInput = debounce((e: Event) => {
    const t = e.target as HTMLInputElement;
    if (t.id !== "projSearch") return;
    pui.search = t.value;
    const proj = cache.get(pui.projectId);
    const list = root.querySelector(".proj-list");
    if (proj && list) {
      list.innerHTML = listHTML(proj);
      const input = list.querySelector<HTMLInputElement>("#projSearch");
      input?.focus();
      input?.setSelectionRange(input.value.length, input.value.length);
    }
  }, 200);

  const onKey = (e: KeyboardEvent) => {
    if ((e.target as HTMLElement).closest("input, textarea, select")) return;
    const proj = cache.get(pui.projectId);
    const item = proj?.items.find(it => it.key === pui.itemKey);
    if (e.key === "r" || e.key === "R") { pui.recite = !pui.recite; renderDetail(); }
    else if (item && (e.key === "ArrowRight" || e.key === "ArrowLeft") && item.layers.length > 1) {
      const n = item.layers.length;
      pui.layer = (pui.layer + (e.key === "ArrowRight" ? 1 : n - 1)) % n;
      renderDetail();
    }
  };

  root.addEventListener("click", onClick);
  root.addEventListener("input", onInput);
  document.addEventListener("keydown", onKey);
  const unsubscribe = ctx.subscribe(reason => {
    if (reason === "workspace" || reason === "settings") { cache.clear(); renderAll(); }
    else if (reason === "all" && !cache.size) renderAll();
  });

  const applyRoute = (r: Route) => {
    const id = r.params.get("project");
    if (id) pui.projectId = id;
    renderAll();
  };
  applyRoute(route);

  return {
    update: applyRoute,
    destroy() {
      root.removeEventListener("click", onClick);
      root.removeEventListener("input", onInput);
      document.removeEventListener("keydown", onKey);
      unsubscribe();
    },
  };
}
