import {
  buildDeck, buildFirstPassDeck, collect, dailyCounts, generateKnowledgeList, heatmapGrid, knowledgeItems, LEVEL_LABEL, level,
  appendToTrash, inline, libraryFiles, libraryParent, markDeletedInPosts, normalizeLibraryPath, pointStats, projectExams, rangeOf, render as renderMd,
  isTrashPath, parseTrash, relinkInPosts, removeQuestionFromMarkdown, removeTrashEntry, restoreQuestionToMarkdown, reviewStats, schedule, setReviewRule, STATUS_ORDER, streak, summaryText, todayStr, topics, CIRCLED,
  TRASH_FILE, type LibraryNode, type TrashEntry, type Question, type RemoteFile, type TreeNode,
} from "../../core";
import {
  confirmDialog, copyText, debounce, errText, esc, ICONS, STATUS_META, statusBadge,
  type AppContext, type ModuleInstance, type Route,
} from "../../shell/shell";
import { cachedParsedProjects } from "../projects/index";

type Tab = "browse" | "queue" | "posts" | "stats" | "trash";
const TABS: Array<[Tab, string]> = [["browse", "题库"], ["queue", "复习队列"], ["posts", "面经帖子"], ["stats", "学习总结"], ["trash", "回收站"]];
const SEARCH_SCOPES = [["all", "全部"], ["review", "仅复习库"], ["docs", "仅笔记文档"]] as const;

const ui = {
  tab: "browse" as Tab,
  search: "",
  statuses: new Set<string>(),
  highFreq: false,
  recite: false,
  path: [] as string[],
  selectedId: "",
  libraryPath: "",
  libraryExpanded: true,
  openFolders: new Set<string>(),
  searchScope: "all" as typeof SEARCH_SCOPES[number][0],
  noteRecite: false,
  openNodes: new Set<string>(),
  treeDrawer: false,
  limit: 200,
  postSearch: "",
  stats: { mode: "day" as "day" | "week" | "month", anchor: todayStr(), knowledge: "", knowledgeBusy: false, knowledgeMeta: "" },
};

const hayCache = new WeakMap<Question, string>();
const hay = (q: Question) => {
  let text = hayCache.get(q);
  if (!text) {
    text = [q.id, q.title, ...q.variants, ...q.points, q.project, q.answer].join("\n").toLowerCase();
    hayCache.set(q, text);
  }
  return text;
};

const pathKey = (parts: readonly string[]) => parts.join(" › ");
const pathStartsWith = (q: Question, prefix: readonly string[]) => prefix.every((p, i) => q.path[i] === p);
const fileLabel = (name: string) => name.replace(/\.md$/i, "");
const inside = (path: string, scope: string) => !scope || path === scope || path.startsWith(scope + "/");
const fileIcon = (node: LibraryNode) => ({ "card-bank": "🃏", "posts-index": "📑", doc: "📄" }[node.kind ?? "doc"]);

function dueLabel(q: Question): string {
  const s = schedule(q.reviews);
  if (s.isNew) return "";
  const today = todayStr();
  if (s.due <= today) return `<span class="due due-now" title="下次复习 ${esc(s.due)}">到期</span>`;
  return `<span class="due" title="档位 ${s.level}">${esc(s.due.slice(5))}</span>`;
}

export function mountQuestions(root: HTMLElement, ctx: AppContext, route: Route): ModuleInstance {
  const lib = () => ctx.state.reviewLib;
  const browse = () => ctx.state.browseLib;
  const tree = () => ctx.state.libraryTree;
  const nodes = new Map<string, LibraryNode>();
  const loadingFiles = new Map<string, Promise<unknown>>();
  const errors = new Map<string, string>();
  let adapter = ctx.state.adapter;
  let anchor = "";
  let scopeBusy = false;
  let offlineProgress: string | undefined;
  let active = true;
  let deleting = false;
  const bin = { entries: undefined as TrashEntry[] | undefined, error: "", restoring: "" };

  function indexTree(items: LibraryNode[]) {
    for (const node of items) {
      nodes.set(node.repoPath, node);
      if (node.children) indexTree(node.children);
    }
  }
  indexTree(tree());
  const selection = () => nodes.get(ui.libraryPath);
  const useReader = () => {
    const node = selection();
    return !!ui.libraryPath && (!node || node.type === "file" && node.kind !== "card-bank");
  };

  root.innerHTML = `
    <div class="mod-head">
      <div class="seg-tabs" role="tablist">${TABS.map(([id, label]) => `<button role="tab" class="seg" data-qtab="${id}">${label}</button>`).join("")}</div>
      <div class="mod-head-meta" id="qMeta"></div>
    </div>
    <div class="q-body" id="qBody"></div>`;
  const body = root.querySelector<HTMLElement>("#qBody")!;

  /* ───── 渲染 ───── */

  function renderHeader() {
    root.querySelectorAll<HTMLElement>("[data-qtab]").forEach(b => {
      b.classList.toggle("on", b.dataset.qtab === ui.tab);
      b.setAttribute("aria-selected", String(b.dataset.qtab === ui.tab));
    });
    const qs = lib().questions;
    const meta = root.querySelector("#qMeta");
    if (meta) {
      const solid = qs.filter(q => q.status === "✅").length;
      meta.innerHTML = ctx.state.loading && !qs.length ? `<span class="muted">加载题库中…</span>`
        : `<span>${qs.length} 题</span><span class="sep">·</span><span>✅ ${solid}</span><span class="sep">·</span><span>${lib().posts.length} 篇面经</span>`;
    }
  }

  function renderAll() {
    renderHeader();
    if (ui.tab === "browse") renderBrowse();
    else if (ui.tab === "queue") renderQueue();
    else if (ui.tab === "posts") renderPosts();
    else if (ui.tab === "trash") renderTrash();
    else renderStats();
  }

  /* ───── 浏览 ───── */

  function scopePill(node: LibraryNode): string {
    if (node.kind === "posts-index") return `<span class="scope-pill scope-index">索引</span>`;
    const hint = node.inherited ? node.matchedRule !== undefined ? `继承：${node.matchedRule || "知识库"}` : "继承默认设置" : "已单独设置";
    return `<button class="scope-pill ${node.inherited ? "inherited" : "explicit"}" data-library-rule="${esc(node.repoPath)}"
      aria-pressed="${node.reviewable}" aria-label="${esc(node.name)} ${node.reviewable ? "移出" : "加入"}复习范围"
      title="${esc(hint)}" ${scopeBusy ? "disabled" : ""}>${node.reviewable ? "🃏 复习" : "📖 仅读"}</button>
      ${node.explicitRule !== undefined ? `<button class="scope-reset" data-library-reset="${esc(node.repoPath)}"
        title="恢复继承" aria-label="${esc(node.name)} 恢复继承" ${scopeBusy ? "disabled" : ""}>↺</button>` : ""}`;
  }

  function libraryHTML(): string {
    const walk = (items: LibraryNode[]): string => items.map(node => {
      const folder = node.type === "dir";
      const open = folder && ui.openFolders.has(node.repoPath);
      return `<li>
        <div class="tree-row library-row ${ui.libraryPath === node.repoPath ? "active" : ""}">
          ${folder ? `<button class="tree-toggle ${open ? "open" : ""}" data-library-expand="${esc(node.repoPath)}" aria-expanded="${open}" aria-label="${esc(node.name)}">▸</button>` : ""}
          <button class="tree-label" data-library-open="${esc(node.repoPath)}" title="${esc(node.relPath)}">
            ${folder ? "📁" : fileIcon(node)} ${esc(folder ? node.name : fileLabel(node.name))}</button>
          ${folder ? `<span class="tree-n" title="文档数">${libraryFiles(node.children ?? []).length}</span>` : ""}
          ${scopePill(node)}
        </div>
        ${open ? `<ul>${walk(node.children ?? [])}</ul>` : ""}
      </li>`;
    }).join("");
    return `<div class="tree-head library-head">
      <button class="tree-toggle ${ui.libraryExpanded ? "open" : ""}" data-library-expand-root aria-expanded="${ui.libraryExpanded}" aria-label="知识库目录">▸</button>
      <button class="tree-label all ${ui.libraryPath ? "" : "active"}" data-library-open="">知识库目录</button>
      <button class="btn ghost sm library-close" data-close-tree aria-label="关闭目录">×</button>
    </div>${ui.libraryExpanded ? `<ul class="tree library-tree">${walk(tree())}</ul>` : ""}`;
  }

  function treeCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const q of browse().questions.filter(inLibraryScope)) {
      for (let i = 1; i <= q.path.length; i++) {
        const k = pathKey(q.path.slice(0, i));
        counts.set(k, (counts.get(k) ?? 0) + 1);
      }
    }
    return counts;
  }

  function treeHTML(): string {
    const counts = treeCounts();
    const walk = (nodes: TreeNode[], parent: string[], depth: number): string => nodes.map(node => {
      const parts = [...new Set([...parent, node.name])];
      const k = pathKey(parts);
      const n = counts.get(k) ?? 0;
      if (!n) return "";
      const hasKids = node.children.some(c => (counts.get(pathKey([...new Set([...parts, c.name])])) ?? 0) > 0 && c.name !== node.name);
      const open = ui.openNodes.has(k) || (ui.path.length > parts.length && pathKey(ui.path.slice(0, parts.length)) === k);
      const active = pathKey(ui.path) === k;
      return `<li class="tree-node depth-${depth}">
        <div class="tree-row ${active ? "active" : ""}">
          ${hasKids ? `<button class="tree-toggle ${open ? "open" : ""}" data-tree-toggle="${esc(k)}" aria-label="展开">▸</button>` : `<span class="tree-toggle-sp"></span>`}
          <button class="tree-label" data-tree-path="${esc(JSON.stringify(parts))}">${node.isChain ? "🔗 " : ""}${esc(node.name)}</button>
          <span class="tree-n">${n}</span>
        </div>
        ${hasKids && open ? `<ul>${walk(node.children, parts, depth + 1)}</ul>` : ""}
      </li>`;
    }).join("");
    const count = browse().questions.filter(inLibraryScope).length;
    return `${libraryHTML()}${count ? `<div class="tree-head library-categories"><button class="tree-label all ${ui.path.length ? "" : "active"}" data-tree-path="[]">题目分类</button><span class="tree-n">${count}</span></div>
      <ul class="tree">${walk(browse().tree, [], 0)}</ul>` : ""}`;
  }

  function inLibraryScope(q: Question): boolean {
    const folder = selection();
    return inside(q.sourcePath ?? "", folder?.repoPath ?? "");
  }

  function filtered(): Question[] {
    const term = ui.search.trim().toLowerCase();
    const terms = term ? term.split(/\s+/) : [];
    if (ui.searchScope === "docs" || useReader()) return [];
    return browse().questions.filter(q => inLibraryScope(q) && (ui.searchScope !== "review" || lib().byId.has(q.id)) &&
      (!ui.statuses.size || ui.statuses.has(q.status)) &&
      (!ui.highFreq || q.freq >= 2) &&
      (!ui.path.length || pathStartsWith(q, ui.path)) &&
      (!terms.length || terms.every(t => hay(q).includes(t))));
  }

  function listHTML(items: Question[]): string {
    const term = ui.search.trim().toLowerCase();
    const words = term ? term.split(/\s+/) : [];
    const results = !term && (ui.searchScope === "review" || !ui.libraryPath && ui.searchScope !== "docs") ? [] :
      libraryFiles(tree()).filter(node => {
        if (!term && !inside(node.repoPath, ui.libraryPath)) return false;
        if (ui.searchScope === "review" && !(node.reviewable && node.kind === "card-bank")) return false;
        if (ui.searchScope === "docs" && node.kind !== "doc" || !term && node.kind === "card-bank") return false;
        const text = node.kind === "card-bank" ? "" : ctx.state.docCache.get(node.repoPath)?.text ?? "";
        const haystack = `${node.relPath}\n${text}`.toLowerCase();
        return words.every(word => haystack.includes(word));
      });
    const docs = results.length ? `<ul class="q-items library-results">${results.map(node => `<li>
      <button class="q-item" data-library-open="${esc(node.repoPath)}"><span aria-hidden="true">${fileIcon(node)}</span>
        <span class="qi-main"><span class="qi-title">${esc(fileLabel(node.name))}</span><span class="qi-sub">${esc(libraryParent(node.relPath))}</span></span></button></li>`).join("")}</ul>` : "";
    if (ui.libraryPath && loadingFiles.has(ui.libraryPath) && !items.length && !docs) return `<p class="library-status" role="status">正在加载文档…</p>`;
    if (ui.libraryPath && errors.has(ui.libraryPath) && !items.length && !docs) return `<p class="library-status">${esc(errors.get(ui.libraryPath))} <button class="link-btn" data-library-retry>重试</button></p>`;
    if (!browse().questions.length && !docs && !tree().length && !term) {
      return ctx.state.loading ? `<div class="skeleton-list">${"<div class='sk'></div>".repeat(6)}</div>`
        : `<div class="empty-state"><h3>题库还是空的</h3><p>去「导入」把第一篇面经变成题目吧。</p><button class="btn primary" data-go="import">去导入</button></div>`;
    }
    if (!items.length) return docs || `<div class="empty-state"><p>没有匹配的题目或文档</p><button class="btn" data-clear-filters>清除筛选</button></div>`;
    const shown = items.slice(0, ui.limit);
    return `${docs}<ul class="q-items">${shown.map(q => `
      <li><button class="q-item ${q.id === ui.selectedId ? "active" : ""}" data-qid="${esc(q.id)}">
        <span class="qi-status">${statusBadge(q.status)}</span>
        <span class="qi-main"><span class="qi-title">${esc(q.title)}</span>
          <span class="qi-sub"><code>${esc(q.sourceId ?? q.id)}</code>${q.path.length ? `<span class="qi-path">${esc(q.path.slice(1).join(" › ") || q.path[0])}</span>` : ""}</span></span>
        <span class="qi-side">${q.freq >= 2 ? `<span class="freq hot" title="出现 ${q.freq} 次">×${q.freq}</span>` : q.freq ? `<span class="freq">×${q.freq}</span>` : ""}${dueLabel(q)}</span>
      </button></li>`).join("")}</ul>
      ${items.length > shown.length ? `<button class="btn block" data-more>再显示 ${Math.min(200, items.length - shown.length)} 题（共 ${items.length}）</button>` : ""}`;
  }

  function browseOnly(node: LibraryNode | undefined): string {
    if (node?.kind !== "card-bank" || node.reviewable) return "";
    return `<div class="library-scope-note">当前文件未计入复习范围，仅浏览模式 · <button class="link-btn"
      data-library-rule="${esc(node.repoPath)}" ${scopeBusy ? "disabled" : ""}>加入复习</button></div>`;
  }

  function detailHTML(q: Question | undefined): string {
    if (!q) {
      return `<div class="empty-state detail-empty"><div class="big-icon">${ICONS.questions}</div><p>选择一道题查看得分点、答案与复习历史</p>
        <p class="muted small">快捷键：<kbd>/</kbd> 搜索</p></div>`;
    }
    const stats = pointStats(q);
    const s = schedule(q.reviews);
    const posts = browse().posts;
    const resolve = ctx.libraryLinkResolver(q.sourcePath ?? ctx.state.workspace.paths.knowledge);
    const blur = ui.recite ? "recite-blur" : "";
    const points = q.points.length ? `<ol class="points">${q.points.map((p, i) => {
      const st = stats[i];
      const rate = st && st.tries ? Math.round((st.hit / st.tries) * 100) : null;
      return `<li><span class="pt-no">${CIRCLED[i] ?? i + 1}</span><span class="pt-text ${blur}" tabindex="0">${esc(p)}</span>
        ${rate === null ? `<span class="pt-rate none" title="还没有逐条记录">—</span>`
          : `<span class="pt-rate" title="命中 ${st.hit}/${st.tries} · 漏 ${st.miss} · 错 ${st.wrong}"><i style="--w:${rate}%" class="${rate >= 80 ? "good" : rate >= 50 ? "mid" : "bad"}"></i><b>${rate}%</b></span>`}</li>`;
    }).join("")}</ol>` : `<p class="muted">这道题还没有得分点</p>`;
    const reviews = q.reviews.length ? `<table class="review-table"><thead><tr><th>日期</th><th>得分</th><th>记录</th></tr></thead><tbody>
      ${[...q.reviews].reverse().map(r => `<tr><td>${esc(r.date || "—")}</td><td>${r.score != null && r.total ? `${r.score}/${r.total}` : "—"}</td><td>${esc(r.note)}</td></tr>`).join("")}
      </tbody></table>` : `<p class="muted">还没有复习记录</p>`;
    const asks = q.asks.length ? `<ul class="asks">${q.asks.map(a => `<li><span class="muted">${esc(posts[a.post]?.title ?? "")}</span><br>${esc(a.ask)}</li>`).join("")}</ul>` : "";
    return `<article class="q-detail-inner">
      <div class="detail-top"><button class="btn ghost sm detail-back" data-close-detail>${ICONS.back}<span>返回列表</span></button>
        <div class="crumbs">${q.path.map(esc).join(" <span>›</span> ")}</div></div>
      <h1 class="q-title">${esc(q.title)}</h1>
      ${browseOnly(nodes.get(q.sourcePath ?? ""))}
      <div class="badges">${statusBadge(q.status)}<code class="badge">${esc(q.sourceId ?? q.id)}</code>
        ${q.freq ? `<span class="badge ${q.freq >= 2 ? "hot" : ""}">出现 ${q.freq} 次</span>` : ""}
        ${q.project ? `<span class="badge">🧩 ${esc(q.project)}</span>` : ""}
        ${s.isNew ? `<span class="badge">新题</span>` : `<span class="badge" title="上次 ${esc(s.last)}">档位 ${s.level} · 下次 ${esc(s.due)}</span>`}
      </div>
      <div class="row-actions">
        ${lib().byId.has(q.id) ? `<button class="btn primary" data-drill="${esc(q.id)}" ${q.points.length ? "" : "disabled"}>${ICONS.cards}<span>单题练习</span></button>`
          : q.points.length ? `<button class="btn primary" data-practice="${esc(q.id)}" title="不写复习记录、不改题目状态">${ICONS.cards}<span>练习（不计入复习）</span></button>` : ""}
        <button class="btn" data-toggle-recite>${ui.recite ? "退出背诵模式" : "背诵模式"}</button>
        <button class="btn ghost" data-copy-id="${esc(q.sourceId ?? q.id)}">${ICONS.copy}<span>复制题号</span></button>
        <button class="btn ghost danger" data-delete-q="${esc(q.id)}" ${deleting ? "disabled" : ""}
          title="从题库移除，原文移入回收站 ${TRASH_FILE}">${deleting ? "删除中…" : "删除"}</button>
      </div>
      ${q.variants.length ? `<section class="d-sec"><h3>原问法</h3><ul class="variants">${q.variants.map(v => `<li>${esc(v)}</li>`).join("")}</ul></section>` : ""}
      <section class="d-sec"><h3>得分点 <span class="muted small">（右侧为历史命中率）</span></h3>${points}</section>
      <section class="d-sec"><h3>答案</h3>
        ${q.answer ? `<div class="md answer ${blur}" tabindex="0" ${ui.recite ? `title="点击显示答案"` : ""}>${renderMd(q.answer, resolve)}</div>` : `<p class="muted">暂无答案</p>`}
        ${q.extra.length ? `<div class="md extra">${renderMd(q.extra.join("\n"), resolve)}</div>` : ""}
      </section>
      ${q.sources.length ? `<section class="d-sec"><h3>来源</h3><ul class="sources">${q.sources.map(x => `<li>${esc(x)}</li>`).join("")}</ul></section>` : ""}
      ${asks ? `<section class="d-sec"><h3>在面经中的问法</h3>${asks}</section>` : ""}
      <section class="d-sec"><h3>复习历史</h3>${reviews}</section>
    </article>`;
  }

  function offlineButton(folder: string): string {
    return `<button class="btn sm" data-library-offline="${esc(folder)}" ${offlineProgress ? "disabled" : ""}>离线缓存本目录</button>
      ${offlineProgress ? `<span class="muted small" role="status">${esc(offlineProgress)}</span>` : ""}`;
  }

  function readerHTML(): string {
    const node = selection();
    const note = node && ctx.state.docCache.get(node.repoPath)?.parsedDoc;
    const error = errors.get(ui.libraryPath);
    const resolve = ctx.libraryLinkResolver(ui.libraryPath);
    const markdown = (text: string) => renderMd(text, resolve);
    const header = `<div class="detail-top"><button class="btn ghost sm" data-close-reader>${ICONS.back}<span>返回列表</span></button>
      <button class="btn ghost sm tree-btn" data-open-tree>${ICONS.filter}<span>知识库目录</span></button>
      <div class="crumbs">${esc(fileLabel(node?.relPath ?? ui.libraryPath).split("/").join(" / "))}</div></div>`;
    if (!note) return `<article class="note-reader">${header}<p class="library-status" role="status">${error ? `${esc(error)} <button class="link-btn" data-library-retry>重试</button>` :
      !node && !ctx.state.loading ? "找不到文档" : "正在加载文档…"}</p></article>`;
    const hasRecite = note.sections.some(section => section.hasReciteBlocks);
    return `<article class="note-reader">${header}
      <h1 class="q-title">${inline(note.title, resolve)}</h1>
      <div class="row-actions note-actions">${scopePill(node!)}
        ${hasRecite ? `<button class="btn sm" data-note-recite aria-pressed="${ui.noteRecite}">${ui.noteRecite ? "退出背诵模式" : "背诵模式"}</button>` : ""}
        ${offlineButton(libraryParent(note.repoPath))}</div>
      <div class="note-layout">
        ${note.sections.length ? `<details class="note-toc" ${window.innerWidth >= 960 ? "open" : ""}>
          <summary>章节目录</summary><ul>${note.sections.map(section => `<li class="toc-level-${section.level}">
          <button class="link-btn" data-note-jump="${esc(section.id)}">${esc(section.title)}</button></li>`).join("")}</ul></details>` : ""}
        <div class="note-content md">${markdown(note.introMarkdown)}
          ${note.sections.map(section => `<section id="${esc(section.id)}" data-note-section="${esc(section.id)}">
            <h${section.level}>${inline(section.title, resolve)}</h${section.level}>
            ${ui.noteRecite && section.hasReciteBlocks ? `${markdown(section.promptMarkdown ?? "")}${section.answerBlocks?.map(block =>
              /^(?:纠错要点|口述版|答案|解析)/.test(block.label)
                ? `<details class="note-answer"><summary>${inline(block.label, resolve)}</summary>${markdown(block.markdown)}</details>`
                : `<h4>${inline(block.label, resolve)}</h4>${markdown(block.markdown)}`).join("") ?? ""}` : markdown(section.markdown)}
          </section>`).join("")}
        </div>
      </div>
    </article>`;
  }

  const drillable = (q: Question) => q.points.length > 0 && lib().byId.has(q.id);
  const practicable = (q: Question) => q.points.length > 0;

  function listCount(items: Question[]): string {
    return `${items.length} 道题${ui.path.length ? ` · ${esc(pathKey(ui.path))}` : ""}
      <span class="list-deck-actions">
        ${items.some(drillable) ? `<button class="link-btn" data-drill-list>把当前列表做成卡片 →</button>` : ""}
        ${items.some(practicable) ? `<button class="link-btn" data-practice-list title="作答、判分照常，但不写复习记录、不改题目状态">练习模式（不计入复习）→</button>` : ""}
      </span>`;
  }

  function renderBrowse() {
    const items = filtered();
    const node = selection();
    const selected = browse().byId.get(ui.selectedId);
    const reader = useReader();
    const chips = STATUS_ORDER.map(s => `<button class="chip ${ui.statuses.has(s) ? "on" : ""}" data-status="${s}" title="${esc(STATUS_META[s]?.label ?? "")}">${s}<span>${browse().questions.filter(q => inLibraryScope(q) && q.status === s).length}</span></button>`).join("");
    const pathLabel = node?.name ? fileLabel(node.name) : ui.path.at(-1) ?? "知识库目录";
    const leftScroll = body.querySelector(".q-tree")?.scrollTop ?? 0;
    body.innerHTML = `
      <div class="q-browse ${selected || reader ? "has-detail" : ""} ${reader ? "has-reader" : ""} ${ui.treeDrawer ? "tree-open" : ""}">
        <aside class="q-tree pane" aria-label="知识库目录与分类">${treeHTML()}</aside>
        <div class="tree-scrim" data-close-tree></div>
        <section class="q-list pane">
          <div class="list-tools">
            <div class="search-box">${ICONS.search}<input id="qSearch" type="search" placeholder="搜索题目、文件名、已缓存笔记…" value="${esc(ui.search)}" autocomplete="off" enterkeyhint="search"></div>
            <div class="tool-row" aria-label="搜索范围">${SEARCH_SCOPES.map(([value, label]) =>
              `<button class="chip ${ui.searchScope === value ? "on" : ""}" data-search-scope="${value}" aria-pressed="${ui.searchScope === value}">${label}</button>`).join("")}</div>
            <div class="tool-row">
              <button class="btn sm tree-btn" data-open-tree>${ICONS.filter}<span class="ellipsis">${esc(pathLabel)}</span></button>
              <button class="chip ${ui.highFreq ? "on" : ""}" data-highfreq title="出现 2 次及以上">🔥 高频</button>
              <button class="chip ${ui.recite ? "on" : ""}" data-toggle-recite title="遮住得分点和答案">🙈 背诵</button>
            </div>
            ${node?.type === "dir" ? `<div class="library-folder-bar"><strong>${esc(node.name)}</strong>${offlineButton(node.repoPath)}</div>` : ""}
            ${browseOnly(node)}
            <div class="chips">${chips}</div>
            <div class="list-count muted small">${listCount(items)}</div>
          </div>
          <div class="list-scroll" id="qList">${listHTML(items)}</div>
        </section>
        <section class="q-detail pane" id="qDetail">${reader ? readerHTML() : detailHTML(selected)}</section>
      </div>`;
    const sidebar = body.querySelector<HTMLElement>(".q-tree");
    if (sidebar) sidebar.scrollTop = leftScroll;
    if (selected) body.querySelector(`[data-qid="${CSS.escape(selected.id)}"]`)?.scrollIntoView({ block: "nearest" });
  }

  function refreshBrowseList() {
    const list = body.querySelector("#qList");
    if (!list) return renderBrowse();
    const items = filtered();
    list.innerHTML = listHTML(items);
    const count = body.querySelector(".list-count");
    if (count) count.innerHTML = listCount(items);
  }

  function selectQuestion(id: string) {
    ui.selectedId = id;
    if (ui.tab !== "browse") { ui.tab = "browse"; renderAll(); return; }
    const layout = body.querySelector(".q-browse");
    if (!layout) return renderBrowse();
    layout.classList.toggle("has-detail", !!id);
    body.querySelectorAll(".q-item.active").forEach(el => el.classList.remove("active"));
    if (id) body.querySelector(`[data-qid="${CSS.escape(id)}"]`)?.classList.add("active");
    const detail = body.querySelector<HTMLElement>("#qDetail");
    if (detail) {
      detail.innerHTML = detailHTML(id ? browse().byId.get(id) : undefined);
      detail.scrollTop = 0;
    }
  }

  /* ───── 复习队列 ───── */

  function renderQueue() {
    const deck = buildDeck(lib().questions);
    const first = buildFirstPassDeck(lib().questions);
    const groups: Array<{ key: string; title: string; hint: string; items: Question[]; deck?: string }> = [
      { key: "due", title: "📅 今日到期", hint: "按遗忘曲线今天该复习的题", items: deck.due, deck: "today" },
      { key: "first", title: "⏳ 新题首刷", hint: "刚导入、还没作答过的题（状态 ⏳）", items: first, deck: "first" },
      { key: "fresh", title: "🆕 未排期新题", hint: "已批改但还没有带分数的复习记录", items: deck.fresh },
      { key: "later", title: "🔜 即将到期", hint: "按到期日排序（前 30 道）", items: deck.later.slice(0, 30) },
    ];
    body.innerHTML = `<div class="queue-grid">${groups.map(g => `
      <section class="card queue-group">
        <header class="qg-head"><div><h3>${g.title} <span class="count">${g.items.length}</span></h3><p class="muted small">${g.hint}</p></div>
          ${g.items.length ? `<button class="btn primary sm" data-queue-start="${g.key}">开始复习</button>` : ""}</header>
        ${g.items.length ? `<ul class="q-items compact">${g.items.slice(0, 60).map(q => `<li><button class="q-item" data-open-q="${esc(q.id)}">
          <span class="qi-status">${statusBadge(q.status)}</span><span class="qi-main"><span class="qi-title">${esc(q.title)}</span>
          <span class="qi-sub"><code>${esc(q.sourceId ?? q.id)}</code></span></span><span class="qi-side">${dueLabel(q)}</span></button></li>`).join("")}</ul>
          ${g.items.length > 60 ? `<p class="muted small">… 还有 ${g.items.length - 60} 道</p>` : ""}` : `<p class="empty-line muted">暂无</p>`}
      </section>`).join("")}</div>`;
    body.querySelectorAll<HTMLElement>("[data-queue-start]").forEach(btn => btn.addEventListener("click", () => {
      const g = groups.find(x => x.key === btn.dataset.queueStart);
      if (!g) return;
      if (g.deck) ctx.navigate("cards", "", { deck: g.deck, autostart: "1" });
      else ctx.navigate("cards", "", { ids: g.items.map(q => q.id).join(","), label: g.title, autostart: "1" });
    }));
  }

  /* ───── 面经帖子 ───── */

  function renderPosts() {
    const term = ui.postSearch.trim().toLowerCase();
    const posts = [...browse().posts].reverse().filter(p => !term || JSON.stringify(p).toLowerCase().includes(term));
    body.innerHTML = `<div class="posts-wrap">
      <div class="search-box">${ICONS.search}<input id="postSearch" type="search" placeholder="搜索面经标题或问法…" value="${esc(ui.postSearch)}"></div>
      ${posts.length ? posts.map(p => `<article class="card post-card">
        <header><h3>${esc(p.name || p.title)}</h3><div class="muted small">${esc(p.date)}${p.link ? ` · <a href="${esc(p.link)}" target="_blank" rel="noopener noreferrer">原帖 ↗</a>` : ""}</div></header>
        ${p.notes.length ? `<blockquote class="post-notes">${p.notes.map(esc).join("<br>")}</blockquote>` : ""}
        ${p.sections.map(sec => `<div class="post-sec">${sec.name ? `<h4>${esc(sec.name)}</h4>` : ""}
          <ol class="post-items">${sec.items.map(it => `<li value="${it.no}"><span>${esc(it.ask)}</span>
            ${it.ids.map(id => {
              const q = browse().byId.get(id);
              return `<button class="qref-chip" data-open-q="${esc(id)}" ${q ? "" : "disabled"}>${q ? statusBadge(q.status) : "❓"}<code>${esc(q?.sourceId ?? id)}</code></button>`;
            }).join("")}</li>`).join("")}</ol></div>`).join("")}
        ${p.summary ? `<p class="post-summary"><b>小结：</b>${esc(p.summary)}</p>` : ""}
      </article>`).join("") : `<div class="empty-state"><p>${term ? "没有匹配的面经" : "还没有面经帖子"}</p></div>`}
    </div>`;
    const input = body.querySelector<HTMLInputElement>("#postSearch");
    input?.addEventListener("input", debounce(() => {
      ui.postSearch = input.value;
      const pos = input.selectionStart;
      renderPosts();
      const again = body.querySelector<HTMLInputElement>("#postSearch");
      again?.focus();
      if (pos != null) again?.setSelectionRange(pos, pos);
    }, 250));
  }

  /* ───── 学习总结 ───── */

  function renderStats() {
    const st = ui.stats;
    const range = rangeOf(st.mode, st.anchor);
    const exams = projectExams(cachedParsedProjects());
    const activity = ctx.state.activity;
    const data = collect(lib(), activity, exams, range);
    const rs = reviewStats(data.reviews);
    const counts = dailyCounts(lib(), activity, exams);
    const days = [...counts.values()].filter(c => c.total > 0).length;
    const scorable = lib().questions.filter(q => q.points.length).length;
    const solid = lib().questions.filter(q => q.status === "✅").length;
    const streakN = streak(counts);
    const text = summaryText(data, { streak: streakN, totalDays: days, solid, scorable });
    const tp = topics(data);
    const weeks = window.innerWidth < 600 ? 18 : window.innerWidth < 1100 ? 30 : 53;
    const grid = heatmapGrid(counts, weeks);
    const today = todayStr();
    const tiles: Array<[string, string, string?]> = [
      ["复习题次", String(rs.n)],
      ["得分率", rs.rate == null ? "—" : rs.rate + "%"],
      ["全中", String(rs.full)],
      ["首次作答", String(data.learned.length)],
      ["导入面经", String(data.imports.length)],
      ["连续学习", `${streakN} 天`, "today"],
    ];
    body.innerHTML = `<div class="stats-wrap">
      <div class="stats-bar card">
        <div class="seg-tabs small">${(["day", "week", "month"] as const).map(m => `<button class="seg ${st.mode === m ? "on" : ""}" data-range-mode="${m}">${{ day: "日", week: "周", month: "月" }[m]}</button>`).join("")}</div>
        <div class="range-nav"><button class="icon-btn" data-range="${esc(range.prev)}" aria-label="上一段">‹</button>
          <b class="range-label">${esc(range.label)}</b>
          <button class="icon-btn" data-range="${esc(range.next)}" aria-label="下一段" ${range.next > today ? "disabled" : ""}>›</button>
          <button class="btn sm ghost" data-range="${today}">回到${esc(range.short)}</button></div>
      </div>
      <div class="tiles">${tiles.map(([k, v]) => `<div class="tile"><span class="tile-v">${esc(v)}</span><span class="tile-k">${esc(k)}</span></div>`).join("")}</div>
      <section class="card">
        <header class="card-head"><h3>学习热力图</h3><span class="muted small">累计 ${days} 天 · 掌握 ${solid}/${scorable}</span></header>
        <div class="heatmap-scroll"><div class="heatmap" style="--weeks:${grid.length}">
          ${grid.map(col => `<div class="hm-col">${col.map(c => `<button class="hm-cell lv${c.future ? "-f" : level(c.total)} ${c.date === st.anchor && st.mode === "day" ? "sel" : ""}"
            ${c.future ? "disabled" : `data-hm="${c.date}"`} title="${c.date}：复习 ${c.review} · 首刷 ${c.learned} · 考核 ${c.exam}"></button>`).join("")}</div>`).join("")}
        </div></div>
        <div class="hm-legend muted small">少 ${LEVEL_LABEL.map((l, i) => `<i class="hm-cell lv${i}" title="${l}"></i>`).join("")} 多</div>
      </section>
      <div class="stats-cols">
        <section class="card">
          <header class="card-head"><h3>总结文本</h3><button class="btn sm" data-copy-summary>${ICONS.copy}<span>复制</span></button></header>
          <pre class="summary-text">${esc(text)}</pre>
          ${tp.length ? `<div class="topic-chips">${tp.slice(0, 16).map(t => `<span class="chip static">${esc(t.name)} <b>${t.n}</b></span>`).join("")}</div>` : ""}
        </section>
        <section class="card">
          <header class="card-head"><h3>知识点清单</h3>
            <button class="btn sm primary" data-gen-knowledge ${st.knowledgeBusy ? "disabled" : ""}>${ICONS.sparkle}<span>${st.knowledgeBusy ? "生成中…" : "AI 生成"}</span></button></header>
          <p class="muted small">把这段时间复习和首刷的 ${knowledgeItems(data).length} 道题压缩成可直接发笔记的考点清单（使用「设置 → 模型配置」）。</p>
          ${st.knowledge ? `<textarea class="knowledge-out" rows="10" readonly>${esc(st.knowledge)}</textarea>
            <div class="row-actions"><button class="btn sm" data-copy-knowledge>${ICONS.copy}<span>复制清单</span></button><span class="muted small">${esc(st.knowledgeMeta)}</span></div>` : ""}
        </section>
      </div>
      <section class="card">
        <header class="card-head"><h3>本段复习记录</h3><span class="muted small">${data.reviews.length} 条</span></header>
        ${data.reviews.length ? `<ul class="q-items compact">${data.reviews.slice().reverse().slice(0, 80).map(x => `<li><button class="q-item" data-open-q="${esc(x.q.id)}">
          <span class="qi-status">${x.to ? statusBadge(x.to) : statusBadge(x.q.status)}</span>
          <span class="qi-main"><span class="qi-title">${esc(x.q.title)}</span><span class="qi-sub">${esc(x.date)} · ${x.r.score != null ? `${x.r.score}/${x.r.total}` : ""} ${x.from && x.to && x.from !== x.to ? `${esc(x.from)} → ${esc(x.to)}` : ""}</span></span></button></li>`).join("")}</ul>`
          : `<p class="empty-line muted">这段时间没有复习记录</p>`}
      </section>
    </div>`;
  }

  async function generateKnowledge() {
    const st = ui.stats;
    const range = rangeOf(st.mode, st.anchor);
    const data = collect(lib(), ctx.state.activity, projectExams(cachedParsedProjects()), range);
    st.knowledgeBusy = true;
    renderStats();
    try {
      const llm = ctx.resolveLLM();
      const res = await generateKnowledgeList(llm, { label: range.label, items: knowledgeItems(data) });
      st.knowledge = res.text;
      st.knowledgeMeta = `${res.model}${res.tokens ? ` · ${res.tokens} tokens` : ""}`;
    } catch (error) {
      ctx.toast(errText(error), "error");
    } finally {
      st.knowledgeBusy = false;
      if (ui.tab === "stats") renderStats();
    }
  }

  /* ───── 事件 ───── */

  function refreshLibraryView() {
    if (ui.tab !== "browse") return renderAll();
    const prev = body.querySelector<HTMLElement>("#qDetail")?.scrollTop;
    const list = body.querySelector<HTMLElement>("#qList")?.scrollTop;
    const searchFocused = document.activeElement?.id === "qSearch";
    renderAll();
    const detail = body.querySelector<HTMLElement>("#qDetail");
    if (detail && prev !== undefined) detail.scrollTop = prev;
    const qList = body.querySelector<HTMLElement>("#qList");
    if (qList && list !== undefined) qList.scrollTop = list;
    if (searchFocused) body.querySelector<HTMLInputElement>("#qSearch")?.focus();
  }

  function followAnchor() {
    if (!anchor || ui.tab !== "browse") return;
    if (useReader()) {
      const section = body.querySelector(`#qDetail #${CSS.escape(anchor)}`);
      if (section) { anchor = ""; section.scrollIntoView({ block: "start" }); }
    } else {
      const q = browse().questions.find(q => q.sourcePath === ui.libraryPath && (q.sourceId ?? q.id) === anchor);
      if (q) { anchor = ""; selectQuestion(q.id); }
    }
  }

  function loadFile(node: LibraryNode) {
    const path = node.repoPath;
    if (errors.has(path) || loadingFiles.has(path)) return;
    const doc = ctx.state.docCache.get(path);
    if (doc && (doc.kind === "card-bank" || doc.parsedDoc)) return;
    const originalAdapter = ctx.state.adapter;
    const pending = ctx.openLibraryFile(path).catch(error => {
      if (originalAdapter === ctx.state.adapter) errors.set(path, errText(error));
    }).finally(() => {
      if (loadingFiles.get(path) !== pending) return;
      loadingFiles.delete(path);
      if (active && originalAdapter === ctx.state.adapter) { refreshLibraryView(); followAnchor(); }
    });
    loadingFiles.set(path, pending);
  }

  function loadSelection() {
    const node = selection();
    if (!node || ui.tab !== "browse") return;
    if (node.type === "dir") {
      libraryFiles(node.children ?? []).filter(file => file.kind === "card-bank").forEach(loadFile);
    } else loadFile(node);
  }

  function toggleFolder(path: string) {
    if (ui.openFolders.has(path)) ui.openFolders.delete(path);
    else ui.openFolders.add(path);
    const sidebar = body.querySelector(".q-tree");
    if (sidebar) sidebar.innerHTML = treeHTML();
  }

  async function updateScope(path: string, reset: boolean) {
    const node = nodes.get(path);
    const { workspace } = ctx.state;
    if (scopeBusy || !workspace.library || !node || node.kind === "posts-index") return;
    scopeBusy = true;
    refreshLibraryView();
    try {
      await ctx.saveWorkspace({ ...workspace, library: setReviewRule(workspace.library, node.relPath, reset ? null : !node.reviewable) });
    } catch (error) { ctx.toast(`更新复习范围时出错：${errText(error)}`, "error"); }
    finally { scopeBusy = false; if (active) refreshLibraryView(); }
  }

  async function cacheOffline(path: string) {
    if (offlineProgress) return;
    const folder = nodes.get(path);
    const files = folder?.children ?? tree();
    const count = libraryFiles(files).length;
    offlineProgress = `0 / ${count}`;
    refreshLibraryView();
    try {
      await ctx.cacheLibraryFolder(files, (done, total) => {
        offlineProgress = `${done} / ${total}`;
        body.querySelectorAll<HTMLElement>(".note-actions [role=status], .library-folder-bar [role=status]")
          .forEach(el => { el.textContent = offlineProgress ?? ""; });
      });
      ctx.toast(`已离线缓存 ${count} 份文档`, "ok");
    } catch (error) { ctx.toast(`缓存失败：${errText(error)}`, "error"); }
    finally { offlineProgress = undefined; if (active) refreshLibraryView(); }
  }

  /** Every posts index that may link to questions in sourcePath. */
  function postsPathsExcept(sourcePath: string): string[] {
    return [...new Set([normalizeLibraryPath(ctx.state.workspace.paths.posts),
      ...[...ctx.state.docCache].filter(([, doc]) => doc.kind === "posts-index").map(([path]) => path)])]
      .filter(path => path !== sourcePath);
  }

  /* ───── 回收站 ───── */

  async function loadTrash() {
    const adapter = ctx.state.adapter;
    try {
      const file = await adapter.readText(TRASH_FILE);
      if (adapter !== ctx.state.adapter) return;
      bin.entries = parseTrash(file?.text ?? "").reverse();
      bin.error = "";
    } catch (error) {
      bin.error = errText(error);
    }
    if (active && ui.tab === "trash") renderTrash();
  }

  function renderTrash() {
    if (!bin.entries && !bin.error) void loadTrash();
    const items = bin.entries ?? [];
    body.innerHTML = `<div class="posts-wrap">
      <p class="muted small">删除的题目保存在仓库的 <code>${esc(TRASH_FILE)}</code>。恢复会把题目放回原文件的原小节，复习记录一并带回。</p>
      ${bin.error ? `<div class="empty-state"><p>读取回收站失败：${esc(bin.error)}</p><button class="btn sm" data-trash-reload>重试</button></div>`
        : !bin.entries ? `<div class="skeleton-list">${"<div class='sk'></div>".repeat(3)}</div>`
        : !items.length ? `<div class="empty-state"><p>回收站是空的</p></div>`
        : items.map(entry => `<article class="card post-card">
          <header class="qg-head"><div><h3>${esc(entry.title)}</h3>
            <div class="muted small"><code>${esc(entry.id)}</code> · 删除于 ${esc(entry.deletedAt)} · ${esc(entry.sourcePath)}${entry.location.length ? ` › ${entry.location.map(esc).join(" › ")}` : ""}</div></div>
            <button class="btn primary sm" data-trash-restore="${esc(entry.key)}" ${bin.restoring ? "disabled" : ""}>${bin.restoring === entry.key ? "恢复中…" : "恢复"}</button></header>
          <details><summary class="muted small">查看原文</summary><pre class="md">${esc(entry.block.join("\n"))}</pre></details>
        </article>`).join("")}
    </div>`;
  }

  async function restoreFromTrash(key: string) {
    if (bin.restoring) return;
    bin.restoring = key;
    renderTrash();
    const adapter = ctx.state.adapter;
    try {
      const trashFile = await adapter.readText(TRASH_FILE);
      const entry = parseTrash(trashFile?.text ?? "").find(item => item.key === key);
      if (!trashFile || !entry) throw new Error("回收站里找不到这道题，可能已在别处恢复");
      const sourcePath = normalizeLibraryPath(entry.sourcePath || ctx.state.workspace.paths.knowledge);
      if (isTrashPath(sourcePath) || !/\.md$/i.test(sourcePath)) throw new Error(`原文件路径无效：${sourcePath}`);
      const postsPaths = postsPathsExcept(sourcePath);
      const [source, ...posts] = await Promise.all([sourcePath, ...postsPaths].map(path => adapter.readText(path)));
      const restored = restoreQuestionToMarkdown(source?.text ?? "", entry);
      const message = `OfferForge: restore ${restored.id} from trash`;
      const written: RemoteFile[] = [];
      const write = async (path: string, text: string, sha: string) => {
        if (adapter !== ctx.state.adapter) throw new Error("工作区已切换");
        const result = await adapter.writeText(path, text, message, sha);
        written.push({ path, text, sha: result.sha, size: new TextEncoder().encode(text).length });
      };
      // Bank first: if a later write fails, the question exists twice rather than nowhere.
      try {
        await write(sourcePath, restored.text, source?.sha ?? "");
        for (const [i, file] of posts.entries()) {
          if (!file) continue;
          const text = relinkInPosts(file.text, postsPaths[i], sourcePath, entry.id, restored.id);
          if (text !== file.text) await write(postsPaths[i], text, file.sha);
        }
      } finally {
        if (written.length && adapter === ctx.state.adapter) {
          ctx.updateLibraryFiles(written);
          ctx.notify("library");
        }
      }
      const remaining = removeTrashEntry(trashFile.text, key);
      if (remaining !== null) await adapter.writeText(TRASH_FILE, remaining, message, trashFile.sha);
      bin.entries = parseTrash(remaining ?? trashFile.text).reverse();
      ctx.toast([`已恢复 ${restored.id}`,
        restored.id !== entry.id ? `原题号 ${entry.id} 已被占用，改为 ${restored.id}` : "",
        restored.placed ? "" : "原小节已不存在，放在了文件末尾"].filter(Boolean).join("；"), restored.placed ? "ok" : "warn");
    } catch (error) {
      ctx.toast(`恢复失败：${errText(error)}`, "error");
      bin.entries = undefined;
    } finally {
      bin.restoring = "";
      if (active && ui.tab === "trash") renderTrash();
    }
  }

  /** Remove a question from its bank, append the original block to the trash file, and unlink it from posts. */
  async function deleteQuestion(id: string) {
    const q = browse().byId.get(id);
    if (!q || deleting) return;
    const sourceId = q.sourceId ?? q.id;
    const ok = await confirmDialog(`删除「${sourceId} ${q.title}」？题目会从题库移除，原文（含复习记录）移入回收站 ${TRASH_FILE}，面经帖子里的引用会标成已删除。`,
      "移入回收站", true);
    if (!ok) return;
    deleting = true;
    refreshLibraryView();
    const adapter = ctx.state.adapter;
    const ws = ctx.state.workspace;
    try {
      const sourcePath = normalizeLibraryPath(q.sourcePath ?? ws.paths.knowledge);
      const postsPaths = postsPathsExcept(sourcePath);
      const [source, trash, ...posts] = await Promise.all([sourcePath, TRASH_FILE, ...postsPaths].map(path => adapter.readText(path)));
      const removed = source && removeQuestionFromMarkdown(source.text, sourceId);
      if (!source || !removed) throw new Error(`在 ${sourcePath} 里找不到 ${sourceId}`);
      const message = `OfferForge: move ${sourceId} to trash`;
      const encodedSize = (text: string) => new TextEncoder().encode(text).length;
      // Trash first: if a later write fails, the question is duplicated rather than lost.
      const trashText = appendToTrash(trash?.text ?? "", { id: sourceId, title: q.title, sourcePath,
        location: q.path, block: removed.block, deletedAt: new Date() });
      await adapter.writeText(TRASH_FILE, trashText, message, trash?.sha ?? "");
      const written: RemoteFile[] = [];
      const write = async (path: string, text: string, sha: string) => {
        if (adapter !== ctx.state.adapter) throw new Error("工作区已切换");
        const result = await adapter.writeText(path, text, message, sha);
        written.push({ path, text, sha: result.sha, size: encodedSize(text) });
      };
      try {
        await write(sourcePath, removed.text, source.sha);
        for (const [i, file] of posts.entries()) {
          if (!file) continue;
          const text = markDeletedInPosts(file.text, postsPaths[i], sourcePath, sourceId);
          if (text !== file.text) await write(postsPaths[i], text, file.sha);
        }
      } finally {
        if (written.length && adapter === ctx.state.adapter) {
          ctx.updateLibraryFiles(written);
          ctx.notify("library");
        }
      }
      if (ui.selectedId === id) ctx.navigate("questions", "", ui.libraryPath ? { file: ui.libraryPath } : undefined);
      bin.entries = undefined;
      ctx.toast(`已删除 ${sourceId}，原文在 ${TRASH_FILE}`, "ok");
    } catch (error) {
      ctx.toast(`删除失败：${errText(error)}`, "error");
    } finally {
      deleting = false;
      if (active) refreshLibraryView();
    }
  }

  const onClick = async (e: MouseEvent) => {
    const t = e.target as HTMLElement;
    const el = <T extends HTMLElement = HTMLElement>(sel: string) => t.closest<T>(sel);
    let x: HTMLElement | null;
    if ((x = el("[data-qtab]"))) { ui.tab = x.dataset.qtab as Tab; loadSelection(); renderAll(); return; }
    if ((x = el("[data-qid]"))) { selectQuestion(x.dataset.qid!); return; }
    if ((x = el("[data-open-q]"))) { ctx.navigate("questions", "", { id: x.dataset.openQ! }); return; }
    if (el("[data-close-detail]")) { selectQuestion(""); return; }
    if (el("[data-close-reader]")) {
      const parent = libraryParent(ui.libraryPath);
      ctx.navigate("questions", "", nodes.has(parent) ? { file: parent } : undefined);
      return;
    }
    if ((x = el("[data-library-open]"))) {
      const path = x.dataset.libraryOpen!;
      ui.treeDrawer = false;
      if (path) { ui.openFolders.add(path); ctx.navigate("questions", "", { file: path }); }
      else { ui.libraryExpanded = true; ui.libraryPath = ""; ui.path = []; ui.selectedId = ""; ctx.navigate("questions"); }
      return;
    }
    if ((x = el("[data-library-expand]"))) { toggleFolder(x.dataset.libraryExpand!); return; }
    if (el("[data-library-expand-root]")) { ui.libraryExpanded = !ui.libraryExpanded; refreshLibraryView(); return; }
    if ((x = el("[data-library-rule]"))) { await updateScope(x.dataset.libraryRule!, false); return; }
    if ((x = el("[data-library-reset]"))) { await updateScope(x.dataset.libraryReset!, true); return; }
    if ((x = el("[data-library-offline]"))) { await cacheOffline(x.dataset.libraryOffline!); return; }
    if (el("[data-library-retry]")) { errors.delete(ui.libraryPath); loadSelection(); renderBrowse(); return; }
    if (el("[data-note-recite]")) { ui.noteRecite = !ui.noteRecite; refreshLibraryView(); return; }
    if ((x = el("[data-note-jump]"))) {
      if (window.innerWidth < 960) x.closest("details")?.removeAttribute("open");
      body.querySelector(`[data-note-section="${CSS.escape(x.dataset.noteJump!)}"]`)?.scrollIntoView({ block: "start" });
      return;
    }
    if ((x = el("[data-search-scope]"))) { ui.searchScope = x.dataset.searchScope as typeof ui.searchScope; ui.limit = 200; renderBrowse(); return; }
    if ((x = el("[data-tree-toggle]"))) {
      const k = x.dataset.treeToggle!;
      if (ui.openNodes.has(k)) ui.openNodes.delete(k); else ui.openNodes.add(k);
      const tree = body.querySelector(".q-tree");
      if (tree) tree.innerHTML = treeHTML();
      return;
    }
    if ((x = el("[data-tree-path]"))) {
      ui.path = JSON.parse(x.dataset.treePath || "[]") as string[];
      if (ui.path.length) ui.openNodes.add(pathKey(ui.path));
      ui.treeDrawer = false;
      ui.limit = 200;
      renderBrowse();
      return;
    }
    if (el("[data-open-tree]")) { ui.treeDrawer = true; body.querySelector(".q-browse")?.classList.add("tree-open"); return; }
    if (el("[data-close-tree]")) { ui.treeDrawer = false; body.querySelector(".q-browse")?.classList.remove("tree-open"); return; }
    if ((x = el("[data-status]"))) {
      const s = x.dataset.status!;
      if (ui.statuses.has(s)) ui.statuses.delete(s); else ui.statuses.add(s);
      x.classList.toggle("on", ui.statuses.has(s));
      ui.limit = 200;
      refreshBrowseList();
      return;
    }
    if ((x = el("[data-highfreq]"))) { ui.highFreq = !ui.highFreq; x.classList.toggle("on", ui.highFreq); refreshBrowseList(); return; }
    if (el("[data-toggle-recite]")) { ui.recite = !ui.recite; renderBrowse(); return; }
    if (el("[data-clear-filters]")) { ui.search = ""; ui.searchScope = "all"; ui.statuses.clear(); ui.highFreq = false; ui.path = []; renderBrowse(); return; }
    if (el("[data-more]")) { ui.limit += 200; refreshBrowseList(); return; }
    if ((x = el(".recite-blur"))) { x.classList.toggle("revealed"); return; }
    if ((x = el("[data-drill]"))) { ctx.navigate("cards", "", { ids: x.dataset.drill!, label: "单题练习", autostart: "1" }); return; }
    if ((x = el("[data-practice]"))) { ctx.navigate("cards", "", { ids: x.dataset.practice!, label: "单题练习", autostart: "1", practice: "1" }); return; }
    if (el("[data-practice-list]")) {
      const ids = filtered().filter(practicable).map(q => q.id);
      ctx.navigate("cards", "", { ids: ids.join(","), label: ui.path.length ? ui.path[ui.path.length - 1] : "当前列表", autostart: "1", practice: "1" });
      return;
    }
    if (el("[data-drill-list]")) {
      const ids = filtered().filter(drillable).map(q => q.id);
      ctx.navigate("cards", "", { ids: ids.join(","), label: ui.path.length ? ui.path[ui.path.length - 1] : "当前列表", autostart: "1" });
      return;
    }
    if ((x = el("[data-delete-q]"))) { await deleteQuestion(x.dataset.deleteQ!); return; }
    if ((x = el("[data-trash-restore]"))) { await restoreFromTrash(x.dataset.trashRestore!); return; }
    if (el("[data-trash-reload]")) { bin.error = ""; bin.entries = undefined; renderTrash(); return; }
    if ((x = el("[data-copy-id]"))) { if (await copyText(x.dataset.copyId!)) ctx.toast("已复制题号", "ok"); return; }
    if ((x = el("[data-go]"))) { ctx.navigate(x.dataset.go as "import"); return; }
    if ((x = el("[data-range-mode]"))) { ui.stats.mode = x.dataset.rangeMode as "day"; ui.stats.knowledge = ""; renderStats(); return; }
    if ((x = el("[data-range]"))) { ui.stats.anchor = x.dataset.range!; ui.stats.knowledge = ""; renderStats(); return; }
    if ((x = el("[data-hm]"))) { ui.stats.mode = "day"; ui.stats.anchor = x.dataset.hm!; ui.stats.knowledge = ""; renderStats(); return; }
    if (el("[data-copy-summary]")) {
      const text = body.querySelector(".summary-text")?.textContent ?? "";
      if (await copyText(text)) ctx.toast("总结已复制", "ok");
      return;
    }
    if (el("[data-copy-knowledge]")) { if (await copyText(ui.stats.knowledge)) ctx.toast("清单已复制", "ok"); return; }
    if (el("[data-gen-knowledge]")) { void generateKnowledge(); return; }
  };

  const onInput = debounce((e: Event) => {
    const t = e.target as HTMLInputElement;
    if (t.id === "qSearch") {
      ui.search = t.value;
      ui.limit = 200;
      refreshBrowseList();
    }
  }, 180);

  const onKey = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement;
    if (t.classList.contains("recite-blur") && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      t.classList.toggle("revealed");
    }
    if (t.id === "qSearch" && e.key === "Escape") {
      (t as HTMLInputElement).value = "";
      ui.search = "";
      refreshBrowseList();
    }
  };

  root.addEventListener("click", onClick);
  root.addEventListener("input", onInput);
  root.addEventListener("keydown", onKey);

  const unsubscribe = ctx.subscribe(reason => {
    if (reason === "library" || reason === "all" || reason === "workspace" || reason === "settings") {
      if (adapter !== ctx.state.adapter) {
        adapter = ctx.state.adapter;
        errors.clear();
        loadingFiles.clear();
        ui.openFolders.clear();
        ui.selectedId = "";
        bin.entries = undefined;
      }
      if (reason === "all") bin.entries = undefined;
      if (reason === "all") errors.clear();
      nodes.clear();
      indexTree(tree());
      if (ui.path.length && !browse().questions.some(q => pathStartsWith(q, ui.path))) ui.path = [];
      loadSelection();
      refreshLibraryView();
      followAnchor();
    }
    if (reason === "activity" && ui.tab === "stats") renderStats();
  });

  function applyRoute(r: Route) {
    const id = r.params.get("id");
    const file = r.params.get("file") ?? "";
    if (file !== ui.libraryPath || id) {
      ui.path = [];
      ui.selectedId = "";
      ui.limit = 200;
      const node = nodes.get(file);
      if (node?.kind === "card-bank") {
        ui.search = "";
        ui.statuses.clear();
        ui.highFreq = false;
        ui.searchScope = "all";
      }
    }
    ui.libraryPath = file;
    anchor = r.params.get("anchor") ?? "";
    if (file) {
      ui.libraryExpanded = true;
      for (let parent = libraryParent(file); parent; parent = libraryParent(parent)) ui.openFolders.add(parent);
    }
    const tab = r.sub as Tab;
    if (TABS.some(([t]) => t === tab)) ui.tab = tab;
    else if (file || id || r.params.has("focus") || !r.sub) ui.tab = "browse";
    if (id) { ui.tab = "browse"; ui.selectedId = id; }
    loadSelection();
    renderAll();
    followAnchor();
    if (r.params.get("focus") === "search") {
      ui.tab = "browse";
      if (!body.querySelector("#qSearch")) renderAll();
      const input = body.querySelector<HTMLInputElement>("#qSearch");
      input?.focus();
      input?.select();
    }
  }
  applyRoute(route);

  return {
    update: applyRoute,
    destroy() {
      active = false;
      root.removeEventListener("click", onClick);
      root.removeEventListener("input", onInput);
      root.removeEventListener("keydown", onKey);
      unsubscribe();
    },
  };
}
