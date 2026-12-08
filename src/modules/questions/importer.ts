import {
  applyImportToMarkdown, buildTrackAPrompt, idbGet, idbSet, normalizeLibraryPath, runTrackBStage1, runTrackBStage2, todayStr,
  type ActivityEvent, type ImportBatchRecord, type ImportStage1Result, type ProjectProfile, type RemoteFile,
} from "../../core";
import {
  confirmDialog, copyText, errText, esc, ICONS, llmOrToast, statusBadge,
  type AppContext, type ModuleInstance, type Route,
} from "../../shell/shell";

const BATCH_KEY = "offerforge.importBatches";

const imp = {
  tab: "B" as "A" | "B",
  raw: "",
  title: "",
  date: todayStr(),
  checked: null as Set<string> | null,
  stage1: null as ImportStage1Result | null,
  busy: "" as "" | "stage1" | "stage2" | "write" | "undo",
  progress: [0, 0] as [number, number],
  drawer: false,
  showPrompt: false,
};

function relPath(fromFile: string, toFile: string): string {
  const from = fromFile.split("/").slice(0, -1);
  const to = toFile.split("/");
  let i = 0;
  while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
  return [...from.slice(i).map(() => ".."), ...to.slice(i)].join("/");
}

export function mountImporter(root: HTMLElement, ctx: AppContext, _route: Route): ModuleInstance {
  const st = ctx.state;
  const storeKey = () => `${st.adapter.mode}:${st.adapter.getStatus().repoLabel ?? ""}`;
  let batches: ImportBatchRecord[] = [];

  async function loadBatches() {
    const map = await idbGet<Record<string, ImportBatchRecord[]>>(BATCH_KEY).catch(() => undefined);
    batches = map?.[storeKey()] ?? [];
  }
  async function saveBatches() {
    const map = (await idbGet<Record<string, ImportBatchRecord[]>>(BATCH_KEY).catch(() => undefined)) ?? {};
    map[storeKey()] = batches.slice(0, 5);
    await idbSet(BATCH_KEY, map).catch(() => undefined);
  }

  const enabledProfiles = () => st.profiles.profiles.filter(p => p.enabled);
  const checkedSet = () => imp.checked ?? new Set(enabledProfiles().map(p => p.id));
  const selectedProfiles = (): ProjectProfile[] => {
    const set = checkedSet();
    return st.profiles.profiles.map(p => ({ ...p, enabled: p.enabled && set.has(p.id) }));
  };
  const sectionNames = () => [...new Set(st.reviewLib.questions.flatMap(q => [q.h2, q.h3]).filter(Boolean))];

  function profilePills(list: ProjectProfile[]): string {
    if (!list.length) return `<p class="muted small">还没有启用的项目画像。<button class="link-btn" data-go-profiles>去「设置 → 项目画像中心」添加 →</button></p>`;
    return `<div class="profile-pills">${list.map(p => `<span class="pill">🧩 ${esc(p.name)}
      ${p.excludedTech.length ? `<span class="pill-warn" title="不会出现在项目答案里">🚫 ${esc(p.excludedTech.slice(0, 3).join(" / "))}${p.excludedTech.length > 3 ? "…" : ""}</span>` : ""}</span>`).join("")}</div>`;
  }

  /* ───── Track A ───── */

  function trackAHTML(): string {
    const prompt = buildTrackAPrompt(st.profiles, st.workspace);
    const steps: Array<[string, string]> = [
      ["复制伴学规范", "点击下方按钮，复制导入规范 + 已启用的项目画像。"],
      ["打开 Claude 客户端", "在 Claude Code / Claude 桌面版中打开你的题库仓库（本地克隆或 GitHub 连接）。"],
      ["粘贴规范 + 面经原文", "把规范和面经一起发给 Claude，让它按规范去重、补答案、写入 Markdown 并提交。"],
      ["回到 OfferForge 同步", "点右上角同步。新题会以 ⏳ 出现在「卡片 → 新题首刷」。"],
    ];
    return `<section class="card track-card">
      <header class="card-head"><h2>Track A · Claude 客户端伴学 <span class="tag rec">推荐</span></h2></header>
      <p class="muted">面经较长、需要结合项目代码改写答案时最稳：由 Claude 在你的仓库里直接改 Markdown，OfferForge 负责复习与同步。</p>
      <ol class="steps">${steps.map(([h, d], i) => `<li><span class="step-n">${i + 1}</span><div><b>${esc(h)}</b><p class="muted small">${esc(d)}</p></div></li>`).join("")}</ol>
      <h3 class="sub-h">将附带的项目画像</h3>
      ${profilePills(enabledProfiles())}
      <div class="row-actions">
        <button class="btn primary lg" data-copy-a>${ICONS.copy}<span>复制伴学规范与项目画像</span></button>
        <button class="btn ghost" data-toggle-prompt>${imp.showPrompt ? "收起预览" : "预览内容"}</button>
      </div>
      ${imp.showPrompt ? `<pre class="prompt-preview">${esc(prompt)}</pre>` : ""}
    </section>`;
  }

  /* ───── Track B ───── */

  function trackBHTML(): string {
    const s1 = imp.stage1;
    const set = checkedSet();
    const busy = imp.busy;
    return `<section class="card track-card">
      <header class="card-head"><h2>Track B · 粘贴文本，DeepSeek 自动入库</h2></header>
      <p class="muted">粘贴面经正文 → AI 拆题并与题库去重 → 你审核 → 生成答案与得分点 → 写入题库（状态 ⏳）。全程在浏览器直连你配置的模型。</p>
      <div class="form-grid">
        <label class="field"><span>帖子标题（可选）</span><input id="impTitle" type="text" value="${esc(imp.title)}" placeholder="例如：某厂后端一面" maxlength="80"></label>
        <label class="field"><span>面试日期</span><input id="impDate" type="date" value="${esc(imp.date)}"></label>
      </div>
      <label class="field"><span>面经正文</span>
        <textarea id="impRaw" rows="10" placeholder="把面经原文粘贴到这里（每行一个问题效果最好）…">${esc(imp.raw)}</textarea></label>
      ${st.profiles.profiles.length ? `<fieldset class="field"><legend>结合项目画像改写项目题</legend>
        <div class="check-list">${st.profiles.profiles.map(p => `<label class="check ${p.enabled ? "" : "disabled"}">
          <input type="checkbox" data-prof="${esc(p.id)}" ${p.enabled && set.has(p.id) ? "checked" : ""} ${p.enabled ? "" : "disabled"}>
          <span>${esc(p.name)}${p.enabled ? "" : "（已停用）"}</span>
          ${p.excludedTech.length ? `<span class="pill-warn small">🚫 ${esc(p.excludedTech.slice(0, 2).join(" / "))}</span>` : ""}</label>`).join("")}</div></fieldset>`
        : profilePills([])}
      <div class="row-actions">
        <button class="btn primary lg" data-stage1 ${busy ? "disabled" : ""}>${ICONS.sparkle}<span>${busy === "stage1" ? "拆题去重中…" : "DeepSeek 拆题去重"}</span></button>
        ${s1 ? `<button class="btn" data-open-drawer>打开审核抽屉</button>` : ""}
        ${imp.raw ? `<button class="btn ghost" data-clear>清空</button>` : ""}
      </div>
      ${s1 ? `<div class="stage1-summary">
        <span class="pill">🔁 已有题 <b>${s1.matched.length}</b></span>
        <span class="pill">🆕 新题 <b>${s1.newQuestions.filter(q => q.selected !== false).length}/${s1.newQuestions.length}</b></span>
        <span class="pill">⏭ 略过 <b>${s1.skipped.length}</b></span></div>` : ""}
    </section>`;
  }

  function drawerHTML(): string {
    const s1 = imp.stage1;
    if (!s1) return "";
    const lib = st.reviewLib;
    const selected = s1.newQuestions.filter(q => q.selected !== false).length;
    const busy = imp.busy;
    const [done, total] = imp.progress;
    return `<div class="drawer-wrap ${imp.drawer ? "show" : ""}" data-drawer-scrim>
      <aside class="drawer" role="dialog" aria-label="导入审核">
        <header class="drawer-head"><div><h2>审核导入</h2><p class="muted small">${esc(s1.postDate)} ${esc(s1.postTitle)}</p></div>
          <button class="icon-btn" data-close-drawer aria-label="关闭">${ICONS.close}</button></header>
        <div class="drawer-body">
          <div class="form-grid">
            <label class="field"><span>帖子标题</span><input data-s1="postTitle" type="text" value="${esc(s1.postTitle)}"></label>
            <label class="field"><span>日期</span><input data-s1="postDate" type="date" value="${esc(s1.postDate)}"></label>
          </div>
          ${s1.summary ? `<p class="muted small">AI 小结：${esc(s1.summary)}</p>` : ""}
          <h3 class="sub-h">🔁 已有题（出现次数 +1）<span class="count">${s1.matched.length}</span></h3>
          ${s1.matched.length ? `<ul class="review-list">${s1.matched.map((m, i) => {
            const q = lib.byId.get(m.existingId);
            return `<li class="rv-item"><div class="rv-main"><span class="muted small">原问法</span><p>${esc(m.ask)}</p>
              <p class="rv-target">→ ${q ? statusBadge(q.status) : ""}<code>${esc(m.existingId)}</code> ${esc(q?.title ?? "")}</p></div>
              <button class="icon-btn sm" data-drop-match="${i}" title="不计入这题" aria-label="移除">${ICONS.close}</button></li>`;
          }).join("")}</ul>` : `<p class="muted small empty-line">没有和已有题重复的问题</p>`}
          <h3 class="sub-h">🆕 新题（勾选要写入的）<span class="count">${selected}/${s1.newQuestions.length}</span></h3>
          <datalist id="sectionList">${sectionNames().map(n => `<option value="${esc(n)}">`).join("")}</datalist>
          ${s1.newQuestions.length ? `<ul class="review-list">${s1.newQuestions.map((d, i) => `<li class="rv-item new ${d.selected === false ? "off" : ""}">
            <label class="rv-check"><input type="checkbox" data-new-sel="${i}" ${d.selected === false ? "" : "checked"}></label>
            <div class="rv-main">
              ${d.ask !== d.title ? `<p class="muted small">原问法：${esc(d.ask)}</p>` : ""}
              <input class="rv-title" data-new-field="${i}:title" type="text" value="${esc(d.title)}" aria-label="题干">
              <div class="rv-meta">
                <label class="mini-field"><span>小节</span><input data-new-field="${i}:section" list="sectionList" type="text" value="${esc(d.section)}"></label>
                <label class="mini-field"><span>链</span><input data-new-field="${i}:chain" type="text" value="${esc(d.chain ?? "")}" placeholder="可选"></label>
              </div>
              <div class="rv-tags">${d.projectId ? `<span class="pill">🧩 ${esc(st.profiles.profiles.find(p => p.id === d.projectId)?.name ?? d.projectId)}</span>` : ""}
                ${d.rewriteReason ? `<span class="pill-warn" title="${esc(d.rewriteReason)}">✏️ 已改写：${esc(d.rewriteReason)}</span>` : ""}</div>
            </div></li>`).join("")}</ul>` : `<p class="muted small empty-line">没有新题</p>`}
          ${s1.skipped.length ? `<details class="skipped"><summary>⏭ 略过 ${s1.skipped.length} 条</summary><ul>${s1.skipped.map(s => `<li>${esc(s.ask)} <span class="muted">（${esc(s.reason)}）</span></li>`).join("")}</ul></details>` : ""}
        </div>
        <footer class="drawer-foot">
          ${busy === "stage2" || busy === "write" ? `<div class="progress"><i style="width:${total ? Math.round((done / total) * 100) : 5}%"></i></div>
            <p class="muted small">${busy === "write" ? "正在写入题库…" : `正在生成答案 ${done}/${total}…`}</p>` : ""}
          <button class="btn primary lg block" data-stage2 ${busy || (!selected && !s1.matched.length) ? "disabled" : ""}>生成答案并写入题库（状态 ⏳）</button>
        </footer>
      </aside>
    </div>`;
  }

  function batchHTML(): string {
    const b = batches[0];
    if (!b) return "";
    return `<section class="card batch-card">
      <div><h3>最近一次导入</h3><p class="muted small">${esc(new Date(b.createdAt).toLocaleString())} · ${esc(b.postTitle)} · 新增 ${b.addedIds.length} 题 · 合并 ${b.matchedIds.length} 题</p>
        ${b.addedIds.length ? `<p class="small">${b.addedIds.slice(0, 8).map(id => `<a class="qref-chip" href="#/questions?id=${encodeURIComponent(id)}"><code>${esc(id)}</code></a>`).join("")}</p>` : ""}</div>
      <div class="row-actions"><button class="btn" data-go-first>去首刷 ⏳</button>
        <button class="btn danger ghost" data-undo-batch ${imp.busy ? "disabled" : ""}>${imp.busy === "undo" ? "撤销中…" : "撤销本次导入"}</button></div>
    </section>`;
  }

  function renderAll() {
    root.innerHTML = `
      <div class="mod-head"><h1 class="mod-title">导入面经</h1>
        <div class="seg-tabs" role="tablist">
          <button class="seg ${imp.tab === "A" ? "on" : ""}" data-imp-tab="A" role="tab">Track A · Claude 伴学</button>
          <button class="seg ${imp.tab === "B" ? "on" : ""}" data-imp-tab="B" role="tab">Track B · 应用内导入</button>
        </div></div>
      <div class="import-wrap">${batchHTML()}${imp.tab === "A" ? trackAHTML() : trackBHTML()}</div>
      <div id="drawerHost">${imp.tab === "B" ? drawerHTML() : ""}</div>`;
  }

  function renderDrawer() {
    const host = root.querySelector("#drawerHost");
    if (!host) return renderAll();
    const scroll = host.querySelector(".drawer-body")?.scrollTop ?? 0;
    host.innerHTML = imp.tab === "B" ? drawerHTML() : "";
    const body = host.querySelector(".drawer-body");
    if (body) body.scrollTop = scroll;
  }

  /* ───── 动作 ───── */

  function readForm() {
    imp.raw = root.querySelector<HTMLTextAreaElement>("#impRaw")?.value ?? imp.raw;
    imp.title = root.querySelector<HTMLInputElement>("#impTitle")?.value ?? imp.title;
    imp.date = root.querySelector<HTMLInputElement>("#impDate")?.value || imp.date;
  }

  async function stage1() {
    readForm();
    if (!imp.raw.trim()) { ctx.toast("请先粘贴面经内容", "warn"); return; }
    const llm = llmOrToast(ctx);
    if (!llm) return;
    imp.busy = "stage1";
    renderAll();
    try {
      imp.stage1 = await runTrackBStage1(llm, {
        rawText: imp.raw, postTitle: imp.title.trim() || undefined, postDate: imp.date || undefined,
        lib: st.reviewLib, profiles: selectedProfiles(),
      });
      imp.drawer = true;
      if (!imp.stage1.matched.length && !imp.stage1.newQuestions.length) ctx.toast("没有识别到技术问题", "warn");
    } catch (error) {
      ctx.toast(`拆题失败：${errText(error)}`, "error");
    } finally {
      imp.busy = "";
      renderAll();
    }
  }

  async function stage2() {
    const s1 = imp.stage1;
    if (!s1) return;
    const llm = llmOrToast(ctx);
    if (!llm) return;
    const drafts = s1.newQuestions.filter(d => d.selected !== false);
    imp.busy = "stage2";
    imp.progress = [0, drafts.length];
    renderDrawer();
    try {
      const generated = drafts.length ? await runTrackBStage2(llm, {
        drafts, profiles: selectedProfiles(),
        onProgress: (done, total) => { imp.progress = [done, total]; renderDrawer(); },
      }) : [];
      imp.busy = "write";
      renderDrawer();
      const knowledge = normalizeLibraryPath(st.workspace.paths.knowledge), posts = normalizeLibraryPath(st.workspace.paths.posts);
      const adapter = st.adapter;
      const matches = new Map<string, Array<{ id: string; anchor: string }>>();
      for (const item of s1.matched) {
        const q = st.reviewLib.byId.get(item.existingId);
        if (q?.sourcePath && q.sourcePath !== knowledge) {
          const list = matches.get(q.sourcePath) ?? [];
          list.push({ id: q.id, anchor: q.sourceId ?? q.id });
          matches.set(q.sourcePath, list);
        }
      }
      const originals = new Map(await Promise.all([knowledge, posts, ...matches.keys()].map(async path =>
        [path, await adapter.readText(path)] as const)));
      const k = originals.get(knowledge), p = originals.get(posts);
      const kText = k?.text ?? "", pText = p?.text ?? "";
      const otherBanks = new Map([...matches].map(([path, selected]) => {
        const file = originals.get(path);
        if (!file) throw new Error(`找不到题库文件：${path}`);
        return [path, { text: file.text, file: relPath(posts, path), matches: selected }] as const;
      }));
      const result = applyImportToMarkdown(kText, pText, s1, generated, relPath(posts, knowledge), otherBanks);
      const batch: ImportBatchRecord = {
        batchId: `imp-${Date.now().toString(36)}`, createdAt: new Date().toISOString(), postTitle: `${s1.postDate} ${s1.postTitle}`,
        addedIds: result.addedIds, matchedIds: result.matchedIds, prevKnowledgeText: kText, prevPostsText: pText, files: [],
      };
      const message = `OfferForge import: ${s1.postDate} ${s1.postTitle}`.slice(0, 120);
      const written: RemoteFile[] = [];
      const fileText = new Map([[knowledge, result.knowledgeText], ...(result.bankTexts ?? []), [posts, result.postsText]]);
      try {
        for (const [path, text] of fileText) {
          const before = originals.get(path);
          if (text === (before?.text ?? "")) continue;
          if (adapter !== st.adapter) throw new Error("工作区已切换");
          const { sha } = await adapter.writeText(path, text, message, before?.sha ?? "");
          written.push({ path, text, sha, size: new TextEncoder().encode(text).length });
          batch.files!.push({ path, text: before?.text ?? "" });
        }
      } finally {
        if (written.length && adapter === st.adapter) {
          batches.unshift(batch);
          await saveBatches();
          ctx.updateLibraryFiles(written);
        }
      }
      if (adapter !== st.adapter) return;
      const now = new Date().toISOString();
      const today = todayStr();
      const events: ActivityEvent[] = [
        { date: today, at: now, type: "post", title: `${s1.postDate} ${s1.postTitle}`, ids: [...result.addedIds, ...result.matchedIds] },
        ...result.addedIds.map(id => ({ date: today, at: now, type: "question" as const, id, title: st.reviewLib.byId.get(id)?.title ?? id, status: "⏳" })),
      ];
      void ctx.recordActivity(events);
      if (result.warnings.length) ctx.toast(result.warnings.slice(0, 2).join("；"), "warn");
      ctx.toast(`导入完成：新增 ${result.addedIds.length} 题（⏳），合并 ${result.matchedIds.length} 题`, "ok");
      imp.stage1 = null;
      imp.drawer = false;
      imp.raw = "";
      imp.title = "";
    } catch (error) {
      ctx.toast(`导入失败：${errText(error)}`, "error");
    } finally {
      imp.busy = "";
      imp.progress = [0, 0];
      renderAll();
    }
  }

  async function undoBatch() {
    const b = batches[0];
    if (!b) return;
    const ok = await confirmDialog(`撤销「${b.postTitle}」的导入？题库和帖子文档会恢复到导入前的版本；导入之后对这两个文件的其他改动（例如这期间的复习记录）也会一起回退。`, "撤销导入", true);
    if (!ok) return;
    imp.busy = "undo";
    renderAll();
    try {
      const paths = st.workspace.paths;
      const adapter = st.adapter;
      const message = `OfferForge: undo import ${b.postTitle}`.slice(0, 120);
      b.files ??= [{ path: normalizeLibraryPath(paths.knowledge), text: b.prevKnowledgeText },
        { path: normalizeLibraryPath(paths.posts), text: b.prevPostsText }];
      while (b.files.length && adapter === st.adapter) {
        const { path, text } = b.files[0];
        const current = await adapter.readText(path);
        const { sha } = await adapter.writeText(path, text, message, current?.sha ?? "");
        if (adapter !== st.adapter) return;
        ctx.updateLibraryFiles([{ path, text, sha, size: new TextEncoder().encode(text).length }]);
        b.files.shift();
        await saveBatches();
      }
      if (adapter !== st.adapter) return;
      batches.shift();
      await saveBatches();
      ctx.toast("已撤销本次导入", "ok");
    } catch (error) {
      ctx.toast(`撤销失败：${errText(error)}`, "error");
    } finally {
      imp.busy = "";
      renderAll();
    }
  }

  /* ───── 事件 ───── */

  const onClick = async (e: MouseEvent) => {
    const t = e.target as HTMLElement;
    const el = (sel: string) => t.closest<HTMLElement>(sel);
    let x: HTMLElement | null;
    if ((x = el("[data-imp-tab]"))) { readForm(); imp.tab = x.dataset.impTab as "A" | "B"; renderAll(); return; }
    if (el("[data-copy-a]")) {
      const ok = await copyText(buildTrackAPrompt(st.profiles, st.workspace));
      ctx.toast(ok ? "已复制，去 Claude 客户端粘贴吧" : "复制失败，请展开预览手动复制", ok ? "ok" : "warn");
      return;
    }
    if (el("[data-toggle-prompt]")) { imp.showPrompt = !imp.showPrompt; renderAll(); return; }
    if (el("[data-go-profiles]")) { ctx.navigate("settings", "profiles"); return; }
    if (el("[data-stage1]")) { void stage1(); return; }
    if (el("[data-clear]")) { imp.raw = ""; imp.title = ""; imp.stage1 = null; renderAll(); return; }
    if (el("[data-open-drawer]")) { readForm(); imp.drawer = true; renderDrawer(); return; }
    if (el("[data-close-drawer]") || t.matches("[data-drawer-scrim]")) {
      if (imp.busy) return;
      imp.drawer = false;
      root.querySelector(".drawer-wrap")?.classList.remove("show");
      renderAll();
      return;
    }
    if ((x = el("[data-drop-match]")) && imp.stage1) {
      const i = Number(x.dataset.dropMatch);
      const [m] = imp.stage1.matched.splice(i, 1);
      if (m) imp.stage1.skipped.push({ ask: m.ask, reason: "手动移除" });
      renderDrawer();
      return;
    }
    if (el("[data-stage2]")) { void stage2(); return; }
    if (el("[data-undo-batch]")) { void undoBatch(); return; }
    if (el("[data-go-first]")) { ctx.navigate("cards", "", { deck: "first" }); return; }
  };

  const onChange = (e: Event) => {
    const t = e.target as HTMLInputElement;
    if (t.dataset.prof) {
      const set = new Set(checkedSet());
      if (t.checked) set.add(t.dataset.prof); else set.delete(t.dataset.prof);
      imp.checked = set;
      return;
    }
    if (t.dataset.newSel && imp.stage1) {
      const d = imp.stage1.newQuestions[Number(t.dataset.newSel)];
      if (d) d.selected = t.checked;
      renderDrawer();
    }
  };

  const onInput = (e: Event) => {
    const t = e.target as HTMLInputElement;
    if (t.id === "impRaw" || t.id === "impTitle" || t.id === "impDate") { readForm(); return; }
    const s1 = imp.stage1;
    if (!s1) return;
    if (t.dataset.s1 === "postTitle") s1.postTitle = t.value;
    else if (t.dataset.s1 === "postDate") s1.postDate = t.value;
    else if (t.dataset.newField) {
      const [i, field] = t.dataset.newField.split(":");
      const d = s1.newQuestions[Number(i)];
      if (!d) return;
      if (field === "title") d.title = t.value;
      else if (field === "section") d.section = t.value;
      else if (field === "chain") d.chain = t.value || undefined;
    }
  };

  root.addEventListener("click", onClick);
  root.addEventListener("change", onChange);
  root.addEventListener("input", onInput);
  const unsubscribe = ctx.subscribe(reason => {
    if ((reason === "profiles" || reason === "all") && !imp.busy && !imp.drawer) { readForm(); renderAll(); }
  });

  renderAll();
  void loadBatches().then(() => { if (!imp.busy) { readForm(); renderAll(); } });

  return {
    destroy() {
      readForm();
      root.removeEventListener("click", onClick);
      root.removeEventListener("change", onChange);
      root.removeEventListener("input", onInput);
      unsubscribe();
    },
  };
}
