import { buildDailyStudyDigest, type DiaryEntry, type DiaryProject } from "../../../core";
import { errText, esc, openModal } from "../../../shell/shell";
import { clearDay } from "../analyze";
import type { DiaryEnv } from "../env";
import { extractHashtags, parseDiaryText, splitParas } from "../parse";
import { clone, todayStr } from "../util";

function digestLine(env: DiaryEnv, date: string): { html: string; snippet: string; empty: boolean } {
  const st = env.ctx.state;
  const d = buildDailyStudyDigest(st.reviewLib, st.activity, date);
  const label = date === todayStr() ? "今日" : date.slice(5);
  const empty = !d.reviewedCount && !d.newlyGradedCount && !d.importedPosts.length;
  return {
    snippet: d.markdownSnippet,
    empty,
    html: `<span>📚 ${label} OfferForge：复习 <b>${d.reviewedCount}</b> 题 · 全中 <b>${d.fullHitCount}</b> · 首刷 <b>${d.newlyGradedCount}</b>${d.importedPosts.length ? ` · 导入 ${d.importedPosts.length} 篇面经` : ""}</span>`,
  };
}

/** 把一篇（或多篇）条目合并进项目；返回新增/更新数量 */
function mergeEntries(project: DiaryProject, incoming: DiaryEntry[]): { next: DiaryProject; added: number; updated: number; same: number } {
  let next = clone(project);
  let added = 0, updated = 0, same = 0;
  for (const e of incoming) {
    const ex = next.entries.find(x => x.date === e.date);
    if (!ex) { next.entries.push({ ...e, importedAt: Date.now() }); added++; continue; }
    if (JSON.stringify(ex.paras) === JSON.stringify(e.paras)) { same++; continue; }
    next = clearDay(next, e.date);
    const target = next.entries.find(x => x.date === e.date)!;
    target.paras = e.paras;
    if (e.title) target.title = e.title;
    if (e.hashtags) target.hashtags = e.hashtags;
    if (e.source) target.source = e.source;
    target.importedAt = Date.now();
    updated++;
  }
  next.entries.sort((a, b) => a.date.localeCompare(b.date));
  return { next, added, updated, same };
}

export function openEditor(env: DiaryEnv, opts: { date?: string; edit?: boolean; insertDigest?: boolean } = {}): void {
  const project = env.project();
  let tab: "write" | "import" = "write";
  let date = opts.date ?? todayStr();
  const editing = Boolean(opts.edit && project.entries.some(e => e.date === date));
  const existing = () => env.project().entries.find(e => e.date === date);
  let text = editing ? existing()!.paras.join("\n\n") : "";
  let title = editing ? existing()?.title ?? "" : "";
  let parsed: DiaryEntry[] = [];
  let attachDigest = true;
  const studyOn = env.ctx.state.workspace.modules.questions;

  const m = openModal({ title: editing ? `编辑 ${date} 的日记` : "写 / 导入日记", wide: true, html: "", className: "dl-root dl-editor" });

  if (opts.insertDigest && studyOn) {
    const d = digestLine(env, date);
    text = (text ? text.replace(/\s+$/, "") + "\n\n" : "") + d.snippet;
  }

  function writeHTML(): string {
    const d = digestLine(env, date);
    const ex = existing();
    return `
      ${studyOn ? `<div class="digest-banner">${d.html}<button class="btn sm" data-insert-digest>${date === todayStr() ? "插入今日 OfferForge 学习摘要" : "插入当天 OfferForge 学习摘要"}</button></div>` : ""}
      <div class="form-grid">
        <label class="field"><span>日期</span><input id="edDate" type="date" value="${esc(date)}" max="${todayStr()}" ${editing ? "disabled" : ""}></label>
        <label class="field"><span>标题（可选）</span><input id="edTitle" type="text" value="${esc(title)}" placeholder="今天的关键词" maxlength="60"></label>
      </div>
      <label class="field"><span>正文 <span class="muted small">空行分段 · 支持 #话题</span></span>
        <textarea id="edText" rows="14" placeholder="今天做了什么、想了什么、感受如何…">${esc(text)}</textarea></label>
      ${!editing && ex ? `<p class="muted small">这一天已有 ${ex.paras.length} 段日记，保存时会追加到末尾。</p>` : ""}
      <div class="row-actions end"><button class="btn" data-modal-close>取消</button><button class="btn primary" data-save-write>保存</button></div>`;
  }

  function importHTML(): string {
    const p = env.project();
    const today = todayStr();
    const d = digestLine(env, today);
    return `
      <div class="drop-zone" id="dropZone" tabindex="0">
        <p><b>拖入</b> .md / .txt 日记文件，或 <button class="link-btn" data-pick>选择文件</button></p>
        <p class="muted small">支持多天合集（以「# 2026-11-23」「## 11月23日」等日期标题分隔）和单篇（文件名或 frontmatter 中带日期）</p>
      </div>
      <label class="field"><span>或直接粘贴</span><textarea id="impText" rows="6" placeholder="# 2026-11-23&#10;今天…&#10;&#10;# 2026-11-24&#10;…"></textarea></label>
      <div class="row-actions"><button class="btn" data-parse-paste>解析粘贴内容</button></div>
      ${parsed.length ? `<h3 class="sub-h">预览 · ${parsed.length} 篇</h3>
        <ul class="import-preview">${parsed.map(e => {
          const ex = p.entries.find(x => x.date === e.date);
          const status = !ex ? `<span class="pill ok">新增</span>` : JSON.stringify(ex.paras) === JSON.stringify(e.paras) ? `<span class="pill">无变化</span>` : `<span class="pill-warn">覆盖更新</span>`;
          return `<li><b>${esc(e.date)}</b><span class="ellipsis">${esc(e.title || e.paras[0] || "")}</span><span class="muted small">${e.paras.length} 段</span>${status}</li>`;
        }).join("")}</ul>
        ${studyOn && parsed.some(e => e.date === today) ? `<label class="check"><input type="checkbox" id="attachDigest" ${attachDigest ? "checked" : ""}>
          <span>为今天的日记附加今日 OfferForge 学习摘要</span>${d.empty ? `<span class="muted small">（今天还没有学习记录）</span>` : ""}</label>` : ""}
        <div class="row-actions end"><button class="btn" data-modal-close>取消</button><button class="btn primary" data-save-import>导入 ${parsed.length} 篇</button></div>` : ""}`;
  }

  function render() {
    m.body.innerHTML = `
      ${editing ? "" : `<div class="seg-tabs"><button class="seg ${tab === "write" ? "on" : ""}" data-ed-tab="write">✍️ 写日记</button><button class="seg ${tab === "import" ? "on" : ""}" data-ed-tab="import">📂 导入文件</button></div>`}
      <div class="editor-body">${tab === "write" ? writeHTML() : importHTML()}</div>`;
    bindDrop();
  }

  function readWrite() {
    const t = m.body.querySelector<HTMLTextAreaElement>("#edText");
    if (t) text = t.value;
    const ti = m.body.querySelector<HTMLInputElement>("#edTitle");
    if (ti) title = ti.value;
    const da = m.body.querySelector<HTMLInputElement>("#edDate");
    if (da?.value) date = da.value;
  }

  async function readFiles(files: File[]) {
    const all: DiaryEntry[] = [];
    for (const f of files.filter(f => /\.(md|markdown|txt)$/i.test(f.name) || f.type.startsWith("text/"))) {
      try { all.push(...parseDiaryText(await f.text(), { fileName: f.name, source: f.name })); }
      catch (error) { env.ctx.toast(`${f.name} 解析失败：${errText(error)}`, "error"); }
    }
    const map = new Map<string, DiaryEntry>();
    for (const e of all) {
      const prev = map.get(e.date);
      if (prev) prev.paras.push(...e.paras); else map.set(e.date, e);
    }
    parsed = [...map.values()].sort((a, b) => a.date.localeCompare(b.date));
    if (!parsed.length) env.ctx.toast("没有识别到日记内容", "warn");
    render();
  }

  function bindDrop() {
    const zone = m.body.querySelector<HTMLElement>("#dropZone");
    if (!zone) return;
    zone.addEventListener("dragover", e => { e.preventDefault(); zone.classList.add("over"); });
    zone.addEventListener("dragleave", () => zone.classList.remove("over"));
    zone.addEventListener("drop", e => {
      e.preventDefault();
      zone.classList.remove("over");
      void readFiles([...(e.dataTransfer?.files ?? [])]);
    });
  }

  function insertAtCursor(snippet: string) {
    const ta = m.body.querySelector<HTMLTextAreaElement>("#edText");
    if (!ta) return;
    const start = ta.selectionStart ?? ta.value.length, end = ta.selectionEnd ?? ta.value.length;
    const before = ta.value.slice(0, start).replace(/\s*$/, ""), after = ta.value.slice(end).replace(/^\s*/, "");
    ta.value = (before ? before + "\n\n" : "") + snippet + (after ? "\n\n" + after : "");
    text = ta.value;
    ta.focus();
  }

  async function saveWrite() {
    readWrite();
    const paras = splitParas(text);
    if (!paras.length) { env.ctx.toast("正文是空的", "warn"); return; }
    let next = clone(env.project());
    const tags = extractHashtags(text);
    const ex = next.entries.find(e => e.date === date);
    if (editing && ex) {
      next = clearDay(next, date);
      const target = next.entries.find(e => e.date === date)!;
      target.paras = paras;
      if (title.trim()) target.title = title.trim(); else delete target.title;
      if (tags.length) target.hashtags = tags; else delete target.hashtags;
      target.importedAt = Date.now();
    } else if (ex) {
      ex.paras.push(...paras);
      if (title.trim() && !ex.title) ex.title = title.trim();
      if (tags.length) ex.hashtags = [...new Set([...(ex.hashtags ?? []), ...tags])];
      ex.importedAt = Date.now();
    } else {
      next.entries.push({ date, paras, importedAt: Date.now(), source: "OfferForge",
        ...(title.trim() ? { title: title.trim() } : {}), ...(tags.length ? { hashtags: tags } : {}) });
      next.entries.sort((a, b) => a.date.localeCompare(b.date));
    }
    await env.save(next);
    env.ctx.toast("日记已保存", "ok");
    m.close();
  }

  async function saveImport() {
    attachDigest = m.body.querySelector<HTMLInputElement>("#attachDigest")?.checked ?? false;
    const today = todayStr();
    const incoming = parsed.map(e => {
      if (!attachDigest || e.date !== today || !studyOn) return e;
      const d = digestLine(env, today);
      return { ...e, paras: [...e.paras, ...splitParas(d.snippet).length ? [d.snippet] : []] };
    });
    const { next, added, updated, same } = mergeEntries(env.project(), incoming);
    await env.save(next);
    env.ctx.toast(`导入完成：新增 ${added} 篇，更新 ${updated} 篇${same ? `，${same} 篇无变化` : ""}`, "ok");
    m.close();
  }

  m.body.addEventListener("click", e => {
    const t = e.target as HTMLElement;
    const tabBtn = t.closest<HTMLElement>("[data-ed-tab]");
    if (tabBtn) { readWrite(); tab = tabBtn.dataset.edTab as "write" | "import"; render(); return; }
    if (t.closest("[data-insert-digest]")) {
      readWrite();
      insertAtCursor(digestLine(env, date).snippet);
      return;
    }
    if (t.closest("[data-pick]") || t.id === "dropZone") {
      const input = document.createElement("input");
      input.type = "file";
      input.accept = ".md,.markdown,.txt,text/plain,text/markdown";
      input.multiple = true;
      input.addEventListener("change", () => { void readFiles([...(input.files ?? [])]); }, { once: true });
      input.click();
      return;
    }
    if (t.closest("[data-parse-paste]")) {
      const raw = m.body.querySelector<HTMLTextAreaElement>("#impText")?.value ?? "";
      parsed = parseDiaryText(raw, { source: "粘贴" });
      if (!parsed.length) env.ctx.toast("没有识别到日记内容", "warn");
      render();
      return;
    }
    if (t.closest("[data-save-write]")) { void saveWrite(); return; }
    if (t.closest("[data-save-import]")) { void saveImport(); return; }
  });
  m.body.addEventListener("change", e => {
    const t = e.target as HTMLInputElement;
    if (t.id === "edDate") { readWrite(); render(); }
    if (t.id === "attachDigest") attachDigest = t.checked;
  });

  render();
  requestAnimationFrame(() => m.body.querySelector<HTMLTextAreaElement>("#edText")?.focus());
}
