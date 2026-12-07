import type { DiaryCategory } from "../../../core";
import { confirmDialog, errText, esc, ICONS, llmOrToast, openModal } from "../../../shell/shell";
import { proposeCategories } from "../analyze";
import type { DiaryEnv } from "../env";
import { clone, PALETTE, slugId } from "../util";

export function openCategories(env: DiaryEnv): void {
  let cats: DiaryCategory[] = clone(env.project().categories);
  let locked = env.project().categoriesLocked;
  let busy = false;
  const m = openModal({ title: "分类管理", wide: true, html: "", className: "dl-root" });

  function render() {
    m.body.innerHTML = `
      <p class="muted small">「任务」型分类会在时间轴上按任务与阶段画色带；「每日」型分类每天打一个标签（如情绪、作息）。AI 分析时只会把日记归档到这里的分类。</p>
      <div class="cat-list">${cats.map((c, i) => `<div class="cat-row" data-i="${i}">
        <input type="color" value="${esc(c.color || PALETTE[i % PALETTE.length])}" data-f="color" aria-label="颜色">
        <input type="text" value="${esc(c.name)}" data-f="name" placeholder="分类名" aria-label="分类名">
        <select data-f="mode" aria-label="类型"><option value="bars" ${c.mode === "bars" ? "selected" : ""}>任务</option><option value="daily" ${c.mode === "daily" ? "selected" : ""}>每日</option></select>
        <input type="text" value="${esc(c.desc ?? "")}" data-f="desc" placeholder="归类说明（可选）" class="grow" aria-label="说明">
        ${c.mode === "daily" ? `<input type="text" value="${esc((c.tags ?? []).map(t => t.name).join("，"))}" data-f="tags" placeholder="标签，用逗号分隔" class="grow" aria-label="标签">` : ""}
        <button class="icon-btn sm danger" data-del="${i}" aria-label="删除">${ICONS.close}</button>
      </div>`).join("") || `<p class="muted empty-line">还没有分类</p>`}</div>
      <div class="row-actions">
        <button class="btn" data-add>＋ 新增分类</button>
        <button class="btn" data-ai ${busy ? "disabled" : ""}>${ICONS.sparkle}<span>${busy ? "生成中…" : "AI 建议分类"}</span></button>
        <label class="check"><input type="checkbox" id="catLock" ${locked ? "checked" : ""}><span>锁定分类</span></label>
      </div>
      <div class="row-actions end"><button class="btn" data-modal-close>取消</button><button class="btn primary" data-save>保存</button></div>`;
  }

  function readRows() {
    m.body.querySelectorAll<HTMLElement>(".cat-row").forEach(row => {
      const c = cats[Number(row.dataset.i)];
      if (!c) return;
      row.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-f]").forEach(input => {
        const f = input.dataset.f;
        const v = input.value.trim();
        if (f === "color") c.color = v;
        else if (f === "name") c.name = v;
        else if (f === "mode") c.mode = v === "daily" ? "daily" : "bars";
        else if (f === "desc") { if (v) c.desc = v; else delete c.desc; }
        else if (f === "tags") {
          const names = v.split(/[,，、\s]+/).filter(Boolean);
          const prev = c.tags ?? [];
          c.tags = names.map((n, j) => prev.find(t => t.name === n) ?? { id: slugId(n, `tag-${j + 1}`) + (prev.some(t => t.id === slugId(n, "")) ? `-${j}` : ""), name: n });
        }
      });
      if (c.mode === "daily" && !c.tags?.length) c.tags = [{ id: "good", name: "好" }, { id: "ok", name: "一般" }, { id: "bad", name: "差" }];
    });
    locked = m.body.querySelector<HTMLInputElement>("#catLock")?.checked ?? locked;
  }

  m.body.addEventListener("click", async e => {
    const t = e.target as HTMLElement;
    if (t.closest("[data-add]")) {
      readRows();
      const i = cats.length;
      cats.push({ id: `cat-${Date.now().toString(36)}`, name: "", color: PALETTE[i % PALETTE.length], mode: "bars" });
      render();
      m.body.querySelectorAll<HTMLInputElement>('[data-f="name"]')[i]?.focus();
      return;
    }
    const del = t.closest<HTMLElement>("[data-del]");
    if (del) { readRows(); cats.splice(Number(del.dataset.del), 1); render(); return; }
    if (t.closest("[data-ai]")) {
      readRows();
      const llm = llmOrToast(env.ctx);
      if (!llm) return;
      if (!env.project().entries.length) { env.ctx.toast("先写几篇日记，AI 才能据此建议分类", "warn"); return; }
      if (cats.length && !(await confirmDialog("用 AI 建议的分类替换当前列表？（保存后才生效）", "替换"))) return;
      busy = true;
      render();
      try { cats = await proposeCategories(llm, env.project()); }
      catch (error) { env.ctx.toast(`生成失败：${errText(error)}`, "error"); }
      finally { busy = false; render(); }
      return;
    }
    if (t.closest("[data-save]")) {
      readRows();
      const clean = cats.filter(c => c.name);
      const ids = new Set<string>();
      for (const c of clean) {
        if (!c.id || ids.has(c.id)) c.id = `${slugId(c.name, "cat")}-${ids.size + 1}`;
        ids.add(c.id);
      }
      const p = clone(env.project());
      const removed = p.categories.filter(c => !ids.has(c.id));
      const orphanTasks = p.tasks.filter(tk => removed.some(c => c.id === tk.cat)).length;
      if (removed.length && (orphanTasks || p.daily.some(c => removed.some(r => r.id === c.cat)))) {
        const ok = await confirmDialog(`删除 ${removed.map(c => c.name).join("、")} 会一并删除其下 ${orphanTasks} 个任务和每日标签，继续吗？`, "删除并保存", true);
        if (!ok) return;
      }
      p.categories = clean;
      p.categoriesLocked = locked;
      p.tasks = p.tasks.filter(tk => ids.has(tk.cat));
      p.daily = p.daily.filter(c => ids.has(c.cat));
      await env.save(p, { replace: removed.length > 0 });
      env.ctx.toast("分类已保存", "ok");
      m.close();
    }
  });

  render();
}
