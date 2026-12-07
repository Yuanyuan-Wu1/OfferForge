import {
  buildDeck, buildFirstPassDeck, collect, dailyCounts, generateKnowledgeList, heatmapGrid, knowledgeItems, LEVEL_LABEL, level,
  pointStats, projectExams, rangeOf, render as renderMd, reviewStats, schedule, setLinkResolver, STATUS_ORDER, streak,
  summaryText, todayStr, topics, CIRCLED,
  type Question, type TreeNode,
} from "../../core";
import {
  copyText, debounce, errText, esc, ICONS, STATUS_META, statusBadge,
  type AppContext, type ModuleInstance, type Route,
} from "../../shell/shell";
import { cachedParsedProjects } from "../projects/index";

type Tab = "browse" | "queue" | "posts" | "stats";
const TABS: Array<[Tab, string]> = [["browse", "题库"], ["queue", "复习队列"], ["posts", "面经帖子"], ["stats", "学习总结"]];

const ui = {
  tab: "browse" as Tab,
  search: "",
  statuses: new Set<string>(),
  highFreq: false,
  recite: false,
  path: [] as string[],
  selectedId: "",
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

function dueLabel(q: Question): string {
  const s = schedule(q.reviews);
  if (s.isNew) return "";
  const today = todayStr();
  if (s.due <= today) return `<span class="due due-now" title="下次复习 ${esc(s.due)}">到期</span>`;
  return `<span class="due" title="档位 ${s.level}">${esc(s.due.slice(5))}</span>`;
}

export function mountQuestions(root: HTMLElement, ctx: AppContext, route: Route): ModuleInstance {
  const lib = () => ctx.state.lib;

  setLinkResolver(href => {
    const m = href.match(/#([^#\s]+)$/);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (lib().byId.has(id)) return { href: `#/questions?id=${encodeURIComponent(id)}`, internal: true };
    }
    return { href, internal: false };
  });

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
    else renderStats();
  }

  /* ───── 浏览 ───── */

  function treeCounts(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const q of lib().questions) {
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
    return `<div class="tree-head"><button class="tree-label all ${ui.path.length ? "" : "active"}" data-tree-path="[]">全部题目</button><span class="tree-n">${lib().questions.length}</span></div>
      <ul class="tree">${walk(lib().tree, [], 0)}</ul>`;
  }

  function filtered(): Question[] {
    const term = ui.search.trim().toLowerCase();
    const terms = term ? term.split(/\s+/) : [];
    return lib().questions.filter(q =>
      (!ui.statuses.size || ui.statuses.has(q.status)) &&
      (!ui.highFreq || q.freq >= 2) &&
      (!ui.path.length || pathStartsWith(q, ui.path)) &&
      (!terms.length || terms.every(t => hay(q).includes(t))));
  }

  function listHTML(items: Question[]): string {
    if (!lib().questions.length) {
      return ctx.state.loading ? `<div class="skeleton-list">${"<div class='sk'></div>".repeat(6)}</div>`
        : `<div class="empty-state"><h3>题库还是空的</h3><p>去「导入」把第一篇面经变成题目吧。</p><button class="btn primary" data-go="import">去导入</button></div>`;
    }
    if (!items.length) return `<div class="empty-state"><p>没有匹配的题目</p><button class="btn" data-clear-filters>清除筛选</button></div>`;
    const shown = items.slice(0, ui.limit);
    return `<ul class="q-items">${shown.map(q => `
      <li><button class="q-item ${q.id === ui.selectedId ? "active" : ""}" data-qid="${esc(q.id)}">
        <span class="qi-status">${statusBadge(q.status)}</span>
        <span class="qi-main"><span class="qi-title">${esc(q.title)}</span>
          <span class="qi-sub"><code>${esc(q.id)}</code>${q.path.length ? `<span class="qi-path">${esc(q.path.slice(1).join(" › ") || q.path[0])}</span>` : ""}</span></span>
        <span class="qi-side">${q.freq >= 2 ? `<span class="freq hot" title="出现 ${q.freq} 次">×${q.freq}</span>` : q.freq ? `<span class="freq">×${q.freq}</span>` : ""}${dueLabel(q)}</span>
      </button></li>`).join("")}</ul>
      ${items.length > shown.length ? `<button class="btn block" data-more>再显示 ${Math.min(200, items.length - shown.length)} 题（共 ${items.length}）</button>` : ""}`;
  }

  function detailHTML(q: Question | undefined): string {
    if (!q) {
      return `<div class="empty-state detail-empty"><div class="big-icon">${ICONS.questions}</div><p>选择一道题查看得分点、答案与复习历史</p>
        <p class="muted small">快捷键：<kbd>/</kbd> 搜索</p></div>`;
    }
    const stats = pointStats(q);
    const s = schedule(q.reviews);
    const posts = lib().posts;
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
      <div class="badges">${statusBadge(q.status)}<code class="badge">${esc(q.id)}</code>
        ${q.freq ? `<span class="badge ${q.freq >= 2 ? "hot" : ""}">出现 ${q.freq} 次</span>` : ""}
        ${q.project ? `<span class="badge">🧩 ${esc(q.project)}</span>` : ""}
        ${s.isNew ? `<span class="badge">新题</span>` : `<span class="badge" title="上次 ${esc(s.last)}">档位 ${s.level} · 下次 ${esc(s.due)}</span>`}
      </div>
      <div class="row-actions">
        <button class="btn primary" data-drill="${esc(q.id)}" ${q.points.length ? "" : "disabled"}>${ICONS.cards}<span>单题练习</span></button>
        <button class="btn" data-toggle-recite>${ui.recite ? "退出背诵模式" : "背诵模式"}</button>
        <button class="btn ghost" data-copy-id="${esc(q.id)}">${ICONS.copy}<span>复制题号</span></button>
      </div>
      ${q.variants.length ? `<section class="d-sec"><h3>原问法</h3><ul class="variants">${q.variants.map(v => `<li>${esc(v)}</li>`).join("")}</ul></section>` : ""}
      <section class="d-sec"><h3>得分点 <span class="muted small">（右侧为历史命中率）</span></h3>${points}</section>
      <section class="d-sec"><h3>答案</h3>
        ${q.answer ? `<div class="md answer ${blur}" tabindex="0" ${ui.recite ? `title="点击显示答案"` : ""}>${renderMd(q.answer)}</div>` : `<p class="muted">暂无答案</p>`}
        ${q.extra.length ? `<div class="md extra">${renderMd(q.extra.join("\n"))}</div>` : ""}
      </section>
      ${q.sources.length ? `<section class="d-sec"><h3>来源</h3><ul class="sources">${q.sources.map(x => `<li>${esc(x)}</li>`).join("")}</ul></section>` : ""}
      ${asks ? `<section class="d-sec"><h3>在面经中的问法</h3>${asks}</section>` : ""}
      <section class="d-sec"><h3>复习历史</h3>${reviews}</section>
    </article>`;
  }

  function renderBrowse() {
    const items = filtered();
    const selected = ui.selectedId ? lib().byId.get(ui.selectedId) : undefined;
    const chips = STATUS_ORDER.map(s => `<button class="chip ${ui.statuses.has(s) ? "on" : ""}" data-status="${s}" title="${esc(STATUS_META[s]?.label ?? "")}">${s}<span>${lib().questions.filter(q => q.status === s).length}</span></button>`).join("");
    const pathLabel = ui.path.length ? ui.path[ui.path.length - 1] : "全部分类";
    body.innerHTML = `
      <div class="q-browse ${selected ? "has-detail" : ""} ${ui.treeDrawer ? "tree-open" : ""}">
        <aside class="q-tree pane" aria-label="分类">${treeHTML()}</aside>
        <div class="tree-scrim" data-close-tree></div>
        <section class="q-list pane">
          <div class="list-tools">
            <div class="search-box">${ICONS.search}<input id="qSearch" type="search" placeholder="搜索题目、得分点、答案…" value="${esc(ui.search)}" autocomplete="off" enterkeyhint="search"></div>
            <div class="tool-row">
              <button class="btn sm tree-btn" data-open-tree>${ICONS.filter}<span class="ellipsis">${esc(pathLabel)}</span></button>
              <button class="chip ${ui.highFreq ? "on" : ""}" data-highfreq title="出现 2 次及以上">🔥 高频</button>
              <button class="chip ${ui.recite ? "on" : ""}" data-toggle-recite title="遮住得分点和答案">🙈 背诵</button>
            </div>
            <div class="chips">${chips}</div>
            <div class="list-count muted small">${items.length} 道题${ui.path.length ? ` · ${esc(pathKey(ui.path))}` : ""}
              ${items.some(q => q.points.length) ? `<button class="link-btn" data-drill-list>把当前列表做成卡片 →</button>` : ""}</div>
          </div>
          <div class="list-scroll" id="qList">${listHTML(items)}</div>
        </section>
        <section class="q-detail pane" id="qDetail">${detailHTML(selected)}</section>
      </div>`;
    if (selected) body.querySelector(`[data-qid="${CSS.escape(selected.id)}"]`)?.scrollIntoView({ block: "nearest" });
  }

  function refreshBrowseList() {
    const list = body.querySelector("#qList");
    if (!list) return renderBrowse();
    const items = filtered();
    list.innerHTML = listHTML(items);
    const count = body.querySelector(".list-count");
    if (count) count.innerHTML = `${items.length} 道题${ui.path.length ? ` · ${esc(pathKey(ui.path))}` : ""}
      ${items.some(q => q.points.length) ? `<button class="link-btn" data-drill-list>把当前列表做成卡片 →</button>` : ""}`;
  }

  function selectQuestion(id: string) {
    ui.selectedId = id;
    if (ui.tab !== "browse") { ui.tab = "browse"; renderAll(); return; }
    const browse = body.querySelector(".q-browse");
    if (!browse) return renderBrowse();
    browse.classList.toggle("has-detail", !!id);
    body.querySelectorAll(".q-item.active").forEach(el => el.classList.remove("active"));
    if (id) body.querySelector(`[data-qid="${CSS.escape(id)}"]`)?.classList.add("active");
    const detail = body.querySelector<HTMLElement>("#qDetail");
    if (detail) {
      detail.innerHTML = detailHTML(id ? lib().byId.get(id) : undefined);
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
          <span class="qi-sub"><code>${esc(q.id)}</code></span></span><span class="qi-side">${dueLabel(q)}</span></button></li>`).join("")}</ul>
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
    const posts = [...lib().posts].reverse().filter(p => !term || JSON.stringify(p).toLowerCase().includes(term));
    body.innerHTML = `<div class="posts-wrap">
      <div class="search-box">${ICONS.search}<input id="postSearch" type="search" placeholder="搜索面经标题或问法…" value="${esc(ui.postSearch)}"></div>
      ${posts.length ? posts.map(p => `<article class="card post-card">
        <header><h3>${esc(p.name || p.title)}</h3><div class="muted small">${esc(p.date)}${p.link ? ` · <a href="${esc(p.link)}" target="_blank" rel="noopener noreferrer">原帖 ↗</a>` : ""}</div></header>
        ${p.notes.length ? `<blockquote class="post-notes">${p.notes.map(esc).join("<br>")}</blockquote>` : ""}
        ${p.sections.map(sec => `<div class="post-sec">${sec.name ? `<h4>${esc(sec.name)}</h4>` : ""}
          <ol class="post-items">${sec.items.map(it => `<li value="${it.no}"><span>${esc(it.ask)}</span>
            ${it.ids.map(id => {
              const q = lib().byId.get(id);
              return `<button class="qref-chip" data-open-q="${esc(id)}" ${q ? "" : "disabled"}>${q ? statusBadge(q.status) : "❓"}<code>${esc(id)}</code></button>`;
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

  const onClick = async (e: MouseEvent) => {
    const t = e.target as HTMLElement;
    const el = <T extends HTMLElement = HTMLElement>(sel: string) => t.closest<T>(sel);
    let x: HTMLElement | null;
    if ((x = el("[data-qtab]"))) { ui.tab = x.dataset.qtab as Tab; renderAll(); return; }
    if ((x = el("[data-qid]"))) { selectQuestion(x.dataset.qid!); return; }
    if ((x = el("[data-open-q]"))) { ui.tab = "browse"; ui.selectedId = x.dataset.openQ!; renderAll(); return; }
    if (el("[data-close-detail]")) { selectQuestion(""); return; }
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
    if (el("[data-clear-filters]")) { ui.search = ""; ui.statuses.clear(); ui.highFreq = false; ui.path = []; renderBrowse(); return; }
    if (el("[data-more]")) { ui.limit += 200; refreshBrowseList(); return; }
    if ((x = el(".recite-blur"))) { x.classList.toggle("revealed"); return; }
    if ((x = el("[data-drill]"))) { ctx.navigate("cards", "", { ids: x.dataset.drill!, label: "单题练习", autostart: "1" }); return; }
    if (el("[data-drill-list]")) {
      const ids = filtered().filter(q => q.points.length).map(q => q.id);
      ctx.navigate("cards", "", { ids: ids.join(","), label: ui.path.length ? ui.path[ui.path.length - 1] : "当前列表", autostart: "1" });
      return;
    }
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
    if (reason === "library" || reason === "all" || reason === "activity") {
      if (ui.tab === "browse" && body.querySelector(".q-browse")) {
        const tree = body.querySelector(".q-tree");
        if (tree) tree.innerHTML = treeHTML();
        refreshBrowseList();
        const detail = body.querySelector<HTMLElement>("#qDetail");
        if (detail) {
          const scroll = detail.scrollTop;
          detail.innerHTML = detailHTML(ui.selectedId ? lib().byId.get(ui.selectedId) : undefined);
          detail.scrollTop = scroll;
        }
        renderHeader();
      } else renderAll();
    }
  });

  function applyRoute(r: Route) {
    const id = r.params.get("id");
    const tab = r.sub as Tab;
    if (TABS.some(([t]) => t === tab)) ui.tab = tab;
    if (id) { ui.tab = "browse"; ui.selectedId = id; }
    renderAll();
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
      root.removeEventListener("click", onClick);
      root.removeEventListener("input", onInput);
      root.removeEventListener("keydown", onKey);
      unsubscribe();
    },
  };
}
