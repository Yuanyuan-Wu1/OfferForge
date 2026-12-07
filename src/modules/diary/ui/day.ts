import { esc, openModal } from "../../../shell/shell";
import type { DiaryEnv } from "../env";
import { catColor, moodEmoji, weekdayOf } from "../util";

/** 单日详情：段落 + 每段被哪些任务 / 每日标签引用 */
export function openDay(env: DiaryEnv, date: string, focusTask?: string): void {
  const p = env.project();
  const entry = p.entries.find(e => e.date === date);
  const meta = p.days[date];
  const refs = new Map<number, Array<{ label: string; color: string; task?: string }>>();
  const add = (i: number, label: string, color: string, task?: string) => refs.set(i, [...(refs.get(i) ?? []), { label, color, task }]);
  const tasksToday: Array<{ name: string; seg: string; color: string; id: string }> = [];
  for (const t of p.tasks) {
    for (const seg of t.segments) {
      const r = seg.refs[date];
      if (!r?.length) continue;
      tasksToday.push({ name: t.name, seg: seg.name, color: catColor(p, t.cat), id: t.id });
      for (const i of r) add(i, `${t.name} › ${seg.name}`, catColor(p, t.cat), t.id);
    }
  }
  const dailyToday = p.daily.filter(c => c.date === date);
  for (const c of dailyToday) {
    const cat = p.categories.find(x => x.id === c.cat);
    const tag = cat?.tags?.find(t => t.id === c.tag)?.name ?? c.tag;
    for (const i of c.paras) add(i, `${cat?.name ?? c.cat} · ${tag}`, catColor(p, c.cat));
  }
  const html = `
    <div class="day-head">
      <div><b>${esc(date)}</b> <span class="muted">${weekdayOf(date)}</span>${entry?.title ? ` · ${esc(entry.title)}` : ""}</div>
      ${meta?.mood ? `<span class="pill">${moodEmoji(meta.mood)} ${meta.mood}${meta.moodNote ? " · " + esc(meta.moodNote) : ""}</span>` : ""}
    </div>
    ${meta?.summary ? `<p class="entry-summary">✨ ${esc(meta.summary)}</p>` : ""}
    ${tasksToday.length || dailyToday.length ? `<div class="day-tags">
      ${tasksToday.map(t => `<span class="chip static ${focusTask === t.id ? "on" : ""}" style="--c:${t.color}"><i class="cat-dot"></i>${esc(t.name)} › ${esc(t.seg)}</span>`).join("")}
      ${dailyToday.map(c => {
        const cat = p.categories.find(x => x.id === c.cat);
        return `<span class="chip static" style="--c:${catColor(p, c.cat)}"><i class="cat-dot"></i>${esc(cat?.name ?? c.cat)} · ${esc(cat?.tags?.find(t => t.id === c.tag)?.name ?? c.tag)}${c.label ? ` · ${esc(c.label)}` : ""}</span>`;
      }).join("")}</div>` : meta?.analyzedAt ? "" : `<p class="muted small">这一天还没有 AI 归档</p>`}
    ${entry ? `<div class="day-paras">${entry.paras.map((t, i) => {
      const r = refs.get(i) ?? [];
      const hit = focusTask && r.some(x => x.task === focusTask);
      return `<div class="day-para ${hit ? "hit" : ""}" ${hit ? `style="--c:${r.find(x => x.task === focusTask)!.color}"` : ""}>
        <span class="para-no">${i + 1}</span><div><p>${esc(t).replace(/\n/g, "<br>")}</p>
        ${r.length ? `<div class="para-refs">${r.map(x => `<span style="--c:${x.color}"><i class="cat-dot"></i>${esc(x.label)}</span>`).join("")}</div>` : ""}</div></div>`;
    }).join("")}</div>` : `<p class="muted">这一天没有日记</p>`}
    <div class="row-actions end">
      <button class="btn" data-day-edit>编辑</button>
      <button class="btn primary" data-modal-close>关闭</button>
    </div>`;
  const m = openModal({ title: "日记详情", html, wide: true, className: "dl-root" });
  m.body.querySelector("[data-day-edit]")?.addEventListener("click", () => {
    m.close();
    env.openEditor({ date, edit: Boolean(entry) });
  });
  if (focusTask) requestAnimationFrame(() => m.body.querySelector(".day-para.hit")?.scrollIntoView({ block: "center" }));
}
