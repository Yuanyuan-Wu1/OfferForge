import { confirmDialog, esc, ICONS } from "../../../shell/shell";
import { clearDay } from "../analyze";
import type { DiaryEnv } from "../env";
import { clone, entryChars, moodEmoji, weekdayOf } from "../util";
import { emptyHTML } from "./timeline";

export function renderEntries(host: HTMLElement, env: DiaryEnv): void {
  const p = env.project();
  const { ui } = env;
  if (!p.entries.length) { host.innerHTML = emptyHTML(); return; }
  const term = ui.search.trim().toLowerCase();
  const list = [...p.entries].reverse().filter(e => !term || [e.date, e.title ?? "", ...e.paras, p.days[e.date]?.summary ?? ""].join("\n").toLowerCase().includes(term));

  const bodyHTML = () => list.length ? list.slice(0, 120).map(e => {
    const meta = p.days[e.date];
    const open = ui.expanded.has(e.date);
    const paras = open ? e.paras : e.paras.slice(0, 2);
    return `<article class="card entry-card" id="entry-${e.date}">
      <header class="entry-head">
        <div><h3>${esc(e.date)} <span class="muted small">${weekdayOf(e.date)}</span> ${meta?.mood ? `<span title="心情 ${meta.mood}">${moodEmoji(meta.mood)}</span>` : ""}</h3>
          ${e.title ? `<p class="entry-title">${esc(e.title)}</p>` : ""}</div>
        <div class="entry-actions">
          <button class="icon-btn sm" data-edit="${e.date}" title="编辑" aria-label="编辑">✎</button>
          <button class="icon-btn sm" data-reanalyze="${e.date}" title="标记为待重新分析" aria-label="重新分析">↻</button>
          <button class="icon-btn sm danger" data-del="${e.date}" title="删除" aria-label="删除">${ICONS.close}</button>
        </div>
      </header>
      ${meta?.summary ? `<p class="entry-summary">${ICONS.sparkle}<span>${esc(meta.summary)}</span></p>` : ""}
      <div class="entry-paras">${paras.map(t => `<p>${esc(t).replace(/\n/g, "<br>")}</p>`).join("")}</div>
      <footer class="entry-foot muted small">
        <span>${e.paras.length} 段 · ${entryChars(e)} 字${meta?.analyzedAt ? " · 已分析" : " · 待分析"}${e.source ? ` · ${esc(e.source)}` : ""}</span>
        ${e.paras.length > 2 ? `<button class="link-btn" data-expand="${e.date}">${open ? "收起" : `展开全部 ${e.paras.length} 段`}</button>` : ""}
        <button class="link-btn" data-day="${e.date}">查看归档 →</button>
      </footer>
    </article>`;
  }).join("") + (list.length > 120 ? `<p class="muted small">仅显示最近 120 篇，可用搜索查找更早的日记</p>` : "")
    : `<p class="muted empty-line">没有匹配的日记</p>`;

  host.innerHTML = `<div class="dl-entries">
    <div class="search-box">${ICONS.search}<input id="dlSearch" type="search" placeholder="搜索日记内容…" value="${esc(ui.search)}"></div>
    <div id="dlEntryList">${bodyHTML()}</div></div>`;

  const input = host.querySelector<HTMLInputElement>("#dlSearch");
  let timer: ReturnType<typeof setTimeout> | undefined;
  input?.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      ui.search = input.value;
      renderEntries(host, env);
      const again = host.querySelector<HTMLInputElement>("#dlSearch");
      again?.focus();
      again?.setSelectionRange(again.value.length, again.value.length);
    }, 220);
  });

  host.onclick = async e => {
    const t = e.target as HTMLElement;
    const pick = (attr: string) => t.closest<HTMLElement>(`[${attr}]`)?.getAttribute(attr) ?? null;
    let d: string | null;
    if ((d = pick("data-expand"))) {
      if (ui.expanded.has(d)) ui.expanded.delete(d); else ui.expanded.add(d);
      renderEntries(host, env);
      return;
    }
    if ((d = pick("data-day"))) { env.openDay(d); return; }
    if ((d = pick("data-edit"))) { env.openEditor({ date: d, edit: true }); return; }
    if ((d = pick("data-reanalyze"))) {
      const next = clearDay(env.project(), d);
      const target = next.entries.find(x => x.date === d);
      if (target) target.importedAt = Date.now();
      await env.save(next);
      env.ctx.toast(`${d} 已标记为待分析，点「AI 分析」即可重新归档`, "ok");
      return;
    }
    if ((d = pick("data-del"))) {
      const date = d;
      if (!(await confirmDialog(`删除 ${date} 的日记及其归档？`, "删除", true))) return;
      const next = clone(clearDay(env.project(), date));
      next.entries = next.entries.filter(x => x.date !== date);
      delete next.days[date];
      await env.save(next, { replace: true });
      env.ctx.toast("已删除", "ok");
    }
  };
}
