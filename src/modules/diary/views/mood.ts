import { esc } from "../../../shell/shell";
import type { DiaryEnv } from "../env";
import { addDays, daysBetween, moodColor, moodEmoji, todayStr, weekdayOf } from "../util";
import { emptyHTML } from "./timeline";

// 状态曲线：心情 1–5 的折线 + 7 日滑动平均，纯 SVG。

export function renderMood(host: HTMLElement, env: DiaryEnv): void {
  const p = env.project();
  const { ui } = env;
  if (!p.entries.length) { host.innerHTML = emptyHTML(); return; }
  const last = [p.entries.at(-1)!.date, todayStr()].sort().at(-1)!;
  const start = ui.range === "all" ? p.entries[0].date : addDays(last, -(Number(ui.range) - 1));
  const points = Object.entries(p.days)
    .filter(([d, m]) => d >= start && d <= last && typeof m.mood === "number")
    .map(([date, m]) => ({ date, mood: m.mood!, note: m.moodNote ?? "", summary: m.summary ?? "" }))
    .sort((a, b) => a.date.localeCompare(b.date));

  const span = Math.max(1, daysBetween(start, last));
  const W = 720, H = 240, L = 34, R = 12, T = 14, B = 26;
  const x = (d: string) => L + (daysBetween(start, d) / span) * (W - L - R);
  const y = (v: number) => T + ((5 - v) / 4) * (H - T - B);
  const line = points.map((pt, i) => `${i ? "L" : "M"}${x(pt.date).toFixed(1)},${y(pt.mood).toFixed(1)}`).join(" ");
  const avg = points.map(pt => {
    const win = points.filter(q => q.date <= pt.date && q.date > addDays(pt.date, -7));
    return { date: pt.date, v: win.reduce((n, q) => n + q.mood, 0) / win.length };
  });
  const avgLine = avg.map((pt, i) => `${i ? "L" : "M"}${x(pt.date).toFixed(1)},${y(pt.v).toFixed(1)}`).join(" ");
  const ticks = [1, 2, 3, 4, 5].map(v => `<line x1="${L}" x2="${W - R}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${L - 8}" y="${y(v) + 4}" class="axis" text-anchor="end">${v}</text>`).join("");
  const xTicks = Array.from({ length: 5 }, (_, i) => addDays(start, Math.round((span * i) / 4)))
    .map(d => `<text x="${x(d)}" y="${H - 6}" class="axis" text-anchor="middle">${d.slice(5)}</text>`).join("");
  const avgAll = points.length ? points.reduce((n, q) => n + q.mood, 0) / points.length : 0;
  const lows = points.filter(pt => pt.mood <= 2).slice(-5).reverse();
  const highs = points.filter(pt => pt.mood >= 5).slice(-5).reverse();

  host.innerHTML = `<div class="dl-mood">
    <div class="dl-toolbar"><div class="seg-tabs small">${(["30", "90", "365", "all"] as const).map(r => `<button class="seg ${ui.range === r ? "on" : ""}" data-range="${r}">${r === "all" ? "全部" : r === "365" ? "一年" : `${r} 天`}</button>`).join("")}</div>
      <span class="muted small">${points.length} 天有心情记录${points.length ? ` · 平均 ${moodEmoji(avgAll)} ${avgAll.toFixed(1)}` : ""}</span></div>
    <section class="card">
      ${points.length ? `<svg class="mood-chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="心情曲线">
        ${ticks}${xTicks}
        <path d="${avgLine}" class="avg"/>
        <path d="${line}" class="line"/>
        ${points.map(pt => `<circle cx="${x(pt.date).toFixed(1)}" cy="${y(pt.mood).toFixed(1)}" r="4.5" fill="${moodColor(pt.mood)}" data-day="${pt.date}" class="pt"><title>${pt.date} ${weekdayOf(pt.date)} · ${pt.mood} ${esc(pt.note)}</title></circle>`).join("")}
      </svg>
      <div class="mood-legend muted small"><span><i class="lg-line"></i>每日心情</span><span><i class="lg-avg"></i>7 日平均</span></div>`
        : `<p class="muted empty-line">这段时间还没有心情数据，运行「AI 分析」后会自动生成。</p>`}
    </section>
    <div class="dl-cols">
      <section class="card"><header class="card-head"><h3>😄 高光时刻</h3></header>${listHTML(highs)}</section>
      <section class="card"><header class="card-head"><h3>😣 低谷提醒</h3></header>${listHTML(lows)}</section>
    </div>
  </div>`;
  host.onclick = e => {
    const t = e.target as Element;
    const range = t.closest<HTMLElement>("[data-range]");
    if (range) { ui.range = range.dataset.range as typeof ui.range; env.rerender(); return; }
    const day = t.closest("[data-day]");
    if (day) env.openDay(day.getAttribute("data-day")!);
  };
}

function listHTML(items: Array<{ date: string; mood: number; note: string; summary: string }>): string {
  if (!items.length) return `<p class="muted empty-line">暂无</p>`;
  return `<ul class="mood-list">${items.map(pt => `<li><button class="link-row" data-day="${pt.date}">
    <span>${moodEmoji(pt.mood)}</span><span class="ml-main"><b>${pt.date.slice(5)} ${esc(pt.note)}</b><span class="muted small">${esc(pt.summary)}</span></span></button></li>`).join("")}</ul>`;
}
