import { esc } from "../../../shell/shell";
import type { DiaryEnv } from "../env";
import { catColor, moodColor, moodEmoji, todayStr } from "../util";

const pad = (n: number) => String(n).padStart(2, "0");

export function renderCalendar(host: HTMLElement, env: DiaryEnv): void {
  const p = env.project();
  const { ui } = env;
  if (!ui.calMonth) ui.calMonth = (p.entries.at(-1)?.date ?? todayStr()).slice(0, 7);
  const [y, m] = ui.calMonth.split("-").map(Number);
  const first = new Date(y, m - 1, 1);
  const daysInMonth = new Date(y, m, 0).getDate();
  const lead = (first.getDay() + 6) % 7;
  const today = todayStr();
  const entries = new Map(p.entries.map(e => [e.date, e]));
  const catsByDate = new Map<string, Set<string>>();
  const addCat = (d: string, c: string) => {
    const s = catsByDate.get(d) ?? new Set<string>();
    s.add(c);
    catsByDate.set(d, s);
  };
  for (const t of p.tasks) for (const seg of t.segments) for (const d of Object.keys(seg.refs)) if (d.startsWith(ui.calMonth)) addCat(d, t.cat);
  for (const c of p.daily) if (c.date.startsWith(ui.calMonth)) addCat(c.date, c.cat);

  const cells: string[] = [];
  for (let i = 0; i < lead; i++) cells.push(`<div class="cal-cell blank"></div>`);
  for (let d = 1; d <= daysInMonth; d++) {
    const date = `${y}-${pad(m)}-${pad(d)}`;
    const e = entries.get(date);
    const meta = p.days[date];
    const cats = [...(catsByDate.get(date) ?? [])].slice(0, 4);
    cells.push(`<button class="cal-cell ${e ? "has" : ""} ${date === today ? "today" : ""}" ${e ? `data-day="${date}"` : `data-new="${date}"`}
      title="${date}${meta?.summary ? " · " + esc(meta.summary) : ""}" ${meta?.mood ? `style="--mood:${moodColor(meta.mood)}"` : ""}>
      <span class="cal-d">${d}</span>
      ${meta?.mood ? `<span class="cal-mood">${moodEmoji(meta.mood)}</span>` : ""}
      ${e ? `<span class="cal-title ellipsis">${esc(e.title || meta?.summary || e.paras[0] || "")}</span>` : ""}
      <span class="cal-dots">${cats.map(c => `<i style="background:${catColor(p, c)}"></i>`).join("")}</span>
    </button>`);
  }
  const prevMonth = m === 1 ? `${y - 1}-12` : `${y}-${pad(m - 1)}`;
  const nextMonth = m === 12 ? `${y + 1}-01` : `${y}-${pad(m + 1)}`;
  const count = p.entries.filter(e => e.date.startsWith(ui.calMonth)).length;
  host.innerHTML = `<div class="dl-calendar card">
    <header class="cal-head">
      <button class="icon-btn" data-month="${prevMonth}" aria-label="上个月">‹</button>
      <b>${y} 年 ${m} 月</b><span class="muted small">${count} 篇</span>
      <button class="icon-btn" data-month="${nextMonth}" aria-label="下个月">›</button>
      <button class="btn ghost sm" data-month="${today.slice(0, 7)}">本月</button>
    </header>
    <div class="cal-grid">${["一", "二", "三", "四", "五", "六", "日"].map(w => `<div class="cal-wd">${w}</div>`).join("")}${cells.join("")}</div>
    ${p.categories.length ? `<div class="cal-legend">${p.categories.map(c => `<span><i style="background:${catColor(p, c.id)}"></i>${esc(c.name)}</span>`).join("")}</div>` : ""}
  </div>`;
  host.onclick = e => {
    const t = e.target as HTMLElement;
    const month = t.closest<HTMLElement>("[data-month]");
    if (month) { ui.calMonth = month.dataset.month!; env.rerender(); return; }
    const day = t.closest<HTMLElement>("[data-day]");
    if (day) { env.openDay(day.dataset.day!); return; }
    const fresh = t.closest<HTMLElement>("[data-new]");
    if (fresh && fresh.dataset.new! <= todayStr()) env.openEditor({ date: fresh.dataset.new });
  };
}
