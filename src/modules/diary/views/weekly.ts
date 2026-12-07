import { errText, esc, ICONS, llmOrToast } from "../../../shell/shell";
import { generateWeekly } from "../analyze";
import type { DiaryEnv } from "../env";
import { addDays, clone, moodEmoji, weekStart } from "../util";
import { emptyHTML } from "./timeline";

export function renderWeekly(host: HTMLElement, env: DiaryEnv): void {
  const p = env.project();
  const { ui } = env;
  if (!p.entries.length) { host.innerHTML = emptyHTML(); return; }
  const weeks = [...new Set(p.entries.map(e => weekStart(e.date)))].sort().reverse();
  host.innerHTML = `<div class="dl-weekly">${weeks.map(w => {
    const end = addDays(w, 6);
    const list = p.entries.filter(e => e.date >= w && e.date <= end);
    const moods = list.map(e => p.days[e.date]?.mood).filter((m): m is number => typeof m === "number");
    const avg = moods.length ? moods.reduce((a, b) => a + b, 0) / moods.length : null;
    const r = p.weekly[w];
    const busy = ui.weeklyBusy === w;
    return `<section class="card week-card">
      <header class="card-head"><div><h3>${r ? esc(r.title) : `${w.slice(5)} ~ ${end.slice(5)}`}</h3>
        <p class="muted small">${w} ~ ${end} · ${list.length} 篇${avg != null ? ` · ${moodEmoji(avg)} ${avg.toFixed(1)}` : ""}</p></div>
        <button class="btn sm ${r ? "ghost" : "primary"}" data-gen-week="${w}" ${ui.weeklyBusy ? "disabled" : ""}>${ICONS.sparkle}<span>${busy ? "生成中…" : r ? "重新生成" : "AI 周报"}</span></button></header>
      ${r ? `<p>${esc(r.summary)}</p>
        <div class="dl-cols tight">
          ${r.highlights.length ? `<div><h4>✨ 亮点</h4><ul>${r.highlights.map(h => `<li>${esc(h)}</li>`).join("")}</ul></div>` : ""}
          ${r.concerns.length ? `<div><h4>⚠️ 留意</h4><ul>${r.concerns.map(h => `<li>${esc(h)}</li>`).join("")}</ul></div>` : ""}
        </div>` : ""}
      <div class="week-days">${list.map(e => `<button class="chip" data-day="${e.date}">${e.date.slice(5)} ${moodEmoji(p.days[e.date]?.mood)}</button>`).join("")}</div>
    </section>`;
  }).join("")}</div>`;

  host.onclick = async e => {
    const t = e.target as HTMLElement;
    const day = t.closest<HTMLElement>("[data-day]");
    if (day) { env.openDay(day.dataset.day!); return; }
    const gen = t.closest<HTMLElement>("[data-gen-week]");
    if (!gen || ui.weeklyBusy) return;
    const week = gen.dataset.genWeek!;
    const llm = llmOrToast(env.ctx);
    if (!llm) return;
    ui.weeklyBusy = week;
    env.rerender();
    try {
      const report = await generateWeekly(llm, env.project(), week);
      const next = clone(env.project());
      next.weekly[week] = report;
      await env.save(next);
      env.ctx.toast("周报已生成", "ok");
    } catch (error) {
      env.ctx.toast(`生成失败：${errText(error)}`, "error");
    } finally {
      ui.weeklyBusy = "";
      env.rerender();
    }
  };
}
