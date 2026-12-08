import { buildDailyStudyDigest, mergeDiaryProjects, normalizeDiaryProject, type DiaryProject } from "../../core";
import {
  confirmDialog, downloadText, errText, esc, pickFiles,
  type AppContext, type ModuleInstance, type Route,
} from "../../shell/shell";
import { pendingDates } from "./analyze";
import type { DiaryEnv, DiaryUIState, DiaryView } from "./env";
import { SAMPLE_DIARY } from "./mock";
import { openAnalyze } from "./ui/analyze";
import { openCategories } from "./ui/categories";
import { openDay } from "./ui/day";
import { openEditor } from "./ui/editor";
import { todayStr } from "./util";
import { renderCalendar } from "./views/calendar";
import { renderEntries } from "./views/entries";
import { renderMood } from "./views/mood";
import { renderStats } from "./views/stats";
import { renderTimeline } from "./views/timeline";
import { renderWeekly } from "./views/weekly";

const VIEWS: Array<[DiaryView, string, (host: HTMLElement, env: DiaryEnv) => void]> = [
  ["timeline", "时间轴", renderTimeline],
  ["stats", "统计", renderStats],
  ["calendar", "日历", renderCalendar],
  ["mood", "状态曲线", renderMood],
  ["weekly", "周报", renderWeekly],
  ["entries", "日记", renderEntries],
];

const ui: DiaryUIState = {
  view: "timeline",
  range: "90",
  hiddenCats: new Set(),
  calMonth: "",
  search: "",
  expanded: new Set(),
  weeklyBusy: "",
};

export function mountDiary(root: HTMLElement, ctx: AppContext, route: Route): ModuleInstance {
  const env: DiaryEnv = {
    ctx,
    ui,
    project: () => ctx.state.diary,
    save: (project, opts) => ctx.saveDiary(project, opts),
    openDay: (date, task) => openDay(env, date, task),
    openEditor: opts => openEditor(env, opts),
    rerender: () => renderView(),
  };

  root.innerHTML = `<div class="dl-root">
    <div class="mod-head dl-head">
      <h1 class="mod-title">成长日记 <span class="muted small">DiaryLens</span></h1>
      <div class="dl-actions">
        <button class="btn primary" data-dl-act="write">✍️ <span>写/导入日记</span></button>
        <button class="btn" data-dl-act="categories">分类</button>
        <button class="btn" data-dl-act="analyze">✨ <span>AI 分析</span><span class="count-badge" id="dlPending"></span></button>
        <div class="menu-wrap">
          <button class="btn" data-dl-act="more" aria-haspopup="true" aria-expanded="false">更多 ▾</button>
          <div class="menu" id="dlMenu" hidden>
            <button data-dl-act="export">⬇️ 导出 JSON</button>
            <button data-dl-act="import-json">⬆️ 导入 JSON</button>
            <button data-dl-act="sample">🧪 加载示例</button>
          </div>
        </div>
      </div>
    </div>
    <div id="dlDigest"></div>
    <div class="seg-tabs dl-tabs" role="tablist">${VIEWS.map(([id, label]) => `<button class="seg" role="tab" data-dl-view="${id}">${label}</button>`).join("")}</div>
    <div class="dl-view" id="dlView"></div>
  </div>`;
  const viewHost = root.querySelector<HTMLElement>("#dlView")!;

  function renderDigest() {
    const host = root.querySelector<HTMLElement>("#dlDigest");
    if (!host) return;
    if (!ctx.state.workspace.modules.questions) { host.innerHTML = ""; return; }
    const d = buildDailyStudyDigest(ctx.state.reviewLib, ctx.state.activity, todayStr());
    host.innerHTML = `<div class="digest-banner live">
      <span>📚 今日 OfferForge 学习摘要：复习 <b>${d.reviewedCount}</b> 题 · 全中 <b>${d.fullHitCount}</b> · 首刷 <b>${d.newlyGradedCount}</b>${d.importedPosts.length ? ` · 导入 ${esc(d.importedPosts.join("、"))}` : ""}</span>
      <button class="btn sm" data-dl-act="insert-digest">插入今日学习摘要</button>
    </div>`;
  }

  function renderHeader() {
    root.querySelectorAll<HTMLElement>("[data-dl-view]").forEach(b => {
      b.classList.toggle("on", b.dataset.dlView === ui.view);
      b.setAttribute("aria-selected", String(b.dataset.dlView === ui.view));
    });
    const n = pendingDates(ctx.state.diary).length;
    const badge = root.querySelector("#dlPending");
    if (badge) badge.textContent = n ? String(n) : "";
  }

  function renderView() {
    renderHeader();
    const entry = VIEWS.find(v => v[0] === ui.view) ?? VIEWS[0];
    try {
      entry[2](viewHost, env);
    } catch (error) {
      console.error(error);
      viewHost.innerHTML = `<div class="empty-state"><p>视图渲染失败：${esc(errText(error))}</p></div>`;
    }
  }

  function closeMenu() {
    const menu = root.querySelector<HTMLElement>("#dlMenu");
    if (menu) menu.hidden = true;
    root.querySelector('[data-dl-act="more"]')?.setAttribute("aria-expanded", "false");
  }

  async function importJSON() {
    const [file] = await pickFiles(".json,application/json");
    if (!file) return;
    try {
      const incoming = normalizeDiaryProject(JSON.parse(await file.text()));
      if (!incoming.entries.length) { ctx.toast("文件里没有日记条目", "warn"); return; }
      const merged = mergeDiaryProjects(ctx.state.diary, incoming);
      await ctx.saveDiary(merged);
      ctx.toast(`已合并导入 ${incoming.entries.length} 篇日记`, "ok");
    } catch (error) {
      ctx.toast(`导入失败：${errText(error)}`, "error");
    }
  }

  async function loadSample() {
    const cur = ctx.state.diary;
    if (cur.entries.length && !(await confirmDialog("把示例日记合并进当前日记？（相同日期以较新的为准）", "合并示例"))) return;
    const sample: DiaryProject = structuredClone(SAMPLE_DIARY);
    await ctx.saveDiary(cur.entries.length ? mergeDiaryProjects(cur, sample) : { ...sample, updatedAt: Date.now() });
    ctx.toast("示例日记已加载", "ok");
  }

  const onClick = (e: MouseEvent) => {
    const t = e.target as HTMLElement;
    const view = t.closest<HTMLElement>("[data-dl-view]");
    if (view) { ctx.navigate("diary", view.dataset.dlView!); return; }
    const actEl = t.closest<HTMLElement>("[data-dl-act]");
    if (!actEl) {
      if (!t.closest(".menu-wrap")) closeMenu();
      return;
    }
    const act = actEl.dataset.dlAct;
    if (act !== "more") closeMenu();
    switch (act) {
      case "write": openEditor(env); break;
      case "insert-digest": openEditor(env, { date: todayStr(), insertDigest: true, edit: false }); break;
      case "categories": openCategories(env); break;
      case "analyze": openAnalyze(env); break;
      case "more": {
        const menu = root.querySelector<HTMLElement>("#dlMenu");
        if (menu) {
          menu.hidden = !menu.hidden;
          actEl.setAttribute("aria-expanded", String(!menu.hidden));
        }
        break;
      }
      case "export": {
        const name = `diarylens-${todayStr()}.json`;
        downloadText(name, JSON.stringify(ctx.state.diary, null, 2) + "\n");
        break;
      }
      case "import-json": void importJSON(); break;
      case "sample": void loadSample(); break;
    }
  };

  const onDocClick = (e: MouseEvent) => {
    if (!root.contains(e.target as Node)) closeMenu();
  };

  root.addEventListener("click", onClick);
  document.addEventListener("click", onDocClick);
  const unsubscribe = ctx.subscribe(reason => {
    if (reason === "diary" || reason === "all") renderView();
    if (reason === "library" || reason === "activity" || reason === "all" || reason === "workspace") renderDigest();
  });

  function applyRoute(r: Route) {
    if (VIEWS.some(([id]) => id === r.sub)) ui.view = r.sub as DiaryView;
    renderDigest();
    renderView();
  }
  applyRoute(route);

  return {
    update: applyRoute,
    destroy() {
      root.removeEventListener("click", onClick);
      document.removeEventListener("click", onDocClick);
      unsubscribe();
    },
  };
}
