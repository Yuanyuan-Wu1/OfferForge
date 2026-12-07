import { esc } from "../../../shell/shell";
import type { DiaryEnv } from "../env";
import { addDays, catColor, categoryDays, entryChars, moodEmoji, parseDay, taskDays, WEEKDAY } from "../util";
import { emptyHTML } from "./timeline";

function bars(rows: Array<{ label: string; value: number; color?: string; note?: string }>): string {
  const max = Math.max(1, ...rows.map(r => r.value));
  return `<ul class="hbars">${rows.map(r => `<li><span class="hb-label ellipsis" title="${esc(r.label)}">${esc(r.label)}</span>
    <span class="hb-track"><i style="width:${Math.max(2, Math.round((r.value / max) * 100))}%;${r.color ? `background:${r.color}` : ""}"></i></span>
    <span class="hb-val">${r.value}${r.note ? `<span class="muted small"> ${esc(r.note)}</span>` : ""}</span></li>`).join("")}</ul>`;
}

export function renderStats(host: HTMLElement, env: DiaryEnv): void {
  const p = env.project();
  if (!p.entries.length) { host.innerHTML = emptyHTML(); return; }
  const dates = p.entries.map(e => e.date);
  const chars = p.entries.reduce((n, e) => n + entryChars(e), 0);
  const moods = Object.values(p.days).map(d => d.mood).filter((m): m is number => typeof m === "number");
  const avgMood = moods.length ? moods.reduce((a, b) => a + b, 0) / moods.length : null;
  let best = 0, run = 0, prev = "";
  for (const d of dates) {
    run = prev && addDays(prev, 1) === d ? run + 1 : 1;
    best = Math.max(best, run);
    prev = d;
  }
  const analyzed = Object.values(p.days).filter(d => d.analyzedAt).length;
  const tiles: Array<[string, string]> = [
    ["日记天数", String(p.entries.length)],
    ["总字数", chars >= 10000 ? (chars / 10000).toFixed(1) + " 万" : String(chars)],
    ["平均心情", avgMood == null ? "—" : `${moodEmoji(avgMood)} ${avgMood.toFixed(1)}`],
    ["最长连续", `${best} 天`],
    ["任务数", String(p.tasks.length)],
    ["已分析", `${analyzed}/${p.entries.length}`],
  ];
  const catRows = p.categories.map(c => ({ label: c.name, value: categoryDays(p, c.id).size, color: catColor(p, c.id), note: "天" }));
  const taskRows = p.tasks.map(t => ({ t, n: taskDays(t).size }))
    .sort((a, b) => b.n - a.n).slice(0, 12)
    .map(({ t, n }) => ({ label: t.name, value: n, color: catColor(p, t.cat), note: `天 · ${t.segments.length} 阶段` }));
  const weekday = [1, 2, 3, 4, 5, 6, 0].map(w => ({ label: "周" + WEEKDAY[w], value: dates.filter(d => parseDay(d).getDay() === w).length }));
  const months = new Map<string, number>();
  for (const d of dates) months.set(d.slice(0, 7), (months.get(d.slice(0, 7)) ?? 0) + 1);
  const monthRows = [...months.entries()].slice(-12).map(([m, n]) => ({ label: m, value: n }));
  const tags = new Map<string, number>();
  for (const e of p.entries) for (const t of e.hashtags ?? []) tags.set(t, (tags.get(t) ?? 0) + 1);

  host.innerHTML = `<div class="dl-stats">
    <div class="tiles">${tiles.map(([k, v]) => `<div class="tile"><span class="tile-v">${esc(v)}</span><span class="tile-k">${esc(k)}</span></div>`).join("")}</div>
    <div class="dl-cols">
      <section class="card"><header class="card-head"><h3>分类活跃天数</h3></header>${catRows.length ? bars(catRows) : `<p class="muted">还没有分类</p>`}</section>
      <section class="card"><header class="card-head"><h3>投入最多的任务</h3></header>${taskRows.length ? bars(taskRows) : `<p class="muted">运行 AI 分析后出现</p>`}</section>
      <section class="card"><header class="card-head"><h3>写作习惯 · 星期</h3></header>${bars(weekday)}</section>
      <section class="card"><header class="card-head"><h3>每月篇数</h3></header>${bars(monthRows)}</section>
    </div>
    ${tags.size ? `<section class="card"><header class="card-head"><h3>#话题</h3></header><div class="topic-chips">${[...tags.entries()].sort((a, b) => b[1] - a[1]).slice(0, 30).map(([t, n]) => `<span class="chip static">#${esc(t)} <b>${n}</b></span>`).join("")}</div></section>` : ""}
  </div>`;
  host.onclick = null;
}
