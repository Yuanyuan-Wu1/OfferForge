import { esc } from "../../../shell/shell";
import type { DiaryEnv } from "../env";
import { addDays, catColor, dateSpan, hexAlpha, moodColor, parseDay, taskDays, todayStr, WEEKDAY } from "../util";

// 时间轴：横轴为日期，纵轴为「分类 → 任务」。bars 分类按任务阶段画连续色带，daily 分类每天一个标签格。

export function renderTimeline(host: HTMLElement, env: DiaryEnv): void {
  const p = env.project();
  const { ui } = env;
  if (!p.entries.length) {
    host.innerHTML = emptyHTML();
    return;
  }
  const first = p.entries[0].date;
  const last = [p.entries.at(-1)!.date, todayStr()].sort().at(-1)!;
  const start = ui.range === "all" ? first : [first, addDays(last, -(Number(ui.range) - 1))].sort().at(-1)!;
  const days = dateSpan(start, last);
  const entryDates = new Set(p.entries.map(e => e.date));
  const cats = p.categories.filter(c => !ui.hiddenCats.has(c.id));

  const header = days.map(d => {
    const dt = parseDay(d);
    const isMonth = dt.getDate() === 1 || d === start;
    const wk = dt.getDay();
    return `<div class="tl-hd ${wk === 0 || wk === 6 ? "we" : ""} ${isMonth ? "mstart" : ""}" title="${d} 周${WEEKDAY[wk]}">
      ${isMonth ? `<span class="tl-month">${dt.getMonth() + 1}月</span>` : ""}<span>${dt.getDate()}</span></div>`;
  }).join("");

  const moodRow = `<div class="tl-label tl-sticky"><span>心情</span></div>${days.map(d => {
    const m = p.days[d]?.mood;
    return `<button class="tl-cell mood" ${entryDates.has(d) ? `data-day="${d}"` : "disabled"} title="${d}${m ? ` 心情 ${m}${p.days[d]?.moodNote ? " · " + esc(p.days[d]!.moodNote!) : ""}` : ""}">
      ${m ? `<i class="dot" style="background:${moodColor(m)}"></i>` : entryDates.has(d) ? `<i class="dot hollow"></i>` : ""}</button>`;
  }).join("")}`;

  let rows = "";
  for (const cat of cats) {
    const color = catColor(p, cat.id);
    rows += `<div class="tl-cat tl-sticky" style="--c:${color}"><i class="cat-dot"></i><b>${esc(cat.name)}</b><span class="muted small">${cat.mode === "daily" ? "每日" : "任务"}</span></div>
      <div class="tl-cat-fill" style="grid-column: span ${days.length}"></div>`;
    if (cat.mode === "daily") {
      const tags = cat.tags ?? [];
      const byDate = new Map(p.daily.filter(c => c.cat === cat.id).map(c => [c.date, c]));
      rows += `<div class="tl-label tl-sticky"><span class="muted">每日标签</span></div>${days.map(d => {
        const cell = byDate.get(d);
        if (!cell) return `<div class="tl-cell"></div>`;
        const ti = Math.max(0, tags.findIndex(t => t.id === cell.tag));
        const alpha = tags.length > 1 ? 0.95 - (ti / (tags.length - 1)) * 0.6 : 0.85;
        const tagName = tags[ti]?.name ?? cell.tag;
        return `<button class="tl-cell on" data-day="${d}" style="background:${hexAlpha(color, alpha)}" title="${d} · ${esc(tagName)} · ${esc(cell.label)}"></button>`;
      }).join("")}`;
      continue;
    }
    const tasks = p.tasks.filter(t => t.cat === cat.id)
      .map(t => ({ t, map: taskDays(t) }))
      .filter(x => [...x.map.keys()].some(d => d >= start && d <= last))
      .sort((a, b) => ([...a.map.keys()].sort()[0] ?? "").localeCompare([...b.map.keys()].sort()[0] ?? ""));
    if (!tasks.length) {
      rows += `<div class="tl-label tl-sticky"><span class="muted small">（这段时间没有任务）</span></div><div class="tl-empty" style="grid-column: span ${days.length}"></div>`;
      continue;
    }
    for (const { t, map } of tasks) {
      let prevSeg = -1;
      rows += `<div class="tl-label tl-sticky" title="${esc(t.desc ?? t.name)}"><span class="ellipsis">${esc(t.name)}</span></div>${days.map(d => {
        const seg = map.get(d);
        if (seg == null) { return `<div class="tl-cell"></div>`; }
        const startSeg = seg !== prevSeg;
        prevSeg = seg;
        const alpha = 0.9 - (seg % 4) * 0.16;
        const segName = t.segments[seg]?.name ?? "";
        return `<button class="tl-cell on bar ${startSeg ? "seg-start" : ""}" data-day="${d}" data-task="${esc(t.id)}" style="background:${hexAlpha(color, alpha)}"
          title="${d} · ${esc(t.name)} › ${esc(segName)}">${startSeg ? `<span class="seg-label">${esc(segName)}</span>` : ""}</button>`;
      }).join("")}`;
    }
  }

  const uncategorized = !p.categories.length
    ? `<div class="tl-hint card">还没有分类。点右上角 <b>AI 分析</b> 自动生成分类并归档，或在 <b>分类</b> 中手动创建。</div>` : "";

  host.innerHTML = `
    <div class="dl-toolbar">
      <div class="seg-tabs small">${(["30", "90", "365", "all"] as const).map(r => `<button class="seg ${ui.range === r ? "on" : ""}" data-range="${r}">${r === "all" ? "全部" : r === "365" ? "一年" : `${r} 天`}</button>`).join("")}</div>
      <div class="dl-cat-filter">${p.categories.map(c => `<button class="chip ${ui.hiddenCats.has(c.id) ? "" : "on"}" data-cat-toggle="${esc(c.id)}" style="--c:${catColor(p, c.id)}"><i class="cat-dot"></i>${esc(c.name)}</button>`).join("")}</div>
    </div>
    ${uncategorized}
    <div class="tl-scroll" id="tlScroll">
      <div class="tl-grid" style="--days:${days.length}">
        <div class="tl-corner tl-sticky">${esc(start.slice(0, 7))}</div>${header}
        ${moodRow}
        ${rows}
      </div>
    </div>
    <p class="muted small dl-foot">点击任意色块查看当天日记与引用段落 · 共 ${days.length} 天，其中 ${days.filter(d => entryDates.has(d)).length} 天有日记</p>`;

  const scroller = host.querySelector<HTMLElement>("#tlScroll");
  if (scroller) requestAnimationFrame(() => { scroller.scrollLeft = scroller.scrollWidth; });

  host.onclick = e => {
    const t = e.target as HTMLElement;
    const range = t.closest<HTMLElement>("[data-range]");
    if (range) { ui.range = range.dataset.range as typeof ui.range; env.rerender(); return; }
    const toggle = t.closest<HTMLElement>("[data-cat-toggle]");
    if (toggle) {
      const id = toggle.dataset.catToggle!;
      if (ui.hiddenCats.has(id)) ui.hiddenCats.delete(id); else ui.hiddenCats.add(id);
      env.rerender();
      return;
    }
    const cell = t.closest<HTMLElement>("[data-day]");
    if (cell) env.openDay(cell.dataset.day!, cell.dataset.task);
  };
}

export function emptyHTML(): string {
  return `<div class="empty-state card dl-empty">
    <div class="big-emoji">📔</div><h3>还没有日记</h3>
    <p class="muted">写下今天的第一篇，或导入 .md / .txt 日记文件。DiaryLens 会用 AI 把日记归档成任务时间轴、心情曲线和周报。</p>
    <div class="row-actions center"><button class="btn primary" data-dl-act="write">写/导入日记</button><button class="btn" data-dl-act="sample">加载示例</button></div>
  </div>`;
}
