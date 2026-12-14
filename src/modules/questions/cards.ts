import {
  buildDeck, buildFirstPassDeck, CIRCLED, forecast, gradeCardAnswer, newOpId, nextStatus, render as renderMd, reviewLine,
  schedule, todayStr,
  type GradeResult, type Question, type ReviewMark, type ReviewOp,
} from "../../core";
import {
  confirmDialog, errText, esc, ICONS, llmOrToast, statusBadge,
  type AppContext, type ModuleInstance, type Route,
} from "../../shell/shell";

/* ───────────── 会话状态（跨路由保留，暂停后可恢复） ───────────── */

interface CardResult { qid: string; op?: ReviewOp; skipped?: boolean; score?: number; total?: number }
interface Session {
  kind: "today" | "first" | "custom";
  label: string;
  ids: string[];
  idx: number;
  results: CardResult[];
  startedAt: string;
  /** 练习模式：题目取自浏览题库（含仅读文件），作答不写复习记录、不改题目状态 */
  practice?: boolean;
  /** 练习模式下牌组涉及的题库文件，刷新后按需重新加载 */
  paths?: string[];
}

const SESSION_KEY = "offerforge.cardSession";
const LIMIT_KEY = "offerforge.freshLimit";

function loadSession(scope: string): Session | null {
  try {
    const key = `${SESSION_KEY}.${scope}`;
    const saved = localStorage.getItem(key);
    const legacy = saved === null ? localStorage.getItem(SESSION_KEY) : null;
    const raw = JSON.parse(saved ?? legacy ?? "null") as Session | null;
    if (legacy && raw && Array.isArray(raw.ids)) {
      localStorage.setItem(key, legacy);
      localStorage.removeItem(SESSION_KEY);
    }
    return raw && Array.isArray(raw.ids) ? raw : null;
  } catch { return null; }
}
function saveSession(s: Session | null) {
  try {
    const key = `${SESSION_KEY}.${sessionScope}`;
    if (s) localStorage.setItem(key, JSON.stringify(s));
    else localStorage.removeItem(key);
  } catch { /* ignore */ }
}

let sessionScope = "";
let session: Session | null = null;
const card = {
  phase: "front" as "front" | "back",
  answer: "",
  marks: [] as ReviewMark[],
  grade: null as GradeResult | null,
  grading: false,
  showAnswer: false,
  qid: "",
};
let freshLimit = (() => { try { return Number(localStorage.getItem(LIMIT_KEY)) || 10; } catch { return 10; } })();

function resetCard(qid = "") {
  card.phase = "front";
  card.answer = "";
  card.marks = [];
  card.grade = null;
  card.grading = false;
  card.showAnswer = false;
  card.qid = qid;
}

/* ───────────── 语音输入 ───────────── */

interface SpeechRecognitionLike {
  lang: string; continuous: boolean; interimResults: boolean;
  onresult: ((e: { resultIndex: number; results: ArrayLike<{ isFinal: boolean; 0: { transcript: string } }> }) => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onend: (() => void) | null;
  start(): void; stop(): void; abort(): void;
}
type SRCtor = new () => SpeechRecognitionLike;

function speechCtor(): SRCtor | undefined {
  const w = window as unknown as { SpeechRecognition?: SRCtor; webkitSpeechRecognition?: SRCtor };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition;
}

interface Recorder { stop(): Promise<string>; cancel(): void }

function startBrowserSpeech(onText: (text: string) => void, onEnd: () => void): Recorder {
  const Ctor = speechCtor();
  if (!Ctor) throw new Error("当前浏览器不支持语音识别，可以改用手动输入");
  const rec = new Ctor();
  rec.lang = "zh-CN";
  rec.continuous = true;
  rec.interimResults = true;
  let finalText = "";
  let latest = "";
  rec.onresult = e => {
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      const r = e.results[i];
      if (r.isFinal) finalText += r[0].transcript;
      else interim += r[0].transcript;
    }
    latest = finalText + interim;
    onText(latest);
  };
  rec.onerror = e => { if (e.error !== "aborted" && e.error !== "no-speech") onText(latest); };
  let resolveStop: ((t: string) => void) | null = null;
  rec.onend = () => {
    onEnd();
    resolveStop?.(latest);
  };
  rec.start();
  return {
    stop: () => new Promise<string>(resolve => { resolveStop = resolve; rec.stop(); setTimeout(() => resolve(latest), 1500); }),
    cancel: () => rec.abort(),
  };
}

function downsample(input: Float32Array, rate: number): Int16Array {
  const ratio = rate / 16000;
  const length = Math.floor(input.length / ratio);
  const out = new Int16Array(length);
  for (let i = 0; i < length; i++) {
    const start = Math.floor(i * ratio), end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j++) sum += input[j];
    const v = Math.max(-1, Math.min(1, sum / Math.max(1, end - start)));
    out[i] = v < 0 ? v * 0x8000 : v * 0x7fff;
  }
  return out;
}

async function companionPost<T>(url: string, body: BodyInit, json = true): Promise<T> {
  const res = await fetch(url, {
    method: "POST", cache: "no-store", body,
    headers: { "X-OfferLib": "1", "Content-Type": json ? "application/json" : "application/octet-stream" },
  });
  const data = await res.json().catch(() => ({})) as T & { error?: string };
  if (!res.ok) throw new Error(data.error || `本地伴侣 HTTP ${res.status}`);
  return data;
}

async function startCompanionAsr(base: string, q: Question, onText: (text: string) => void): Promise<Recorder> {
  const { id } = await companionPost<{ id: string }>(base + "/api/asr/start", JSON.stringify({ title: q.title, points: q.points }));
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  } catch (error) {
    void companionPost(base + "/api/asr/cancel", JSON.stringify({ id })).catch(() => undefined);
    throw new Error("无法使用麦克风：" + errText(error));
  }
  const audio = new AudioContext();
  const source = audio.createMediaStreamSource(stream);
  const proc = audio.createScriptProcessor(4096, 1, 1);
  let chunks: Int16Array[] = [];
  let chain: Promise<void> = Promise.resolve();
  proc.onaudioprocess = e => { chunks.push(downsample(e.inputBuffer.getChannelData(0), audio.sampleRate)); };
  source.connect(proc);
  proc.connect(audio.destination);
  const flush = () => {
    if (!chunks.length) return chain;
    const total = chunks.reduce((n, c) => n + c.length, 0);
    const merged = new Int16Array(total);
    let offset = 0;
    for (const c of chunks) { merged.set(c, offset); offset += c.length; }
    chunks = [];
    chain = chain.then(async () => {
      const res = await companionPost<{ text?: string }>(`${base}/api/asr/chunk?id=${encodeURIComponent(id)}`, new Blob([merged]), false);
      if (typeof res.text === "string") onText(res.text);
    }).catch(() => undefined);
    return chain;
  };
  const timer = setInterval(() => { void flush(); }, 400);
  const teardown = () => {
    clearInterval(timer);
    try { source.disconnect(); proc.disconnect(); } catch { /* ignore */ }
    stream.getTracks().forEach(t => t.stop());
    void audio.close().catch(() => undefined);
  };
  return {
    async stop() {
      teardown();
      await flush();
      const res = await companionPost<{ text?: string }>(base + "/api/asr/stop", JSON.stringify({ id }));
      return res.text ?? "";
    },
    cancel() {
      teardown();
      void companionPost(base + "/api/asr/cancel", JSON.stringify({ id })).catch(() => undefined);
    },
  };
}

let companionAsrReady: boolean | null = null;

/* ───────────── 模块 ───────────── */

export function mountCards(root: HTMLElement, ctx: AppContext, route: Route): ModuleInstance {
  const lib = () => ctx.state.reviewLib;
  /** 当前会话的取题来源：练习模式用浏览题库，正式复习只用复习题库 */
  const sessionLib = () => session?.practice ? ctx.state.browseLib : ctx.state.reviewLib;
  const requestedBanks = new Set<string>();
  const settledBanks = new Set<string>();
  let recorder: Recorder | null = null;
  let recording = false;
  let pausedView = false;
  let customDeck: { ids: string[]; label: string; practice: boolean } | null = null;
  const practiceTag = `<span class="practice-tag" title="作答、判分照常，但不写复习记录、不改题目状态">练习 · 不计入复习</span>`;

  function selectWorkspaceSession() {
    const scope = ctx.storageScope();
    if (sessionScope === scope) return;
    sessionScope = scope;
    session = loadSession(scope);
    resetCard();
  }
  selectWorkspaceSession();

  const current = (): Question | undefined => session && session.idx < session.ids.length ? sessionLib().byId.get(session.ids[session.idx]) : undefined;

  /** 练习牌组所在的题库文件是否都已载入（仅读文件是按需加载的） */
  function practiceBanksReady(): boolean {
    if (!session?.practice) return true;
    // 已尝试过（含加载失败、文件已删除）的不再等待，交给 dropMissing 剔除
    const missing = (session.paths ?? []).filter(path => ctx.state.docCache.get(path)?.kind !== "card-bank" && !settledBanks.has(path));
    for (const path of missing) {
      if (requestedBanks.has(path)) continue;
      requestedBanks.add(path);
      void ctx.openLibraryFile(path).catch(() => undefined).finally(() => {
        settledBanks.add(path);
        if (!current()) renderAll();
      });
    }
    return !missing.length;
  }

  function dropMissing() {
    if (!session || ctx.state.loading || !practiceBanksReady()) return;
    const before = session.ids.length;
    const done = session.ids.slice(0, session.idx);
    const rest = session.ids.slice(session.idx).filter(id => sessionLib().byId.get(id)?.points.length);
    session.ids = [...done, ...rest];
    if (session.ids.length !== before) saveSession(session);
  }

  function todayIds(): string[] {
    const deck = buildDeck(lib().questions);
    const fresh = freshLimit >= 999 ? deck.fresh : deck.fresh.slice(0, freshLimit);
    return [...deck.due, ...fresh].map(q => q.id);
  }

  async function start(kind: Session["kind"], label: string, ids: string[], practice = false) {
    if (!ids.length) { ctx.toast(practice ? "这组没有带得分点的题" : "这组没有可复习的题", "warn"); return; }
    if (session && session.idx > 0 && session.idx < session.ids.length) {
      const ok = await confirmDialog(`当前还有一组未完成的复习（${session.label} ${session.idx}/${session.ids.length}），要放弃并开始新的一组吗？`, "开始新的一组");
      if (!ok) return;
    }
    session = { kind, label, ids, idx: 0, results: [], startedAt: new Date().toISOString() };
    if (practice) {
      const source = ctx.state.browseLib.byId;
      session.practice = true;
      session.paths = [...new Set(ids.flatMap(id => source.get(id)?.sourcePath ?? []))];
    }
    pausedView = false;
    saveSession(session);
    resetCard(ids[0]);
    renderAll();
  }

  /* ───── 首页 ───── */

  function homeHTML(): string {
    const qs = lib().questions;
    const deck = buildDeck(qs);
    const first = buildFirstPassDeck(qs);
    const fc = forecast(qs, 7);
    const max = Math.max(1, ...fc.map(d => d.n));
    const todayCount = deck.due.length + (freshLimit >= 999 ? deck.fresh.length : Math.min(freshLimit, deck.fresh.length));
    const paused = session && session.idx < session.ids.length ? session : null;
    const weekday = ["日", "一", "二", "三", "四", "五", "六"];
    return `<div class="cards-home">
      ${paused ? `<section class="card resume-card">
        <div><h3>继续上次的${paused.practice ? "练习" : "复习"}</h3><p class="muted">${paused.practice ? `${practiceTag} ` : ""}${esc(paused.label)} · 已完成 ${paused.idx}/${paused.ids.length}</p></div>
        <div class="row-actions"><button class="btn primary" data-resume>继续</button><button class="btn ghost" data-discard>放弃</button></div>
      </section>` : ""}
      ${customDeck ? `<section class="card deck-card custom">
        <div class="deck-icon">🎯</div><div class="deck-main"><h3>${esc(customDeck.label)}</h3><p class="muted">${customDeck.ids.length} 道题${customDeck.practice ? ` · ${practiceTag}` : ""}</p></div>
        <button class="btn primary" data-start="custom">开始</button></section>` : ""}
      <div class="deck-grid">
        <section class="card deck-card">
          <div class="deck-icon">📅</div>
          <div class="deck-main"><h3>今日牌组</h3>
            <p class="muted">到期 <b>${deck.due.length}</b> · 新题 <b>${deck.fresh.length}</b></p>
            <div class="limit-row"><span class="muted small">新题上限</span>${[5, 10, 20, 999].map(n => `<button class="chip ${freshLimit === n ? "on" : ""}" data-limit="${n}">${n === 999 ? "全部" : n}</button>`).join("")}</div>
          </div>
          <button class="btn primary" data-start="today" ${todayCount ? "" : "disabled"}>开始 · ${todayCount}</button>
        </section>
        <section class="card deck-card first">
          <div class="deck-icon">⏳</div>
          <div class="deck-main"><h3>新题首刷</h3><p class="muted">刚导入、状态为 ⏳ 的题：<b>${first.length}</b></p>
            <p class="muted small">首刷后按得分变成 ✅ / 🟡 / ❌，进入遗忘曲线排期</p></div>
          <button class="btn primary" data-start="first" ${first.length ? "" : "disabled"}>开始 · ${first.length}</button>
        </section>
      </div>
      <section class="card">
        <header class="card-head"><h3>未来 7 天到期</h3><span class="muted small">共 ${fc.reduce((n, d) => n + d.n, 0)} 题</span></header>
        <div class="forecast">${fc.map((d, i) => {
          const dt = new Date(d.date + "T00:00:00");
          return `<div class="fc-col" title="${d.date}：${d.n} 题"><span class="fc-n">${d.n || ""}</span><div class="fc-bar"><i style="height:${Math.round((d.n / max) * 100)}%"></i></div>
            <span class="fc-d">${i === 0 ? "今天" : "周" + weekday[dt.getDay()]}</span></div>`;
        }).join("")}</div>
      </section>
      ${!qs.length && !ctx.state.loading ? `<div class="empty-state"><p>题库为空，先去导入面经吧。</p><button class="btn primary" data-go-import>去导入</button></div>` : ""}
    </div>`;
  }

  /* ───── 卡片 ───── */

  function progressHTML(): string {
    if (!session) return "";
    const n = session.ids.length;
    const pct = Math.round((session.idx / Math.max(1, n)) * 100);
    return `<div class="card-progress">
      <button class="btn ghost sm" data-pause>${ICONS.back}<span>暂停</span></button>
      <div class="cp-main"><div class="cp-label"><b>${esc(session.label)}</b>${session.practice ? practiceTag : ""}<span class="muted">${Math.min(session.idx + 1, n)} / ${n}</span></div>
        <div class="cp-bar"><i style="width:${pct}%"></i></div></div>
      ${session.results.length ? `<button class="btn ghost sm" data-undo title="撤销上一题">↶ 撤销</button>` : ""}
    </div>`;
  }

  function frontHTML(q: Question): string {
    const s = schedule(q.reviews);
    const voiceLabel = recording ? "停止录音" : "语音作答";
    return `<article class="flashcard front">
      <div class="fc-meta">${statusBadge(q.status)}<code>${esc(q.sourceId ?? q.id)}</code>
        ${q.freq ? `<span class="badge ${q.freq >= 2 ? "hot" : ""}">×${q.freq}</span>` : ""}
        <span class="badge">${s.isNew ? "新题" : `档位 ${s.level}`}</span>
        ${q.project ? `<span class="badge">🧩 ${esc(q.project)}</span>` : ""}</div>
      <div class="fc-path muted small">${esc(q.path.join(" › "))}</div>
      <h2 class="fc-title">${esc(q.title)}</h2>
      ${q.variants.length ? `<details class="fc-variants"><summary>其他问法（${q.variants.length}）</summary><ul>${q.variants.map(v => `<li>${esc(v)}</li>`).join("")}</ul></details>` : ""}
      <p class="muted small">共 ${q.points.length} 个得分点 · 先口述或写下你的回答</p>
      <textarea id="cardAnswer" class="answer-input" rows="6" placeholder="在这里写下或说出你的回答（可选）。AI 判分会逐条对照得分点…">${esc(card.answer)}</textarea>
      <div class="fc-actions">
        <button class="btn ${recording ? "danger rec" : ""}" data-voice>${ICONS.mic}<span>${voiceLabel}</span></button>
        <button class="btn primary" data-grade ${card.grading ? "disabled" : ""}>${ICONS.sparkle}<span>${card.grading ? "判分中…" : "AI 判分"}</span></button>
        <button class="btn" data-flip>直接翻面</button>
      </div>
    </article>`;
  }

  function backHTML(q: Question): string {
    const g = card.grade;
    const hits = card.marks.filter(m => m === "hit").length;
    const n = q.points.length;
    const markBtn = (i: number, m: ReviewMark, label: string) =>
      `<button class="mark mark-${m} ${card.marks[i] === m ? "on" : ""}" data-mark="${i}:${m}" aria-pressed="${card.marks[i] === m}">${label}</button>`;
    return `<article class="flashcard back">
      <div class="fc-meta">${statusBadge(q.status)}<code>${esc(q.sourceId ?? q.id)}</code>${g ? `<span class="badge ai">AI · ${esc(g.model)}</span>` : ""}</div>
      <h2 class="fc-title">${esc(q.title)}</h2>
      ${card.answer.trim() ? `<details class="my-answer"><summary>我的回答</summary><p>${esc(card.answer)}</p></details>` : ""}
      ${g?.summary ? `<div class="ai-summary">${ICONS.sparkle}<span>${esc(g.summary)}</span></div>` : ""}
      ${g?.corrections.length ? `<div class="ai-corrections muted small">语音纠正：${g.corrections.map(c => `${esc(c.from)} → ${esc(c.to)}`).join("；")}</div>` : ""}
      <ol class="mark-list">${q.points.map((p, i) => {
        const v = g?.points[i];
        return `<li class="mark-row m-${card.marks[i] ?? "none"}">
          <div class="mr-text"><span class="pt-no">${CIRCLED[i] ?? i + 1}</span><span>${esc(p)}</span></div>
          ${v && (v.evidence || v.reason) ? `<div class="mr-ai"><span class="verdict v-${v.verdict}">${{ hit: "答出", miss: "没提到", wrong: "说错" }[v.verdict]}</span>
            ${v.evidence ? `<q>${esc(v.evidence)}</q>` : ""}${v.reason ? `<span class="muted">${esc(v.reason)}</span>` : ""}</div>` : ""}
          <div class="mr-btns">${markBtn(i, "hit", "✓ 答出")}${markBtn(i, "miss", "○ 漏")}${markBtn(i, "wrong", "✗ 错")}</div>
        </li>`;
      }).join("")}</ol>
      <details class="full-answer" ${card.showAnswer ? "open" : ""}><summary>完整答案</summary><div class="md">${renderMd(q.answer || "（暂无答案）",
        ctx.libraryLinkResolver(q.sourcePath ?? ctx.state.workspace.paths.knowledge))}</div></details>
      <div class="fc-submit">
        <span class="score-preview">${scorePreview(q, hits)}</span>
        <div class="fc-actions">
          <button class="btn ghost" data-skip>跳过</button>
          <button class="btn" data-allhit>全中</button>
          <button class="btn primary" data-submit>提交</button>
        </div>
      </div>
    </article>`;
  }

  function scorePreview(q: Question, hits: number): string {
    const n = q.points.length;
    return session?.practice ? `得分 <b>${hits}/${n}</b> · 练习不改状态`
      : `得分 <b>${hits}/${n}</b> → ${statusBadge(nextStatus(q.status, hits, n))}`;
  }

  function doneHTML(): string {
    if (!session) return "";
    const graded = session.results.filter(r => !r.skipped);
    const full = graded.filter(r => r.score === r.total).length;
    const points = graded.reduce((sum, r) => sum + (r.score ?? 0), 0);
    const total = graded.reduce((sum, r) => sum + (r.total ?? 0), 0);
    const note = session.practice ? `练习模式：未写入复习记录${total ? ` · 本组得分点 ${points}/${total}` : ""}`
      : ctx.state.pendingOps.length ? `${ctx.state.pendingOps.length} 条记录正在同步…` : "复习记录已写入题库";
    return `<div class="cards-done card">
      <div class="big-emoji">🎉</div><h2>本组完成</h2>
      <p class="muted">${esc(session.label)} · ${session.practice ? "练习" : "复习"} ${graded.length} 题 · 全中 ${full} · 跳过 ${session.results.length - graded.length}</p>
      <p class="muted small">${note}</p>
      <div class="row-actions center">
        ${session.results.length ? `<button class="btn ghost" data-undo>↶ 撤销最后一题</button>` : ""}
        <button class="btn primary" data-finish>完成</button></div>
    </div>`;
  }

  function renderAll() {
    selectWorkspaceSession();
    void stopRecording(true);
    if (session) dropMissing();
    const q = current();
    if (!session || pausedView) {
      root.innerHTML = `<div class="mod-head"><h1 class="mod-title">卡片复习</h1></div>${homeHTML()}`;
      return;
    }
    if (!q && session.idx >= session.ids.length) {
      root.innerHTML = `<div class="mod-head"><h1 class="mod-title">卡片复习</h1></div>${doneHTML()}`;
      return;
    }
    if (!q) {
      const waiting = ctx.state.loading || !practiceBanksReady();
      root.innerHTML = `<div class="mod-head"><h1 class="mod-title">卡片复习</h1></div>${waiting ? `<div class="skeleton-card"></div>` : homeHTML()}`;
      return;
    }
    if (card.qid !== q.id) resetCard(q.id);
    root.innerHTML = `<div class="card-stage">${progressHTML()}${card.phase === "front" ? frontHTML(q) : backHTML(q)}</div>`;
  }

  function rerenderCardOnly() {
    const q = current();
    const stage = root.querySelector(".card-stage");
    if (!q || !stage) return renderAll();
    stage.innerHTML = progressHTML() + (card.phase === "front" ? frontHTML(q) : backHTML(q));
  }

  /* ───── 动作 ───── */

  function flip() {
    const q = current();
    if (!q) return;
    if (!card.marks.length) card.marks = q.points.map(() => "miss");
    card.phase = "back";
    rerenderCardOnly();
    root.querySelector(".flashcard")?.scrollIntoView({ block: "start", behavior: "smooth" });
  }

  async function aiGrade() {
    const q = current();
    if (!q) return;
    if (recording) await stopRecording();
    const answer = (root.querySelector<HTMLTextAreaElement>("#cardAnswer")?.value ?? card.answer).trim();
    card.answer = answer;
    if (!answer) { ctx.toast("先写下或说出你的回答，再让 AI 判分", "warn"); return; }
    const llm = llmOrToast(ctx);
    if (!llm) return;
    card.grading = true;
    rerenderCardOnly();
    const profile = q.project ? ctx.state.profiles.profiles.find(p => p.enabled && (p.id === q.project || p.name === q.project)) : undefined;
    try {
      const grade = await gradeCardAnswer(llm, { title: q.title, points: q.points, answer, profile });
      if (card.qid !== q.id) return;
      card.grade = grade;
      card.marks = grade.points.map(p => p.verdict);
      card.phase = "back";
    } catch (error) {
      ctx.toast(`判分失败：${errText(error)}`, "error");
    } finally {
      card.grading = false;
      if (card.qid === q.id) rerenderCardOnly();
    }
  }

  async function submit(allHit = false) {
    const q = current();
    if (!q || !session) return;
    const n = q.points.length;
    const marks: ReviewMark[] = allHit ? q.points.map(() => "hit") : q.points.map((_, i) => card.marks[i] ?? "miss");
    const score = marks.filter(m => m === "hit").length;
    if (session.practice) {
      session.results.push({ qid: q.id, score, total: n });
      session.idx++;
      saveSession(session);
      resetCard(session.ids[session.idx] ?? "");
      renderAll();
      return;
    }
    const to = nextStatus(q.status, score, n);
    const today = todayStr();
    const op: ReviewOp = {
      opId: newOpId(), type: "append", qid: q.sourceId ?? q.id, targetPath: q.sourcePath || ctx.state.workspace.paths.knowledge,
      line: reviewLine(today, marks, q.points, q.status, to),
      status: to, prevStatus: q.status, pointsCount: n, createdAt: new Date().toISOString(),
    };
    const from = q.status;
    session.results.push({ qid: q.id, op, score, total: n });
    session.idx++;
    saveSession(session);
    resetCard(session.ids[session.idx] ?? "");
    await ctx.queueReviewOp(op);
    if (from === "⏳" || from === "⏸" || !["✅", "🟡", "❌"].includes(from)) {
      void ctx.recordActivity([{ date: today, at: op.createdAt, type: "graded", id: q.id, from, to }]);
    }
    renderAll();
  }

  function skip() {
    if (!session) return;
    const q = current();
    session.results.push({ qid: q?.id ?? "", skipped: true });
    session.idx++;
    saveSession(session);
    resetCard(session.ids[session.idx] ?? "");
    renderAll();
  }

  async function undo() {
    if (!session || !session.results.length) return;
    const last = session.results.pop()!;
    session.idx = Math.max(0, session.idx - 1);
    saveSession(session);
    resetCard(session.ids[session.idx] ?? "");
    if (last.op) {
      const undoOp: ReviewOp = { ...last.op, opId: newOpId(), type: "undo", createdAt: new Date().toISOString() };
      await ctx.queueReviewOp(undoOp);
      ctx.toast("已撤销上一题的复习记录", "ok");
    }
    renderAll();
  }

  async function toggleVoice() {
    if (recording) { await stopRecording(); return; }
    const q = current();
    if (!q) return;
    const ta = root.querySelector<HTMLTextAreaElement>("#cardAnswer");
    const prefix = (ta?.value ?? card.answer).trim();
    const join = (text: string) => (prefix ? prefix + (text ? "\n" : "") : "") + text;
    const onText = (text: string) => {
      card.answer = join(text);
      const el = root.querySelector<HTMLTextAreaElement>("#cardAnswer");
      if (el) el.value = card.answer;
    };
    try {
      const base = ctx.companionBase();
      if (ctx.state.adapter.mode === "local" && companionAsrReady === null) {
        try {
          const res = await fetch(base + "/api/asr/status", { cache: "no-store" });
          companionAsrReady = res.ok && Boolean((await res.json() as { configured?: boolean }).configured);
        } catch { companionAsrReady = false; }
      }
      if (ctx.state.adapter.mode === "local" && companionAsrReady) {
        recorder = await startCompanionAsr(base, q, onText);
      } else {
        recorder = startBrowserSpeech(onText, () => { if (recording) void stopRecording(); });
      }
      recording = true;
      rerenderCardOnly();
    } catch (error) {
      recorder = null;
      recording = false;
      ctx.toast(errText(error), "error");
    }
  }

  async function stopRecording(cancel = false) {
    if (!recorder) { recording = false; return; }
    const r = recorder;
    recorder = null;
    recording = false;
    if (cancel) { r.cancel(); return; }
    const ta = root.querySelector<HTMLTextAreaElement>("#cardAnswer");
    const before = ta?.value ?? card.answer;
    try {
      const finalText = await r.stop();
      if (finalText && !before.includes(finalText)) {
        const lines = before.split("\n");
        lines[lines.length - 1] = finalText;
        card.answer = lines.join("\n");
      } else card.answer = before;
    } catch (error) {
      card.answer = before;
      ctx.toast(`识别结束时出错：${errText(error)}`, "warn");
    }
    rerenderCardOnly();
  }

  /* ───── 事件 ───── */

  const onClick = (e: MouseEvent) => {
    const t = e.target as HTMLElement;
    const el = (sel: string) => t.closest<HTMLElement>(sel);
    let x: HTMLElement | null;
    if ((x = el("[data-start]"))) {
      const kind = x.dataset.start;
      if (kind === "today") void start("today", "今日牌组", todayIds());
      else if (kind === "first") void start("first", "⏳ 新题首刷", buildFirstPassDeck(lib().questions).map(q => q.id));
      else if (kind === "custom" && customDeck) void start("custom", customDeck.label, customDeck.ids, customDeck.practice);
      return;
    }
    if ((x = el("[data-limit]"))) {
      freshLimit = Number(x.dataset.limit) || 10;
      try { localStorage.setItem(LIMIT_KEY, String(freshLimit)); } catch { /* ignore */ }
      renderAll();
      return;
    }
    if (el("[data-resume]")) { pausedView = false; resetCard(session ? session.ids[session.idx] ?? "" : ""); renderAll(); return; }
    if (el("[data-discard]") || el("[data-finish]")) { pausedView = false; session = null; saveSession(null); resetCard(); renderAll(); return; }
    if (el("[data-pause]")) { pausedView = true; renderAll(); return; }
    if (el("[data-go-import]")) { ctx.navigate("import"); return; }
    if (el("[data-flip]")) { card.answer = root.querySelector<HTMLTextAreaElement>("#cardAnswer")?.value ?? card.answer; flip(); return; }
    if (el("[data-grade]")) { void aiGrade(); return; }
    if (el("[data-voice]")) { card.answer = root.querySelector<HTMLTextAreaElement>("#cardAnswer")?.value ?? card.answer; void toggleVoice(); return; }
    if ((x = el("[data-mark]"))) {
      const [i, m] = x.dataset.mark!.split(":");
      card.marks[Number(i)] = m as ReviewMark;
      const q = current();
      if (q) {
        const row = x.closest(".mark-row");
        row?.querySelectorAll(".mark").forEach(b => { b.classList.toggle("on", b === x); b.setAttribute("aria-pressed", String(b === x)); });
        row?.setAttribute("class", `mark-row m-${m}`);
        const hits = card.marks.filter(v => v === "hit").length;
        const preview = root.querySelector(".score-preview");
        if (preview) preview.innerHTML = scorePreview(q, hits);
      }
      return;
    }
    if (el("[data-skip]")) { skip(); return; }
    if (el("[data-allhit]")) { void submit(true); return; }
    if (el("[data-submit]")) { void submit(false); return; }
    if (el("[data-undo]")) { void undo(); return; }
  };

  const onInput = (e: Event) => {
    const t = e.target as HTMLTextAreaElement;
    if (t.id === "cardAnswer") card.answer = t.value;
  };

  const onKey = (e: KeyboardEvent) => {
    const t = e.target as HTMLElement;
    if (t.id === "cardAnswer" && e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void aiGrade(); return; }
    if (t.closest("input, textarea, select")) return;
    if (!current() || pausedView) return;
    if (card.phase === "front" && (e.key === " " || e.key === "Enter")) { e.preventDefault(); flip(); }
    else if (card.phase === "back" && e.key === "Enter") { e.preventDefault(); void submit(false); }
  };

  root.addEventListener("click", onClick);
  root.addEventListener("input", onInput);
  document.addEventListener("keydown", onKey);

  const unsubscribe = ctx.subscribe(reason => {
    if (reason !== "library" && reason !== "all") return;
    // 卡片作答中不打断（避免清空输入）；首页与完成页实时刷新
    if (!session || pausedView || session.idx >= session.ids.length || !current()) renderAll();
  });

  function applyRoute(r: Route) {
    pausedView = false;
    const deck = r.params.get("deck");
    const ids = (r.params.get("ids") || "").split(",").map(s => s.trim()).filter(Boolean);
    const auto = r.params.get("autostart") === "1";
    const practice = r.params.get("practice") === "1";
    if (ids.length) customDeck = { ids, label: r.params.get("label") || (practice ? "练习分组" : "自定义分组"), practice };
    if (deck || ids.length) history.replaceState(null, "", "#/cards");
    renderAll();
    if (!auto) return;
    const go = () => {
      if (deck === "today") void start("today", "今日牌组", todayIds());
      else if (deck === "first") void start("first", "⏳ 新题首刷", buildFirstPassDeck(lib().questions).map(q => q.id));
      else if (customDeck) {
        const source = customDeck.practice ? ctx.state.browseLib : lib();
        void start("custom", customDeck.label, customDeck.ids.filter(id => source.byId.get(id)?.points.length), customDeck.practice);
      }
    };
    if (ctx.state.loading && !lib().questions.length) {
      const off = ctx.subscribe(reason => { if (reason === "all" && !ctx.state.loading) { off(); go(); } });
    } else go();
  }
  applyRoute(route);

  return {
    update: applyRoute,
    destroy() {
      stopRecording(true);
      root.removeEventListener("click", onClick);
      root.removeEventListener("input", onInput);
      document.removeEventListener("keydown", onKey);
      unsubscribe();
    },
  };
}
