import { isMockLLM } from "../../../core";
import { errText, esc, ICONS, llmOrToast, openModal } from "../../../shell/shell";
import { pendingDates, runIncremental } from "../analyze";
import type { DiaryEnv } from "../env";

/** AI 增量分析面板：只分析新增 / 修改过的日子，逐日合并并即时保存 */
export function openAnalyze(env: DiaryEnv): void {
  let all = false;
  let running = false;
  let ctrl: AbortController | null = null;
  let progress = { done: 0, total: 0, date: "" };
  const log: string[] = [];
  const m = openModal({
    title: "AI 分析", html: "", className: "dl-root",
    onClose: () => ctrl?.abort(),
  });

  function render() {
    const p = env.project();
    const pending = pendingDates(p);
    let modelLabel = "";
    let llmError = "";
    try {
      const llm = env.ctx.resolveLLM();
      modelLabel = isMockLLM(llm) ? "演示模式（规则模拟，不调用 AI）" : `${llm.model} · ${llm.baseUrl.replace(/^https?:\/\//, "")}`;
    } catch (error) { llmError = errText(error); }
    const pct = progress.total ? Math.round((progress.done / progress.total) * 100) : 0;
    m.body.innerHTML = `
      <div class="analyze-info">
        <div class="tile"><span class="tile-v">${pending.length}</span><span class="tile-k">待分析天数</span></div>
        <div class="tile"><span class="tile-v">${p.entries.length}</span><span class="tile-k">日记总数</span></div>
        <div class="tile"><span class="tile-v">${p.categories.length}</span><span class="tile-k">分类</span></div>
      </div>
      <p class="muted small">按天增量归档：每一天的段落会被归到任务 / 阶段与每日标签，并生成心情与一句话小结。已分析过且未修改的日子会跳过。
        ${p.categories.length ? "" : "<b>当前没有分类，会先由 AI 生成一套分类。</b>"}</p>
      ${llmError ? `<div class="warn-box">${esc(llmError)} <button class="link-btn" data-go-llm>去设置 →</button></div>` : `<p class="small">模型：${esc(modelLabel)}</p>`}
      <label class="check"><input type="checkbox" id="anAll" ${all ? "checked" : ""} ${running ? "disabled" : ""}><span>重新分析全部 ${p.entries.length} 天（会覆盖已有归档）</span></label>
      ${running || progress.total ? `<div class="progress"><i style="width:${pct}%"></i></div>
        <p class="muted small">${running ? `正在分析 ${esc(progress.date)}（${progress.done + 1}/${progress.total}）…` : `完成 ${progress.done}/${progress.total}`}</p>` : ""}
      ${log.length ? `<ul class="an-log small">${log.slice(-6).map(l => `<li>${esc(l)}</li>`).join("")}</ul>` : ""}
      <div class="row-actions end">
        ${running ? `<button class="btn danger" data-stop>停止</button>` : `<button class="btn" data-modal-close>关闭</button>
          <button class="btn primary" data-run ${llmError || (!all && !pending.length && p.categories.length) ? "disabled" : ""}>${ICONS.sparkle}<span>开始分析</span></button>`}
      </div>`;
  }

  async function run() {
    const llm = llmOrToast(env.ctx);
    if (!llm) return;
    running = true;
    ctrl = new AbortController();
    progress = { done: 0, total: 0, date: "" };
    render();
    try {
      await runIncremental(llm, env.project(), {
        all, signal: ctrl.signal,
        onProgress: (done, total, date) => {
          if (done && progress.date) log.push(`✓ ${progress.date}`);
          progress = { done, total, date };
          render();
        },
        onDay: async p => { await env.save(p); },
      });
      env.ctx.toast("AI 分析完成", "ok");
    } catch (error) {
      if (!ctrl.signal.aborted) {
        log.push(`✗ ${progress.date || "分类"}：${errText(error)}`);
        env.ctx.toast(`分析中断：${errText(error)}（已完成的日子已保存）`, "error");
      }
    } finally {
      running = false;
      ctrl = null;
      render();
    }
  }

  m.body.addEventListener("click", e => {
    const t = e.target as HTMLElement;
    if (t.closest("[data-run]")) { void run(); return; }
    if (t.closest("[data-stop]")) { ctrl?.abort(); return; }
    if (t.closest("[data-go-llm]")) { m.close(); env.ctx.navigate("settings", "llm"); }
  });
  m.body.addEventListener("change", e => {
    const t = e.target as HTMLInputElement;
    if (t.id === "anAll") { all = t.checked; render(); }
  });
  render();
}
