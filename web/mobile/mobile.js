// OfferLib 手机端（PWA）：卡片复习 / 题库 / 复习队列 / 同步设置。
// 数据流：GitHub 上的两份 Markdown → localStorage 缓存；每次复习只追加一条「待同步操作」（也存 localStorage），
// 界面始终渲染「缓存 + 待同步操作重放」的结果，离线也不丢记录；联网后把操作合并到远端最新版本再提交。

import { buildLibrary, STATUS_LABEL } from "../parser.js";
import { render as renderMd, inline, setLinkResolver } from "../md.js";
import * as srs from "../srs.js";
import { applyReviewOpsToMarkdown, compactPendingOps, newOpId } from "./review-merge.js";
import { GitHubSyncClient, loadConfig, saveConfig } from "./github-sync.js";

// ---------- 工具 ----------
const $ = (s, root = document) => root.querySelector(s);
const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const KEYS = {
  cache: "offerlib.mobile.cache",
  pending: "offerlib.mobile.pending",
  prefs: "offerlib.mobile.prefs",
  session: "offerlib.mobile.session",
  meta: "offerlib.mobile.syncMeta",
};
const store = {
  get(k, d) {
    try {
      const v = localStorage.getItem(k);
      return v == null ? d : JSON.parse(v);
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(k, JSON.stringify(v));
      return true;
    } catch {
      return false;
    }
  },
  del(k) {
    try {
      localStorage.removeItem(k);
    } catch {
      /* 忽略 */
    }
  },
};

const isLocalHost = ["127.0.0.1", "localhost"].includes(location.hostname);
const STATUS_VAR = { "✅": "--st-good", "🟡": "--st-warn", "❌": "--st-crit", "⏳": "--st-todo", "⏸": "--st-todo", "📝": "--st-code" };
const CARD_NEW_LIMITS = [5, 10, 20, 0];

function fmtTime(iso) {
  if (!iso) return "从未";
  const d = new Date(iso);
  if (isNaN(d)) return String(iso);
  const diff = (Date.now() - d) / 1000;
  const pad = (n) => String(n).padStart(2, "0");
  if (diff < 45) return "刚刚";
  if (diff < 3600) return `${Math.round(diff / 60)} 分钟前`;
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (srs.fmtDate(d) === srs.todayStr()) return `今天 ${hm}`;
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hm}`;
}

// ---------- 状态 ----------
const prefs = Object.assign({ theme: "auto", font: "md", newLimit: 10, tab: "cards" }, store.get(KEYS.prefs, {}));
let client = new GitHubSyncClient(loadConfig());

const S = {
  tab: ["cards", "browse", "queue", "sync"].includes(prefs.tab) ? prefs.tab : "cards",
  cache: store.get(KEYS.cache, null), // { knowledgeText, postsText, sha, postsSha, syncedAt, source }
  pending: store.get(KEYS.pending, []),
  meta: store.get(KEYS.meta, {}), // { lastPullAt, lastPushAt, lastCommit, lastError, warnings }
  lib: null,
  mergeWarnings: [],
  loadError: "",
  sync: { pulling: false, pushing: false, error: "" },
  inFlight: new Set(),
  card: store.get(KEYS.session, null),
  cardPaused: false, // 启动时有没做完的一轮：先停在首页，显示「继续上次一轮」
  browse: { kw: "", st: new Set(), hot: false, cat: "", limit: 80, detail: null, recite: false, revealed: false, listScroll: 0 },
  queueOpen: new Set(),
  scroll: {},
  showToken: false,
  testing: false,
};
if (!Array.isArray(S.pending)) S.pending = [];
S.cardPaused = !!(S.card && S.card.phase !== "done");

const mode = () => (client.configured ? "github" : isLocalHost ? "local" : "none");

function savePrefs() {
  store.set(KEYS.prefs, prefs);
}
function saveMeta() {
  store.set(KEYS.meta, S.meta);
}
function saveSession() {
  store.set(KEYS.session, S.card);
}
function savePending() {
  if (store.set(KEYS.pending, S.pending)) return;
  // 空间不足：先丢掉帖子缓存腾地方，复习记录优先
  if (S.cache?.postsText) {
    store.set(KEYS.cache, { ...S.cache, postsText: "" });
    if (store.set(KEYS.pending, S.pending)) return;
  }
  toast("⚠️ 本机存储空间不足，待同步的复习可能没保存，请尽快联网同步");
}
function saveCache() {
  if (!S.cache) return store.del(KEYS.cache);
  if (store.set(KEYS.cache, S.cache)) return;
  store.del(KEYS.cache);
  if (!store.set(KEYS.cache, { ...S.cache, postsText: "" })) toast("本机存储空间不足：题库没能缓存，离线时需要重新联网拉取");
}
function setPending(ops) {
  S.pending = ops;
  savePending();
}

// ---------- 题库 ----------
function rebuild() {
  if (!S.cache?.knowledgeText) {
    S.lib = null;
    return;
  }
  let text = S.cache.knowledgeText;
  S.mergeWarnings = [];
  if (S.pending.length) {
    const r = applyReviewOpsToMarkdown(text, S.pending);
    text = r.text;
    S.mergeWarnings = r.warnings;
  }
  try {
    S.lib = buildLibrary(text, S.cache.postsText || "");
    S.loadError = S.lib.questions.length ? "" : "题库里没有解析到题目，请检查知识点文件路径是否正确";
  } catch (e) {
    S.lib = null;
    S.loadError = `解析题库失败：${e.message}`;
  }
  pruneSession();
}

setLinkResolver((href) => {
  const m = href.match(/#([^#\s]+)$/);
  if (m) {
    const id = decodeURIComponent(m[1]);
    if (S.lib?.byId.has(id)) return { href: `#q/${encodeURIComponent(id)}`, internal: true };
  }
  return { href, internal: false };
});

// ---------- 同步 ----------
let pushPromise = null;
let pushQueued = false;

async function loadLocal({ silent = false } = {}) {
  S.sync.pulling = true;
  paintChrome();
  try {
    const data = await (await fetch("/api/data", { cache: "no-store" })).json();
    if (!data.files?.knowledge) throw new Error((data.errors || []).join("\n") || "本地服务没有返回题库");
    S.cache = {
      knowledgeText: data.files.knowledge.text,
      postsText: data.files.posts?.text || "",
      sha: "",
      postsSha: "",
      syncedAt: new Date().toISOString(),
      source: "local",
    };
    saveCache();
    S.sync.error = "";
    rebuild();
    renderAll();
    if (!silent) toast(`本地预览：已读取 ${S.lib?.questions.length || 0} 道题`);
  } catch (e) {
    S.sync.error = `本地服务读取失败：${e.message}`;
    if (!silent) toast(S.sync.error);
    renderAll();
  } finally {
    S.sync.pulling = false;
    paintChrome();
  }
}

async function pull({ silent = false } = {}) {
  if (mode() === "local") return loadLocal({ silent });
  if (!client.configured) {
    if (!silent) {
      toast("先在「同步」页填写 GitHub 仓库和 Token");
      setTab("sync");
    }
    return;
  }
  if (S.sync.pulling) return;
  S.sync.pulling = true;
  paintChrome();
  try {
    const r = await client.pullLibrary();
    const changed = !S.cache || S.cache.source !== "github" || S.cache.sha !== r.knowledgeSha || (S.cache.postsSha || "") !== r.postsSha;
    S.cache = { knowledgeText: r.knowledgeText, postsText: r.postsText, sha: r.knowledgeSha, postsSha: r.postsSha, syncedAt: r.fetchedAt, source: "github" };
    saveCache();
    S.meta.lastPullAt = r.fetchedAt;
    S.sync.error = "";
    saveMeta();
    if (changed || !S.lib) {
      rebuild();
      softRender();
    }
    if (!silent) toast(changed ? "题库已更新到 GitHub 最新版本" : "题库已是最新");
  } catch (e) {
    S.sync.error = e.message;
    if (!silent) toast(e.message);
  } finally {
    S.sync.pulling = false;
    paintChrome();
  }
  if (S.pending.length) push();
}

// 合并推送：同一时间只有一个推送在跑；推送期间新增的操作会在本次结束后接着推
function push({ manual = false } = {}) {
  if (!S.pending.length) {
    if (manual) toast("没有待同步的复习");
    paintChrome();
    return Promise.resolve();
  }
  if (!client.configured) {
    if (manual) {
      toast("还没有配置 GitHub，复习记录先保存在本机");
      setTab("sync");
    }
    paintChrome();
    return Promise.resolve();
  }
  if (pushPromise) {
    pushQueued = true;
    return pushPromise;
  }
  pushPromise = (async () => {
    let ok = true;
    do {
      pushQueued = false;
      ok = await pushOnce(manual);
    } while (ok && pushQueued && S.pending.length);
  })().finally(() => {
    pushPromise = null;
    paintChrome();
    if (S.tab === "sync" || S.card?.phase === "done") renderMain({ keepScroll: true });
  });
  return pushPromise;
}

async function pushOnce(manual) {
  const ops = S.pending.slice();
  if (!ops.length) return true;
  ops.forEach((o) => S.inFlight.add(o.opId));
  S.sync.pushing = true;
  paintChrome();
  try {
    const r = await client.pushPendingOps(ops);
    const sent = new Set(ops.map((o) => o.opId));
    setPending(S.pending.filter((o) => !sent.has(o.opId)));
    const now = new Date().toISOString();
    const remoteChanged = S.cache?.source !== "github" || r.mergedText !== applyReviewOpsToMarkdown(S.cache?.knowledgeText || "", ops).text;
    S.cache = { ...(S.cache || { postsText: "", postsSha: "" }), knowledgeText: r.mergedText, sha: r.sha, syncedAt: now, source: "github" };
    saveCache();
    if (r.pushed) {
      S.meta.lastPushAt = now;
      S.meta.lastCommit = r.commitSha || "";
    }
    S.meta.lastPullAt = now;
    S.meta.lastError = "";
    S.meta.warnings = r.warnings || [];
    saveMeta();
    S.sync.error = "";
    rebuild();
    if (remoteChanged && S.tab !== "cards") softRender();
    if (manual) toast(r.pushed ? `已推送 ${ops.length} 条到 GitHub` : "远端已包含这些记录，无需提交");
    return true;
  } catch (e) {
    S.sync.error = e.message;
    S.meta.lastError = e.message;
    saveMeta();
    if (manual || e.code !== "offline") toast(`同步失败：${e.message}`);
    return false;
  } finally {
    ops.forEach((o) => S.inFlight.delete(o.opId));
    S.sync.pushing = false;
  }
}

// ---------- 卡片复习 ----------
const cardNewLimit = () => (CARD_NEW_LIMITS.includes(+prefs.newLimit) ? +prefs.newLimit : 10);

function todayDeck() {
  const deck = srs.buildDeck(S.lib.questions);
  const limit = cardNewLimit();
  return { ...deck, freshPicked: limit ? deck.fresh.slice(0, limit) : deck.fresh };
}

function startCards(qs, scope) {
  const list = qs.filter(srs.isCardable);
  if (!list.length) return toast("这些题里没有可以做卡片的题（需要已批改且有得分点）");
  S.card = { queue: list.map((q) => q.id), idx: 0, phase: "front", marks: [], results: [], scope, date: srs.todayStr() };
  S.cardPaused = false;
  saveSession();
  setTab("cards", { top: true });
}

function endCards() {
  S.card = null;
  saveSession();
  renderMain();
  window.scrollTo(0, 0);
}

function pruneSession() {
  const c = S.card;
  if (!c || c.phase === "done" || !S.lib) return;
  const rest = c.queue.slice(c.idx).filter((id) => S.lib.byId.has(id));
  if (rest.length === c.queue.length - c.idx) return;
  c.queue = [...c.queue.slice(0, c.idx), ...rest];
  if (!rest.length) {
    if (c.results.length) c.phase = "done";
    else S.card = null;
  } else if (c.phase !== "front") {
    c.phase = "front";
    c.marks = [];
  }
  saveSession();
}

const cardQuestion = () => (S.card && S.card.phase !== "done" && S.lib ? S.lib.byId.get(S.card.queue[S.card.idx]) : null);

function goToCard(idx) {
  const c = S.card;
  if (!c) return;
  c.idx = idx;
  c.phase = idx >= c.queue.length ? "done" : "front";
  c.marks = [];
  saveSession();
  renderMain();
  window.scrollTo(0, 0);
}

function nextCard() {
  const c = S.card;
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
  if (!q || S.card.phase !== "front") return;
  S.card.phase = "back";
  S.card.marks = q.points.map(() => "miss");
  saveSession();
  renderMain();
  window.scrollTo(0, 0);
}

function skipCard() {
  const c = S.card;
  if (!c || c.phase === "done") return;
  const [id] = c.queue.splice(c.idx, 1);
  c.queue.push(id);
  c.idx -= 1;
  nextCard();
}

function toggleMark(i, kind) {
  const c = S.card;
  if (!c || c.phase !== "back" || c.marks[i] == null) return;
  c.marks[i] = c.marks[i] === kind ? "miss" : kind;
  saveSession();
  navigator.vibrate?.(8);
  // 只更新这一块，保留答案展开状态和滚动位置
  const q = cardQuestion();
  const box = $("#cardChecks");
  if (box && q) box.outerHTML = checklistHtml(q);
  else renderMain({ keepScroll: true });
}

function submitCard({ allHit = false } = {}) {
  const c = S.card;
  const q = cardQuestion();
  if (!q || c.phase !== "back") return;
  if (allHit) c.marks = q.points.map(() => "hit");
  const n = q.points.length;
  const score = c.marks.filter((m) => m === "hit").length;
  const to = srs.nextStatus(q.status, score, n);
  const line = srs.reviewLine(srs.todayStr(), c.marks, q.points, q.status, to);
  const op = { opId: newOpId(), type: "append", qid: q.id, line, status: to, prevStatus: q.status, createdAt: new Date().toISOString() };
  setPending(compactPendingOps(S.pending, op));
  c.results.push({ id: q.id, score, total: n, from: q.status, to, line, marks: [...c.marks], opId: op.opId });
  saveSession();
  navigator.vibrate?.(12);
  rebuild();
  nextCard();
  push();
}

function undoCard() {
  const c = S.card;
  const last = c?.results[c.results.length - 1];
  if (!last) return;
  const op = { opId: newOpId(), type: "undo", qid: last.id, line: last.line, prevStatus: last.from, status: last.to, createdAt: new Date().toISOString() };
  const before = S.pending.length;
  setPending(compactPendingOps(S.pending, op, { lockedIds: S.inFlight }));
  const cancelledLocally = S.pending.length < before;
  c.results.pop();
  rebuild();
  c.idx = c.queue.indexOf(last.id);
  if (c.idx < 0) {
    c.queue.push(last.id);
    c.idx = c.queue.length - 1;
  }
  c.phase = "back";
  c.marks = last.marks;
  saveSession();
  renderMain();
  window.scrollTo(0, 0);
  toast(cancelledLocally ? `已撤销 ${last.id}（还没推送，已在本地抵消）` : `已撤销 ${last.id}，会同步到 GitHub`);
  if (!cancelledLocally) push();
  else paintChrome();
}

// ---------- 渲染：外框 ----------
function syncBadgeState() {
  const n = S.pending.length;
  const m = mode();
  if (S.sync.pulling || S.sync.pushing) return { cls: "busy", text: "同步中" };
  if (m === "none") return { cls: "off", text: n ? `未配置 · ${n}` : "未配置" };
  if (m === "local") return { cls: "off", text: n ? `本地预览 · ${n}` : "本地预览" };
  if (!navigator.onLine) return { cls: "warn", text: n ? `离线 · ${n} 待同步` : "离线" };
  if (S.sync.error && n) return { cls: "err", text: `同步失败 · ${n}` };
  if (S.sync.error) return { cls: "err", text: "同步异常" };
  if (n) return { cls: "warn", text: `${n} 待同步` };
  return { cls: "ok", text: "已同步" };
}

function paintChrome() {
  const st = syncBadgeState();
  const badge = $("#syncBadge");
  badge.className = `sync-badge ${st.cls}`;
  $("#syncBadgeText").textContent = st.text;
  $("#refreshBtn").classList.toggle("spin", S.sync.pulling || S.sync.pushing);
  $("#tabSyncDot").hidden = !(S.pending.length || S.sync.error);
  document.querySelectorAll("#tabs [data-tab]").forEach((b) => {
    const on = b.dataset.tab === S.tab;
    b.classList.toggle("on", on);
    b.setAttribute("aria-current", on ? "page" : "false");
  });
  paintBanner();
  // 同步页上的实时状态块
  const live = $("#syncLive");
  if (live) live.outerHTML = syncStatusCard();
}

function paintBanner() {
  const el = $("#banner");
  let html = "";
  if (mode() === "local" && !client.configured) {
    html = `<b>本地预览模式</b>题库来自电脑上的 OfferLib 服务；复习记录先存在本机。<button class="link" data-act="goto-sync">配置 GitHub Token 开启手机同步 ›</button>`;
  } else if (!navigator.onLine) {
    html = `<b>离线中</b>复习照常记录，联网后自动同步${S.pending.length ? `（${S.pending.length} 条待同步）` : ""}`;
  }
  el.hidden = !html;
  el.innerHTML = html;
}

function renderAll() {
  paintChrome();
  renderMain();
}

// 内容变化但用户可能正在看：保留滚动位置，正在输入时不打断
function softRender() {
  const a = document.activeElement;
  if (a && a.matches?.("input, textarea, select") && $("#main").contains(a)) {
    paintChrome();
    return;
  }
  renderMain({ keepScroll: true });
  paintChrome();
}

function setTab(tab, { top = false } = {}) {
  if (S.tab !== tab) S.scroll[S.tab] = window.scrollY;
  const same = S.tab === tab;
  S.tab = tab;
  prefs.tab = tab;
  savePrefs();
  renderMain();
  paintChrome();
  if (top || same) window.scrollTo(0, 0);
  else window.scrollTo(0, S.scroll[tab] || 0);
}

function renderMain({ keepScroll = false } = {}) {
  const y = window.scrollY;
  const main = $("#main");
  let html;
  if (S.tab === "sync") html = syncView();
  else if (!S.lib) html = emptyView();
  else if (S.tab === "cards") html = cardView();
  else if (S.tab === "browse") html = browseView();
  else html = queueView();
  main.innerHTML = html;
  main.dataset.tab = S.tab;
  if (keepScroll) window.scrollTo(0, y);
}

function emptyView() {
  if (S.sync.pulling) return `<div class="m-loading"><div class="spinner"></div>正在拉取题库…</div>`;
  const m = mode();
  const err = S.loadError || S.sync.error;
  return `<section class="m-empty">
    <img src="../icon.png" alt="" class="m-empty-logo">
    <h2>${m === "none" ? "欢迎使用 OfferLib 手机版" : "还没有题库数据"}</h2>
    <p>${m === "none" ? "连接存放面经笔记的 GitHub 仓库，就能在手机上做卡片复习；复习记录会自动、无冲突地合并回仓库。" : "点下面的按钮重新拉取。"}</p>
    ${err ? `<div class="m-alert err">${esc(err)}</div>` : ""}
    <div class="m-stack">
      ${m === "none" ? `<button class="m-btn primary block" data-act="goto-sync">配置 GitHub 同步</button>` : `<button class="m-btn primary block" data-act="refresh">重新拉取题库</button>`}
    </div>
  </section>`;
}

// ---------- 小部件 ----------
const statusChip = (s) => `<span class="chip st" style="--dot:var(${STATUS_VAR[s] || "--st-todo"})">${esc(s || "?")} ${esc(STATUS_LABEL[s] || "未知")}</span>`;
const freqChip = (q) => (q.freq >= 2 ? `<span class="chip hot">🔥 ${q.freq} 次</span>` : "");

function dueText(q) {
  const s = srs.schedule(q.reviews);
  if (s.isNew) return "新题";
  const d = srs.daysBetween(s.due, srs.todayStr());
  if (d > 0) return `逾期 ${d} 天`;
  if (d === 0) return "今天到期";
  return `${-d} 天后到期`;
}

function qItem(q, act = "open-q") {
  return `<button class="q-item" data-act="${act}" data-id="${esc(q.id)}">
    <span class="q-st" style="--dot:var(${STATUS_VAR[q.status] || "--st-todo"})">${esc(q.status || "·")}</span>
    <span class="q-body"><span class="q-title">${esc(q.title)}</span>
      <span class="q-meta"><code>${esc(q.id)}</code>${q.freq >= 2 ? `<span class="hot">🔥${q.freq}</span>` : ""}<span>${esc(q.h3 || q.h2)}</span>${srs.isCardable(q) ? `<span>${dueText(q)}</span>` : ""}</span>
    </span>
    <svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>
  </button>`;
}

function pendingNotice() {
  const n = S.pending.length;
  if (!n) return "";
  const m = mode();
  const text =
    m === "github"
      ? S.sync.error
        ? `${n} 条复习待同步：${esc(S.sync.error)}`
        : S.sync.pushing
          ? `正在推送 ${n} 条复习…`
          : `${n} 条复习待同步到 GitHub`
      : `${n} 条复习保存在本机，配置 GitHub 后推送`;
  return `<button class="m-notice ${S.sync.error ? "err" : ""}" data-act="${m === "github" ? "push" : "goto-sync"}"><i class="dot"></i><span>${text}</span><b>${m === "github" ? "重试" : "去配置"}</b></button>`;
}

// ---------- 卡片页 ----------
function cardView() {
  const c = S.card;
  if (!c || S.cardPaused) return cardHome();
  if (c.phase === "done") return cardSummary();
  const q = cardQuestion();
  if (!q) {
    setTimeout(nextCard);
    return "";
  }
  const total = c.queue.length;
  const done = c.results.length;
  const s = srs.schedule(q.reviews);
  const head = `<div class="cd-progress">
      <div class="bar"><i style="width:${(done / total) * 100}%"></i></div>
      <span class="num">${Math.min(done + 1, total)} / ${total}</span>
      <button class="m-btn ghost sm" data-act="card-end">结束</button>
    </div>
    <div class="cd-head">
      <div class="chips"><span class="chip id">${esc(q.id)}</span>${freqChip(q)}${statusChip(q.status)}<span class="chip">${dueText(q)}${s.isNew ? "" : ` · 第 ${s.level} 档`}</span></div>
      <div class="crumbs">${q.path.map((p) => `<span>${esc(p)}</span>`).join("<i>›</i>")}</div>
      <h1 class="cd-title">${esc(q.title)}</h1>
    </div>`;

  if (c.phase === "front") {
    return `<section class="cd card-front">${head}
      <div class="cd-face">
        <div class="pt-dots">${q.points.map(() => "<i></i>").join("")}</div>
        <div class="front-n">这道题有 <b>${q.points.length}</b> 个得分点</div>
        <p class="front-tip">先在脑子里（或小声）完整答一遍，再翻面对照勾选。</p>
      </div>
      <div class="cd-actions">
        ${c.results.length ? `<button class="m-btn" data-act="card-undo">撤销</button>` : ""}
        <button class="m-btn" data-act="card-skip">跳过</button>
        <button class="m-btn primary grow" data-act="card-reveal">查看得分点与答案</button>
      </div>
    </section>`;
  }

  return `<section class="cd card-back">${head}
    ${checklistHtml(q)}
    ${q.answer ? `<details class="m-card cd-answer"><summary>完整答案</summary><div class="md">${renderMd(q.answer)}</div></details>` : ""}
    <div class="cd-actions">
      ${c.results.length ? `<button class="m-btn" data-act="card-undo">撤销</button>` : ""}
      <button class="m-btn" data-act="card-skip">跳过</button>
      <button class="m-btn" data-act="card-allhit">全中</button>
      <button class="m-btn primary grow" data-act="card-submit">提交</button>
    </div>
  </section>`;
}

function checklistHtml(q) {
  const c = S.card;
  const stats = srs.pointStats(q);
  const n = q.points.length;
  const score = c.marks.filter((m) => m === "hit").length;
  const to = srs.nextStatus(q.status, score, n);
  const sim = srs.schedule([...q.reviews, { date: srs.todayStr(), score, total: n }]);
  const rows = q.points
    .map((p, i) => {
      const m = c.marks[i] || "miss";
      const st = stats[i];
      return `<div class="cp-row ${m}" data-act="mark" data-i="${i}" role="checkbox" aria-checked="${m === "hit"}">
        <span class="cp-box">${m === "hit" ? "✓" : m === "wrong" ? "✗" : i + 1}</span>
        <span class="cp-text">${inline(p)}${st.tries ? `<small>历史命中 ${st.hit}/${st.tries}</small>` : ""}</span>
        <button class="cp-wrong" data-act="mark-wrong" data-i="${i}" aria-label="标记答错">${m === "wrong" ? "❌" : "错"}</button>
      </div>`;
    })
    .join("");
  const arrow = to !== q.status ? `${q.status} → <b>${to}</b>` : `${q.status} 不变`;
  return `<div class="m-card cp" id="cardChecks">
    <div class="cp-hint">点一行 = 答出 ✅；说了但说错点右侧「错」；没勾的记为漏</div>
    <div class="cp-list">${rows}</div>
    <div class="cp-preview">得分 <b>${score}/${n}</b> · ${arrow} · 下次 ${esc(sim.due.slice(5))}（${sim.interval} 天后）</div>
  </div>`;
}

function cardHome() {
  const deck = todayDeck();
  const qs = S.lib.questions;
  const fc = srs.forecast(qs);
  const max = Math.max(1, ...fc.map((d) => d.n));
  const todayN = deck.due.length + deck.freshPicked.length;
  const resume = S.card && S.card.phase !== "done";
  const limits = CARD_NEW_LIMITS.map(
    (v) => `<button class="${v === cardNewLimit() ? "on" : ""}" data-act="new-limit" data-v="${v}">${v || "全部"}</button>`,
  ).join("");
  return `<section class="home">
    ${pendingNotice()}
    <div class="m-card hero">
      <div class="hero-n"><b>${todayN}</b><span>今天要复习</span></div>
      <div class="hero-split">
        <div><b>${deck.due.length}</b><span>到期（含逾期）</span></div>
        <div><b>${deck.freshPicked.length}</b><span>新题 / 共 ${deck.fresh.length}</span></div>
        <div><b>${deck.later.length}</b><span>已排期</span></div>
      </div>
      <div class="seg-row"><span>新题上限</span><div class="seg">${limits}</div></div>
      ${
        resume
          ? `<button class="m-btn primary block lg" data-act="card-resume">继续上次一轮（${S.card.results.length} / ${S.card.queue.length}）</button>
             <button class="m-btn ghost block" data-act="card-start" ${todayN ? "" : "disabled"}>重新开始今日复习（${todayN} 道）</button>`
          : `<button class="m-btn primary block lg" data-act="card-start" ${todayN ? "" : "disabled"}>${todayN ? `开始今日复习（${todayN} 道）` : "今天没有要复习的题 🎉"}</button>`
      }
    </div>
    <h2 class="m-h2">未来 7 天到期</h2>
    <div class="m-card forecast">${fc
      .map(
        (d, i) =>
          `<div class="fc-col"><b>${d.n || ""}</b><div class="fc-bar"><i style="height:${(d.n / max) * 100}%"></i></div><span>${i === 0 ? "今天" : d.date.slice(5)}</span></div>`,
      )
      .join("")}</div>
    <h2 class="m-h2">排期规则</h2>
    <div class="m-card rules"><ul>
      <li>全中升一档；得分不到一半回到第 0 档；间隔 ${srs.INTERVALS.join(" / ")} 天。</li>
      <li>状态按本次结果：全中 ✅；过半 🟡；不到一半 ❌。</li>
      <li>每次提交只追加一行「- 复习：」，和电脑端的修改互不冲突。</li>
    </ul></div>
  </section>`;
}

function cardSummary() {
  const c = S.card;
  const got = c.results.reduce((s, r) => s + r.score, 0);
  const all = c.results.reduce((s, r) => s + r.total, 0);
  const full = c.results.filter((r) => r.score >= r.total).length;
  const changed = c.results.filter((r) => r.from !== r.to);
  const n = S.pending.length;
  const m = mode();
  let syncLine;
  if (m !== "github") syncLine = `<button class="m-notice" data-act="goto-sync"><i class="dot"></i><span>${n} 条记录保存在本机，配置 GitHub 后推送</span><b>去配置</b></button>`;
  else if (S.sync.pushing) syncLine = `<div class="m-notice busy"><i class="dot"></i><span>正在同步到 GitHub…</span></div>`;
  else if (!n) syncLine = `<div class="m-notice ok"><i class="dot"></i><span>已全部同步到 GitHub</span></div>`;
  else syncLine = `<button class="m-notice err" data-act="push"><i class="dot"></i><span>${n} 条待同步，点此重试${S.sync.error ? `<small>${esc(S.sync.error)}</small>` : ""}</span><b>重试</b></button>`;
  const rows = c.results
    .map((r) => {
      const q = S.lib.byId.get(r.id);
      return `<button class="sum-row" data-act="open-q" data-id="${esc(r.id)}"><code>${esc(r.id)}</code><span class="t">${esc(q?.title || "")}</span><span class="s">${r.score}/${r.total}</span><span class="st">${r.from === r.to ? r.to : `${r.from}→${r.to}`}</span></button>`;
    })
    .join("");
  return `<section class="done">
    <h1 class="m-h1">本轮完成 🎉</h1>
    ${syncLine}
    <div class="tiles">
      <div class="tile"><b>${c.results.length}</b><span>完成</span></div>
      <div class="tile"><b>${all ? Math.round((got / all) * 100) : 0}%</b><span>得分率 ${got}/${all}</span></div>
      <div class="tile"><b>${full}</b><span>全中</span></div>
      <div class="tile"><b>${changed.length}</b><span>状态变化</span></div>
    </div>
    ${changed.length ? `<div class="m-card chg">${changed.map((r) => `<span class="chip">${esc(r.id)} ${r.from} → ${r.to}</span>`).join("")}</div>` : ""}
    ${rows ? `<div class="m-card list">${rows}</div>` : ""}
    <div class="m-stack">
      ${c.results.length ? `<button class="m-btn block" data-act="card-undo">撤销最后一题</button>` : ""}
      <button class="m-btn primary block" data-act="card-end">完成，回到卡片首页</button>
    </div>
  </section>`;
}

// ---------- 题库页 ----------
function browseFiltered() {
  const b = S.browse;
  const kw = b.kw.trim().toLowerCase();
  return S.lib.questions.filter((q) => {
    if (b.st.size && !b.st.has(q.status)) return false;
    if (b.hot && q.freq < 2) return false;
    if (b.cat) {
      const [h2, h3] = b.cat.split("\u0001");
      if (q.h2 !== h2) return false;
      if (h3 && q.h3 !== h3) return false;
    }
    if (!kw) return true;
    return (
      q.id.toLowerCase().includes(kw) ||
      q.title.toLowerCase().includes(kw) ||
      q.variants.some((v) => v.toLowerCase().includes(kw)) ||
      (q.asks || []).some((a) => a.ask.toLowerCase().includes(kw)) ||
      q.answer.toLowerCase().includes(kw)
    );
  });
}

function browseListHtml() {
  const list = browseFiltered();
  const shown = list.slice(0, S.browse.limit);
  const more = list.length - shown.length;
  return `<div class="b-count">${list.length} 道题${S.browse.kw || S.browse.st.size || S.browse.hot || S.browse.cat ? `<button class="link" data-act="b-clear">清除筛选</button>` : ""}</div>
    <div class="m-card list">${shown.map((q) => qItem(q)).join("") || `<div class="m-muted pad">没有匹配的题</div>`}</div>
    ${more > 0 ? `<button class="m-btn block" data-act="b-more">加载更多（还有 ${more} 道）</button>` : ""}`;
}

function browseView() {
  if (S.browse.detail && S.lib.byId.has(S.browse.detail)) return detailView(S.lib.byId.get(S.browse.detail));
  const b = S.browse;
  const counts = {};
  for (const q of S.lib.questions) counts[q.status] = (counts[q.status] || 0) + 1;
  const hotN = S.lib.questions.filter((q) => q.freq >= 2).length;
  const chip = (s) => `<button class="f-chip ${b.st.has(s) ? "on" : ""}" data-act="b-st" data-v="${s}">${s} ${counts[s] || 0}</button>`;
  const cats = S.lib.tree
    .map((h2) => {
      const sub = h2.children.map((h3) => `<option value="${esc(h2.name + "\u0001" + h3.name)}" ${b.cat === h2.name + "\u0001" + h3.name ? "selected" : ""}>　${esc(h3.name)}</option>`).join("");
      return `<option value="${esc(h2.name)}" ${b.cat === h2.name ? "selected" : ""}>${esc(h2.name)}</option>${sub}`;
    })
    .join("");
  return `<section class="browse">
    <div class="b-head">
      <label class="m-search">
        <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
        <input id="bSearch" type="search" placeholder="搜索题号、题干、问法、答案" value="${esc(b.kw)}" autocomplete="off" enterkeyhint="search">
      </label>
      <div class="f-row">
        ${["❌", "🟡", "✅"].map(chip).join("")}
        <button class="f-chip ${b.hot ? "on" : ""}" data-act="b-hot">🔥 高频 ${hotN}</button>
        <select id="bCat" class="f-select" aria-label="知识点"><option value="">全部知识点</option>${cats}</select>
      </div>
    </div>
    <div id="bList">${browseListHtml()}</div>
  </section>`;
}

function refreshBrowseList() {
  const el = $("#bList");
  if (el) el.innerHTML = browseListHtml();
}

function detailView(q) {
  const b = S.browse;
  const stats = srs.pointStats(q);
  const asks = [...new Set([...(q.variants || []), ...(q.asks || []).map((a) => a.ask)])];
  const posts = (q.posts || []).map((i) => S.lib.posts[i]).filter(Boolean);
  const hidden = b.recite && !b.revealed;
  const s = srs.schedule(q.reviews);
  const pts = q.points.length
    ? `<div class="m-card"><h3>得分点（${q.points.length}）</h3><ol class="pts">${q.points
        .map((p, i) => {
          const st = stats[i];
          const rate = st.tries ? Math.round((st.hit / st.tries) * 100) : null;
          return `<li><span class="pt-text ${hidden ? "blur" : ""}">${inline(p)}</span>${rate != null ? `<span class="rate ${rate >= 80 ? "good" : rate >= 50 ? "mid" : "bad"}">${st.hit}/${st.tries}</span>` : ""}</li>`;
        })
        .join("")}</ol></div>`
    : "";
  const reviews = q.reviews.length
    ? `<div class="m-card"><h3>复习记录（${q.reviews.length}）</h3><ul class="revs">${[...q.reviews]
        .reverse()
        .map((r) => `<li><span class="d">${esc(r.date || "—")}</span>${r.score != null ? `<b>${r.score}/${r.total}</b>` : ""}<span class="n">${esc(r.note)}</span></li>`)
        .join("")}</ul></div>`
    : "";
  return `<section class="detail">
    <div class="d-bar">
      <button class="m-btn ghost sm" data-act="b-back"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg>返回</button>
      <span class="grow"></span>
      <label class="m-switch"><input type="checkbox" data-act="b-recite" ${b.recite ? "checked" : ""}><span>背诵模式</span></label>
    </div>
    <div class="chips"><span class="chip id">${esc(q.id)}</span>${statusChip(q.status)}${freqChip(q)}${srs.isCardable(q) ? `<span class="chip">${dueText(q)}${s.isNew ? "" : ` · 第 ${s.level} 档`}</span>` : ""}${q.project ? `<span class="chip">项目：${esc(q.project)}</span>` : ""}</div>
    <div class="crumbs">${q.path.map((p) => `<span>${esc(p)}</span>`).join("<i>›</i>")}</div>
    <h1 class="d-title">${esc(q.title)}</h1>
    ${srs.isCardable(q) ? `<button class="m-btn primary block" data-act="single-card" data-id="${esc(q.id)}">单题卡片复习</button>` : ""}
    ${
      asks.length || q.sources.length || posts.length
        ? `<div class="m-card"><h3>出处与问法</h3>
          ${asks.length ? `<ul class="asks">${asks.map((a) => `<li>${esc(a)}</li>`).join("")}</ul>` : ""}
          <div class="srcs">${(posts.length ? posts.map((p) => p.title) : q.sources).map((t) => `<span class="chip">${esc(t)}</span>`).join("")}</div></div>`
        : ""
    }
    ${pts}
    <div class="m-card"><h3>答案</h3>${
      hidden
        ? `<div class="hidden-ans"><p>背诵模式：先自己回忆，再查看答案</p><button class="m-btn" data-act="b-reveal">显示答案</button></div>`
        : q.answer
          ? `<div class="md">${renderMd(q.answer)}</div>`
          : `<div class="m-muted">（还没有答案）</div>`
    }</div>
    ${reviews}
  </section>`;
}

function openQuestion(id) {
  if (!S.lib?.byId.has(id)) return;
  if (S.tab === "browse" && !S.browse.detail) S.browse.listScroll = window.scrollY;
  else if (S.tab !== "browse") {
    S.scroll[S.tab] = window.scrollY;
    S.browse.listScroll = S.scroll.browse || 0;
  }
  S.browse.detail = id;
  S.browse.revealed = false;
  S.tab = "browse";
  prefs.tab = "browse";
  savePrefs();
  renderMain();
  paintChrome();
  window.scrollTo(0, 0);
}

// ---------- 队列页 ----------
function queueGroups() {
  const today = srs.todayStr();
  const defs = [
    { key: "hot-bad", name: "🔥 高频答错", sub: "出现 ≥ 2 次 · ❌", test: (q) => q.freq >= 2 && q.status === "❌" },
    { key: "hot-warn", name: "🔥 高频小问题", sub: "出现 ≥ 2 次 · 🟡", test: (q) => q.freq >= 2 && q.status === "🟡" },
    { key: "bad", name: "❌ 普通答错", sub: "出现 1 次 · ❌", test: (q) => q.freq < 2 && q.status === "❌" },
    { key: "warn", name: "🟡 普通小问题", sub: "出现 1 次 · 🟡", test: (q) => q.freq < 2 && q.status === "🟡" },
    {
      key: "due",
      name: "⏰ 待复习到期",
      sub: "按排期今天该复习",
      test: (q) => {
        if (!srs.isCardable(q)) return false;
        const s = srs.schedule(q.reviews);
        return !s.isNew && s.due <= today;
      },
    },
  ];
  const lastDate = (q) => (q.lastReview ? q.lastReview.date : "");
  const used = new Set();
  return defs.map((d) => {
    const items = S.lib.questions
      .filter((q) => !used.has(q.id) && d.test(q))
      .sort((a, b) => lastDate(a).localeCompare(lastDate(b)) || a.line - b.line);
    items.forEach((q) => used.add(q.id));
    return { ...d, items };
  });
}

function queueView() {
  const groups = queueGroups();
  const total = groups.reduce((s, g) => s + g.items.length, 0);
  return `<section class="queue">
    ${pendingNotice()}
    <p class="m-sub">按优先级分组：高频 → 答错 → 小问题，最后是排期到期的题；组内最久没复习的在前。共 ${total} 道。</p>
    ${groups
      .map((g) => {
        const cardable = g.items.filter(srs.isCardable).length;
        const open = S.queueOpen.has(g.key);
        const shown = open ? g.items : g.items.slice(0, 4);
        return `<div class="m-card qg">
          <div class="qg-head">
            <div><b>${g.name}</b><small>${g.sub} · ${g.items.length} 道</small></div>
            <button class="m-btn primary sm" data-act="queue-run" data-key="${g.key}" ${cardable ? "" : "disabled"}>刷这组${cardable ? ` ${cardable}` : ""}</button>
          </div>
          ${g.items.length ? `<div class="list">${shown.map((q) => qItem(q)).join("")}</div>` : `<div class="m-muted pad">暂无</div>`}
          ${g.items.length > 4 ? `<button class="qg-more" data-act="queue-toggle" data-key="${g.key}">${open ? "收起" : `展开全部 ${g.items.length} 道`}</button>` : ""}
        </div>`;
      })
      .join("")}
  </section>`;
}

// ---------- 同步页 ----------
function syncStatusCard() {
  const m = mode();
  const st = syncBadgeState();
  const c = S.cache;
  const pend = S.pending
    .slice(-20)
    .reverse()
    .map((o) => `<li><code>${esc(o.qid)}</code><span>${o.type === "undo" ? "撤销 " : ""}${esc(o.line)}</span>${S.inFlight.has(o.opId) ? "<em>推送中</em>" : ""}</li>`)
    .join("");
  const warnings = [...new Set([...(S.mergeWarnings || []), ...(S.meta.warnings || [])])];
  const modeText = m === "github" ? `GitHub · ${esc(client.config.ownerRepo)}@${esc(client.config.branch)}` : m === "local" ? "本地预览（电脑上的 OfferLib 服务）" : "未配置";
  return `<div class="m-card sync-card" id="syncLive">
    <div class="sc-head"><span class="sync-badge ${st.cls}"><i class="dot"></i>${esc(st.text)}</span><small>${modeText}</small></div>
    <dl class="kv">
      <dt>上次拉取</dt><dd>${fmtTime(S.meta.lastPullAt || (c && c.syncedAt))}</dd>
      <dt>上次推送</dt><dd>${fmtTime(S.meta.lastPushAt)}${S.meta.lastCommit ? ` · <code>${esc(S.meta.lastCommit.slice(0, 7))}</code>` : ""}</dd>
      <dt>远端版本</dt><dd>${c?.sha ? `<code>${esc(c.sha.slice(0, 7))}</code>` : "—"}</dd>
      <dt>题库</dt><dd>${S.lib ? `${S.lib.questions.length} 道题 · ${S.lib.posts.length} 篇帖子` : "未加载"}</dd>
      <dt>待同步</dt><dd>${S.pending.length} 条</dd>
    </dl>
    ${S.sync.error ? `<div class="m-alert err">${esc(S.sync.error)}</div>` : ""}
    ${pend ? `<ul class="pend">${pend}</ul>` : ""}
    ${warnings.length ? `<details class="warn-list"><summary>合并提示 ${warnings.length} 条</summary><ul>${warnings.map((w) => `<li>${esc(w)}</li>`).join("")}</ul></details>` : ""}
    <div class="m-stack two">
      <button class="m-btn" data-act="refresh" ${S.sync.pulling ? "disabled" : ""}>${m === "local" ? "重新读取本地题库" : "立即拉取最新题库"}</button>
      <button class="m-btn primary" data-act="push" ${!S.pending.length || S.sync.pushing || m !== "github" ? "disabled" : ""}>立即推送待同步复习</button>
    </div>
  </div>`;
}

function syncView() {
  const cfg = client.config;
  const themeOpt = (v, label) => `<button class="${prefs.theme === v ? "on" : ""}" data-act="theme" data-v="${v}">${label}</button>`;
  const fontOpt = (v, label) => `<button class="${prefs.font === v ? "on" : ""}" data-act="font" data-v="${v}">${label}</button>`;
  return `<section class="sync">
    ${syncStatusCard()}

    <h2 class="m-h2">GitHub 仓库</h2>
    <form class="m-card form" id="cfgForm" autocomplete="off">
      <label><span>仓库（owner/repo）</span><input name="ownerRepo" value="${esc(cfg.ownerRepo)}" placeholder="yourname/interview-notes" autocapitalize="off" spellcheck="false"></label>
      <label><span>分支</span><input name="branch" value="${esc(cfg.branch)}" placeholder="main" autocapitalize="off" spellcheck="false"></label>
      <label><span>知识点文件路径</span><input name="knowledgePath" value="${esc(cfg.knowledgePath)}" autocapitalize="off" spellcheck="false"></label>
      <label><span>帖子文件路径（可选）</span><input name="postsPath" value="${esc(cfg.postsPath)}" autocapitalize="off" spellcheck="false"></label>
      <label><span>GitHub Token（PAT）</span>
        <span class="pw"><input name="token" type="${S.showToken ? "text" : "password"}" value="${esc(cfg.token)}" placeholder="github_pat_…" autocapitalize="off" spellcheck="false">
        <button type="button" class="m-btn ghost sm" data-act="toggle-token">${S.showToken ? "隐藏" : "显示"}</button></span>
      </label>
      <p class="m-muted small">Token 只保存在这台设备的浏览器里，只会发送给 api.github.com。</p>
      <button type="submit" class="m-btn primary block" ${S.testing ? "disabled" : ""}>${S.testing ? "正在测试连接…" : "保存并测试连接"}</button>
    </form>

    <details class="m-card guide">
      <summary>如何免费配置 GitHub Token 与添加到 iPhone 主屏幕</summary>
      <ol>
        <li>把两份 Markdown（<code>真题-按知识点.md</code>、<code>真题-按帖子.md</code>）放进一个 GitHub 仓库（可以是私有仓库），电脑端用 git 同步这个仓库。</li>
        <li>打开 GitHub → Settings → Developer settings → <b>Fine-grained personal access tokens</b> → Generate new token。</li>
        <li>Repository access 选 <b>Only select repositories</b>，只勾选笔记仓库。</li>
        <li>Permissions → Repository permissions → <b>Contents</b> 设为 <b>Read and write</b>（其余保持 No access）。</li>
        <li>生成后复制 Token，粘贴到上面的表单，填好 <code>owner/repo</code>，点「保存并测试连接」。</li>
        <li>iPhone 用 Safari 打开本页面 → 点底部「分享」按钮 → <b>添加到主屏幕</b>。之后从主屏幕打开就是全屏 App，离线也能复习。</li>
      </ol>
      <p class="m-muted small">同步原理：每次复习只在对应题目下追加一行「- 复习：」并更新「- 状态：」；推送前总会先拉取远端最新版本再合并，电脑端同时修改答案、新增题目都不会冲突。</p>
    </details>

    <h2 class="m-h2">外观</h2>
    <div class="m-card prefs">
      <div class="seg-row"><span>主题</span><div class="seg">${themeOpt("auto", "跟随系统")}${themeOpt("dark", "深色")}${themeOpt("light", "浅色")}${themeOpt("border", "Border")}</div></div>
      <div class="seg-row"><span>字号</span><div class="seg">${fontOpt("md", "标准")}${fontOpt("lg", "偏大")}${fontOpt("xl", "大号")}</div></div>
    </div>

    <h2 class="m-h2">本地数据</h2>
    <div class="m-card">
      <p class="m-muted small">清空题库缓存和进行中的卡片会话；GitHub 配置和待同步的复习会保留。</p>
      <button class="m-btn danger block" data-act="clear-cache">清空本地缓存</button>
    </div>
    <p class="m-foot">OfferLib Mobile · <a href="../?desktop=1">打开电脑版界面</a></p>
  </section>`;
}

async function saveAndTest(form) {
  const fd = new FormData(form);
  const cfg = saveConfig(Object.fromEntries(fd.entries()));
  client = new GitHubSyncClient(cfg);
  if (!client.configured) {
    renderMain({ keepScroll: true });
    paintChrome();
    return toast("请填写 owner/repo 格式的仓库和 Token");
  }
  S.testing = true;
  renderMain({ keepScroll: true });
  try {
    const r = await client.testConnection();
    S.sync.error = "";
    toast(`连接成功：识别到 ${r.questionHint} 道题${r.hasPosts ? "，帖子文件也已找到" : "（没有找到帖子文件，可以留空）"}`);
    S.testing = false;
    await pull({ silent: true });
  } catch (e) {
    S.sync.error = e.message;
    toast(`连接失败：${e.message}`);
  } finally {
    S.testing = false;
    renderMain({ keepScroll: true });
    paintChrome();
  }
}

function clearCache() {
  const n = S.pending.length;
  if (!confirm(`清空本地题库缓存和卡片会话？${n ? `\n待同步的 ${n} 条复习会保留。` : ""}`)) return;
  S.cache = null;
  S.card = null;
  S.lib = null;
  store.del(KEYS.cache);
  store.del(KEYS.session);
  S.meta = {};
  saveMeta();
  toast("已清空本地缓存");
  renderAll();
  if (mode() !== "none") pull({ silent: true });
}

// ---------- 外观 ----------
const darkMQ = window.matchMedia?.("(prefers-color-scheme: dark)");
const FONT_SCALE = { md: 1, lg: 1.1, xl: 1.22 };
function applyAppearance() {
  const dark = darkMQ ? darkMQ.matches : true;
  let t = prefs.theme;
  if (t === "auto") t = dark ? "dark" : "light";
  else if (t === "border") t = dark ? "border-dark" : "border";
  else if (!["dark", "light"].includes(t)) t = "dark";
  document.documentElement.dataset.theme = t;
  document.documentElement.style.setProperty("--fs", FONT_SCALE[prefs.font] || 1);
  const bg = getComputedStyle(document.documentElement).getPropertyValue("--surface").trim();
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", bg || "#151c28");
}
darkMQ?.addEventListener?.("change", applyAppearance);

// ---------- 提示 ----------
let toastTimer = null;
function toast(msg) {
  const el = $("#toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), Math.min(6000, 2200 + msg.length * 40));
}

// ---------- 事件 ----------
function onClick(e) {
  const qref = e.target.closest("a.qref");
  if (qref) {
    e.preventDefault();
    const id = decodeURIComponent(qref.getAttribute("href").replace(/^#q\//, ""));
    return openQuestion(id);
  }
  const tabBtn = e.target.closest("#tabs [data-tab]");
  if (tabBtn) {
    if (tabBtn.dataset.tab === "browse" && S.tab === "browse" && S.browse.detail) {
      S.browse.detail = null;
      renderMain();
      window.scrollTo(0, S.browse.listScroll);
      return;
    }
    return setTab(tabBtn.dataset.tab);
  }
  const el = e.target.closest("[data-act]");
  if (!el || el.disabled) return;
  const act = el.dataset.act;
  const id = el.dataset.id;
  switch (act) {
    case "goto-sync":
      return setTab("sync", { top: true });
    case "refresh":
      return pull();
    case "push":
      return push({ manual: true });
    case "card-start": {
      const deck = todayDeck();
      return startCards([...deck.due, ...deck.freshPicked], "今日复习");
    }
    case "card-resume":
      S.cardPaused = false;
      renderMain();
      return window.scrollTo(0, 0);
    case "card-reveal":
      return revealCard();
    case "card-skip":
      return skipCard();
    case "card-submit":
      return submitCard();
    case "card-allhit":
      return submitCard({ allHit: true });
    case "card-undo":
      return undoCard();
    case "card-end":
      if (S.card && S.card.phase !== "done" && S.card.results.length === 0 && !confirm("结束这一轮？")) return;
      return endCards();
    case "mark":
      if (e.target.closest(".cp-wrong")) return;
      return toggleMark(+el.dataset.i, "hit");
    case "mark-wrong":
      return toggleMark(+el.dataset.i, "wrong");
    case "new-limit":
      prefs.newLimit = +el.dataset.v;
      savePrefs();
      return renderMain({ keepScroll: true });
    case "open-q":
      return openQuestion(id);
    case "single-card": {
      const q = S.lib.byId.get(id);
      return q && startCards([q], `单题 ${q.id}`);
    }
    case "b-back":
      S.browse.detail = null;
      renderMain();
      return window.scrollTo(0, S.browse.listScroll);
    case "b-reveal":
      S.browse.revealed = true;
      return renderMain({ keepScroll: true });
    case "b-st": {
      const v = el.dataset.v;
      S.browse.st.has(v) ? S.browse.st.delete(v) : S.browse.st.add(v);
      S.browse.limit = 80;
      el.classList.toggle("on", S.browse.st.has(v));
      return refreshBrowseList();
    }
    case "b-hot":
      S.browse.hot = !S.browse.hot;
      S.browse.limit = 80;
      el.classList.toggle("on", S.browse.hot);
      return refreshBrowseList();
    case "b-more":
      S.browse.limit += 80;
      return refreshBrowseList();
    case "b-clear":
      S.browse = { ...S.browse, kw: "", st: new Set(), hot: false, cat: "", limit: 80 };
      return renderMain();
    case "queue-run": {
      const g = queueGroups().find((x) => x.key === el.dataset.key);
      return g && startCards(g.items, g.name.replace(/^\S+\s/, ""));
    }
    case "queue-toggle": {
      const k = el.dataset.key;
      S.queueOpen.has(k) ? S.queueOpen.delete(k) : S.queueOpen.add(k);
      return renderMain({ keepScroll: true });
    }
    case "toggle-token": {
      S.showToken = !S.showToken;
      const input = $('#cfgForm input[name="token"]');
      if (input) input.type = S.showToken ? "text" : "password";
      el.textContent = S.showToken ? "隐藏" : "显示";
      return;
    }
    case "theme":
      prefs.theme = el.dataset.v;
      savePrefs();
      applyAppearance();
      return renderMain({ keepScroll: true });
    case "font":
      prefs.font = el.dataset.v;
      savePrefs();
      applyAppearance();
      return renderMain({ keepScroll: true });
    case "clear-cache":
      return clearCache();
  }
}

let searchTimer = null;
function onInput(e) {
  if (e.target.id === "bSearch") {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      S.browse.kw = e.target.value;
      S.browse.limit = 80;
      refreshBrowseList();
    }, 120);
  }
}

function onChange(e) {
  if (e.target.id === "bCat") {
    S.browse.cat = e.target.value;
    S.browse.limit = 80;
    refreshBrowseList();
  } else if (e.target.dataset?.act === "b-recite") {
    S.browse.recite = e.target.checked;
    S.browse.revealed = false;
    renderMain({ keepScroll: true });
  }
}

document.addEventListener("click", onClick);
document.addEventListener("input", onInput);
document.addEventListener("change", onChange);
document.addEventListener("submit", (e) => {
  if (e.target.id === "cfgForm") {
    e.preventDefault();
    document.activeElement?.blur?.();
    saveAndTest(e.target);
  }
});

window.addEventListener("online", () => {
  paintChrome();
  if (S.pending.length) push();
  else if (mode() === "github") pull({ silent: true });
});
window.addEventListener("offline", paintChrome);

// 回到前台：距上次拉取超过 2 分钟就拉一次；否则有待同步就推
let lastWake = Date.now();
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  const stale = Date.now() - new Date(S.meta.lastPullAt || 0).getTime() > 120000;
  if (Date.now() - lastWake < 5000) return;
  lastWake = Date.now();
  if (mode() === "github" && stale) pull({ silent: true });
  else if (S.pending.length) push();
  else paintChrome();
});

// 失败后定时重试
setInterval(() => {
  if (S.pending.length && client.configured && navigator.onLine && !pushPromise) push();
  else paintChrome(); // 刷新「x 分钟前」
}, 60000);

// ---------- 启动 ----------
applyAppearance();
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("../sw.js", { scope: "/" }).catch(() => {
    /* 本地 file:// 或不支持时忽略 */
  });
}
rebuild();
renderAll();
if (mode() === "github") {
  if (navigator.onLine) pull({ silent: !!S.cache });
} else if (mode() === "local") {
  loadLocal({ silent: true });
} else if (!S.cache && S.tab !== "sync") {
  setTab("sync");
}
