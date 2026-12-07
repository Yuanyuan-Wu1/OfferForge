import { buildLibrary, STATUS_ORDER, STATUS_LABEL } from "./parser.js";
import { render, inline, setLinkResolver } from "./md.js";
import { parseProject, renderProjectPage, decorateOutline, examSummary } from "./projects.js";
import * as srs from "./srs.js";
import * as sum from "./summary.js";

// 部署到 Cloudflare Pages 等公网地址时，根地址直接进手机端 PWA；本机（127.0.0.1 / localhost / file://）或带 ?desktop=1 时保持电脑版
const REDIRECT_TO_MOBILE =
  !["127.0.0.1", "localhost", ""].includes(location.hostname) && new URLSearchParams(location.search).get("desktop") !== "1";
if (REDIRECT_TO_MOBILE) location.replace("./mobile/" + location.hash);

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const STATUS_VAR = {
  "✅": "--st-good",
  "🟡": "--st-warn",
  "❌": "--st-crit",
  "⏳": "--st-serious",
  "⏸": "--st-todo",
  "📝": "--st-code",
};
const statusColor = (s) => `var(${STATUS_VAR[s] || "--st-todo"})`;

const VIEWS = [
  { key: "all", label: "全部题目", icon: '<svg viewBox="0 0 24 24"><path d="M4 6h16M4 12h16M4 18h10"/></svg>' },
  { key: "review", label: "复习队列", icon: '<svg viewBox="0 0 24 24"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/><path d="M12 7v5l3 2"/></svg>' },
  { key: "cards", label: "卡片复习", icon: '<svg viewBox="0 0 24 24"><rect x="3" y="6" width="14" height="14" rx="2"/><path d="M7 3h11a3 3 0 0 1 3 3v11"/><path d="m7 13 2.5 2.5L14 11"/></svg>' },
  { key: "posts", label: "按帖子", icon: '<svg viewBox="0 0 24 24"><rect x="4" y="3" width="16" height="18" rx="2"/><path d="M8 8h8M8 12h8M8 16h5"/></svg>' },
  { key: "stats", label: "统计与检查", icon: '<svg viewBox="0 0 24 24"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></svg>' },
];

const store = {
  get: (k, d) => {
    try {
      const v = localStorage.getItem("offerlib." + k);
      return v == null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set: (k, v) => localStorage.setItem("offerlib." + k, JSON.stringify(v)),
};

const state = {
  lib: null,
  statsTab: store.get("statsTab", "summary"), // 统计与检查的二级栏目：summary 学习总结 / library 题库统计与检查
  sumMode: "day", // 学习总结的范围：day / week / month
  sumDate: srs.todayStr(),
  activity: null, // /api/activity：导入、新题、首次批改的日期
  activityAt: 0,
  sumLoading: false,
  kpList: store.get("kpList", {}), // DeepSeek 生成的知识点清单，按范围缓存
  kpBusy: false,
  version: "",
  view: store.get("view", "all"),
  cat: null, // { level: 3|4, h3, h4 }
  statuses: new Set(store.get("statuses", [])),
  highFreq: store.get("highFreq", false),
  search: "",
  sort: store.get("sort", "order"),
  selected: null, // { type: 'q', id } | { type: 'post', index }
  backToPost: null,
  recite: store.get("recite", false),
  revealed: new Set(),
  openChains: new Set(store.get("openChains", [])),
  listIds: [],
  // 项目文档
  projectList: [],
  projects: new Map(), // id -> parsed
  projectId: store.get("projectId", ""),
  projKey: null,
  projLayerLabel: store.get("projLayerLabel", ""),
  projWide: store.get("projWide", false), // 交互精讲页：隐藏中间列
  // 卡片复习会话：{ queue: [题号], idx, phase: front|back|done, marks, results, scope }
  card: store.get("cardSession", null),
  cardBusy: false,
};

// ---------- 项目文档 ----------
async function loadProjectList() {
  try {
    state.projectList = (await (await fetch("/api/projects", { cache: "no-store" })).json()).projects;
  } catch {
    state.projectList = [];
  }
  renderProjNav();
}

async function ensureProject(id, { force = false } = {}) {
  if (!force && state.projects.has(id)) return state.projects.get(id);
  const res = await fetch(`/api/project?id=${encodeURIComponent(id)}`, { cache: "no-store" });
  if (!res.ok) return null;
  const proj = parseProject(await res.json());
  state.projects.set(id, proj);
  return proj;
}

const currentProject = () => state.projects.get(state.projectId);

function renderProjNav() {
  $("#projNav").innerHTML = state.projectList
    .map((p) => {
      const parsed = state.projects.get(p.id);
      const active = state.view === "project" && state.projectId === p.id;
      return `<button class="proj-btn ${active ? "active" : ""} ${p.exists ? "" : "missing"}" data-project="${esc(p.id)}" ${p.exists ? "" : 'title="文档目录不存在，检查 projects.json"'}>
        <svg viewBox="0 0 24 24"><path d="M21 16V8l-9-5-9 5v8l9 5 9-5z"/><path d="m3.3 7 8.7 5 8.7-5M12 22V12"/></svg>
        <span>${esc(p.name)}<span class="sub">${esc(p.subtitle || "")}</span></span>
        <span class="count">${parsed ? parsed.items.length : ""}</span></button>`;
    })
    .join("");
}

async function openProject(id, key = null, { updateHash = true } = {}) {
  const proj = await ensureProject(id);
  if (!proj) return toast("项目文档读取失败");
  state.view = "project";
  state.projectId = id;
  store.set("projectId", id);
  store.set("view", "project");
  const remembered = store.get("projKey." + id, null);
  state.projKey = key && proj.items.some((i) => i.key === key) ? key : proj.items.some((i) => i.key === remembered) ? remembered : proj.items[0]?.key;
  renderViews();
  renderProjNav();
  renderList();
  renderDetail();
  if (updateHash) syncProjHash();
}

function projItem() {
  return currentProject()?.items.find((i) => i.key === state.projKey);
}

// 记住偏好的层（如「口述版」），切换章节时尽量停在同名层
function projLayerIndex(item) {
  const i = item.layers.findIndex((l) => l.label === state.projLayerLabel);
  return i < 0 ? 0 : i;
}

function syncProjHash() {
  const h = `#proj/${encodeURIComponent(state.projectId)}/${encodeURIComponent(state.projKey || "")}`;
  if (location.hash !== h) history.replaceState(null, "", h);
}

function selectProjItem(key, { layerLabel = null, scrollTo = null } = {}) {
  state.projKey = key;
  store.set("projKey." + state.projectId, key);
  if (layerLabel) {
    state.projLayerLabel = layerLabel;
    store.set("projLayerLabel", layerLabel);
  }
  document.querySelectorAll("#list .item.active").forEach((e) => e.classList.remove("active"));
  const node = document.querySelector(`#list [data-proj-key="${CSS.escape(key)}"]`);
  if (node) {
    node.classList.add("active");
    node.scrollIntoView({ block: "nearest" });
  }
  renderDetail();
  syncProjHash();
  if (scrollTo) {
    const el = document.getElementById(scrollTo);
    if (el) {
      el.scrollIntoView({ block: "start" });
      el.classList.add("flash");
    }
  } else $("#detailPane").scrollTop = 0;
}

function setProjLayer(i) {
  const item = projItem();
  if (!item || !item.layers[i]) return;
  state.projLayerLabel = item.layers[i].label;
  store.set("projLayerLabel", state.projLayerLabel);
  renderDetail();
  $("#detailPane").scrollTop = 0;
}

function renderProjectList() {
  const proj = currentProject();
  const list = $("#list");
  if (!proj) {
    list.innerHTML = `<div class="empty-state">正在读取项目文档…</div>`;
    return;
  }
  const kw = state.search.trim().toLowerCase();
  const items = proj.items.filter((it) => !kw || kw.split(/\s+/).every((w) => it.searchText.includes(w)));
  $("#listTitle").textContent = proj.name;
  $("#listSub").textContent = `${proj.subtitle || ""} · ${items.length} 个条目${kw ? ` · 搜索“${state.search.trim()}”` : ""}`;
  state.listIds = items.map((it) => ({ type: "proj", key: it.key }));
  let html = "", last = null;
  for (const it of items) {
    if (it.section !== last) {
      html += `<div class="group-head ${it.star ? "star" : ""}">${esc(it.section)}</div>`;
      last = it.section;
    }
    const tags = [
      it.layers.length > 1 ? `<span>${it.layers.map((l) => esc(l.label)).join(" · ")}</span>` : "",
      it.exams.length ? `<span title="考核记录">${examSummary(it.exams)}</span>` : "",
    ].join("");
    html += `<button class="item ${it.star ? "star" : ""} ${it.key === state.projKey ? "active" : ""}" data-proj-key="${esc(it.key)}">
      <div class="item-title"><span>${esc(it.title)}</span></div>
      <div class="tags">${tags}</div></button>`;
  }
  if (proj.warnings.length) html += `<div class="empty-state">${proj.warnings.map(esc).join("<br>")}</div>`;
  list.innerHTML = html || `<div class="empty-state">没有匹配的条目</div>`;
}

// ---------- 数据加载 ----------
async function load({ silent = false, quiet = false } = {}) {
  const btn = $("#refreshBtn");
  btn.classList.add("spin");
  try {
    const res = await fetch("/api/data", { cache: "no-store" });
    const data = await res.json();
    if (data.errors.length || !data.files.knowledge || !data.files.posts) {
      showFatal(data.errors.join("\n") || "读取失败", data.notesDir);
      return;
    }
    const prev = state.lib;
    state.lib = buildLibrary(data.files.knowledge.text, data.files.posts.text);
    pruneCardSession();
    state.version = data.version;
    $("#loadedInfo").textContent = `已读取 ${data.loadedAt.slice(11, 16)}`;
    $("#loadedInfo").title = `${data.notesDir}\n${data.files.knowledge.name}  修改于 ${data.files.knowledge.mtime}\n${data.files.posts.name}  修改于 ${data.files.posts.mtime}`;
    if (prev && !quiet) toast(diffSummary(prev, state.lib));
    else if (!silent) toast(`已读取 ${state.lib.questions.length} 道题、${state.lib.posts.length} 篇帖子`);
    renderAll();
  } catch (e) {
    showFatal(String(e), "");
  } finally {
    btn.classList.remove("spin");
  }
}

function diffSummary(prev, next) {
  const added = next.questions.filter((q) => !prev.byId.has(q.id));
  const removed = prev.questions.filter((q) => !next.byId.has(q.id));
  const statusChanged = next.questions.filter((q) => prev.byId.has(q.id) && prev.byId.get(q.id).status !== q.status);
  const newReviews = next.questions.filter((q) => prev.byId.has(q.id) && q.reviews.length > prev.byId.get(q.id).reviews.length);
  const newPosts = next.posts.length - prev.posts.length;
  const lines = [];
  if (newPosts > 0) lines.push(`新增帖子 ${newPosts} 篇`);
  if (added.length) lines.push(`新增题目 ${added.length} 道：${added.slice(0, 4).map((q) => q.id).join("、")}${added.length > 4 ? " 等" : ""}`);
  if (removed.length) lines.push(`移除题目 ${removed.length} 道`);
  if (statusChanged.length)
    lines.push(`状态变化 ${statusChanged.length} 道：${statusChanged.slice(0, 3).map((q) => `${q.id} ${prev.byId.get(q.id).status}→${q.status}`).join("、")}`);
  if (newReviews.length) lines.push(`新增复习记录 ${newReviews.length} 条`);
  return lines.length ? "题库已更新\n" + lines.join("\n") : "题库已刷新，内容无结构变化";
}

function showFatal(msg, dir) {
  $("#detail").innerHTML = `<div class="error-box"><b>读取题库失败</b><pre>${esc(msg)}</pre>
    <div>笔记目录：${esc(dir)}<br>请检查 <code>config.json</code> 里的 <code>notesDir</code> 和文件名。</div></div>`;
}

// 自动刷新：轮询文件版本号，变化时重新读取
let pollTimer = null;
let pollTick = 0;
function setAutoRefresh(on) {
  store.set("auto", on);
  clearInterval(pollTimer);
  if (!on) return;
  pollTimer = setInterval(async () => {
    // 同步状态不用 2.5 秒查一次：每 4 轮（约 10 秒）查一次
    if (++pollTick % 4 === 0) loadSyncStatus();
    try {
      const { version } = await (await fetch("/api/version", { cache: "no-store" })).json();
      const [libVer, projVer = ""] = version.split("||");
      if (state.version && libVer !== state.version) {
        load();
        loadSyncStatus();
      }
      if (state.projVersion == null) state.projVersion = projVer;
      else if (projVer !== state.projVersion) {
        state.projVersion = projVer;
        reloadProjects();
      }
    } catch {
      /* 服务停止时忽略 */
    }
  }, 2500);
}

// ---------- Git 同步状态（顶栏小药丸） ----------
// 后端：GET /api/sync/status、POST /api/sync/pull、POST /api/sync/push；后端没有这些接口（404）时整块隐藏
const sync = { status: null, available: false, busy: false };
const SYNC_LABEL = { disabled: "未配置同步", idle: "已同步", syncing: "同步中", pending: "待推送", error: "同步异常" };

async function loadSyncStatus() {
  try {
    const res = await fetch("/api/sync/status", { cache: "no-store" });
    if (res.status === 404) {
      sync.available = false;
      sync.status = null;
    } else if (res.ok) {
      sync.available = true;
      sync.status = await res.json();
    }
  } catch {
    /* 服务停止或网络错误：保留上一次的状态 */
  }
  renderSyncPill();
}

function syncState(st) {
  if (sync.busy) return "syncing";
  if (!st || !st.configured || st.enabled === false || st.state === "disabled") return "disabled";
  if (st.state === "error" || st.state === "syncing") return st.state;
  if (st.state === "pending" || st.pendingChanges > 0 || st.dirtyFiles?.length) return "pending";
  return "idle";
}

function fmtSyncTime(s) {
  if (!s) return "从未";
  const d = new Date(s);
  if (isNaN(d)) return String(s);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function syncTooltip(st) {
  if (!st) return "Git 同步状态";
  if (!st.configured || st.enabled === false) {
    const why = st.lastAction || st.reason;
    return `未配置 Git 同步${why ? `\n${why}` : ""}\n点一下查看说明`;
  }
  const lines = [
    `仓库：${st.repoRoot || "?"}`,
    `分支：${st.branch || "?"}${st.remote ? ` → ${st.remote}` : ""}`,
    `上次拉取：${fmtSyncTime(st.lastPullAt)}`,
    `上次推送：${fmtSyncTime(st.lastPushAt)}`,
  ];
  if (st.lastCommit) lines.push(`最新提交：${typeof st.lastCommit === "string" ? st.lastCommit : [st.lastCommit.sha?.slice(0, 7), st.lastCommit.message].filter(Boolean).join(" ")}`);
  const dirty = st.dirtyFiles || [];
  const pendingCount = typeof st.pendingChanges === "number" ? st.pendingChanges : dirty.length;
  if (st.pendingChanges || dirty.length) {
    lines.push(pendingCount ? `待推送：${pendingCount} 个文件` : "待推送：有待提交或推送的本地改动");
    dirty.slice(0, 6).forEach((f) => lines.push(`  · ${typeof f === "string" ? f : f.path || JSON.stringify(f)}`));
    if (dirty.length > 6) lines.push(`  · …还有 ${dirty.length - 6} 个`);
  }
  if (st.lastAction) lines.push(`最近操作：${typeof st.lastAction === "string" ? st.lastAction : [st.lastAction.kind || st.lastAction.type, st.lastAction.message, fmtSyncTime(st.lastAction.at)].filter(Boolean).join(" · ")}`);
  if (st.lastError) lines.push(`错误：${st.lastError}`);
  if (st.reason && st.state === "error") lines.push(st.reason);
  lines.push("", "点击：先拉取远端，再推送本地改动");
  return lines.join("\n");
}

function renderSyncPill() {
  const pill = $("#syncPill");
  if (!pill) return;
  pill.hidden = !sync.available;
  if (!sync.available) return;
  const st = sync.status;
  const s = syncState(st);
  const n = typeof st?.pendingChanges === "number" ? st.pendingChanges : (st?.dirtyFiles?.length || 0);
  pill.dataset.state = s;
  $("#syncLabel").textContent = s === "pending" && n > 0 ? `待推送 ${n}` : SYNC_LABEL[s];
  pill.title = syncTooltip(st);
  pill.disabled = sync.busy;
}

async function syncNow() {
  if (sync.busy) return;
  if (!sync.status) await loadSyncStatus();
  const st = sync.status;
  if (!st) return toast("同步服务不可用");
  if (!st.configured || st.enabled === false) {
    const why = st.lastAction || st.reason;
    return toast(`还没有配置 Git 同步${why ? `\n${why}` : ""}`);
  }
  sync.busy = true;
  renderSyncPill();
  const call = async (url) => {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "X-OfferLib": "1" }, body: "{}" });
    const data = await res.json().catch(() => ({}));
    if (data.status && typeof data.status === "object") sync.status = data.status;
    if (!res.ok || data.ok === false) throw new Error(data.message || data.error || `HTTP ${res.status}`);
    return data;
  };
  try {
    const pull = await call("/api/sync/pull");
    const msgs = [];
    if (pull.updated) {
      msgs.push(`已拉取远端更新${pull.pulledCommits ? ` ${pull.pulledCommits} 个提交` : ""}${pull.merged ? "（已自动合并）" : ""}`);
      await load({ silent: true, quiet: true });
      reloadProjects({ quiet: true });
    }
    const after = sync.status || st;
    let pushed = null;
    if (after.pendingChanges > 0 || after.dirtyFiles?.length || after.state === "pending") {
      pushed = await call("/api/sync/push");
      if (pushed.pushed) msgs.push(`已推送本地改动${pushed.committed ? "（已提交）" : ""}${pushed.merged ? "，并合并了远端修改" : ""}`);
      else if (pushed.message) msgs.push(pushed.message);
      if (pushed.merged || (pushed.version && state.version && pushed.version.split("||")[0] !== state.version)) {
        await load({ silent: true, quiet: true });
      }
    }
    if (!msgs.length) msgs.push(pull.message || "已是最新，没有需要同步的改动");
    toast("同步完成\n" + msgs.join("\n"));
  } catch (e) {
    toast(`同步失败：${e.message}`);
  } finally {
    sync.busy = false;
    loadSyncStatus();
  }
}

// 重新读取已经打开过的项目文档（文件变化或手动刷新时）
async function reloadProjects({ quiet = false } = {}) {
  const ids = [...state.projects.keys()];
  if (!ids.length) return;
  await Promise.all(ids.map((id) => ensureProject(id, { force: true })));
  renderProjNav();
  if (state.view === "project") {
    const pane = $("#detailPane");
    const top = pane.scrollTop;
    renderList();
    renderDetail();
    pane.scrollTop = top;
  }
  if (!quiet) toast("项目文档已更新");
}

// ---------- 过滤与排序 ----------
function matchSearch(q, kw) {
  if (!kw) return true;
  const hay = [q.id, q.title, q.variants.join(" "), q.asks.map((a) => a.ask).join(" "), q.points.join(" "), q.answer].join("\n").toLowerCase();
  return kw.split(/\s+/).every((w) => hay.includes(w));
}

function filteredQuestions() {
  const kw = state.search.trim().toLowerCase();
  return state.lib.questions.filter((q) => {
    if (state.cat) {
      if (q.h3 !== state.cat.h3) return false;
      if (state.cat.level === 4 && q.h4 !== state.cat.h4) return false;
    }
    if (state.statuses.size && !state.statuses.has(q.status)) return false;
    if (state.highFreq && q.freq < 2) return false;
    return matchSearch(q, kw);
  });
}

const statusRank = (s) => {
  const i = STATUS_ORDER.indexOf(s);
  return i < 0 ? 99 : i;
};
const lastReviewDate = (q) => (q.lastReview ? q.lastReview.date : "");

function sortQuestions(list) {
  const arr = [...list];
  const byOrder = (a, b) => a.line - b.line;
  if (state.sort === "freq") arr.sort((a, b) => b.freq - a.freq || byOrder(a, b));
  else if (state.sort === "status") arr.sort((a, b) => statusRank(a.status) - statusRank(b.status) || b.freq - a.freq || byOrder(a, b));
  else if (state.sort === "review") arr.sort((a, b) => lastReviewDate(a).localeCompare(lastReviewDate(b)) || statusRank(a.status) - statusRank(b.status) || byOrder(a, b));
  else arr.sort(byOrder);
  return arr;
}

// 复习队列：沿用笔记里的规则「高频（≥2）→ ❌ → 🟡」，再到待作答；组内最久未复习的在前
function reviewGroups(list) {
  const pending = list.filter((q) => q.status !== "✅" && q.status !== "📝");
  const groups = [
    { name: "高频（出现 ≥ 2 次）", test: (q) => q.freq >= 2 },
    { name: "❌ 答错", test: (q) => q.status === "❌" },
    { name: "🟡 有小问题", test: (q) => q.status === "🟡" },
    { name: "⏳ / ⏸ 待作答", test: () => true },
  ];
  const used = new Set();
  return groups
    .map((g) => {
      const items = pending
        .filter((q) => !used.has(q.id) && g.test(q))
        .sort((a, b) => lastReviewDate(a).localeCompare(lastReviewDate(b)) || statusRank(a.status) - statusRank(b.status) || a.line - b.line);
      items.forEach((q) => used.add(q.id));
      return { name: g.name, items };
    })
    .filter((g) => g.items.length);
}

// ---------- 复习指令 ----------
// 生成粘贴给 Claude 对话的复习指令：题号 + 题干 + 当前状态，规则引用笔记里的「复习规则」
const REVIEW_BATCH = 10; // 每批一次性出的题数上限
function buildReviewPrompt(qs, scope) {
  const today = new Date();
  const date = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  const lines = qs.map((q, i) => {
    const info = [`${q.status} ${STATUS_LABEL[q.status] || ""}`.trim()];
    if (q.freq >= 2) info.push(`出现 ${q.freq} 次`);
    if (q.points.length) info.push(`得分点 ${q.points.length}`);
    const lr = q.lastReview;
    if (lr) info.push(`上次复习 ${lr.date}${lr.score != null ? ` ${lr.score}/${lr.total}` : ""}`);
    return `${i + 1}. ${q.id} ${q.title}（${info.join("，")}）`;
  });
  return [
    `请按「真题-按知识点.md」里的复习规则考我下面 ${qs.length} 道题（来自 OfferLib ${scope}）：`,
    "",
    ...lines,
    "",
    "要求：",
    qs.length <= REVIEW_BATCH
      ? `- 一次性把这 ${qs.length} 道题全部列出来，只给题干、得分点数量和答题骨架类型，不提示答案；我一起作答后你再逐题批改。`
      : `- 按上面的顺序分批出题，每批一次性列出 ${REVIEW_BATCH} 道（共 ${qs.length} 道，分 ${Math.ceil(qs.length / REVIEW_BATCH)} 批），只给题干、得分点数量和答题骨架类型，不提示答案；我一起作答、你逐题批改完，再出下一批。`,
    "- 有得分点的题只考得分点，逐条判断中 / 漏 / 错，给出得分。",
    "- 每题批改后按规则更新「状态」，并在该题下追加（不要覆盖）一行：",
    `  - 复习：${date} 得分/总分，漏：…｜错：…`,
    qs.length <= REVIEW_BATCH
      ? "- 批改完后汇总：每题得分、状态变化，以及还要重点补的点。"
      : "- 每批批改完汇总本批得分和状态变化；全部考完后再总汇总：还要重点补的点。",
  ].join("\n");
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.cssText = "position:fixed;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    ta.remove();
  }
}

async function copyReview(qs, scope) {
  if (!qs.length) return toast("当前列表没有可复习的题");
  await copyText(buildReviewPrompt(qs, scope));
  toast(`已复制 ${qs.length} 道题的复习指令\n粘贴到 Claude 对话即可开始`);
}

function currentListQuestions() {
  return state.listIds.filter((x) => x.type === "q").map((x) => state.lib.byId.get(x.id)).filter(Boolean);
}

// ---------- 渲染 ----------
function renderAll() {
  renderChips();
  renderViews();
  renderStatusFilter();
  renderTree();
  renderList();
  renderDetail();
}

function countStatus(list) {
  const c = {};
  for (const q of list) c[q.status] = (c[q.status] || 0) + 1;
  return c;
}

function renderChips() {
  const { questions, posts } = state.lib;
  const c = countStatus(questions);
  $("#summaryChips").innerHTML =
    `<span class="chip"><b>${questions.length}</b> 题</span><span class="chip"><b>${posts.length}</b> 帖</span>` +
    STATUS_ORDER.filter((s) => c[s]).map((s) => `<span class="chip" title="${STATUS_LABEL[s]}">${s} <b>${c[s]}</b></span>`).join("");
}

function renderViews() {
  if (!state.lib) return renderProjNav();
  const { questions, posts, checks } = state.lib;
  const counts = {
    all: questions.length,
    review: reviewGroups(questions).reduce((n, g) => n + g.items.length, 0),
    cards: srs.buildDeck(questions).due.length || "",
    posts: posts.length,
    stats: checks.length,
  };
  $("#views").innerHTML = VIEWS.map(
    (v) =>
      `<button class="view-btn ${state.view === v.key ? "active" : ""}" data-view="${v.key}">${v.icon}${v.label}
        <span class="count ${v.key === "stats" && counts.stats ? "alert" : ""}">${v.key === "stats" ? (counts.stats || "") : counts[v.key]}</span></button>`
  ).join("");
  $("#views").title = "";
  document.querySelector(".layout").classList.toggle("wide", state.view === "stats");
  store.set("view", state.view);
  if (state.view !== "project" && /^#(proj|doc)\//.test(location.hash)) history.replaceState(null, "", location.pathname);
  if (state.view === "cards" && location.hash) history.replaceState(null, "", location.pathname);
  renderProjNav();
}

function renderStatusFilter() {
  const c = countStatus(state.lib.questions);
  $("#statusFilter").innerHTML = STATUS_ORDER.filter((s) => c[s])
    .map((s) => `<button class="st-chip ${state.statuses.has(s) ? "on" : ""}" data-status="${s}" title="${STATUS_LABEL[s]}">${s} ${STATUS_LABEL[s]} <span class="n">${c[s]}</span></button>`)
    .join("");
  $("#highFreq").checked = state.highFreq;
}

function renderTree() {
  const qs = state.lib.questions;
  const cnt3 = {}, cnt4 = {};
  for (const q of qs) {
    cnt3[q.h3] = (cnt3[q.h3] || 0) + 1;
    const k = q.h3 + "\u0001" + q.h4;
    cnt4[k] = (cnt4[k] || 0) + 1;
  }
  let html = "";
  for (const h2 of state.lib.tree) {
    if (!h2.children.length) continue;
    html += `<div class="tree-h2">${esc(h2.name)}</div>`;
    for (const h3 of h2.children) {
      const n = cnt3[h3.name] || 0;
      const chains = h3.children.filter((h4) => cnt4[h3.name + "\u0001" + h4.name]);
      const open = state.openChains.has(h3.name);
      const active = state.cat && state.cat.level === 3 && state.cat.h3 === h3.name;
      html += `<button class="tree-item ${active ? "active" : ""} ${n ? "" : "empty"}" data-h3="${esc(h3.name)}">
        <svg class="caret ${open ? "open" : ""}" data-toggle="${esc(h3.name)}" viewBox="0 0 24 24" style="visibility:${chains.length ? "visible" : "hidden"}"><path d="m9 6 6 6-6 6"/></svg>
        ${esc(h3.name)}<span class="count">${n || ""}</span></button>`;
      if (open) {
        for (const h4 of chains) {
          const a4 = state.cat && state.cat.level === 4 && state.cat.h3 === h3.name && state.cat.h4 === h4.name;
          html += `<button class="tree-item h4 ${a4 ? "active" : ""}" data-h3="${esc(h3.name)}" data-h4="${esc(h4.name)}">
            ${h4.isChain ? "链：" : ""}${esc(h4.name)}<span class="count">${cnt4[h3.name + "\u0001" + h4.name]}</span></button>`;
        }
      }
    }
  }
  $("#tree").innerHTML = html;
}

function questionItem(q) {
  const active = state.selected?.type === "q" && state.selected.id === q.id;
  const lr = q.lastReview;
  const meta = [
    `<span class="id">${esc(q.id)}</span>`,
    `<span class="${q.freq >= 2 ? "freq-hot" : ""}">出现 ${q.freq} 次</span>`,
    lr ? `<span>复习 ${esc(lr.date.slice(5))}${lr.score != null ? ` · ${lr.score}/${lr.total}` : ""}</span>` : "",
    q.points.length ? `<span>得分点 ${q.points.length}</span>` : "",
  ].join("");
  return `<button class="item ${active ? "active" : ""}" data-qid="${esc(q.id)}">
    <div class="item-title"><span class="st" title="${STATUS_LABEL[q.status] || ""}">${q.status || "·"}</span><span>${esc(q.title)}</span></div>
    <div class="item-meta">${meta}</div></button>`;
}

function renderList() {
  const list = $("#list");
  const v = state.view;
  const catName = state.cat ? (state.cat.level === 4 ? `${state.cat.h3} · ${state.cat.h4}` : state.cat.h3) : "";
  $("#sortSel").value = state.sort;
  $("#sortSel").style.display = v === "all" ? "" : "none";
  $("#copyCtl").style.display = v === "all" || v === "review" ? "" : "none";
  $("#copyCount").value = String(store.get("copyCount", 10));

  if (v === "project") return renderProjectList();
  if (v === "cards") return renderCardList();

  if (v === "posts") {
    const kw = state.search.trim().toLowerCase();
    const posts = [...state.lib.posts].reverse().filter((p) => !kw || p.title.toLowerCase().includes(kw));
    $("#listTitle").textContent = "按帖子";
    $("#listSub").textContent = `${posts.length} 篇，最新在前`;
    state.listIds = posts.map((p) => ({ type: "post", index: p.index }));
    list.innerHTML = posts.length
      ? posts
          .map((p) => {
            const n = p.sections.reduce((s, sec) => s + sec.items.length, 0);
            const active = state.selected?.type === "post" && state.selected.index === p.index;
            return `<button class="item ${active ? "active" : ""}" data-post="${p.index}">
              <div class="item-title"><span>${esc(p.name)}</span></div>
              <div class="item-meta" style="padding-left:0"><span>${esc(p.date)}</span><span>${n} 问</span><span>${p.sections.filter((s) => s.name).length || ""}${p.sections.filter((s) => s.name).length ? " 个小节" : ""}</span></div></button>`;
          })
          .join("")
      : `<div class="empty-state">没有匹配的帖子</div>`;
    return;
  }

  const qs = filteredQuestions();
  if (v === "review") {
    const groups = reviewGroups(qs);
    const total = groups.reduce((n, g) => n + g.items.length, 0);
    $("#listTitle").textContent = "复习队列";
    $("#listSub").textContent = `${total} 道 · 高频 → ❌ → 🟡，组内最久未复习在前${catName ? " · " + catName : ""}`;
    state.listIds = groups.flatMap((g) => g.items.map((q) => ({ type: "q", id: q.id })));
    state.reviewGroups = groups;
    list.innerHTML = total
      ? groups
          .map(
            (g, gi) =>
              `<div class="group-head"><span>${esc(g.name)} · ${g.items.length}</span><button class="group-copy" data-copy-group="${gi}" title="把这一组全部题目复制成复习指令">复制本组</button></div>` +
              g.items.map(questionItem).join("")
          )
          .join("")
      : `<div class="empty-state">没有需要复习的题 🎉</div>`;
    return;
  }

  const sorted = sortQuestions(qs);
  $("#listTitle").textContent = catName || "全部题目";
  const filters = [];
  if (state.statuses.size) filters.push([...state.statuses].join(""));
  if (state.highFreq) filters.push("高频");
  if (state.search.trim()) filters.push(`“${state.search.trim()}”`);
  $("#listSub").textContent = `${sorted.length} 道${filters.length ? " · 筛选：" + filters.join(" · ") : ""}`;
  state.listIds = sorted.map((q) => ({ type: "q", id: q.id }));

  // 按知识点顺序时，显示链分组标题
  if (state.sort === "order") {
    let html = "", last = null;
    for (const q of sorted) {
      const g = [q.h3, q.h4].filter(Boolean).join(" · ");
      if (g !== last) {
        html += `<div class="group-head">${esc(g)}</div>`;
        last = g;
      }
      html += questionItem(q);
    }
    list.innerHTML = html || `<div class="empty-state">没有匹配的题目</div>`;
  } else {
    list.innerHTML = sorted.map(questionItem).join("") || `<div class="empty-state">没有匹配的题目</div>`;
  }
}

function renderDetail() {
  const el = $("#detail");
  if (state.view === "stats") {
    el.innerHTML = statsView();
    $("#detailPane").scrollTop = 0;
    const hm = el.querySelector(".hm-scroll"); // 热力图默认显示最近的日子
    if (hm) hm.scrollLeft = hm.scrollWidth;
    return;
  }
  if (state.view === "cards") {
    el.classList.remove("recite");
    el.innerHTML = cardView();
    return;
  }
  if (state.view === "project") {
    const proj = currentProject();
    const item = projItem();
    el.classList.toggle("recite", state.recite);
    el.innerHTML = proj && item ? renderProjectPage(proj, item, projLayerIndex(item), state.recite, state.projWide) : welcomeView();
    decorateOutline(el);
    document.querySelector(".layout").classList.toggle("wide", !!(state.projWide && item?.layers[0]?.kind === "html"));
    return;
  }
  el.classList.remove("recite");
  const sel = state.selected;
  if (sel?.type === "q" && state.lib.byId.has(sel.id)) el.innerHTML = questionView(state.lib.byId.get(sel.id));
  else if (sel?.type === "post" && state.lib.posts[sel.index]) el.innerHTML = postView(state.lib.posts[sel.index]);
  else el.innerHTML = welcomeView();
}

function welcomeView() {
  return `<div class="detail"><div class="empty-state" style="padding-top:80px">
    <div style="font-size:16px;color:var(--text-2);margin-bottom:8px">从左侧列表选择一道题或一篇帖子</div>
    <div>快捷键：<code>↑</code> <code>↓</code> 切换题目 · <code>/</code> 搜索 · <code>R</code> 背诵模式 · <code>Space</code> 显示答案 · <code>-</code> <code>=</code> <code>0</code> 调字号</div>
  </div></div>`;
}

function statusBadge(s) {
  return `<span class="badge status" style="--dot:${statusColor(s)}">${s} ${STATUS_LABEL[s] || "未知状态"}</span>`;
}

// 真题里的「项目」字段：提到的项目名变成跳转链接
function projectBadgeText(text) {
  let html = esc(text);
  for (const p of state.projectList) {
    const re = new RegExp(p.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
    html = html.replace(re, (m) => `<a href="#proj/${encodeURIComponent(p.id)}/">${m}</a>`);
  }
  return html;
}

function questionView(q) {
  const lib = state.lib;
  const chain = lib.questions.filter((x) => x.h3 === q.h3 && x.h4 === q.h4);
  const pos = chain.indexOf(q);
  const prev = chain[pos - 1], next = chain[pos + 1];
  const hidden = state.recite && !state.revealed.has(q.id) && q.answer;

  const back = state.backToPost != null && lib.posts[state.backToPost]
    ? `<a data-post-link="${state.backToPost}">← 返回帖子：${esc(lib.posts[state.backToPost].name)}</a> <span>·</span> `
    : "";
  const crumbs = `<div class="crumbs">${back}${q.path.map((p, i) => (i ? "<span>›</span>" : "") + `<span>${esc(p)}</span>`).join("")}</div>`;

  const asks = q.asks.length
    ? `<div class="card"><h3>原帖问法（${q.freq} 篇帖子）</h3><ul class="asks">${q.asks
        .map((a) => `<li>${esc(a.ask)}<a class="post-link" data-post-link="${a.post}">— ${esc(lib.posts[a.post].date)} ${esc(lib.posts[a.post].name)}</a></li>`)
        .join("")}</ul></div>`
    : "";
  const variants = q.variants.length
    ? `<div class="card"><h3>原问法汇总</h3><ul>${q.variants.map((v) => `<li>${inline(v)}</li>`).join("")}</ul></div>`
    : "";
  const pstats = q.points.length ? srs.pointStats(q) : [];
  const points = q.points.length
    ? `<div class="card"><h3>得分点（${q.points.length}）<span style="font-weight:400;color:var(--text-3)">复习时只考这些，全中 ✅，过半 🟡，不到一半 ❌</span></h3><ol class="points">${q.points
        .map((p, i) => {
          const s = pstats[i];
          const cls = !s.tries ? "" : s.hit === s.tries ? "good" : s.hit / s.tries < 0.5 ? "bad" : "mid";
          const hist = s.tries ? `<span class="pt-hist ${cls}" title="答出 ${s.hit}，漏 ${s.miss}，错 ${s.wrong}">${s.hit}/${s.tries}</span>` : "";
          return `<li><span>${inline(p)}</span>${hist}</li>`;
        })
        .join("")}</ol></div>`
    : "";
  const reviews = q.reviews.length
    ? `<div class="card"><h3>复习记录</h3><table class="reviews">${q.reviews
        .map((r) => {
          const ratio = r.score != null && r.total ? r.score / r.total : null;
          const color = ratio == null ? "var(--text-2)" : ratio >= 1 ? "var(--st-good)" : ratio >= 0.5 ? "var(--st-warn)" : "var(--st-crit)";
          return `<tr><td class="date">${esc(r.date)}</td><td class="score" style="color:${color}">${r.score != null ? `${r.score}/${r.total}` : ""}</td><td>${inline(r.note)}</td></tr>`;
        })
        .join("")}</table></div>`
    : "";
  const extra = q.extra.length ? `<div class="card md">${render(q.extra.join("\n"))}</div>` : "";
  const answer = q.answer
    ? hidden
      ? `<div class="card answer-card"><div class="answer-hidden">背诵模式：先自己回忆${q.points.length ? "得分点" : "答案"}，再展开核对
          <button class="btn primary" data-reveal="${esc(q.id)}">显示答案（Space）</button></div></div>`
      : `<div class="card answer-card"><h3>答案</h3><div class="md">${render(q.answer)}</div></div>`
    : `<div class="card"><h3>答案</h3><div style="color:var(--text-3)">${q.status === "📝" ? "手撕题，不作答" : "还没有答案"}</div></div>`;

  const chainNav = chain.length > 1
    ? `<div class="chain-nav">
        ${prev ? `<button data-qid="${esc(prev.id)}"><small>← 上一问（追问链 ${pos}/${chain.length}）</small><span>${esc(prev.title)}</span></button>` : "<span style='flex:1'></span>"}
        ${next ? `<button class="next" data-qid="${esc(next.id)}"><small>下一问（追问链 ${pos + 2}/${chain.length}）→</small><span>${esc(next.title)}</span></button>` : "<span style='flex:1'></span>"}
      </div>`
    : "";

  return `<div class="detail">
    ${crumbs}
    <div class="q-head">
      <h1>${esc(q.title)}</h1>
      <div class="badges">
        <span class="badge id" data-copy="${esc(q.id)}" title="点击复制题号">${esc(q.id)}</span>
        ${statusBadge(q.status)}
        <span class="badge">${q.freq >= 2 ? "🔥 " : ""}出现 ${q.freq} 次</span>
        ${q.lastReview ? `<span class="badge">上次复习 ${esc(q.lastReview.date)}</span>` : ""}
        ${q.project ? `<span class="badge" title="项目关联：「无」表示项目里没做过，面试时别说做过">${/^无/.test(q.project) ? "⚠️ " : "🧩 "}${projectBadgeText(q.project)}</span>` : ""}
        <span class="badge" title="在 Markdown 文件中的行号">第 ${q.line} 行</span>
      </div>
    </div>
    <div class="toolbar">
      <label class="switch"><input type="checkbox" data-recite ${state.recite ? "checked" : ""}><span>背诵模式（隐藏答案，R）</span></label>
    </div>
    ${points}${answer}${asks}${variants}${reviews}${extra}${chainNav}
  </div>`;
}

function postView(p) {
  const lib = state.lib;
  const allIds = new Set(p.sections.flatMap((s) => s.items.flatMap((i) => i.ids)));
  const c = countStatus([...allIds].map((id) => lib.byId.get(id)).filter(Boolean));
  const sections = p.sections
    .map(
      (sec) => `<div class="post-section">
      ${sec.name ? `<h2>${esc(sec.name)}</h2>` : ""}
      ${sec.intro.length ? `<div class="md"><blockquote>${render(sec.intro.join("\n"))}</blockquote></div>` : ""}
      ${sec.items
        .map(
          (it) => `<div class="post-q"><span class="no">${it.no}.</span><span>${esc(it.ask)}</span>
          <div class="qlinks">${it.ids
            .map((id) => {
              const q = lib.byId.get(id);
              if (!q) return `<span class="qlink missing">${esc(id)}（不存在）</span>`;
              return `<button class="qlink" data-qid="${esc(id)}" data-from-post="${p.index}"><span>${q.status}</span><span class="id">${esc(id)}</span><span class="t">${esc(q.title)}</span></button>`;
            })
            .join("")}</div></div>`
        )
        .join("")}
    </div>`
    )
    .join("");
  return `<div class="detail">
    <div class="crumbs"><span>按帖子</span><span>›</span><span>${esc(p.date)}</span></div>
    <div class="q-head"><h1>${esc(p.name)}</h1>
      <div class="badges">
        <span class="badge">${esc(p.date)}</span>
        <span class="badge">${p.sections.reduce((n, s) => n + s.items.length, 0)} 问 · 关联 ${allIds.size} 道题</span>
        ${STATUS_ORDER.filter((s) => c[s]).map((s) => `<span class="badge" title="${STATUS_LABEL[s]}">${s} ${c[s]}</span>`).join("")}
        ${p.link ? `<a class="badge" href="${esc(p.link)}" target="_blank" rel="noopener noreferrer">打开原帖 ↗</a>` : ""}
      </div>
    </div>
    ${p.notes.length ? `<div class="md"><blockquote>${render(p.notes.join("\n"))}</blockquote></div>` : ""}
    ${sections}
    ${p.summary ? `<div class="card"><h3>小结</h3><div class="md">${render(p.summary)}</div></div>` : ""}
  </div>`;
}

function libraryStatsView() {
  const { questions, posts, checks, tree, preamble } = state.lib;
  const c = countStatus(questions);
  const reviewed = questions.filter((q) => q.reviews.length);
  const noPoints = questions.filter((q) => ["✅", "🟡", "❌"].includes(q.status) && !q.points.length);
  const hot = questions.filter((q) => q.freq >= 2).sort((a, b) => b.freq - a.freq || a.line - b.line);
  const scorable = questions.filter((q) => q.status !== "📝").length;
  const solid = c["✅"] || 0;

  const statuses = STATUS_ORDER.filter((s) => c[s]);
  const legend = `<div class="legend">${statuses.map((s) => `<span><i style="background:${statusColor(s)}"></i>${s} ${STATUS_LABEL[s]}</span>`).join("")}</div>`;

  // 每个小类一行：堆叠条 + 各状态数量（行本身就是表格视图）
  const rows = [];
  for (const h2 of tree)
    for (const h3 of h2.children) {
      const qs = questions.filter((q) => q.h3 === h3.name);
      if (qs.length) rows.push({ name: h3.name, group: h2.name, qs, c: countStatus(qs) });
    }
  const max = Math.max(...rows.map((r) => r.qs.length));
  const barRows = rows
    .map((r) => {
      const segs = statuses
        .filter((s) => r.c[s])
        .map((s) => `<span class="seg" style="flex:${r.c[s]} 0 0;background:${statusColor(s)}" data-tip="${esc(r.name)} · ${s} ${STATUS_LABEL[s]}：${r.c[s]} 道（${Math.round((r.c[s] / r.qs.length) * 100)}%）"></span>`)
        .join("");
      return `<tr class="clickable" data-cat-h3="${esc(r.name)}">
        <td>${esc(r.name)}</td>
        <td class="bar-cell"><div class="stack" style="width:${(r.qs.length / max) * 100}%">${segs}</div></td>
        <td class="num">${r.qs.length}</td>
        ${statuses.map((s) => `<td class="num">${r.c[s] || "–"}</td>`).join("")}
      </tr>`;
    })
    .join("");

  // 复习记录按日期汇总
  const byDate = {};
  for (const q of questions)
    for (const r of q.reviews) {
      if (!r.date) continue;
      const d = (byDate[r.date] ||= { n: 0, got: 0, total: 0, full: 0 });
      d.n++;
      if (r.score != null && r.total) {
        d.got += r.score;
        d.total += r.total;
        if (r.score >= r.total) d.full++;
      }
    }
  const dates = Object.keys(byDate).sort().reverse();

  const reviewTable = dates.length
    ? `<table class="data-table"><thead><tr><th>日期</th><th class="num">复习题数</th><th class="num">得分率</th><th class="num">全中</th></tr></thead><tbody>${dates
        .map((d) => `<tr><td>${d}</td><td class="num">${byDate[d].n}</td><td class="num">${byDate[d].total ? Math.round((byDate[d].got / byDate[d].total) * 100) + "%" : "–"}</td><td class="num">${byDate[d].full}</td></tr>`)
        .join("")}</tbody></table>`
    : `<div class="section-sub">还没有复习记录。</div>`;

  const hotTable = hot.length
    ? `<table class="data-table"><thead><tr><th>题号</th><th>题目</th><th>状态</th><th class="num">出现</th></tr></thead><tbody>${hot
        .map((q) => `<tr class="clickable" data-qid-row="${esc(q.id)}" style="cursor:pointer"><td><code>${esc(q.id)}</code></td><td>${esc(q.title)}</td><td>${q.status} ${STATUS_LABEL[q.status] || ""}</td><td class="num">${q.freq}</td></tr>`)
        .join("")}</tbody></table>`
    : `<div class="section-sub">暂无出现 2 次以上的题。</div>`;

  const weak = weakPoints();
  const weakTable = weak.length
    ? `<table class="data-table"><thead><tr><th>题号</th><th>得分点</th><th class="num">漏</th><th class="num">错</th><th class="num">答出 / 考过</th></tr></thead><tbody>${weak
        .slice(0, 30)
        .map((w) => `<tr class="clickable" data-qid-row="${esc(w.q.id)}" style="cursor:pointer"><td><code>${esc(w.q.id)}</code></td><td>${srs.CIRCLED[w.i] || w.i + 1} ${inline(w.q.points[w.i])}</td><td class="num">${w.miss || "–"}</td><td class="num">${w.wrong || "–"}</td><td class="num">${w.hit}/${w.tries}</td></tr>`)
        .join("")}</tbody></table>`
    : `<div class="section-sub">还没有逐条记录。用「卡片复习」做几题后，这里会列出最常漏、最常错的得分点。</div>`;

  const checkHtml = checks.length
    ? `<ul class="checks">${checks.map((x) => `<li>${esc(x)}</li>`).join("")}</ul>`
    : `<div class="ok">✓ 全部通过：题号无重复，帖子引用全部有效，「出现 N 次」与按帖子统计一致。</div>`;

  return `<div class="detail" style="max-width:1100px">
    ${statsTabs()}
    <div class="tiles">
      <div class="tile"><div class="l">题目</div><div class="v">${questions.length}</div><div class="s">来自 ${posts.length} 篇帖子</div></div>
      <div class="tile"><div class="l">✅ 已掌握</div><div class="v">${solid}</div><div class="s">占可作答题 ${scorable ? Math.round((solid / scorable) * 100) : 0}%</div></div>
      <div class="tile"><div class="l">❌ + 🟡 待巩固</div><div class="v">${(c["❌"] || 0) + (c["🟡"] || 0)}</div><div class="s">❌ ${c["❌"] || 0} · 🟡 ${c["🟡"] || 0}</div></div>
      <div class="tile"><div class="l">🔥 高频题</div><div class="v">${hot.length}</div><div class="s">出现 ≥ 2 次</div></div>
      <div class="tile"><div class="l">待补得分点</div><div class="v">${noPoints.length}</div><div class="s">已批改但还没有得分点</div></div>
      <div class="tile"><div class="l">已复习过</div><div class="v">${reviewed.length}</div><div class="s">共 ${dates.length} 天有复习</div></div>
    </div>

    <h2 class="section-title">一致性检查</h2>
    <p class="section-sub">每次刷新都会重新核对两份 Markdown；AI 写错格式或漏改次数时会出现在这里。</p>
    <div class="card">${checkHtml}</div>

    <h2 class="section-title">各知识点掌握情况</h2>
    <p class="section-sub">条长 = 题目数；点击一行可跳到该知识点的题目列表。</p>
    ${legend}
    <div class="table-wrap"><table class="data-table bar-table"><thead><tr><th>知识点</th><th>状态分布</th><th class="num">题数</th>${statuses
      .map((s) => `<th class="num" title="${STATUS_LABEL[s]}">${s}</th>`)
      .join("")}</tr></thead><tbody>${barRows}</tbody></table></div>

    <h2 class="section-title">高频题</h2>
    <p class="section-sub">出现次数由「按帖子」里的引用自动统计。</p>
    ${hotTable}

    <h2 class="section-title">最常漏的得分点</h2>
    <p class="section-sub">来自卡片复习的逐条记录（以及全中的记录），按漏 + 错的比例排序，最多 30 条。</p>
    ${weakTable}

    <h2 class="section-title">复习记录</h2>
    ${reviewTable}

    ${preamble ? `<h2 class="section-title">笔记约定</h2><div class="card md">${render(preamble)}</div>` : ""}
  </div>`;
}

// ---------- 卡片复习 ----------
const CARD_NEW_LIMITS = [5, 10, 20, 0];
const cardNewLimit = () => store.get("cardNewLimit", 10);

function saveCard() {
  store.set("cardSession", state.card);
}

function todayDeck() {
  const deck = srs.buildDeck(state.lib.questions);
  const limit = cardNewLimit();
  return { ...deck, freshPicked: limit ? deck.fresh.slice(0, limit) : deck.fresh };
}

function startCards(qs, scope) {
  const list = qs.filter(srs.isCardable);
  if (!list.length) return toast("这些题里没有可以做卡片的题（需要已批改且有得分点）");
  state.card = { queue: list.map((q) => q.id), idx: 0, phase: "front", marks: [], results: [], scope, date: srs.todayStr() };
  saveCard();
  recheckKeys();
  if (state.view !== "cards") {
    state.view = "cards";
    renderViews();
  }
  renderList();
  renderDetail();
  $("#detailPane").scrollTop = 0;
}

function endCards() {
  state.card = null;
  saveCard();
  renderViews();
  renderList();
  renderDetail();
}

// 题库里已经没有的题（被删、改了题号、或恢复了旧版 Markdown）从进行中的一轮里去掉；剩不下就结束这一轮
function pruneCardSession() {
  const c = state.card;
  if (!c || c.phase === "done") return;
  const rest = c.queue.slice(c.idx).filter((id) => state.lib.byId.has(id));
  if (rest.length === c.queue.length - c.idx) return;
  c.queue = [...c.queue.slice(0, c.idx), ...rest];
  if (!rest.length) {
    if (c.results.length) c.phase = "done";
    else state.card = null;
  } else if (c.phase !== "front") {
    c.phase = "front";
    c.marks = [];
  }
  saveCard();
}

const cardQuestion = () => (state.card && state.card.phase !== "done" ? state.lib.byId.get(state.card.queue[state.card.idx]) : null);

function goToCard(idx) {
  const c = state.card;
  if (!c) return;
  stopMic();
  c.idx = idx;
  c.phase = idx >= c.queue.length ? "done" : "front";
  c.marks = [];
  c.answer = "";
  c.grade = null;
  saveCard();
  renderList();
  renderDetail();
  $("#detailPane").scrollTop = 0;
  document.querySelector("#list .item.active")?.scrollIntoView({ block: "nearest" });
}

// 跳到下一道还没做过的题；都做过了就进入小结
function nextCard() {
  const c = state.card;
  const done = new Set(c.results.map((r) => r.id));
  let i = c.idx + 1;
  while (i < c.queue.length && done.has(c.queue[i])) i++;
  if (i >= c.queue.length) {
    const left = c.queue.findIndex((id) => !done.has(id));
    i = left < 0 ? c.queue.length : left;
  }
  goToCard(i);
}

function revealCard() {
  const q = cardQuestion();
  if (!q || state.card.phase !== "front") return;
  stopMic();
  state.card.phase = "back";
  state.card.marks = q.points.map(() => "miss");
  saveCard();
  renderDetail();
}

// ---- 作答：输入框 + 语音识别 + DeepSeek 判分 ----
// 语音识别两条路：配了阿里云百炼 key 就用 fun-asr-realtime（带这道题的题目和得分点作上下文，
// 浏览器把 16k PCM 分块推给本地服务转发，边说边出字）；没配就退回浏览器自带的 Web Speech。
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
const mic = { rec: null, on: false, cloud: null, finishing: null };
const canMic = () => state.asrStatus?.configured || !!SpeechRec;

function setAnswer(text) {
  state.card.answer = text;
  saveCard();
}

function appendAnswer(piece) {
  piece = piece.trim();
  if (!piece) return;
  const ta = $("#cardAnswer");
  const cur = ta ? ta.value : state.card.answer || "";
  const next = cur + (cur && !/[\s，。,.]$/.test(cur) ? "，" : "") + piece;
  if (ta) ta.value = next;
  setAnswer(next);
}

function setInterim(text) {
  const it = $("#cardInterim");
  if (it) it.textContent = text;
}

function micUI() {
  const b = $("#micBtn");
  if (b) {
    b.classList.toggle("rec", mic.on);
    b.lastElementChild.textContent = mic.on ? "停止录音（M）" : "语音输入（M）";
  }
  if (!mic.on && !mic.finishing) setInterim("");
}

const MIC_DENIED = "麦克风权限被拒绝：打开 edge://settings/content/microphone，把 127.0.0.1 加到允许列表";

function startMic() {
  if (mic.on || mic.finishing) return;
  if (state.asrStatus?.configured) return startCloudMic();
  if (!SpeechRec) return toast("这个浏览器不支持语音识别；可以在 secrets.json 里配置阿里云百炼 key 改用云端识别");
  startWebSpeech();
}

// Float32 [-1, 1] → 16bit 小端 PCM
function toPcm16(chunks) {
  const n = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Int16Array(n);
  let o = 0;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i++) {
      const v = Math.max(-1, Math.min(1, c[i]));
      out[o++] = v < 0 ? v * 0x8000 : v * 0x7fff;
    }
  }
  return out.buffer;
}

async function startCloudMic() {
  const q = cardQuestion();
  if (!q) return;
  const cl = { qid: q.id, idx: state.card.idx, id: null, pending: [], chain: Promise.resolve(), error: "", text: "" };
  mic.cloud = cl;
  mic.on = true;
  micUI();
  setInterim("正在连接识别服务…");
  try {
    // 先开麦克风、开始缓存音频，再去建识别会话，连接期间说的话不会丢
    cl.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
    cl.ctx = new AudioContext({ sampleRate: 16000 });
    const src = cl.ctx.createMediaStreamSource(cl.stream);
    cl.node = cl.ctx.createScriptProcessor(4096, 1, 1);
    cl.node.onaudioprocess = (e) => cl.pending.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    src.connect(cl.node);
    cl.node.connect(cl.ctx.destination);
    if (mic.cloud !== cl) throw new Error("cancelled");
    cl.id = (await postJSON("/api/asr/start", { title: q.title, points: q.points })).id;
    if (mic.cloud !== cl || !mic.on) {
      postJSON("/api/asr/cancel", { id: cl.id }).catch(() => {});
      return;
    }
    setInterim("正在听…");
    cl.timer = setInterval(() => flushCloud(cl), 300);
  } catch (err) {
    releaseCloud(cl);
    if (mic.cloud !== cl || err.message === "cancelled") return;
    mic.cloud = null;
    mic.on = false;
    micUI();
    const name = err.name || "";
    toast(name === "NotAllowedError" ? MIC_DENIED : name === "NotFoundError" ? "没有检测到麦克风" : `无法开始云端识别：${err.message}`);
  }
}

function flushCloud(cl) {
  if (!cl.id || !cl.pending.length) return cl.chain;
  const body = toPcm16(cl.pending.splice(0));
  cl.chain = cl.chain.then(async () => {
    if (cl.error) return;
    try {
      const res = await fetch(`/api/asr/chunk?id=${encodeURIComponent(cl.id)}`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream", "X-OfferLib": "1" },
        body,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      cl.text = data.text || "";
      if (mic.cloud === cl && mic.on) setInterim(cl.text || "正在听…");
    } catch (e) {
      cl.error = e.message;
    }
  });
  return cl.chain;
}

function releaseCloud(cl) {
  clearInterval(cl.timer);
  try {
    cl.node?.disconnect();
    cl.stream?.getTracks().forEach((t) => t.stop());
    cl.ctx?.close();
  } catch {
    /* 已经释放 */
  }
}

// 停止云端录音：推完剩余音频、取最终文字；还是同一张卡的正面才写进回答框
async function stopCloudMic() {
  const cl = mic.cloud;
  mic.cloud = null;
  if (!cl) return;
  clearInterval(cl.timer);
  cl.node && (cl.node.onaudioprocess = null);
  releaseCloud(cl);
  if (!cl.id) return; // 会话还没建好就停了，startCloudMic 会自己取消
  setInterim("识别收尾中…");
  await flushCloud(cl);
  let text = "";
  try {
    if (cl.error) throw new Error(cl.error);
    text = (await postJSON("/api/asr/stop", { id: cl.id })).text || "";
  } catch (e) {
    postJSON("/api/asr/cancel", { id: cl.id }).catch(() => {});
    toast(`云端识别失败：${e.message}${cl.text ? "（已保留实时结果）" : ""}`);
    text = cl.text;
  }
  const c = state.card;
  if (c && c.phase === "front" && c.idx === cl.idx && cardQuestion()?.id === cl.qid) appendAnswer(text);
}

function startWebSpeech() {
  const rec = new SpeechRec();
  rec.lang = "zh-CN";
  rec.continuous = true;
  rec.interimResults = true;
  rec.onresult = (e) => {
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) appendAnswer(r[0].transcript);
      else interim += r[0].transcript;
    }
    setInterim(interim);
  };
  rec.onerror = (e) => {
    if (e.error === "no-speech" || e.error === "aborted") return;
    const msg = { "not-allowed": MIC_DENIED, "audio-capture": "没有检测到麦克风", network: "语音识别服务连不上（需要联网）" }[e.error];
    toast(msg || `语音识别出错：${e.error}`);
    mic.on = false;
    micUI();
  };
  // 停顿太久浏览器会自动结束识别；还在录音状态就自动续上
  rec.onend = () => {
    if (mic.on && mic.rec === rec) {
      try {
        rec.start();
        return;
      } catch {
        mic.on = false;
      }
    }
    micUI();
  };
  mic.rec = rec;
  mic.on = true;
  try {
    rec.start();
  } catch (err) {
    mic.on = false;
    toast(`无法开始录音：${err.message}`);
  }
  micUI();
}

// 返回一个 Promise：云端识别要等最终文字回来（判分前需要 await）
function stopMic() {
  if (mic.finishing) return mic.finishing;
  if (!mic.on) return Promise.resolve();
  mic.on = false;
  if (mic.cloud) {
    mic.finishing = stopCloudMic().finally(() => {
      mic.finishing = null;
      micUI();
    });
    micUI();
    return mic.finishing;
  }
  try {
    mic.rec?.stop();
  } catch {
    /* 已经停了 */
  }
  micUI();
  return Promise.resolve();
}

const toggleMic = () => (mic.on ? stopMic() : startMic());

// 重新查 DeepSeek / 语音识别的配置状态（服务重启的空档里加载页面会误判成未配置）
async function recheckKeys(announce = false) {
  await Promise.all([loadGradeStatus(), loadAsrStatus()]);
  if (state.view === "cards") renderDetail();
  if (announce) toast(state.gradeStatus?.configured ? "已检测到 DeepSeek key，可以 AI 判分了" : `仍未检测到 DeepSeek key：在 ${state.gradeStatus?.secretsFile || "secrets.json"} 里填 deepseekApiKey`);
}

async function loadAsrStatus() {
  try {
    state.asrStatus = await (await fetch("/api/asr/status", { cache: "no-store" })).json();
  } catch {
    state.asrStatus = { configured: false };
  }
}

async function loadGradeStatus() {
  try {
    state.gradeStatus = await (await fetch("/api/grade/status", { cache: "no-store" })).json();
  } catch {
    state.gradeStatus = { configured: false };
  }
}

async function gradeCard() {
  const c = state.card;
  const q = cardQuestion();
  if (!q || c.phase !== "front" || state.cardGrading) return;
  state.cardGrading = true; // 先占住，等录音收尾期间不会重复触发
  const ta = $("#cardAnswer");
  if (ta) setAnswer(ta.value);
  await stopMic();
  if (state.card !== c || cardQuestion() !== q || c.phase !== "front") {
    state.cardGrading = false;
    return;
  }
  const answer = (c.answer || "").trim();
  if (!answer) {
    state.cardGrading = false;
    return toast("先说或打出你的回答，再让 AI 判分；不想作答就直接翻面（Space）");
  }
  renderDetail();
  try {
    const res = await fetch("/api/grade", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OfferLib": "1" },
      body: JSON.stringify({ id: q.id, title: q.title, points: q.points, answer }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    if (state.card !== c || cardQuestion() !== q) return; // 判分期间换了题
    c.grade = data;
    c.phase = "back";
    c.marks = data.points.map((p) => p.verdict);
    saveCard();
  } catch (e) {
    toast(`AI 判分失败：${e.message}`);
  } finally {
    state.cardGrading = false;
    renderDetail();
  }
}

function toggleMark(i, kind) {
  const c = state.card;
  if (c?.phase !== "back" || i >= c.marks.length) return;
  c.marks[i] = c.marks[i] === kind ? "miss" : kind;
  saveCard();
  renderDetail();
}

async function postJSON(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-OfferLib": "1" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function submitCard({ allHit = false } = {}) {
  const c = state.card;
  const q = cardQuestion();
  if (!q || c.phase !== "back" || state.cardBusy) return;
  if (allHit) c.marks = q.points.map(() => "hit");
  const score = c.marks.filter((m) => m === "hit").length;
  const to = srs.nextStatus(q.status, score, q.points.length);
  const line = srs.reviewLine(srs.todayStr(), c.marks, q.points, q.status, to);
  state.cardBusy = true;
  try {
    await postJSON("/api/review", { id: q.id, line, points: q.points.length, expectStatus: q.status, status: to });
    c.results.push({ id: q.id, score, total: q.points.length, from: q.status, to, line, marks: [...c.marks], answer: c.answer || "", grade: c.grade || null });
    saveCard();
    await load({ silent: true, quiet: true });
    nextCard();
    loadSyncStatus();
  } catch (e) {
    toast(`没有写入：${e.message}`);
  } finally {
    state.cardBusy = false;
  }
}

function skipCard() {
  const c = state.card;
  if (!c || c.phase === "done") return;
  // 跳过的题挪到队尾，这一轮最后再做
  const [id] = c.queue.splice(c.idx, 1);
  c.queue.push(id);
  c.idx -= 1;
  nextCard();
}

async function undoCard() {
  const c = state.card;
  const last = c?.results[c.results.length - 1];
  if (!last || state.cardBusy) return;
  state.cardBusy = true;
  try {
    await postJSON("/api/review/undo", { id: last.id, line: last.line, prevStatus: last.from, status: last.to });
    c.results.pop();
    await load({ silent: true, quiet: true });
    c.idx = c.queue.indexOf(last.id);
    c.phase = "back";
    c.marks = last.marks;
    c.answer = last.answer || "";
    c.grade = last.grade || null;
    saveCard();
    renderList();
    renderDetail();
    toast(`已撤销 ${last.id} 的这次记录`);
    loadSyncStatus();
  } catch (e) {
    toast(`撤销失败：${e.message}`);
  } finally {
    state.cardBusy = false;
  }
}

function dueText(q) {
  const s = srs.schedule(q.reviews);
  if (s.isNew) return "新题";
  const d = srs.daysBetween(s.due, srs.todayStr());
  return d > 0 ? `逾期 ${d} 天` : d === 0 ? "今天到期" : `${-d} 天后到期`;
}

function cardItem(q, { idx = null, mark = "" } = {}) {
  const c = state.card;
  const active = idx != null && c && c.phase !== "done" && c.idx === idx;
  const s = srs.schedule(q.reviews);
  return `<button class="item ${active ? "active" : ""} ${mark ? "card-" + mark : ""}" ${idx != null ? `data-card-idx="${idx}"` : `data-qid-card="${esc(q.id)}"`}>
    <div class="item-title"><span class="st">${q.status}</span><span>${esc(q.title)}</span></div>
    <div class="item-meta"><span class="id">${esc(q.id)}</span>${q.freq >= 2 ? `<span class="freq-hot">出现 ${q.freq} 次</span>` : ""}<span>${dueText(q)}</span>${s.isNew ? "" : `<span>第 ${s.level} 档</span>`}<span>得分点 ${q.points.length}</span></div></button>`;
}

function renderCardList() {
  const list = $("#list");
  const c = state.card;
  if (c) {
    const done = new Map(c.results.map((r) => [r.id, r]));
    $("#listTitle").textContent = "本轮卡片";
    $("#listSub").textContent = `${done.size} / ${c.queue.length} 已完成 · ${c.scope}`;
    state.listIds = [];
    list.innerHTML = c.queue
      .map((id, i) => {
        const q = state.lib.byId.get(id);
        if (!q) return "";
        const r = done.get(id);
        const mark = r ? (r.score >= r.total ? "full" : "done") : "";
        return cardItem(q, { idx: i, mark });
      })
      .join("");
    return;
  }
  const deck = todayDeck();
  $("#listTitle").textContent = "卡片复习";
  $("#listSub").textContent = `今天 ${deck.due.length + deck.freshPicked.length} 道 · 到期 ${deck.due.length}，新题 ${deck.freshPicked.length}`;
  state.listIds = [];
  const group = (name, qs) => (qs.length ? `<div class="group-head">${esc(name)} · ${qs.length}</div>` + qs.map((q) => cardItem(q)).join("") : "");
  list.innerHTML =
    group("今天到期", deck.due) +
    group("新题（还没用卡片或对话复习过）", deck.freshPicked) +
    group("之后到期", deck.later) ||
    `<div class="empty-state">还没有可以做卡片的题（需要已批改且有得分点）</div>`;
}

function cardView() {
  const c = state.card;
  if (!c) return cardHome();
  if (c.phase === "done") return cardSummary();
  const q = cardQuestion();
  if (!q) {
    // 题目被删掉或得分点被清空：跳过它
    setTimeout(nextCard);
    return "";
  }
  const done = c.results.length;
  const total = c.queue.length;
  const s = srs.schedule(q.reviews);
  const lr = q.lastReview;
  const head = `<div class="card-progress"><div class="bar"><i style="width:${(done / total) * 100}%"></i></div>
      <span>${done} / ${total}</span>
      ${c.results.length ? `<button class="btn small" data-card-act="undo" title="撤销上一题写入的复习记录（U）">撤销上一题</button>` : ""}
      <button class="btn small" data-card-act="end" title="结束本轮（已写入的记录保留）">结束</button></div>
    <div class="crumbs">${q.path.map((p, i) => (i ? "<span>›</span>" : "") + `<span>${esc(p)}</span>`).join("")}</div>
    <div class="q-head"><h1>${esc(q.title)}</h1>
      <div class="badges">
        <span class="badge id">${esc(q.id)}</span>${statusBadge(q.status)}
        ${q.freq >= 2 ? `<span class="badge">🔥 出现 ${q.freq} 次</span>` : ""}
        <span class="badge">${dueText(q)}${s.isNew ? "" : ` · 第 ${s.level} 档`}</span>
        ${lr ? `<span class="badge">上次 ${esc(lr.date)}${lr.score != null ? ` · ${lr.score}/${lr.total}` : ""}</span>` : ""}
      </div></div>`;

  if (c.phase === "front") {
    const gs = state.gradeStatus || {};
    const busy = state.cardGrading;
    const gradeBtn = gs.configured
      ? `<button class="btn primary" data-card-act="grade" ${busy ? "disabled" : ""}>${busy ? "判分中…" : "AI 判分并翻面（Ctrl+Enter）"}</button>`
      : `<button class="btn" data-card-act="recheck" title="在 ${esc(gs.secretsFile || "secrets.json")} 里填 DeepSeek API key 后可用；点一下重新检查">AI 判分（未配置 key，点此重新检查）</button>`;
    return `<div class="detail card-mode">${head}
      <div class="card flash-card front">
        <div class="pt-dots">${q.points.map(() => "<i></i>").join("")}</div>
        <div class="front-n">这道题有 <b>${q.points.length}</b> 个得分点</div>
        <div class="front-tip">可以只在脑子里答完直接翻面；也可以说出来或打出来，让 AI 先帮你勾</div>
        <div class="answer-box">
          <textarea id="cardAnswer" rows="5" placeholder="你的回答（可选）：按 M 开始语音输入，或直接打字…" ${busy ? "disabled" : ""}>${esc(c.answer || "")}</textarea>
          <div class="interim" id="cardInterim"></div>
          <div class="ab-actions">
            ${canMic() ? `<button class="btn mic ${mic.on ? "rec" : ""}" id="micBtn" data-card-act="mic"><i></i><span>${mic.on ? "停止录音（M）" : "语音输入（M）"}</span></button>` : ""}
            <span class="grow"></span>
            <button class="btn" data-card-act="reveal">直接翻面（Space）</button>
            ${gradeBtn}
          </div>
        </div>
        <div class="card-keys"><code>M</code> 语音 · <code>Ctrl</code>+<code>Enter</code> AI 判分 · <code>Space</code> 直接翻面 · <code>S</code> 跳过 · <code>Esc</code> 离开输入框</div>
      </div></div>`;
  }

  const stats = srs.pointStats(q);
  const score = c.marks.filter((m) => m === "hit").length;
  const n = q.points.length;
  const to = srs.nextStatus(q.status, score, n);
  const sim = srs.schedule([...q.reviews, { date: srs.todayStr(), score, total: n }]);
  const rows = q.points
    .map((p, i) => {
      const m = c.marks[i];
      const st = stats[i];
      const hist = st.tries ? `<span class="cp-hist" title="历史：答出 ${st.hit}，漏 ${st.miss}，错 ${st.wrong}">历史 ${st.hit}/${st.tries}</span>` : "";
      const g = c.grade?.points[i];
      const VERDICT = { hit: "答出", miss: "漏", wrong: "答错" };
      const ai = g
        ? `<div class="cp-ai ${g.verdict}"><b>AI：${VERDICT[g.verdict]}</b>${g.reason ? ` · ${esc(g.reason)}` : ""}${g.evidence ? `<span class="ev">“${esc(g.evidence)}”</span>` : ""}</div>`
        : "";
      return `<div class="cp-row ${m}" data-mark="${i}" role="checkbox" aria-checked="${m === "hit"}">
        <span class="cp-box">${m === "hit" ? "✓" : m === "wrong" ? "✗" : i + 1}</span>
        <span class="cp-text">${inline(p)}${ai}</span>${hist}
        <button class="cp-wrong" data-mark-wrong="${i}" title="说了但说错了（Shift + ${i + 1}）">答错</button></div>`;
    })
    .join("");
  const arrow = to !== q.status ? `${q.status} → <b>${to}</b>` : `${q.status} 不变`;
  return `<div class="detail card-mode">${head}
    <div class="card flash-card back">
      <h3>${c.grade ? "AI 已预先勾选，核对后提交" : "勾选你答出来的得分点"} <span class="muted">点一行 = 答出；说了但说错点「答错」；没勾的记为漏</span></h3>
      <div class="cp-list">${rows}</div>
      <div class="cp-foot">
        <div class="cp-preview">得分 <b>${score}/${n}</b> · 状态 ${arrow} · 下次 ${esc(sim.due.slice(5))}（${sim.interval} 天后）</div>
        <button class="btn" data-card-act="skip" title="不记录，挪到本轮最后（S）">跳过</button>
        <button class="btn" data-card-act="allhit" title="全部答出并提交（A）">全中</button>
        <button class="btn primary" data-card-act="submit" ${state.cardBusy ? "disabled" : ""}>提交，下一题（Enter）</button>
      </div>
      <div class="card-keys"><code>1</code>–<code>${Math.min(n, 9)}</code> 勾选 · <code>Shift</code>+数字 答错 · <code>Enter</code> 提交 · <code>A</code> 全中 · <code>U</code> 撤销上一题</div>
    </div>
    ${c.grade || c.answer ? answerReport(c) : ""}
    ${q.answer ? `<details class="card answer-card card-answer"><summary>完整答案</summary><div class="md">${render(q.answer)}</div></details>` : ""}
  </div>`;
}

// 背面：你的回答 + AI 总评 + 识别纠正
function answerReport(c) {
  const g = c.grade;
  const fixes = g?.corrections?.length
    ? `<div class="ai-fixes"><b>识别纠正</b>${g.corrections
        .map((f) => `<span class="fix"><s>${esc(f.from)}</s> → ${esc(f.to)}${f.why ? `<small>${esc(f.why)}</small>` : ""}</span>`)
        .join("")}</div>`
    : "";
  return `<div class="card ai-report">
    ${g?.summary ? `<div class="ai-summary"><b>AI 总评</b>${esc(g.summary)}</div>` : ""}
    ${fixes}
    ${c.answer ? `<details ${g ? "" : "open"}><summary>你的回答</summary><div class="my-answer">${esc(c.answer)}</div></details>` : ""}
    ${g ? `<div class="ai-meta">${esc(g.model || "")}${g.tokens ? ` · ${g.tokens} tokens` : ""} · AI 判断只是预勾选，以你提交的为准</div>` : ""}
  </div>`;
}

function cardHome() {
  const deck = todayDeck();
  const qs = state.lib.questions;
  const cardable = qs.filter(srs.isCardable).length;
  const fc = srs.forecast(qs);
  const max = Math.max(1, ...fc.map((d) => d.n));
  const todayN = deck.due.length + deck.freshPicked.length;
  const limitSel = `<select id="cardNewLimit">${CARD_NEW_LIMITS.map((v) => `<option value="${v}" ${v === cardNewLimit() ? "selected" : ""}>${v ? `每次最多 ${v} 道新题` : "新题全部加入"}</option>`).join("")}</select>`;
  return `<div class="detail" style="max-width:900px">
    <h1 style="font-size:20px;margin:0">卡片复习</h1>
    <p class="section-sub">看题 → 自己回忆 → 翻面勾选答出的得分点 → 提交。每次提交都会在这道题下追加一行「- 复习：」并按规则更新状态，下次什么时候再考由复习记录自动推算。</p>
    <div class="tiles">
      <div class="tile"><div class="l">今天到期</div><div class="v">${deck.due.length}</div><div class="s">含逾期的</div></div>
      <div class="tile"><div class="l">新题</div><div class="v">${deck.fresh.length}</div><div class="s">还没有任何复习记录</div></div>
      <div class="tile"><div class="l">已排期</div><div class="v">${deck.later.length}</div><div class="s">还没到期</div></div>
      <div class="tile"><div class="l">可做卡片</div><div class="v">${cardable}</div><div class="s">已批改且有得分点</div></div>
    </div>
    <div class="card-start">
      ${limitSel}
      <button class="btn primary big" data-card-act="start" ${todayN ? "" : "disabled"}>开始今天的复习（${todayN} 道）</button>
    </div>
    <h2 class="section-title">未来 7 天</h2>
    <div class="forecast">${fc
      .map((d, i) => `<div class="fc-col" data-tip="${d.date}：${d.n} 道到期"><div class="fc-bar"><i style="height:${(d.n / max) * 100}%"></i></div><b>${d.n}</b><span>${i === 0 ? "今天" : d.date.slice(5)}</span></div>`)
      .join("")}</div>
    <h2 class="section-title">排期规则</h2>
    <div class="card"><ul>
      <li>间隔按档位递增：${srs.INTERVALS.map((d, i) => `第 ${i} 档 ${d} 天`).join("、")}。</li>
      <li>全中升一档；得分不到一半回到第 0 档；其余档位不变。Claude 对话里写的复习记录同样计入。</li>
      <li>顺序：高频（出现 ≥ 2 次）→ ❌ → 🟡 → ✅，同组里到期早的在前。</li>
      <li>状态按这一次的结果定，可升可降：全中 ✅；中一半及以上 🟡；不到一半 ❌。</li>
      <li>想专门练某个知识点：在「全部题目」里筛选后，点列表上方的「卡片」按钮。</li>
    </ul></div>
  </div>`;
}

function cardSummary() {
  const c = state.card;
  const rows = c.results
    .map((r) => {
      const q = state.lib.byId.get(r.id);
      return `<tr class="clickable" data-qid-row="${esc(r.id)}"><td><code>${esc(r.id)}</code></td><td>${esc(q?.title || "")}</td><td class="num">${r.score}/${r.total}</td><td>${r.from === r.to ? r.to : `${r.from} → ${r.to}`}</td></tr>`;
    })
    .join("");
  const got = c.results.reduce((s, r) => s + r.score, 0);
  const all = c.results.reduce((s, r) => s + r.total, 0);
  const full = c.results.filter((r) => r.score >= r.total).length;
  const up = c.results.filter((r) => r.from !== r.to).length;
  return `<div class="detail" style="max-width:900px">
    <h1 style="font-size:20px;margin:0">本轮完成 🎉</h1>
    <div class="tiles">
      <div class="tile"><div class="l">完成</div><div class="v">${c.results.length}</div><div class="s">${esc(c.scope)}</div></div>
      <div class="tile"><div class="l">得分率</div><div class="v">${all ? Math.round((got / all) * 100) : 0}%</div><div class="s">${got} / ${all} 个得分点</div></div>
      <div class="tile"><div class="l">全中</div><div class="v">${full}</div><div class="s">状态变化 ${up} 道</div></div>
    </div>
    ${rows ? `<table class="data-table"><thead><tr><th>题号</th><th>题目</th><th class="num">得分</th><th>状态</th></tr></thead><tbody>${rows}</tbody></table>` : ""}
    <div class="card-start"><button class="btn" data-card-act="undo">撤销最后一题</button><button class="btn primary" data-card-act="end">完成，回到卡片首页</button></div>
  </div>`;
}

// ---------- 学习总结（统计与检查 › 学习总结） ----------
function statsTabs() {
  return `<div class="subtabs">${[
    ["summary", "学习总结"],
    ["library", "题库统计与检查"],
  ]
    .map(([k, l]) => `<button class="subtab ${state.statsTab === k ? "active" : ""}" data-stats-tab="${k}">${l}</button>`)
    .join("")}</div>`;
}

function statsView() {
  return state.statsTab === "library" ? libraryStatsView() : summaryView();
}

// 活动日志和项目考核记录是异步加载的：缺了或过期就去取，取完再渲染一次
function ensureSummaryData(force = false) {
  if (state.sumLoading) return;
  const stale = force || !state.activity || Date.now() - state.activityAt > 15000;
  const missing = state.projectList.filter((p) => p.exists && !state.projects.has(p.id));
  if (!stale && !missing.length) return;
  state.sumLoading = true;
  const jobs = missing.map((p) => ensureProject(p.id).catch(() => null));
  if (stale)
    jobs.push(
      fetch("/api/activity", { cache: "no-store" })
        .then((r) => r.json())
        .catch(() => ({ since: "", events: [] }))
        .then((d) => {
          state.activity = d;
          state.activityAt = Date.now();
        }),
    );
  Promise.all(jobs).finally(() => {
    state.sumLoading = false;
    if (state.view === "stats" && state.statsTab === "summary") {
      const y = $("#detailPane").scrollTop;
      renderDetail();
      $("#detailPane").scrollTop = y;
    }
  });
}

function summaryData() {
  const exams = sum.projectExams(state.projectList.map((p) => state.projects.get(p.id)).filter(Boolean));
  const counts = sum.dailyCounts(state.lib, state.activity, exams);
  const range = sum.rangeOf(state.sumMode, state.sumDate);
  const data = sum.collect(state.lib, state.activity, exams, range);
  const today = srs.todayStr();
  const activeDays = [...counts.values()].filter((v) => v.total > 0).length;
  const qs = state.lib.questions;
  return {
    exams, counts, range, data, today,
    ctx: { streak: sum.streak(counts, today), totalDays: activeDays, solid: qs.filter((q) => q.status === "✅").length, scorable: qs.filter((q) => q.status !== "📝").length },
  };
}

const kpKey = (r) => `${r.mode}:${r.start}`;

function heatmapHtml(counts, range, today) {
  const cols = sum.heatmapGrid(counts, 53, today);
  let lastMonth = "";
  const months = cols
    .map((col, i) => {
      const m = col[0].date.slice(0, 7);
      const label = m !== lastMonth ? `${+m.slice(5)}月` : "";
      lastMonth = m;
      return `<span style="grid-column:${i + 1}">${i === 0 ? "" : label}</span>`;
    })
    .join("");
  const cells = cols
    .flat()
    .map((c) => {
      if (c.future) return `<i class="hm-c future"></i>`;
      const tip = c.total
        ? `${c.date} ${sum.weekday(c.date)}：共 ${c.total}（复习 ${c.review} · 新学 ${c.learned} · 项目考核 ${c.exam}）`
        : `${c.date} ${sum.weekday(c.date)}：没有学习记录`;
      const sel = c.date >= range.start && c.date <= range.end ? " sel" : "";
      return `<i class="hm-c l${sum.level(c.total)}${sel}${c.date === today ? " today" : ""}" data-hm-date="${c.date}" data-tip="${esc(tip)}"></i>`;
    })
    .join("");
  const year = [...counts.entries()].filter(([d, v]) => d > srs.addDays(today, -365) && v.total > 0);
  const legend = `<span class="hm-legend">少 ${[0, 1, 2, 3, 4].map((l) => `<i class="hm-c l${l}" data-tip="一天 ${sum.LEVEL_LABEL[l]} 题次"></i>`).join("")} 多</span>`;
  return `<div class="card hm-card">
    <div class="hm-head"><span>最近一年学习 <b>${year.length}</b> 天，共 <b>${year.reduce((s, [, v]) => s + v.total, 0)}</b> 题次</span>${legend}</div>
    <div class="hm-scroll"><div class="hm">
      <div class="hm-months">${months}</div>
      <div class="hm-days"><span>一</span><span></span><span>三</span><span></span><span>五</span><span></span><span>日</span></div>
      <div class="hm-grid">${cells}</div>
    </div></div>
    <div class="section-sub" style="margin:6px 0 0">每格 = 当天复习的题次 + 首次批改的题数 + 项目考核条数；点一格查看那天的总结。</div>
  </div>`;
}

function distChips(dist) {
  return STATUS_ORDER.concat("?")
    .filter((s) => dist[s])
    .map((s) => `<span class="mini-chip">${s === "?" ? "已删除" : s} ${dist[s]}</span>`)
    .join("");
}

function summaryView() {
  ensureSummaryData();
  const { counts, range: r, data, today, ctx } = summaryData();
  const rs = sum.reviewStats(data.reviews);
  const tp = sum.topics(data);
  const multiDay = r.mode !== "day";
  const learnedRes = { "✅": 0, "🟡": 0, "❌": 0 };
  for (const x of data.learned) if (x.to in learnedRes) learnedRes[x.to]++;
  const importQs = data.imports.reduce((s, x) => s + x.ids.length, 0);
  const since = state.activity?.since?.slice(0, 10) || "";

  const modeBtns = [["day", "日"], ["week", "周"], ["month", "月"]]
    .map(([k, l]) => `<button class="${state.sumMode === k ? "active" : ""}" data-sum-mode="${k}">${l}</button>`)
    .join("");
  const bar = `<div class="sum-bar">
    <div class="seg-btns">${modeBtns}</div>
    <button class="btn" data-sum-nav="prev" title="上一${r.mode === "day" ? "天" : r.mode === "week" ? "周" : "月"}">‹</button>
    <b class="sum-label">${esc(r.label)}</b>
    <button class="btn" data-sum-nav="next" ${r.end >= today ? "disabled" : ""}>›</button>
    <button class="btn" data-sum-nav="today" ${r.start <= today && r.end >= today ? "disabled" : ""}>回到${r.mode === "day" ? "今天" : r.mode === "week" ? "本周" : "本月"}</button>
    <span class="grow"></span>
    <button class="btn" data-sum-act="copy" title="复制一段文字，发给 Claude 生成小红书封面">复制总结文本</button>
    <button class="btn primary" data-sum-act="kp" ${state.kpBusy ? "disabled" : ""} title="让 DeepSeek 把这段时间学过 / 复习过的题整理成知识点清单">${state.kpBusy ? "生成中…" : "生成知识点清单"}</button>
  </div>`;

  const tiles = `<div class="tiles">
    <div class="tile"><div class="l">复习</div><div class="v">${rs.n}</div><div class="s">${rs.rate != null ? `得分率 ${rs.rate}% · 全中 ${rs.full}` : "没有复习"}</div></div>
    <div class="tile"><div class="l">新学（首次批改）</div><div class="v">${data.learned.length}</div><div class="s">${data.learned.length ? `✅ ${learnedRes["✅"]} · 🟡 ${learnedRes["🟡"]} · ❌ ${learnedRes["❌"]}` : "—"}</div></div>
    <div class="tile"><div class="l">导入面经</div><div class="v">${data.imports.length}</div><div class="s">${data.imports.length ? `${importQs} 道题，新题 ${data.newQuestions.length}` : "—"}</div></div>
    <div class="tile"><div class="l">项目考核</div><div class="v">${data.exams.length}</div><div class="s">项目学习文档里的考核记录</div></div>
    <div class="tile"><div class="l">连续学习</div><div class="v">${ctx.streak} 天</div><div class="s">累计 ${ctx.totalDays} 天有记录</div></div>
  </div>`;

  // DeepSeek 知识点清单
  const items = sum.knowledgeItems(data);
  const kp = state.kpList[kpKey(r)];
  const kpStale = kp && kp.ids.join(",") !== items.map((i) => i.id).join(",");
  const kpCard = kp
    ? `<div class="card kp-card">
        <div class="kp-head"><b>知识点清单</b><span class="section-sub">${esc(kp.model || "")}${kp.tokens ? ` · ${kp.tokens} tokens` : ""} · ${kp.ids.length} 道题${kpStale ? " · 题目有变化，可以重新生成" : ""}</span><span class="grow"></span>
          <button class="btn" data-sum-act="kp">重新生成</button><button class="btn primary" data-sum-act="kp-copy">复制</button></div>
        <textarea class="kp-text" id="kpText" rows="${Math.min(18, Math.max(4, kp.text.split("\n").length + 1))}">${esc(kp.text)}</textarea>
      </div>`
    : "";

  const importTable = data.imports.length
    ? `<h2 class="section-title">导入的面经</h2>
      <table class="data-table"><thead><tr>${multiDay ? "<th>日期</th>" : ""}<th>面经</th><th class="num">题数</th><th class="num">新题</th><th class="num">已作答</th><th>答题情况</th></tr></thead><tbody>${data.imports
        .map((im) => `<tr ${im.post ? `class="clickable" data-sum-post="${im.post.index}"` : ""}>${multiDay ? `<td>${im.date}</td>` : ""}<td>${esc(im.name)}${im.post?.date ? `<div class="section-sub" style="margin:0">发帖 ${im.post.date}</div>` : ""}</td><td class="num">${im.ids.length}</td><td class="num">${im.fresh}</td><td class="num">${im.answered}/${im.ids.length}</td><td>${distChips(im.dist)}</td></tr>`)
        .join("")}</tbody></table>`
    : "";

  const reviewTable = data.reviews.length
    ? `<h2 class="section-title">复习明细 <span class="section-sub">${rs.n} 道 · 得分 ${rs.got}/${rs.total}${rs.up ? ` · 升 ${rs.up}` : ""}${rs.down ? ` · 降 ${rs.down}` : ""}</span></h2>
      <table class="data-table"><thead><tr>${multiDay ? "<th>日期</th>" : ""}<th>题号</th><th>题目</th><th class="num">得分</th><th>状态</th></tr></thead><tbody>${data.reviews
        .map((x) => `<tr class="clickable" data-qid-row="${esc(x.q.id)}">${multiDay ? `<td>${x.date}</td>` : ""}<td><code>${esc(x.q.id)}</code></td><td>${esc(x.q.title)}</td><td class="num">${x.r.score != null ? `${x.r.score}/${x.r.total}` : "–"}</td><td>${x.from ? `${x.from} → ${x.to}` : x.q.status}</td></tr>`)
        .join("")}</tbody></table>`
    : "";

  const learnedTable = data.learned.length
    ? `<h2 class="section-title">新学（首次批改）</h2>
      <table class="data-table"><thead><tr>${multiDay ? "<th>日期</th>" : ""}<th>题号</th><th>题目</th><th>结果</th></tr></thead><tbody>${data.learned
        .map((x) => `<tr ${x.q ? `class="clickable" data-qid-row="${esc(x.id)}"` : ""}>${multiDay ? `<td>${x.date}</td>` : ""}<td><code>${esc(x.id)}</code></td><td>${esc(x.q?.title || "（题目已删除）")}</td><td>${x.to} ${STATUS_LABEL[x.to] || ""}</td></tr>`)
        .join("")}</tbody></table>`
    : "";

  const examTable = data.exams.length
    ? `<h2 class="section-title">项目考核</h2>
      <table class="data-table"><thead><tr>${multiDay ? "<th>日期</th>" : ""}<th>项目</th><th>条目</th><th>考核</th><th>结果</th></tr></thead><tbody>${data.exams
        .map((x) => `<tr>${multiDay ? `<td>${x.date}</td>` : ""}<td>${esc(x.project)}</td><td>${esc(x.item)}</td><td>${esc(x.exam.id)} ${esc(x.exam.title)}</td><td>${esc(x.exam.status)}</td></tr>`)
        .join("")}</tbody></table>`
    : "";

  const topicHtml = tp.length
    ? `<h2 class="section-title">涉及的知识点</h2><div class="topic-chips">${tp.map((t) => `<span class="mini-chip">${esc(t.name)} <b>${t.n}</b></span>`).join("")}</div>`
    : "";

  const empty = !data.reviews.length && !data.learned.length && !data.imports.length && !data.exams.length;
  const loading = !state.activity ? `<div class="section-sub">正在读取活动记录…</div>` : "";

  return `<div class="detail" style="max-width:1100px">
    ${statsTabs()}
    ${bar}
    ${loading}
    ${tiles}
    ${kpCard}
    ${heatmapHtml(counts, r, today)}
    ${empty ? `<div class="card empty-state" style="padding:28px">${esc(r.label)} 还没有学习记录。</div>` : ""}
    ${importTable}${reviewTable}${learnedTable}${examTable}${topicHtml}
    <p class="section-sub" style="margin-top:24px">复习按 md 里的「- 复习：」行统计；导入面经、新增题目和首次批改由 OfferLib 在后台对比 md 的变化记录${since ? `，从 ${since} 开始` : ""}（这些在 md 里没有日期，更早的查不到）。</p>
  </div>`;
}

async function generateKnowledgeList() {
  if (state.kpBusy) return;
  const { range: r, data } = summaryData();
  const items = sum.knowledgeItems(data);
  if (!items.length) return toast(`${r.label} 没有复习或新学的题，无法生成知识点清单`);
  if (!state.gradeStatus?.configured) return toast("还没有配置 DeepSeek key");
  state.kpBusy = true;
  renderDetail();
  try {
    const res = await postJSON("/api/summary/points", { label: r.label, items });
    state.kpList[kpKey(r)] = { text: res.text, model: res.model, tokens: res.tokens, ids: items.map((i) => i.id), at: Date.now() };
    // 只留最近 30 份
    const keys = Object.keys(state.kpList).sort((a, b) => state.kpList[b].at - state.kpList[a].at);
    for (const k of keys.slice(30)) delete state.kpList[k];
    store.set("kpList", state.kpList);
  } catch (e) {
    toast(`生成失败：${e.message}`);
  } finally {
    state.kpBusy = false;
    if (state.view === "stats") renderDetail();
  }
}

// 学习总结里的点击；处理了就返回 true
function summaryClick(t) {
  const tab = t.closest("[data-stats-tab]");
  if (tab) {
    state.statsTab = tab.dataset.statsTab;
    store.set("statsTab", state.statsTab);
    renderDetail();
    return true;
  }
  if (state.statsTab !== "summary") return false;
  const mode = t.closest("[data-sum-mode]");
  if (mode) {
    state.sumMode = mode.dataset.sumMode;
    renderDetail();
    return true;
  }
  const nav = t.closest("[data-sum-nav]");
  if (nav) {
    const r = sum.rangeOf(state.sumMode, state.sumDate);
    state.sumDate = nav.dataset.sumNav === "today" ? srs.todayStr() : nav.dataset.sumNav === "prev" ? r.prev : r.next;
    renderDetail();
    return true;
  }
  const cell = t.closest("[data-hm-date]");
  if (cell) {
    state.sumMode = "day";
    state.sumDate = cell.dataset.hmDate;
    const y = $("#detailPane").scrollTop;
    renderDetail();
    $("#detailPane").scrollTop = y;
    return true;
  }
  const post = t.closest("[data-sum-post]");
  if (post) {
    setView("posts");
    select({ type: "post", index: +post.dataset.sumPost });
    return true;
  }
  const act = t.closest("[data-sum-act]");
  if (act) {
    const a = act.dataset.sumAct;
    if (a === "copy") {
      const { data, ctx } = summaryData();
      copyText(sum.summaryText(data, ctx)).then(() => toast("已复制总结文本，可以发给 Claude 生成小红书封面"));
    } else if (a === "kp") generateKnowledgeList();
    else if (a === "kp-copy") copyText($("#kpText")?.value || "").then(() => toast("已复制知识点清单"));
    return true;
  }
  return false;
}

// 统计页：最常漏的得分点
function weakPoints() {
  const out = [];
  for (const q of state.lib.questions) {
    if (!q.points.length) continue;
    srs.pointStats(q).forEach((s, i) => {
      if (s.miss + s.wrong > 0) out.push({ q, i, ...s });
    });
  }
  return out.sort((a, b) => (b.miss + b.wrong) / b.tries - (a.miss + a.wrong) / a.tries || b.miss + b.wrong - (a.miss + a.wrong) || a.q.line - b.q.line);
}

// ---------- 交互 ----------
function select(sel, { fromPost = null, updateHash = true } = {}) {
  state.selected = sel;
  state.backToPost = sel.type === "q" ? fromPost : null;
  if (updateHash) {
    const h = sel.type === "q" ? `#q/${encodeURIComponent(sel.id)}` : `#post/${sel.index}`;
    if (location.hash !== h) history.replaceState(null, "", h);
  }
  // 只更新列表高亮，不重建列表，保持滚动位置
  document.querySelectorAll("#list .item.active").forEach((e) => e.classList.remove("active"));
  const node = sel.type === "q" ? document.querySelector(`#list [data-qid="${CSS.escape(sel.id)}"]`) : document.querySelector(`#list [data-post="${sel.index}"]`);
  if (node) {
    node.classList.add("active");
    node.scrollIntoView({ block: "nearest" });
  }
  renderDetail();
  $("#detailPane").scrollTop = 0;
}

// 右侧详情区字号：80% ~ 160%，步长 10%，记住上次的设置
const FONT_MIN = 0.8, FONT_MAX = 1.6, FONT_STEP = 0.1;
function setFontScale(v) {
  const s = Math.round(Math.min(FONT_MAX, Math.max(FONT_MIN, v)) * 10) / 10;
  store.set("fontScale", s);
  $("#detailPane").style.setProperty("--fs", s);
  $("#fontReset").textContent = `${Math.round(s * 100)}%`;
  $("#fontDown").disabled = s <= FONT_MIN;
  $("#fontUp").disabled = s >= FONT_MAX;
}
const fontScale = () => store.get("fontScale", 1);

function setView(v) {
  if (v !== "cards") stopMic();
  state.view = v;
  store.set("view", v);
  renderProjNav();
  if (v === "posts" && state.selected?.type !== "post" && state.lib.posts.length) {
    state.selected = { type: "post", index: state.lib.posts.length - 1 };
  }
  renderViews();
  renderList();
  renderDetail();
}

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.classList.add("show");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.remove("show"), msg.includes("\n") ? 6000 : 2500);
}

function moveSelection(delta) {
  const ids = state.listIds;
  if (!ids.length) return;
  if (state.view === "project") {
    let i = ids.findIndex((x) => x.key === state.projKey);
    i = i < 0 ? 0 : Math.min(ids.length - 1, Math.max(0, i + delta));
    return selectProjItem(ids[i].key);
  }
  const cur = state.selected;
  let i = ids.findIndex((x) => (x.type === "q" ? cur?.type === "q" && cur.id === x.id : cur?.type === "post" && cur.index === x.index));
  i = i < 0 ? 0 : Math.min(ids.length - 1, Math.max(0, i + delta));
  select(ids[i]);
}

// 当前是否在「非题目列表」视图（帖子 / 统计 / 项目），筛选操作要切回全部题目
const offQuestionView = () => ["posts", "stats", "project", "cards"].includes(state.view);

function bind() {
  setLinkResolver((href) => {
    const m = href.match(/#(真题-[^)\s]+)$/) || href.match(/^#q\/(.+)$/);
    if (m) return { href: `#q/${encodeURIComponent(decodeURIComponent(m[1]))}`, internal: true };
    // 文档内锚点（如考核记录的断点索引）→ 站内跳转
    if (/^#[^/]/.test(href)) return { href: `#doc/${encodeURIComponent(decodeURIComponent(href.slice(1)))}`, internal: true };
    return { href, internal: false };
  });

  $("#views").addEventListener("click", (e) => {
    const b = e.target.closest("[data-view]");
    if (b) setView(b.dataset.view);
  });

  $("#projNav").addEventListener("click", (e) => {
    const b = e.target.closest("[data-project]");
    if (b && !b.classList.contains("missing")) openProject(b.dataset.project);
  });

  $("#statusFilter").addEventListener("click", (e) => {
    const b = e.target.closest("[data-status]");
    if (!b) return;
    const s = b.dataset.status;
    state.statuses.has(s) ? state.statuses.delete(s) : state.statuses.add(s);
    store.set("statuses", [...state.statuses]);
    if (offQuestionView()) state.view = "all";
    renderViews();
    renderStatusFilter();
    renderList();
    renderDetail();
  });

  $("#highFreq").addEventListener("change", (e) => {
    state.highFreq = e.target.checked;
    store.set("highFreq", state.highFreq);
    if (offQuestionView()) state.view = "all";
    renderViews();
    renderList();
    renderDetail();
  });

  $("#tree").addEventListener("click", (e) => {
    const toggle = e.target.closest("[data-toggle]");
    const b = e.target.closest(".tree-item");
    if (!b) return;
    const h3 = b.dataset.h3, h4 = b.dataset.h4;
    if (toggle || (!h4 && state.cat?.level === 3 && state.cat.h3 === h3)) {
      state.openChains.has(h3) ? state.openChains.delete(h3) : state.openChains.add(h3);
      store.set("openChains", [...state.openChains]);
      if (toggle) return renderTree();
    }
    state.cat = h4 ? { level: 4, h3, h4 } : { level: 3, h3 };
    if (!h4) {
      state.openChains.add(h3);
      store.set("openChains", [...state.openChains]);
    }
    if (offQuestionView()) state.view = "all";
    renderViews();
    renderTree();
    renderList();
    renderDetail();
    $("#list").scrollTop = 0;
  });

  $("#clearCat").addEventListener("click", () => {
    state.cat = null;
    renderTree();
    renderList();
  });

  $("#copyCount").addEventListener("change", (e) => store.set("copyCount", +e.target.value));
  $("#copyBtn").addEventListener("click", () => {
    const n = +$("#copyCount").value;
    const all = currentListQuestions().filter((q) => q.status !== "📝");
    const scope = state.view === "review" ? "复习队列" : `「${$("#listTitle").textContent}」列表`;
    copyReview(n ? all.slice(0, n) : all, scope);
  });

  $("#cardBtn").addEventListener("click", () => {
    const n = +$("#copyCount").value;
    const all = srs.sortForCards(currentListQuestions());
    const scope = state.view === "review" ? "复习队列" : `「${$("#listTitle").textContent}」列表`;
    startCards(n ? all.slice(0, n) : all, scope);
  });

  $("#list").addEventListener("click", (e) => {
    const cg = e.target.closest("[data-copy-group]");
    if (cg) {
      const g = state.reviewGroups?.[+cg.dataset.copyGroup];
      if (g) copyReview(g.items, `复习队列 · ${g.name}`);
      return;
    }
    const pk = e.target.closest("[data-proj-key]");
    if (pk) return selectProjItem(pk.dataset.projKey);
    const ci = e.target.closest("[data-card-idx]");
    if (ci) return goToCard(+ci.dataset.cardIdx);
    const cq = e.target.closest("[data-qid-card]");
    if (cq) {
      state.view = "all";
      renderViews();
      renderList();
      return select({ type: "q", id: cq.dataset.qidCard });
    }
    const q = e.target.closest("[data-qid]");
    const p = e.target.closest("[data-post]");
    if (q) select({ type: "q", id: q.dataset.qid });
    else if (p) select({ type: "post", index: +p.dataset.post });
  });

  $("#detail").addEventListener("click", (e) => {
    const t = e.target;
    if (state.view === "stats" && summaryClick(t)) return;
    if (state.view === "cards") {
      const act = t.closest("[data-card-act]");
      if (act) {
        const a = act.dataset.cardAct;
        if (a === "start") {
          const d = todayDeck();
          return startCards([...d.due, ...d.freshPicked], "今天到期 + 新题");
        }
        if (a === "reveal") return revealCard();
        if (a === "grade") return gradeCard();
        if (a === "recheck") return recheckKeys(true);
        if (a === "mic") return toggleMic();
        if (a === "submit") return submitCard();
        if (a === "allhit") return submitCard({ allHit: true });
        if (a === "skip") return skipCard();
        if (a === "undo") return undoCard();
        if (a === "end") {
          stopMic();
          return endCards();
        }
      }
      const w = t.closest("[data-mark-wrong]");
      if (w) return toggleMark(+w.dataset.markWrong, "wrong");
      if (t.closest("a, summary, .card-answer")) return;
      const mk = t.closest("[data-mark]");
      if (mk) return toggleMark(+mk.dataset.mark, "hit");
    }
    if (state.view === "project") {
      const layer = t.closest("[data-layer]");
      if (layer) return setProjLayer(+layer.dataset.layer);
      const sc = t.closest("[data-scroll]");
      if (sc) {
        const el = document.getElementById(sc.dataset.scroll);
        el?.scrollIntoView({ block: "start", behavior: "smooth" });
        return;
      }
      if (t.closest("[data-html-wide]")) {
        state.projWide = !state.projWide;
        store.set("projWide", state.projWide);
        return renderDetail();
      }
      if (t.closest("[data-proj-home]")) return selectProjItem(currentProject()?.items[0]?.key);
      const hint = t.closest(".hint");
      if (hint && state.recite) return hint.classList.toggle("shown");
      const pi = t.closest("[data-proj-item]");
      if (pi) return selectProjItem(pi.dataset.projItem);
    }
    const reveal = t.closest("[data-reveal]");
    if (reveal) {
      state.revealed.add(reveal.dataset.reveal);
      return renderDetail();
    }
    const copy = t.closest("[data-copy]");
    if (copy) {
      navigator.clipboard?.writeText(copy.dataset.copy).then(() => toast(`已复制 ${copy.dataset.copy}`));
      return;
    }
    const q = t.closest("[data-qid]");
    if (q) {
      const fromPost = q.dataset.fromPost != null ? +q.dataset.fromPost : state.backToPost;
      return select({ type: "q", id: q.dataset.qid }, { fromPost });
    }
    const row = t.closest("[data-qid-row]");
    if (row) {
      state.view = "all";
      renderViews();
      renderList();
      return select({ type: "q", id: row.dataset.qidRow });
    }
    const pl = t.closest("[data-post-link]");
    if (pl) return select({ type: "post", index: +pl.dataset.postLink });
    const cat = t.closest("[data-cat-h3]");
    if (cat) {
      state.cat = { level: 3, h3: cat.dataset.catH3 };
      state.openChains.add(cat.dataset.catH3);
      setView("all");
      renderTree();
    }
  });

  $("#detail").addEventListener("input", (e) => {
    if (e.target.id === "cardAnswer" && state.card) setAnswer(e.target.value);
  });

  $("#detail").addEventListener("change", (e) => {
    if (e.target.matches("[data-recite]")) setRecite(e.target.checked);
    if (e.target.id === "cardNewLimit") {
      store.set("cardNewLimit", +e.target.value);
      renderList();
      renderDetail();
    }
  });

  // 统计图悬停提示
  const tip = $("#tooltip");
  $("#detail").addEventListener("mousemove", (e) => {
    const seg = e.target.closest("[data-tip]");
    if (!seg) return (tip.style.display = "none");
    tip.textContent = seg.dataset.tip;
    tip.style.display = "block";
    const w = tip.offsetWidth;
    tip.style.left = Math.min(window.innerWidth - w - 8, e.clientX + 12) + "px";
    tip.style.top = e.clientY + 14 + "px";
  });
  $("#detail").addEventListener("mouseleave", () => (tip.style.display = "none"));

  let searchTimer;
  $("#search").addEventListener("input", (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.search = e.target.value;
      if (state.view === "stats") {
        state.view = "all";
        renderViews();
      }
      renderList();
    }, 120);
  });

  $("#sortSel").addEventListener("change", (e) => {
    state.sort = e.target.value;
    store.set("sort", state.sort);
    renderList();
  });

  $("#fontDown").addEventListener("click", () => setFontScale(fontScale() - FONT_STEP));
  $("#fontUp").addEventListener("click", () => setFontScale(fontScale() + FONT_STEP));
  $("#fontReset").addEventListener("click", () => setFontScale(1));
  setFontScale(fontScale());

  $("#refreshBtn").addEventListener("click", () => {
    load();
    reloadProjects({ quiet: true });
  });
  $("#syncPill").addEventListener("click", syncNow);
  $("#autoRefresh").checked = store.get("auto", true);
  $("#autoRefresh").addEventListener("change", (e) => setAutoRefresh(e.target.checked));
  setAutoRefresh($("#autoRefresh").checked);

  $("#themeSeg").addEventListener("click", (e) => {
    const b = e.target.closest("[data-theme-opt]");
    if (b) applyTheme(b.dataset.themeOpt);
  });
  applyTheme(document.documentElement.dataset.theme);

  window.addEventListener("hashchange", () => applyHash());

  document.addEventListener("keydown", (e) => {
    if (e.target.id === "cardAnswer" && e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      return gradeCard();
    }
    if (e.target.matches?.("input, select, textarea")) {
      if (e.key === "Escape") e.target.blur();
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (state.view === "cards" && state.card && state.card.phase !== "done" && cardKey(e)) return;
    if (e.key === "/") {
      e.preventDefault();
      $("#search").focus();
    } else if (e.key === "ArrowDown" || e.key === "j") {
      e.preventDefault();
      moveSelection(1);
    } else if (e.key === "ArrowUp" || e.key === "k") {
      e.preventDefault();
      moveSelection(-1);
    } else if (e.key === "=" || e.key === "+" || e.code === "Equal" || e.code === "NumpadAdd") {
      setFontScale(fontScale() + FONT_STEP);
    } else if (e.key === "-" || e.key === "_" || e.code === "Minus" || e.code === "NumpadSubtract") {
      setFontScale(fontScale() - FONT_STEP);
    } else if (e.key === "0" || e.code === "Digit0" || e.code === "Numpad0") {
      setFontScale(1);
    } else if ((e.key === "ArrowLeft" || e.key === "ArrowRight" || e.key === "h" || e.key === "l") && state.view === "project") {
      const item = projItem();
      if (!item || item.layers.length < 2) return;
      e.preventDefault();
      const n = item.layers.length;
      setProjLayer((projLayerIndex(item) + (e.key === "ArrowRight" || e.key === "l" ? 1 : n - 1)) % n);
    } else if (e.key === " " && state.view === "project" && state.recite) {
      e.preventDefault();
      const hints = [...document.querySelectorAll("#detail .hint")];
      const allShown = hints.every((h) => h.classList.contains("shown"));
      hints.forEach((h) => h.classList.toggle("shown", !allShown));
    } else if (e.key === "r" || e.key === "R") {
      setRecite(!state.recite);
    } else if (e.key === " " && state.selected?.type === "q" && state.recite) {
      e.preventDefault();
      state.revealed.add(state.selected.id);
      renderDetail();
    }
  });
}

// 卡片复习的快捷键；处理了就返回 true
function cardKey(e) {
  const c = state.card;
  const digit = /^(Digit|Numpad)([1-9])$/.exec(e.code);
  if (c.phase === "front") {
    if (state.cardGrading) return false;
    if (e.key === " ") revealCard();
    else if (e.key === "Enter") (($("#cardAnswer")?.value.trim() || mic.on) && state.gradeStatus?.configured ? gradeCard() : revealCard());
    else if (e.key === "m" || e.key === "M") toggleMic();
    else if (e.key === "s" || e.key === "S") skipCard();
    else if (e.key === "u" || e.key === "U") undoCard();
    else return false;
  } else {
    if (digit) toggleMark(+digit[2] - 1, e.shiftKey ? "wrong" : "hit");
    else if (e.key === "Enter") submitCard();
    else if (e.key === "a" || e.key === "A") submitCard({ allHit: true });
    else if (e.key === "s" || e.key === "S") skipCard();
    else if (e.key === "u" || e.key === "U") undoCard();
    else if (e.key === " ") {
      // 空格展开 / 收起完整答案
      const d = document.querySelector(".card-answer");
      if (d) d.open = !d.open;
    } else return false;
  }
  e.preventDefault();
  return true;
}

function setRecite(on) {
  state.recite = on;
  state.revealed.clear();
  store.set("recite", on);
  renderDetail();
  toast(on ? "背诵模式：答案已隐藏" : "背诵模式已关闭");
}

function applyHash() {
  const h = decodeURIComponent(location.hash);
  let m;
  if ((m = h.match(/^#proj\/([^/]+)(?:\/(.*))?$/))) {
    if (state.view === "project" && state.projectId === m[1] && m[2] && currentProject()) return selectProjItem(m[2]);
    return openProject(m[1], m[2] || null, { updateHash: false });
  }
  if ((m = h.match(/^#doc\/(.+)$/))) {
    if ((!currentProject() || state.view !== "project") && state.projectId)
      return openProject(state.projectId, null, { updateHash: false }).then(() => currentProject() && applyHash());
    const hit = currentProject()?.anchors.get(m[1]);
    if (hit) {
      const item = currentProject().items.find((i) => i.key === hit.key);
      selectProjItem(hit.key, { layerLabel: item?.layers[hit.layer]?.label, scrollTo: hit.id });
    } else syncProjHash();
    return;
  }
  if ((m = h.match(/^#q\/(.+)$/)) && state.lib?.byId.has(m[1])) {
    if (offQuestionView()) {
      state.view = "all";
      renderProjNav();
      renderViews();
      renderList();
    }
    select({ type: "q", id: m[1] }, { fromPost: state.selected?.type === "post" ? state.selected.index : state.backToPost, updateHash: false });
  } else if ((m = h.match(/^#post\/(\d+)$/)) && state.lib?.posts[+m[1]]) {
    if (state.view !== "posts") {
      state.view = "posts";
      renderViews();
      renderList();
    }
    select({ type: "post", index: +m[1] }, { updateHash: false });
  }
}

const THEMES = ["dark", "navy", "light", "border", "border-dark"];
function applyTheme(t) {
  if (!THEMES.includes(t)) t = "dark";
  document.documentElement.dataset.theme = t;
  store.set("theme", t);
  document.querySelectorAll("[data-theme-opt]").forEach((b) => {
    const on = b.dataset.themeOpt === t;
    b.classList.toggle("on", on);
    b.setAttribute("aria-checked", on);
  });
}

document.documentElement.dataset.theme = THEMES.includes(store.get("theme")) ? store.get("theme") : "dark";
const initialHash = location.hash; // load() 渲染时可能清掉项目 hash，先记下来
if (!REDIRECT_TO_MOBILE) {
  bind();
  if (/^#(proj|doc)\//.test(initialHash)) state.view = "project";
  loadSyncStatus();
  Promise.all([loadProjectList(), load({ silent: true }), loadGradeStatus(), loadAsrStatus()]).then(() => {
    if (/^#(proj|doc)\//.test(initialHash)) {
      if (location.hash !== initialHash) history.replaceState(null, "", initialHash);
      return applyHash();
    }
    if (state.view === "project") return openProject(state.projectId || state.projectList[0]?.id, null, { updateHash: false });
    applyHash();
  });
}
