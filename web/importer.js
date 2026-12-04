// 导入面经（测试版）：输入帖子链接 → 服务端自动打开浏览器（默认 Edge），调用 claude -p --chrome 抓正文和图片 → 这里展示。
// 只抓取、不写题库；分析、去重合并、批改是后续步骤。

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const st = {
  url: localStorage.getItem("offerlib.importUrl") || "",
  jobId: localStorage.getItem("offerlib.importJob") || "",
  job: null,
  env: null, // /api/import/status
  timer: 0,
};

let ctx = null;

const hintText = (env) =>
  `粘贴小红书或牛客的帖子链接。会自动使用 ${env?.browser || "浏览器"}（没开时最小化启动），由 Claude 通过 Claude in Chrome 扩展读出正文和图片，用的是你的 Claude 订阅额度。`;

const STALE = "后台服务还是旧版本，没有导入接口：双击「停止 OfferLib」再重新打开 OfferLib";
const envText = (env) =>
  env.stale ? STALE : [env.claude ? "Claude Code ✓" : "Claude Code ✗ 没找到", env.browserFound ? `${env.browser} ✓` : `${env.browser || "浏览器"} ✗ 没找到`].join("　"); // { postJSON, toast, isActive }

export function render(el, c) {
  ctx = c;
  el.innerHTML = view();
  bind(el);
  if (!st.env) loadEnv();
  if (st.jobId && !st.job) poll();
}

function view() {
  const j = st.job;
  const busy = j?.state === "running";
  const env = st.env;
  const envLine = env ? envText(env) : "检查环境…";
  return `<div class="imp">
    <h2>导入面经 <span class="imp-tag">测试版 · 只抓取</span></h2>
    <p class="imp-hint">${esc(hintText(env))}</p>
    <form class="imp-form" id="impForm">
      <input id="impUrl" type="url" placeholder="https://www.xiaohongshu.com/explore/…" value="${esc(st.url)}" autocomplete="off" ${busy ? "disabled" : ""}>
      <button class="btn primary" type="submit" ${busy ? "disabled" : ""}>${busy ? "抓取中…" : "抓取"}</button>
    </form>
    <div class="imp-env ${env?.stale ? "stale" : ""}">${esc(envLine)}</div>
    <div id="impJob">${jobView()}</div>
  </div>`;
}

function jobView() {
  const j = st.job;
  if (!j) return "";
  const steps = j.steps.map((s) => `<li><span class="t">${s.t.toFixed(1)}s</span>${esc(s.text)}</li>`).join("");
  const head =
    j.state === "running" ? `<b class="run">进行中</b> · ${j.elapsed}s` : j.state === "done" ? `<b class="ok">完成</b> · 用时 ${j.elapsed}s` : `<b class="bad">失败</b>`;
  let out = `<div class="card imp-log"><h3>${head}</h3><ol>${steps}</ol>${j.error ? `<div class="imp-err">${esc(j.error)}</div>` : ""}</div>`;
  const r = j.result;
  if (r) {
    const okImgs = r.images.filter((i) => !i.error).length;
    out += `<div class="card imp-post">
      <h3>${esc(r.platform)} · ${esc(r.date || "日期未知")} · 帖子 ID ${esc(r.postId)}</h3>
      <div class="imp-title">${esc(r.title || "（无标题）")}</div>
      <pre class="imp-desc">${esc(r.desc || "（正文为空，内容可能在图片里）")}</pre>
      <div class="imp-meta">正文 ${r.desc.length} 字 · 图片 ${okImgs}/${r.images.length} 张已下载</div>
      <div class="imp-imgs">${r.images
        .map((i, k) => `<a href="${esc(i.src)}" target="_blank" rel="noreferrer" title="${esc(i.error || `${Math.round(i.bytes / 1024)} KB`)}">
          <img src="${esc(i.src)}" referrerpolicy="no-referrer" loading="lazy" alt="图 ${k + 1}">${i.error ? `<span class="imp-err">下载失败</span>` : ""}</a>`)
        .join("")}</div>
    </div>`;
  }
  return out;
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
      st.job = { state: "running", steps: [], elapsed: 0 };
      localStorage.setItem("offerlib.importJob", id);
      refresh();
      poll();
    } catch (err) {
      ctx.toast(/HTTP 404/.test(err.message) ? STALE : err.message);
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
  if (!st.job || st.job.state === "running") st.timer = setTimeout(poll, 1000);
}

// 只在导入页可见时更新局部，避免打断其他视图
function refresh() {
  if (!ctx?.isActive()) return;
  const root = document.querySelector(".imp");
  if (!root) return;
  const busy = st.job?.state === "running";
  const btn = root.querySelector("#impForm button");
  const input = root.querySelector("#impUrl");
  if (btn) {
    btn.disabled = busy;
    btn.textContent = busy ? "抓取中…" : "抓取";
  }
  if (input) input.disabled = busy;
  const envEl = root.querySelector(".imp-env");
  if (envEl && st.env) envEl.textContent = envText(st.env);
  envEl?.classList.toggle("stale", !!st.env?.stale);
  const hint = root.querySelector(".imp-hint");
  if (hint) hint.textContent = hintText(st.env);
  root.querySelector("#impJob").innerHTML = jobView();
}
