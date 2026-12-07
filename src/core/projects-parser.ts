import type { LoadedProjectDoc } from "./types";

export interface ProjectExam {
  id: string;
  title: string;
  status: string;
  date: string;
  heading: string;
  body: string;
}

export interface ProjectLayer {
  label: string;
  kind: string;
  md: string;
  file?: string;
  heading?: string;
  src?: string;
  images?: string[];
  link?: string;
  exams?: ProjectExam[];
}

interface ProjectItemDraft {
  key: string;
  title: string;
  section: string;
  layers: ProjectLayer[];
  star?: boolean;
}

export interface ProjectItem extends ProjectItemDraft {
  exams: ProjectExam[];
  searchText: string;
}

export type ParsedProject = ReturnType<typeof parseProject>;

// 项目学习文档：按 projects.json 的编排把多份 Markdown 组织成「条目 + 标签页（层）」
import { render, slug } from "./md.js";

const esc = (s: unknown) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const plain = (s: string) => s.replace(/`([^`]*)`/g, "$1").replace(/\*\*/g, "");

export const PAGE_SECTION = "⭐ 交互精讲";

export const EXAM_STATUS: Record<string, { label: string; color: string }> = {
  "✅": { label: "讲通", color: "var(--st-good)" },
  "⚠️": { label: "有断点", color: "var(--st-warn)" },
  "❗": { label: "讲不通", color: "var(--st-crit)" },
  "⏳": { label: "待批改", color: "var(--st-todo)" },
};

// 按标题切分（跳过代码块里的 # 行）
function splitByHeading(text: string, level: number) {
  const lines = text.replace(/\r/g, "").split("\n");
  const re = new RegExp(`^#{${level}}\\s+(.*)$`);
  const parts: { title: string; lines: string[] }[] = [];
  const intro: string[] = [];
  let cur: (typeof parts)[number] | null = null;
  let fence = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) fence = !fence;
    const m = !fence && line.match(re);
    if (m) {
      cur = { title: m[1].trim(), lines: [] };
      parts.push(cur);
      continue;
    }
    (cur ? cur.lines : intro).push(line);
  }
  return {
    intro: intro.join("\n").trim(),
    parts: parts.map((p) => ({ title: p.title, body: p.lines.join("\n").trim() })),
  };
}

const CN_NUM: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function chapterKey(title: string, map: Record<string, string> = {}) {
  for (const [prefix, key] of Object.entries(map)) if (title.startsWith(prefix)) return key;
  let m;
  if ((m = title.match(/（第\s*(\d+)\s*章）/))) return m[1];
  if ((m = title.match(/^(\d+)\.\s/))) return m[1];
  if ((m = title.match(/^([一二三四五六七八九十])、/))) return String(CN_NUM[m[1]]);
  return title;
}

function parseExams(md: string): ProjectExam[] {
  const { parts } = splitByHeading(md, 3);
  return parts
    .map((p) => {
      const m = p.title.match(/^(L[\d.]+)\s+(.*)$/);
      if (!m) return null;
      const first = p.body.split("\n").find((l) => l.trim()) || "";
      const sm = first.match(/^(✅|⚠️|⚠|❗|⏳)\s*([^·]*)·?\s*(\d{4}-\d{2}-\d{2})?/);
      const status = sm ? (sm[1] === "⚠" ? "⚠️" : sm[1]) : "";
      return { id: m[1], title: m[2], status, date: sm?.[3] || "", heading: p.title, body: p.body };
    })
    .filter((exam): exam is ProjectExam => exam !== null);
}

export function parseProject(data: LoadedProjectDoc) {
  const cfg = data.config;
  const files = data.files;
  const items: ProjectItemDraft[] = [];
  const warnings = [];

  if (cfg.layout === "chapters") {
    const byKey = new Map<string, ProjectItemDraft>();
    for (const c of cfg.chapters || []) {
      const it: ProjectItemDraft = { key: c.key, title: c.title, section: "链路章节", layers: [] };
      byKey.set(c.key, it);
      items.push(it);
    }
    for (const layer of cfg.layers || []) {
      const text = files[layer.file];
      if (text == null) {
        warnings.push(`找不到文档：${layer.file}`);
        continue;
      }
      for (const h2 of splitByHeading(text, 2).parts) {
        const key = chapterKey(h2.title, cfg.headingMap?.[layer.file]);
        let it = byKey.get(key);
        if (!it) {
          it = { key, title: plain(h2.title), section: "链路章节", layers: [] };
          byKey.set(key, it);
          items.push(it);
        }
        it.layers.push({ label: layer.label, kind: layer.kind || "doc", heading: h2.title, md: h2.body, file: layer.file });
      }
    }
  } else {
    for (const sec of cfg.sections || []) {
      if (sec.gallery) {
        for (const g of sec.gallery) {
          const images = g.files ? g.files.filter((f) => data.assets.includes(f)) : g.dir ? data.assets.filter((a) => a.startsWith(g.dir + "/") && !a.endsWith(".html")) : [];
          const link = g.link && data.assets.includes(g.link) ? g.link : "";
          if (!images.length && !link) continue;
          items.push({ key: `${sec.name}/${g.title}`, title: g.title, section: sec.name, layers: [{ label: "图", kind: "gallery", images, link, md: "" }] });
        }
        continue;
      }
      const text = sec.file ? files[sec.file] : undefined;
      if (text == null) {
        warnings.push(`找不到文档：${sec.file}`);
        continue;
      }
      const re = new RegExp(sec.match ?? "");
      for (const h2 of splitByHeading(text, 2).parts.filter((h) => re.test(h.title))) {
        const it: ProjectItemDraft = { key: `${sec.name}/${h2.title}`, title: plain(h2.title), section: sec.name, layers: [] };
        if (sec.split === "tabs") {
          const { intro, parts } = splitByHeading(h2.body, 3);
          if (intro) it.layers.push({ label: "概要", kind: "doc", md: intro });
          const order = sec.tabOrder || [];
          const rank = (t: string) => {
            const i = order.findIndex((o) => t.startsWith(o));
            return i < 0 ? order.length : i;
          };
          parts
            .map((p, i) => ({ ...p, i }))
            .sort((a, b) => rank(a.title) - rank(b.title) || a.i - b.i)
            .forEach((p) => it.layers.push({ label: plain(p.title), kind: "doc", md: p.body }));
          if (!it.layers.length) it.layers.push({ label: "正文", kind: "doc", md: h2.body });
        } else {
          it.layers.push({ label: "正文", kind: sec.split === "toc" ? "toc" : "doc", md: h2.body });
        }
        items.push(it);
      }
    }
  }

  // 独立 HTML 页面（如交互精讲）放在最前，用 iframe 嵌入
  const pages = (cfg.pages || []).map((pg, i) => ({
    key: `${PAGE_SECTION}/${pg.title}`,
    title: pg.title,
    section: PAGE_SECTION,
    star: true,
    layers: [{ label: "页面", kind: "html", src: data.pageUrl(i), md: "" }],
  }));
  items.unshift(...pages);

  const kept: ProjectItem[] = items.filter(it => it.layers.length).map(it => ({ ...it, exams: [], searchText: "" }));
  // 统计考核记录；建立标题锚点 → 条目/层 的索引，供文档内 #链接 跳转
  const anchors = new Map<string, { key: string; layer: number; id?: string }>();
  for (const it of kept) {
    it.layers.forEach((layer, li) => {
      if (layer.kind === "exam") {
        layer.exams = parseExams(layer.md);
        it.exams.push(...layer.exams);
      }
      if (layer.heading) anchors.set(slug(layer.heading), { key: it.key, layer: li });
      let fence = false;
      for (const line of layer.md.split("\n")) {
        if (/^\s*```/.test(line)) fence = !fence;
        const m = !fence && line.match(/^#{2,6}\s+(.*)$/);
        if (m && !anchors.has(slug(m[1]))) anchors.set(slug(m[1]), { key: it.key, layer: li, id: slug(m[1]) });
      }
    });
    it.searchText = (it.title + "\n" + it.layers.map((l) => l.md).join("\n")).toLowerCase();
  }
  return { id: cfg.id, name: cfg.name, subtitle: cfg.subtitle, items: kept, anchors, warnings, assetUrl: data.assetUrl };
}

export function examSummary(exams: readonly ProjectExam[]) {
  const c: Record<string, number> = {};
  for (const e of exams) c[e.status] = (c[e.status] || 0) + 1;
  return Object.keys(EXAM_STATUS)
    .filter((s) => c[s])
    .map((s) => `<span title="${EXAM_STATUS[s].label}">${s}${c[s]}</span>`)
    .join(" ");
}

// ---------- 页面渲染 ----------

function renderExam(layer: ProjectLayer, recite: boolean) {
  const { intro } = splitByHeading(layer.md, 3);
  const pre = intro ? `<div class="md">${render(intro)}</div>` : "";
  return (
    pre +
    (layer.exams ?? [])
      .map((e) => {
        const st = EXAM_STATUS[e.status];
        const lines = e.body.split("\n");
        // 题目 = 状态行之后的引用块；其余（你的路线 / 标准路线 / 断点 / 依据）折叠
        let i = lines.findIndex((l) => l.trim());
        i = i < 0 ? 0 : i + 1;
        const q = [];
        while (i < lines.length && (/^>/.test(lines[i]) || (!lines[i].trim() && !q.length))) q.push(lines[i++]);
        const rest = lines.slice(i).join("\n").trim();
        return `<div class="exam-card" id="${esc(slug(e.heading))}">
          <div class="exam-head">
            <span class="badge status" style="--dot:${st?.color || "var(--st-todo)"}">${e.status} ${st?.label || ""}</span>
            <b>${esc(e.id)}</b><span class="exam-title">${esc(e.title)}</span>
            ${e.date ? `<span class="exam-date">${esc(e.date)}</span>` : ""}
          </div>
          <div class="md">${render(q.join("\n"))}</div>
          ${rest ? `<details ${recite ? "" : "open"}><summary>${recite ? "先口述，再展开核对（标准路线 / 断点）" : "批改（你的路线 / 标准路线 / 断点 / 依据）"}</summary><div class="md">${render(rest)}</div></details>` : ""}
        </div>`;
      })
      .join("")
  );
}

function renderToc(layer: ProjectLayer) {
  const heads = [...layer.md.matchAll(/^###\s+(.*)$/gm)].map((m) => m[1]);
  const toc = heads.length > 2
    ? `<div class="toc">${heads.map((h) => `<button data-scroll="${esc(slug(h))}">${esc(plain(h))}</button>`).join("")}</div>`
    : "";
  return toc + `<div class="md">${render(layer.md)}</div>`;
}

function renderGallery(assetUrl: LoadedProjectDoc["assetUrl"], layer: ProjectLayer) {
  const link = layer.link
    ? `<p><a class="btn primary" href="${esc(assetUrl(layer.link))}" target="_blank" rel="noopener">在新标签页打开：${esc(layer.link)} ↗</a></p>`
    : "";
  return (
    link +
    (layer.images ?? [])
      .map(
        (p) => `<figure class="shot"><a href="${esc(assetUrl(p))}" target="_blank" rel="noopener" title="点击查看原图"${/\.svg$/i.test(p) ? " download" : ""}>
          <img src="${esc(assetUrl(p))}" loading="lazy" alt="${esc(p)}"></a><figcaption>${esc(p.split("/").pop())}</figcaption></figure>`
      )
      .join("")
  );
}

export function renderProjectPage(proj: ParsedProject, item: ProjectItem, layerIdx: number, recite: boolean, wide = false) {
  const layer = item.layers[layerIdx] || item.layers[0];
  if (layer.kind === "html") {
    return `<div class="detail html-page">
      <div class="html-bar">
        <div class="crumbs"><a data-proj-home="${esc(proj.id)}">项目</a><span>›</span><span>${esc(proj.name)}</span><span>›</span><span>${esc(item.section)}</span><span>›</span><b>${esc(item.title)}</b></div>
        <button class="btn" data-html-wide title="隐藏 / 显示中间的条目列表">${wide ? "显示条目列表" : "隐藏条目列表"}</button>
        <a class="btn" href="${esc(layer.src)}" target="_blank" rel="noopener" title="在新标签页全屏打开">新标签页打开 ↗</a>
      </div>
      <iframe class="html-frame" sandbox="allow-scripts" src="${esc(layer.src)}" title="${esc(item.title)}"></iframe>
    </div>`;
  }
  const tabs = item.layers.length > 1
    ? `<div class="tabs">${item.layers
        .map((l, i) => `<button class="tab ${l === layer ? "on" : ""}" data-layer="${i}">${esc(l.label)}${l.kind === "exam" && l.exams?.length ? ` <span class="tab-n">${l.exams.length}</span>` : ""}</button>`)
        .join("")}<span class="tab-hint">← → 切换</span></div>`
    : "";
  let body;
  if (layer.kind === "exam") body = renderExam(layer, recite);
  else if (layer.kind === "toc") body = renderToc(layer);
  else if (layer.kind === "gallery") body = renderGallery(proj.assetUrl, layer);
  else body = `<div class="md ${layer.kind === "outline" ? "outline" : ""}">${render(layer.md)}</div>`;

  const tip = layer.kind === "outline"
    ? `<div class="layer-tip">${recite ? "背诵模式：关键词已遮住，先按节点口述，点关键词核对（R 切换）" : "节点提示：→ 后面是必须说到的关键词；打开背诵模式（R）会遮住关键词"}</div>`
    : layer.kind === "exam"
      ? `<div class="layer-tip">${recite ? "背诵模式：批改已折叠，先按题目要求口述一遍再展开" : "考核题：✅ 讲通 · ⚠️ 有断点 · ❗ 讲不通；打开背诵模式（R）会折叠批改内容"}</div>`
      : "";

  return `<div class="detail">
    <div class="crumbs"><a data-proj-home="${esc(proj.id)}">项目</a><span>›</span><span>${esc(proj.name)}</span><span>›</span><span>${esc(item.section)}</span></div>
    <div class="q-head"><h1>${esc(item.title)}</h1>
      <div class="badges">
        <span class="badge">🧩 ${esc(proj.name)} · ${esc(proj.subtitle || "")}</span>
        ${item.exams.length ? `<span class="badge">考核 ${examSummary(item.exams)}</span>` : ""}
        ${layer.file ? `<span class="badge" title="来源文档">${esc(layer.file)}</span>` : ""}
      </div>
    </div>
    ${tabs}${tip}
    <div class="layer-body">${body}</div>
  </div>`;
}

// 大纲层：把「→」后面的关键词包成可遮挡的提示
export function decorateOutline(root: ParentNode) {
  root.querySelectorAll(".md.outline li").forEach((li) => {
    const html = li.innerHTML;
    const i = html.indexOf("→");
    if (i < 0 || li.querySelector(".hint")) return;
    let end = html.indexOf("<br>⚠", i);
    if (end < 0) end = html.search(/<(ul|ol)[\s>]/);
    if (end < 0 || end < i) end = html.length;
    li.innerHTML = html.slice(0, i + 1) + ` <span class="hint" title="点击显示 / 遮住">${html.slice(i + 1, end).trim()}</span>` + html.slice(end);
  });
}
