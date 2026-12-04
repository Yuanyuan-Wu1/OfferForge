// 导入面经：输入帖子链接 → 服务端查重 → 自动打开浏览器（默认 Edge），claude -p --chrome 抓正文和图片
// → claude -p（Opus，规则见 agent/CLAUDE.md）识图、拆题、去重合并、写得分点和答案，写入两份 Markdown。
// 导入前自动备份；导入后文件没再被改过就能一键撤销。

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const st = {
  url: localStorage.getItem("offerlib.importUrl") || "",
  jobId: localStorage.getItem("offerlib.importJob") || "",
  job: null,
  env: null, // /api/import/status
  timer: 0,
};

let ctx = null; // { postJSON, toast, isActive, reload }

const STALE = "后台服务还是旧版本，没有导入接口：双击「停止 OfferLib」再重新打开 OfferLib";
const STAGES = [
  ["check", "查重"],
  ["fetch", "抓取帖子"],
  ["analyze", "分析写入"],
];

const hintText = (env) =>
  `粘贴小红书或牛客的帖子链接，点「导入」：自动用 ${env?.browser || "浏览器"} 打开帖子抓正文和图片，再由 Claude（${env?.analyzeModel || "opus"}）按规则识图、拆题、去重合并，新题直接写好得分点和答案（状态先记 ❌），写入两份 Markdown。用的是你的 Claude 订阅额度。`;

const envText = (env) =>
  env.stale
    ? STALE
    : [env.claude ? "Claude Code ✓" : "Claude Code ✗ 没找到", env.browserFound ? `${env.browser} ✓` : `${env.browser || "浏览器"} ✗ 没找到`].join("　");

export function render(el, c) {
  ctx = c;
  el.innerHTML = view();
  bind(el);
  if (!st.env) loadEnv();
  if (st.jobId && !st.job) poll();
}

function view() {
  const busy = st.job?.state === "running";
  return `<div class="imp">
    <h2>导入面经 <span class="imp-tag">测试版</span></h2>
    <p class="imp-hint">${esc(hintText(st.env))}</p>
    <form class="imp-form" id="impForm">
      <input id="impUrl" type="url" placeholder="https://www.xiaohongshu.com/explore/…" value="${esc(st.url)}" autocomplete="off" ${busy ? "disabled" : ""}>
      <button class="btn primary" type="submit" ${busy ? "disabled" : ""}>${busy ? "导入中…" : "导入"}</button>
    </form>
    <div class="imp-env ${st.env?.stale ? "stale" : ""}">${st.env ? esc(envText(st.env)) : "检查环境…"}</div>
    <div id="impJob">${jobView()}</div>
  </div>`;
}

function stageBar(j) {
  const cur = STAGES.findIndex(([k]) => k === j.stage);
  return `<div class="imp-stages">${STAGES.map(([, label], i) => {
    const cls = i < cur || j.state === "done" ? "ok" : i === cur ? (j.state === "error" ? "bad" : "run") : "";
    return `<span class="${cls}">${i + 1}. ${label}</span>`;
  }).join("<i>›</i>")}</div>`;
}

function undoView(j, text) {
  if (!j.undo) return "";
  if (j.undo.done) return `<div class="imp-undo">已撤销，两份 Markdown 已恢复到导入前。</div>`;
  return `<div class="imp-undo"><button class="btn small" id="impUndo">撤销这次导入</button> <span>${esc(text)}</span></div>`;
}

function resultView(j) {
  const r = j.result;
  if (!r || r.task !== "import") return "";
  const qlink = (id) => `<a href="#q/${encodeURIComponent(id)}" class="imp-q">${esc(id)}</a>`;
  const added = r.added || [];
  const merged = r.merged || [];
  return `<div class="card imp-result">
    <h3>导入结果${r.post ? ` · ${esc(r.post.date)} ${esc(r.post.title)}` : ""}</h3>
    ${r.summary ? `<p class="imp-summary">${esc(r.summary)}</p>` : ""}
    <div class="imp-cols">
      <div><b>新增 ${added.length} 题</b><ul>${
        added
          .map((a) => `<li>${qlink(a.id)} ${esc(a.status || "")} ${esc(a.title || "")}${a.project ? ` <span class="imp-proj">${esc(a.project)}</span>` : ""}</li>`)
          .join("") || "<li>无</li>"
      }</ul></div>
      <div><b>合并 ${merged.length} 题</b><ul>${merged.map((m) => `<li>${qlink(m.id)} 出现 ${esc(m.freq)} 次</li>`).join("") || "<li>无</li>"}</ul></div>
    </div>
    ${r.skipped ? `<div class="imp-meta">已略去：${esc(r.skipped)}</div>` : ""}
    ${(r.notes || []).length ? `<div class="imp-notes"><b>需要你看一下</b><ul>${r.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul></div>` : ""}
    ${
      j.checks?.length
        ? `<div class="imp-err"><b>格式检查发现问题</b><ul>${j.checks.map((c) => `<li>${esc(c)}</li>`).join("")}</ul></div>`
        : `<div class="imp-okline">格式检查通过</div>`
    }
    ${undoView(j, `恢复到导入前的两份 Markdown（备份在 runtime/backups/${j.id}/）`)}
  </div>`;
}

function postView(p) {
  if (!p) return "";
  const okImgs = p.images.filter((i) => !i.error).length;
  return `<details class="card imp-post" ${st.job?.result ? "" : "open"}>
    <summary>帖子：${esc(p.platform)} · ${esc(p.date || "日期未知")} · ${esc(p.title || "（无标题）")} · 正文 ${p.desc.length} 字 · 图片 ${okImgs}/${p.images.length}</summary>
    <pre class="imp-desc">${esc(p.desc || "（正文为空，内容可能在图片里）")}</pre>
    <div class="imp-imgs">${p.images
      .map(
        (i, k) => `<a href="${esc(i.src)}" target="_blank" rel="noreferrer" title="${esc(i.error || `${Math.round(i.bytes / 1024)} KB`)}">
        <img src="${esc(i.src)}" referrerpolicy="no-referrer" loading="lazy" alt="图 ${k + 1}">${i.error ? `<span class="imp-err">下载失败</span>` : ""}</a>`
      )
      .join("")}</div>
  </details>`;
}

function jobView() {
  const j = st.job;
  if (!j) return "";
  const head =
    j.state === "running" ? `<b class="run">进行中</b> · ${j.elapsed}s` : j.state === "done" ? `<b class="ok">完成</b> · 用时 ${j.elapsed}s` : `<b class="bad">失败</b> · ${j.elapsed}s`;
  const u = j.usage;
  const usage = u ? ` · 输出 ${u.output_tokens} tokens` : "";
  const steps = (j.steps || []).map((s) => `<li><span class="t">${s.t.toFixed(1)}s</span>${esc(s.text)}</li>`).join("");
  return `${stageBar(j)}
    ${resultView(j)}
    ${j.error ? `<div class="card imp-err">${esc(j.error)}${undoView(j, "文件可能已被改了一部分，可以恢复到导入前")}</div>` : ""}
    ${postView(j.post)}
    <details class="card imp-log" ${j.state === "running" ? "open" : ""}><summary>${head}${usage} · 过程 ${(j.steps || []).length} 步</summary><ol>${steps}</ol></details>`;
}

function bind(el) {
  const input = el.querySelector("#impUrl");
  input?.addEventListener("input", () => {
    st.url = input.value;
    localStorage.setItem("offerlib.importUrl", st.url);
  });
  el.querySelector("#impForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const url = input.value.trim();
    if (!url) return ctx.toast("先粘贴帖子链接");
    try {
      const { id } = await ctx.postJSON("/api/import/start", { url });
      st.jobId = id;
      st.job = { state: "running", stage: "check", steps: [], elapsed: 0 };
      localStorage.setItem("offerlib.importJob", id);
      refresh();
      poll();
    } catch (err) {
      ctx.toast(/HTTP 404/.test(err.message) ? STALE : err.message);
    }
  });
  // 结果区是局部刷新的，撤销按钮用事件委托
  el.querySelector("#impJob")?.addEventListener("click", async (e) => {
    if (!e.target.closest("#impUndo")) return;
    if (!confirm("撤销这次导入？两份 Markdown 会恢复到导入前的样子。")) return;
    try {
      await ctx.postJSON("/api/import/undo", { id: st.jobId });
      ctx.toast("已撤销这次导入");
      await poll();
      ctx.reload?.();
    } catch (err) {
      ctx.toast(err.message);
    }
  });
}

async function loadEnv() {
  try {
    const res = await fetch("/api/import/status");
    // 前端文件是直接从磁盘读的，后台服务没重启时会有新页面、旧接口
    st.env = res.ok ? await res.json() : { stale: true };
  } catch {
    st.env = { claude: false, browser: "浏览器", browserFound: false };
  }
  refresh();
}

async function poll() {
  clearTimeout(st.timer);
  if (!st.jobId) return;
  const wasRunning = st.job?.state === "running";
  try {
    const res = await fetch(`/api/import/job?id=${encodeURIComponent(st.jobId)}`);
    if (!res.ok) {
      st.jobId = "";
      st.job = null;
      localStorage.removeItem("offerlib.importJob");
      return refresh();
    }
    st.job = await res.json();
  } catch {
    /* 服务暂时连不上，下次再试 */
  }
  refresh();
  if (!st.job || st.job.state === "running") st.timer = setTimeout(poll, 1500);
  else if (wasRunning) ctx?.reload?.(); // 导入结束：重新读题库
}

// 只在导入页可见时更新局部，避免打断其他视图和输入框
function refresh() {
  if (!ctx?.isActive()) return;
  const root = document.querySelector(".imp");
  if (!root) return;
  const busy = st.job?.state === "running";
  const btn = root.querySelector("#impForm button");
  const input = root.querySelector("#impUrl");
  if (btn) {
    btn.disabled = busy;
    btn.textContent = busy ? "导入中…" : "导入";
  }
  if (input) input.disabled = busy;
  const envEl = root.querySelector(".imp-env");
  if (envEl && st.env) envEl.textContent = envText(st.env);
  envEl?.classList.toggle("stale", !!st.env?.stale);
  const hint = root.querySelector(".imp-hint");
  if (hint) hint.textContent = hintText(st.env);
  // 局部重绘时保留用户展开 / 收起的状态
  const box = root.querySelector("#impJob");
  const prev = new Map([...box.querySelectorAll("details")].map((d) => [d.className, d.open]));
  box.innerHTML = jobView();
  box.querySelectorAll("details").forEach((d) => prev.has(d.className) && (d.open = prev.get(d.className)));
}
