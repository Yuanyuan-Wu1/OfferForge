import {
  analyzeGitHubRepoProfile, buildProfileCollectionPrompt, createStorageAdapter, idbClear, LLM_PRESETS, parsePastedProfile,
  presetFields, testLLMConnection,
  type DeviceSettings, type ProjectProfile, type StorageMode, type ThemeId,
} from "../../core";
import {
  confirmDialog, copyText, downloadText, errText, esc, fmtTime, ICONS, llmOrToast, openModal, pickFiles,
  type AppContext, type ModuleInstance, type Route,
} from "../../shell/shell";

type Section = "storage" | "llm" | "profiles" | "workspace";
const SECTIONS: Array<[Section, string]> = [["storage", "存储与同步"], ["llm", "模型配置"], ["profiles", "项目画像"], ["workspace", "工作台与外观"]];

const THEMES: Array<[ThemeId, string, string[]]> = [
  ["auto", "跟随系统", ["#0f141d", "#f6f7f9"]],
  ["dark", "深色", ["#0f141d", "#1a2230", "#5eb8ff"]],
  ["navy", "海军蓝", ["#0b1730", "#13254a", "#7cc4ff"]],
  ["light", "浅色", ["#f6f7f9", "#ffffff", "#2563eb"]],
  ["border", "线框浅色", ["#fbfaf7", "#ffffff", "#111111"]],
  ["border-dark", "线框深色", ["#0c0c0c", "#141414", "#f5f5f5"]],
  ["neon", "街区霓虹", ["#0a0a0a", "#1f1f1f", "#c8f000"]],
];

const MODES: Array<[StorageMode, string, string, string]> = [
  ["demo", "🧪", "演示模式", "内置示例数据，保存在本机浏览器，随时可重置"],
  ["github", "🔐", "GitHub 私有仓库", "数据存在你自己的私有仓库，手机电脑通过 GitHub API 同步"],
  ["local", "🖥️", "本地伴侣", "配合本机 OfferForge 服务读写本地仓库，自动 Git 同步"],
];

function profileFormHTML(p: ProjectProfile): string {
  return `<div class="profile-form">
    <label class="field"><span>项目名称</span><input data-pf="name" type="text" value="${esc(p.name)}"></label>
    <label class="field"><span>项目简介</span><textarea data-pf="summary" rows="3">${esc(p.summary)}</textarea></label>
    <div class="form-grid">
      <label class="field"><span>技术栈（逗号分隔）</span><input data-pf="techStack" type="text" value="${esc(p.techStack.join("，"))}"></label>
      <label class="field"><span>未采用技术 excludedTech（逗号分隔）</span><input data-pf="excludedTech" type="text" value="${esc(p.excludedTech.join("，"))}" placeholder="面试官容易误以为用了的技术"></label>
    </div>
    <label class="field"><span>核心链路（每行「名称：说明」）</span><textarea data-pf="coreFlows" rows="4">${esc(p.coreFlows.map(f => `${f.name}：${f.detail}`).join("\n"))}</textarea></label>
    <label class="field"><span>亮点（每行一条）</span><textarea data-pf="highlights" rows="3">${esc(p.highlights.join("\n"))}</textarea></label>
    <label class="check"><input data-pf="enabled" type="checkbox" ${p.enabled ? "checked" : ""}><span>启用（导入与判分时作为项目背景）</span></label>
  </div>`;
}

function readProfileForm(root: ParentNode, base: ProjectProfile): ProjectProfile {
  const v = (k: string) => (root.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-pf="${k}"]`)?.value ?? "").trim();
  const list = (k: string) => [...new Set(v(k).split(/[,，、\n]+/).map(s => s.trim()).filter(Boolean))];
  return {
    ...base,
    name: v("name") || base.name,
    summary: v("summary"),
    techStack: list("techStack"),
    excludedTech: list("excludedTech"),
    coreFlows: v("coreFlows").split("\n").map(l => l.trim()).filter(Boolean).map(l => {
      const m = l.match(/^([^：:]+)[：:]\s*(.*)$/);
      return { name: (m?.[1] ?? l).trim(), detail: (m?.[2] ?? "").trim() };
    }),
    highlights: v("highlights").split("\n").map(l => l.trim()).filter(Boolean),
    enabled: root.querySelector<HTMLInputElement>('[data-pf="enabled"]')?.checked ?? base.enabled,
    source: { ...base.source, updatedAt: new Date().toISOString() },
  };
}

export function mountSettings(root: HTMLElement, ctx: AppContext, route: Route): ModuleInstance {
  const st = ctx.state;
  let draft: DeviceSettings = structuredClone(st.settings);
  let shownLLM = JSON.stringify(st.settings.llm);
  let showToken = false, showKey = false;
  let testResult: { ok: boolean; message: string; repoEmpty?: boolean } | null = null;
  let llmResult: { ok: boolean; message: string } | null = null;
  let busy = "";
  let ghProgress = "";
  let pasteText = "";
  let repoUrl = "";

  /* ───── 各分区 ───── */

  function storageHTML(): string {
    const info = ctx.syncInfo();
    const mode = draft.storageMode;
    const dirty = JSON.stringify({ m: draft.storageMode, g: draft.github, l: draft.localCompanion }) !==
      JSON.stringify({ m: st.settings.storageMode, g: st.settings.github, l: st.settings.localCompanion });
    return `<section class="card set-sec" id="sec-storage">
      <header class="card-head"><h2>存储与同步</h2>
        <span class="sync-chip" data-state="${esc(info.state)}"><i class="dot"></i>${esc(info.label)}</span></header>
      <div class="mode-cards" role="radiogroup">${MODES.map(([id, icon, name, desc]) => `
        <button class="mode-card ${mode === id ? "on" : ""}" data-mode="${id}" role="radio" aria-checked="${mode === id}">
          <span class="mc-icon">${icon}</span><b>${name}</b><span class="muted small">${desc}</span>
          ${id === "local" && st.companionDetected ? `<span class="pill ok small">已检测到</span>` : ""}
        </button>`).join("")}</div>
      ${mode === "github" ? `<div class="form-grid">
          <label class="field"><span>仓库 owner/repo</span><input data-gh="ownerRepo" type="text" value="${esc(draft.github.ownerRepo)}" placeholder="your-name/your-private-repo" autocapitalize="off" spellcheck="false"></label>
          <label class="field"><span>分支</span><input data-gh="branch" type="text" value="${esc(draft.github.branch)}" placeholder="留空使用默认分支" autocapitalize="off"></label>
        </div>
        <label class="field"><span>访问令牌（Fine-grained token，仅授权该仓库 Contents 读写）</span>
          <div class="input-group"><input data-gh="token" type="${showToken ? "text" : "password"}" value="${esc(draft.github.token)}" placeholder="github_pat_…" autocomplete="off" spellcheck="false">
          <button class="btn ghost" data-toggle-secret="token">${showToken ? "隐藏" : "显示"}</button></div></label>
        <label class="check"><input data-gh="rememberToken" type="checkbox" ${draft.github.rememberToken ? "checked" : ""}><span>在本机记住令牌（关闭则仅本次会话有效）</span></label>
        <p class="muted small">令牌只保存在这台设备的浏览器里，所有请求由浏览器直连 api.github.com，不经过任何第三方服务器。</p>`
      : mode === "local" ? `<label class="field"><span>本地伴侣地址</span><input data-lc="baseUrl" type="text" value="${esc(draft.localCompanion.baseUrl)}" placeholder="留空 = 当前站点（由本地伴侣直接打开时）"></label>
        <label class="check"><input data-lc="autoRefresh" type="checkbox" ${draft.localCompanion.autoRefresh ? "checked" : ""}><span>自动刷新同步状态</span></label>`
      : `<p class="muted small">演示数据保存在本机 IndexedDB 中，可以放心体验复习、导入、日记分析等全部功能。</p>`}
      ${testResult ? `<div class="result-box ${testResult.ok ? "ok" : "bad"}">${testResult.ok ? "✅" : "⚠️"} ${esc(testResult.message)}</div>` : ""}
      <div class="row-actions">
        ${mode !== "demo" ? `<button class="btn" data-test-conn ${busy ? "disabled" : ""}>${busy === "test" ? "测试中…" : "测试连接"}</button>` : ""}
        ${mode === "github" ? `<button class="btn ${testResult?.repoEmpty ? "primary" : "ghost"}" data-init-repo ${busy ? "disabled" : ""}>${busy === "init" ? "初始化中…" : "一键初始化空私有仓库"}</button>` : ""}
        <button class="btn primary" data-save-storage ${dirty ? "" : "disabled"}>保存并连接</button>
        <button class="btn" data-sync-now ${st.syncing ? "disabled" : ""}>${ICONS.sync}<span>立即同步</span></button>
      </div>
      <dl class="kv small">
        <dt>当前模式</dt><dd>${esc(MODES.find(m => m[0] === st.adapter.mode)?.[2] ?? st.adapter.mode)}${info.repoLabel ? ` · ${esc(info.repoLabel)}` : ""}</dd>
        <dt>待同步复习</dt><dd>${st.pendingOps.length}</dd>
        <dt>最近拉取 / 推送</dt><dd>${fmtTime(info.lastPullAt)} / ${fmtTime(info.lastPushAt)}</dd>
        ${info.lastError ? `<dt>最近错误</dt><dd class="bad">${esc(info.lastError)}</dd>` : ""}
      </dl>
    </section>`;
  }

  function llmHTML(): string {
    const l = draft.llm;
    const preset = LLM_PRESETS.find(p => p.id === l.preset);
    const dirty = JSON.stringify(draft.llm) !== JSON.stringify(st.settings.llm);
    return `<section class="card set-sec" id="sec-llm">
      <header class="card-head"><h2>模型配置</h2><span class="muted small">卡片判分 · Track B 导入 · 画像分析 · 知识点清单 · DiaryLens 共用</span></header>
      <div class="form-grid">
        <label class="field"><span>预设</span><select data-llm="preset">${LLM_PRESETS.map(p => `<option value="${p.id}" ${p.id === l.preset ? "selected" : ""}>${esc(p.name)}</option>`).join("")}</select></label>
        <label class="field"><span>模型</span><input data-llm="model" type="text" value="${esc(l.model)}" autocapitalize="off" spellcheck="false"></label>
      </div>
      ${preset?.note ? `<p class="muted small">${esc(preset.note)}</p>` : ""}
      <label class="field"><span>接口地址 BaseURL（OpenAI 兼容）</span><input data-llm="baseUrl" type="text" value="${esc(l.baseUrl)}" autocapitalize="off" spellcheck="false"></label>
      <label class="field"><span>API Key</span>
        <div class="input-group"><input data-llm="apiKey" type="${showKey ? "text" : "password"}" value="${esc(l.apiKey)}" placeholder="sk-…" autocomplete="off" spellcheck="false">
        <button class="btn ghost" data-toggle-secret="key">${showKey ? "隐藏" : "显示"}</button></div></label>
      <div class="form-grid">
        <label class="check"><input data-llm="rememberKey" type="checkbox" ${l.rememberKey ? "checked" : ""}><span>在本机记住 Key</span></label>
        <label class="check"><input data-llm="jsonMode" type="checkbox" ${l.jsonMode ? "checked" : ""}><span>JSON 输出模式（response_format）</span></label>
        <label class="field inline"><span>温度</span><input data-llm="temperature" type="number" min="0" max="2" step="0.1" value="${l.temperature}"></label>
      </div>
      <p class="muted small">${st.companionDetected ? "Key 保存在本机浏览器，并同步到本地伴侣的 secrets.json（不进 git），换端口或换浏览器也不会丢" : "Key 只保存在本机浏览器"}；请求由浏览器直连模型服务商。${st.settings.storageMode === "demo" && !l.apiKey ? "演示模式下未填 Key 时，AI 功能会自动用规则模拟。" : ""}</p>
      ${llmResult ? `<div class="result-box ${llmResult.ok ? "ok" : "bad"}">${llmResult.ok ? "✅" : "⚠️"} ${esc(llmResult.message)}</div>` : ""}
      <div class="row-actions">
        <button class="btn" data-test-llm ${busy ? "disabled" : ""}>${busy === "llm" ? "测试中…" : "测试模型连接"}</button>
        <button class="btn primary" data-save-llm ${dirty ? "" : "disabled"}>保存模型配置</button>
      </div>
    </section>`;
  }

  function profilesHTML(): string {
    const list = st.profiles.profiles;
    return `<section class="card set-sec" id="sec-profiles">
      <header class="card-head"><h2>项目画像中心</h2><span class="muted small">${list.filter(p => p.enabled).length}/${list.length} 已启用</span></header>
      <p class="muted small">画像告诉 AI 你的项目真实用了什么、<b>没用</b>什么（excludedTech），导入面经改写项目题、生成答案和判分时都会严格遵守。</p>
      <div class="profile-grid">${list.length ? list.map(p => `<article class="profile-card ${p.enabled ? "" : "off"}">
        <header><div><h3>${esc(p.name)}</h3><span class="muted small">${{ ai_paste: "本地 AI 采集", github_url: "GitHub 分析", manual: "手动" }[p.source.kind]}${p.source.repoUrl ? ` · ${esc(p.source.repoUrl.replace("https://github.com/", ""))}` : ""}</span></div>
          <label class="switch" title="启用 / 停用"><input type="checkbox" data-prof-toggle="${esc(p.id)}" ${p.enabled ? "checked" : ""}><i></i></label></header>
        ${p.summary ? `<p class="small">${esc(p.summary.slice(0, 160))}${p.summary.length > 160 ? "…" : ""}</p>` : ""}
        <div class="profile-pills">${p.techStack.slice(0, 10).map(t => `<span class="pill">${esc(t)}</span>`).join("")}</div>
        ${p.excludedTech.length ? `<div class="profile-pills">${p.excludedTech.map(t => `<span class="pill-warn">🚫 ${esc(t)}</span>`).join("")}</div>` : ""}
        <footer class="row-actions"><button class="btn sm" data-prof-edit="${esc(p.id)}">编辑</button><button class="btn sm ghost danger" data-prof-del="${esc(p.id)}">删除</button></footer>
      </article>`).join("") : `<p class="muted empty-line">还没有项目画像，用下面两种方式之一添加。</p>`}</div>

      <div class="method-grid">
        <div class="method">
          <h3>方式 1 · 本地 AI 采集 <span class="tag rec">推荐</span></h3>
          <ol class="small muted"><li>复制采集 Prompt</li><li>在 Claude Code / Cursor 等能读代码的 AI 中打开你的项目并粘贴</li><li>把 AI 输出的 JSON 粘回下方</li></ol>
          <button class="btn" data-copy-collect>${ICONS.copy}<span>复制采集 Prompt</span></button>
          <textarea id="profPaste" rows="5" placeholder='{"name":"…","techStack":[…],"excludedTech":[…]}'>${esc(pasteText)}</textarea>
          <button class="btn primary" data-parse-profile>解析并添加画像</button>
        </div>
        <div class="method">
          <h3>方式 2 · GitHub URL 自动分析</h3>
          <p class="small muted">读取 README、依赖清单和核心源码，由模型基于文件证据生成画像（私有仓库会使用上方 GitHub 令牌）。</p>
          <input id="repoUrl" type="text" value="${esc(repoUrl)}" placeholder="https://github.com/owner/repo" autocapitalize="off" spellcheck="false">
          <button class="btn primary" data-analyze-repo ${busy ? "disabled" : ""}>${ICONS.sparkle}<span>${busy === "repo" ? "分析中…" : "DeepSeek 自动分析"}</span></button>
          ${ghProgress ? `<p class="small progress-text">⏳ ${esc(ghProgress)}</p>` : ""}
        </div>
      </div>
    </section>`;
  }

  function workspaceHTML(): string {
    const ws = st.workspace;
    const ui = draft.ui;
    return `<section class="card set-sec" id="sec-workspace">
      <header class="card-head"><h2>工作台与外观</h2></header>
      <h3 class="sub-h">模块</h3>
      <label class="field"><span>工作区名称</span><input id="wsNameInput" type="text" value="${esc(ws.name)}" maxlength="40"></label>
      <div class="toggle-list">${([["questions", "题库 · 卡片 · 导入"], ["projects", "项目深挖"], ["diary", "成长日记 DiaryLens"]] as const).map(([k, label]) =>
        `<label class="toggle-row"><span>${label}</span><span class="switch"><input type="checkbox" data-module="${k}" ${ws.modules[k] ? "checked" : ""}><i></i></span></label>`).join("")}</div>
      <div class="row-actions"><button class="btn" data-save-ws>保存工作区设置</button><span class="muted small">保存到仓库的 workspace.json，所有设备共享</span></div>
      <h3 class="sub-h">主题</h3>
      <div class="theme-grid" role="radiogroup">${THEMES.map(([id, name, colors]) => `<button class="theme-opt ${ui.theme === id ? "on" : ""}" data-theme-opt="${id}" role="radio" aria-checked="${ui.theme === id}">
        <span class="swatch">${colors.map(c => `<i style="background:${c}"></i>`).join("")}</span><span>${name}</span></button>`).join("")}</div>
      <label class="field"><span>字号 <b id="fontVal">${Math.round(ui.fontScale * 100)}%</b></span>
        <input id="fontScale" type="range" min="0.85" max="1.25" step="0.05" value="${ui.fontScale}"></label>
      <h3 class="sub-h">本机数据</h3>
      <div class="row-actions">
        <button class="btn" data-export-settings>⬇️ 导出设置</button>
        <button class="btn" data-import-settings>⬆️ 导入设置</button>
        <button class="btn danger ghost" data-clear-cache>清除本地缓存</button>
      </div>
      <p class="muted small">导出的设置默认不含令牌和 API Key。清除缓存会删除本机缓存的题库、演示数据和未同步的复习记录（设置保留）。</p>
    </section>`;
  }

  function renderAll() {
    const sec = route.sub as Section;
    root.innerHTML = `
      <div class="mod-head"><h1 class="mod-title">设置</h1></div>
      <nav class="set-nav seg-tabs">${SECTIONS.map(([id, label]) => `<button class="seg ${sec === id ? "on" : ""}" data-sec="${id}">${label}</button>`).join("")}</nav>
      <div class="settings-wrap">${storageHTML()}${llmHTML()}${profilesHTML()}${workspaceHTML()}</div>`;
  }

  function rerender() {
    const scroller = document.getElementById("appMain");
    const y = scroller?.scrollTop ?? 0, wy = window.scrollY;
    const active = document.activeElement as HTMLElement | null;
    const focusSel = active?.dataset.gh ? `[data-gh="${active.dataset.gh}"]` : active?.dataset.llm ? `[data-llm="${active.dataset.llm}"]` : active?.id ? `#${active.id}` : "";
    pasteText = root.querySelector<HTMLTextAreaElement>("#profPaste")?.value ?? pasteText;
    repoUrl = root.querySelector<HTMLInputElement>("#repoUrl")?.value ?? repoUrl;
    renderAll();
    if (scroller) scroller.scrollTop = y;
    window.scrollTo({ top: wy });
    if (focusSel) root.querySelector<HTMLElement>(focusSel)?.focus();
  }

  function scrollToSection(sec: string) {
    const el = root.querySelector(`#sec-${sec}`);
    if (el) requestAnimationFrame(() => el.scrollIntoView({ block: "start", behavior: "smooth" }));
  }

  /* ───── 画像 ───── */

  async function saveProfile(profile: ProjectProfile) {
    const list = st.profiles.profiles.filter(p => p.id !== profile.id);
    let id = profile.id || "project";
    while (list.some(p => p.id === id)) id += "-2";
    await ctx.saveProfiles({ ...st.profiles, profiles: [...list, { ...profile, id }] });
  }

  function editProfile(base: ProjectProfile, isNew: boolean) {
    const m = openModal({
      title: isNew ? "确认项目画像" : `编辑 · ${base.name}`, wide: true,
      html: `${profileFormHTML(base)}<div class="row-actions end"><button class="btn" data-modal-close>取消</button><button class="btn primary" data-pf-save>保存画像</button></div>`,
    });
    m.body.querySelector("[data-pf-save]")?.addEventListener("click", async () => {
      const next = readProfileForm(m.body, base);
      try {
        if (isNew) await saveProfile(next);
        else await ctx.saveProfiles({ ...st.profiles, profiles: st.profiles.profiles.map(p => p.id === base.id ? next : p) });
        ctx.toast("画像已保存", "ok");
        m.close();
      } catch (error) {
        ctx.toast(`保存失败：${errText(error)}`, "error");
      }
    });
  }

  /* ───── 事件 ───── */

  const onClick = async (e: MouseEvent) => {
    const t = e.target as HTMLElement;
    const el = (sel: string) => t.closest<HTMLElement>(sel);
    let x: HTMLElement | null;
    if ((x = el("[data-sec]"))) { ctx.navigate("settings", x.dataset.sec!); return; }
    if ((x = el("[data-mode]"))) { draft.storageMode = x.dataset.mode as StorageMode; testResult = null; rerender(); return; }
    if ((x = el("[data-toggle-secret]"))) {
      if (x.dataset.toggleSecret === "token") showToken = !showToken; else showKey = !showKey;
      rerender();
      return;
    }
    if (el("[data-test-conn]")) {
      if (draft.storageMode === "github" && !draft.github.ownerRepo.trim()) { ctx.toast("请先填写 owner/repo", "warn"); return; }
      busy = "test";
      rerender();
      try { testResult = await createStorageAdapter(draft).testConnection(); }
      catch (error) { testResult = { ok: false, message: errText(error) }; }
      busy = "";
      rerender();
      return;
    }
    if (el("[data-init-repo]")) {
      if (!draft.github.ownerRepo.trim() || !draft.github.token.trim()) { ctx.toast("初始化需要 owner/repo 和有写权限的令牌", "warn"); return; }
      if (!(await confirmDialog(`在 ${draft.github.ownerRepo} 中创建 OfferForge 工作区骨架（workspace.json、题库、帖子、画像、日记、活动日志）？已存在的文件不会被覆盖。`, "初始化"))) return;
      busy = "init";
      rerender();
      try {
        const adapter = createStorageAdapter(draft);
        const res = await adapter.initSkeleton?.(st.workspace.name === "OfferForge 演示工作区" ? "OfferForge" : st.workspace.name);
        testResult = { ok: true, message: res?.created.length ? `已创建 ${res.created.length} 个文件：${res.created.join("、")}` : "工作区文件都已存在，无需初始化" };
        ctx.toast("仓库初始化完成", "ok");
      } catch (error) {
        testResult = { ok: false, message: errText(error) };
      }
      busy = "";
      rerender();
      return;
    }
    if (el("[data-save-storage]")) {
      if (draft.storageMode === "github" && !draft.github.ownerRepo.trim()) { ctx.toast("请先填写 owner/repo", "warn"); return; }
      if (st.pendingOps.length && !(await confirmDialog(`当前工作区还有 ${st.pendingOps.length} 条复习记录未同步，切换后它们会保留在本机，切回时再同步。继续切换？`, "切换"))) return;
      await ctx.applySettings({ ...st.settings, storageMode: draft.storageMode, github: draft.github, localCompanion: draft.localCompanion }, { reconnect: true });
      draft = structuredClone(st.settings);
      ctx.toast("已保存并重新连接", "ok");
      rerender();
      return;
    }
    if (el("[data-sync-now]")) { await ctx.syncNow(); rerender(); return; }
    if (el("[data-test-llm]")) {
      busy = "llm";
      rerender();
      try { llmResult = { ok: true, message: await testLLMConnection(draft.llm) }; }
      catch (error) { llmResult = { ok: false, message: errText(error) }; }
      busy = "";
      rerender();
      return;
    }
    if (el("[data-save-llm]")) {
      await ctx.applySettings({ ...st.settings, llm: draft.llm });
      draft = { ...draft, llm: structuredClone(st.settings.llm) };
      shownLLM = JSON.stringify(st.settings.llm);
      ctx.toast("模型配置已保存", "ok");
      rerender();
      return;
    }
    if ((x = el("[data-prof-edit]"))) {
      const p = st.profiles.profiles.find(p => p.id === x!.dataset.profEdit);
      if (p) editProfile(p, false);
      return;
    }
    if ((x = el("[data-prof-del]"))) {
      const p = st.profiles.profiles.find(p => p.id === x!.dataset.profDel);
      if (!p || !(await confirmDialog(`删除项目画像「${p.name}」？`, "删除", true))) return;
      try { await ctx.saveProfiles({ ...st.profiles, profiles: st.profiles.profiles.filter(q => q.id !== p.id) }); }
      catch (error) { ctx.toast(`删除失败：${errText(error)}`, "error"); }
      return;
    }
    if (el("[data-copy-collect]")) {
      const ok = await copyText(buildProfileCollectionPrompt());
      ctx.toast(ok ? "采集 Prompt 已复制" : "复制失败", ok ? "ok" : "warn");
      return;
    }
    if (el("[data-parse-profile]")) {
      pasteText = root.querySelector<HTMLTextAreaElement>("#profPaste")?.value ?? "";
      if (!pasteText.trim()) { ctx.toast("请先粘贴 AI 输出的画像", "warn"); return; }
      try {
        const profile = parsePastedProfile(pasteText);
        editProfile(profile, true);
        pasteText = "";
      } catch (error) {
        ctx.toast(`解析失败：${errText(error)}`, "error");
      }
      return;
    }
    if (el("[data-analyze-repo]")) {
      repoUrl = root.querySelector<HTMLInputElement>("#repoUrl")?.value.trim() ?? "";
      if (!repoUrl) { ctx.toast("请输入 GitHub 仓库地址", "warn"); return; }
      const llm = llmOrToast(ctx);
      if (!llm) return;
      busy = "repo";
      ghProgress = "准备中";
      rerender();
      try {
        const profile = await analyzeGitHubRepoProfile(repoUrl, llm, {
          githubToken: st.settings.github.token || undefined,
          onProgress: msg => {
            ghProgress = msg;
            const el2 = root.querySelector(".progress-text");
            if (el2) el2.textContent = "⏳ " + msg; else rerender();
          },
        });
        editProfile(profile, true);
      } catch (error) {
        ctx.toast(`分析失败：${errText(error)}`, "error");
      } finally {
        busy = "";
        ghProgress = "";
        rerender();
      }
      return;
    }
    if (el("[data-save-ws]")) {
      const name = root.querySelector<HTMLInputElement>("#wsNameInput")?.value.trim() || st.workspace.name;
      const modules = { ...st.workspace.modules };
      root.querySelectorAll<HTMLInputElement>("[data-module]").forEach(i => { modules[i.dataset.module as keyof typeof modules] = i.checked; });
      try {
        await ctx.saveWorkspace({ ...st.workspace, name, modules });
        ctx.toast("工作区设置已保存", "ok");
      } catch (error) {
        ctx.toast(`保存失败：${errText(error)}`, "error");
      }
      return;
    }
    if ((x = el("[data-theme-opt]"))) {
      const theme = x.dataset.themeOpt as ThemeId;
      draft.ui.theme = theme;
      await ctx.applySettings({ ...st.settings, ui: { ...st.settings.ui, theme } });
      rerender();
      return;
    }
    if (el("[data-export-settings]")) {
      const withSecrets = await confirmDialog("导出的设置文件是否包含 GitHub 令牌和 API Key？（选择「取消」则不包含）", "包含密钥");
      const data = structuredClone(st.settings);
      if (!withSecrets) { data.github.token = ""; data.llm.apiKey = ""; }
      downloadText(`offerforge-settings-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(data, null, 2));
      return;
    }
    if (el("[data-import-settings]")) {
      const [file] = await pickFiles(".json,application/json");
      if (!file) return;
      try {
        const raw = JSON.parse(await file.text()) as Partial<DeviceSettings>;
        const cur = st.settings;
        const next: DeviceSettings = {
          ...cur, ...raw,
          github: { ...cur.github, ...raw.github, token: raw.github?.token || cur.github.token },
          localCompanion: { ...cur.localCompanion, ...raw.localCompanion },
          llm: { ...cur.llm, ...raw.llm, apiKey: raw.llm?.apiKey || cur.llm.apiKey },
          ui: { ...cur.ui, ...raw.ui },
        };
        await ctx.applySettings(next, { reconnect: true });
        draft = structuredClone(st.settings);
        ctx.toast("设置已导入", "ok");
        rerender();
      } catch (error) {
        ctx.toast(`导入失败：${errText(error)}`, "error");
      }
      return;
    }
    if (el("[data-clear-cache]")) {
      if (!(await confirmDialog(`清除本机缓存？${st.pendingOps.length ? `有 ${st.pendingOps.length} 条复习记录尚未同步，会一并丢失！` : ""}设置会保留，页面将重新加载。`, "清除并重新加载", true))) return;
      try {
        await idbClear();
        for (const k of Object.keys(localStorage)) if (k.startsWith("offerforge.") && !k.startsWith("offerforge.settings")) localStorage.removeItem(k);
      } catch { /* ignore */ }
      location.reload();
    }
  };

  const onInput = (e: Event) => {
    const t = e.target as HTMLInputElement;
    if (t.dataset.gh) {
      const k = t.dataset.gh as keyof DeviceSettings["github"];
      if (k === "rememberToken") draft.github.rememberToken = t.checked;
      else if (k === "ownerRepo" || k === "branch" || k === "token") draft.github[k] = t.value;
      updateDirty();
      return;
    }
    if (t.dataset.lc) {
      if (t.dataset.lc === "autoRefresh") draft.localCompanion.autoRefresh = t.checked;
      else draft.localCompanion.baseUrl = t.value;
      updateDirty();
      return;
    }
    if (t.dataset.llm) {
      const k = t.dataset.llm;
      const l = draft.llm;
      if (k === "preset") {
        Object.assign(l, presetFields(t.value));
        rerender();
        return;
      }
      if (k === "rememberKey") l.rememberKey = t.checked;
      else if (k === "jsonMode") l.jsonMode = t.checked;
      else if (k === "temperature") l.temperature = Math.max(0, Math.min(2, Number(t.value) || 0));
      else if (k === "baseUrl" || k === "model" || k === "apiKey") l[k] = t.value;
      updateDirty();
      return;
    }
    if (t.id === "fontScale") {
      const v = Number(t.value);
      draft.ui.fontScale = v;
      const label = root.querySelector("#fontVal");
      if (label) label.textContent = `${Math.round(v * 100)}%`;
      document.documentElement.style.setProperty("--font-scale", String(v));
    }
  };

  const onChange = (e: Event) => {
    const t = e.target as HTMLInputElement;
    if (t.id === "fontScale") void ctx.applySettings({ ...st.settings, ui: { ...st.settings.ui, fontScale: Number(t.value) } });
    if (t.dataset.profToggle) {
      const id = t.dataset.profToggle;
      void ctx.saveProfiles({ ...st.profiles, profiles: st.profiles.profiles.map(p => p.id === id ? { ...p, enabled: t.checked } : p) })
        .catch(error => ctx.toast(`保存失败：${errText(error)}`, "error"));
    }
  };

  function updateDirty() {
    const sDirty = JSON.stringify({ m: draft.storageMode, g: draft.github, l: draft.localCompanion }) !==
      JSON.stringify({ m: st.settings.storageMode, g: st.settings.github, l: st.settings.localCompanion });
    root.querySelector<HTMLButtonElement>("[data-save-storage]")?.toggleAttribute("disabled", !sDirty);
    root.querySelector<HTMLButtonElement>("[data-save-llm]")?.toggleAttribute("disabled", JSON.stringify(draft.llm) === JSON.stringify(st.settings.llm));
  }

  root.addEventListener("click", onClick);
  root.addEventListener("input", onInput);
  root.addEventListener("change", onChange);
  const unsubscribe = ctx.subscribe(reason => {
    if (reason === "profiles" || reason === "sync" || reason === "workspace" || reason === "all") rerender();
    // 启动时从本地伴侣读回模型配置：草稿没改过就跟上最新设置
    if (reason === "settings" && JSON.stringify(draft.llm) === shownLLM) {
      draft = { ...draft, llm: structuredClone(st.settings.llm) };
      shownLLM = JSON.stringify(st.settings.llm);
      rerender();
    }
  });

  function applyRoute(r: Route) {
    route = r;
    renderAll();
    if (r.sub) scrollToSection(r.sub);
  }
  applyRoute(route);

  return {
    update: applyRoute,
    destroy() {
      root.removeEventListener("click", onClick);
      root.removeEventListener("input", onInput);
      root.removeEventListener("change", onChange);
      unsubscribe();
    },
  };
}
