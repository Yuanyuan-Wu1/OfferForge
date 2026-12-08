// 极简 Markdown 渲染器：覆盖笔记里实际用到的语法
// （标题、段落、嵌套有序/无序列表、代码块、表格、引用、分隔线、粗体、斜体、行内代码、链接）。
// 所有文本先转义，笔记里的 <实例ID> 之类不会被当成 HTML。

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// linkResolver(href) -> { href, internal } ，由 app.js 注入，用来把题号链接转成站内跳转
let linkResolver = (href: string) => ({ href, internal: false });
export function setLinkResolver(fn: typeof linkResolver) {
  linkResolver = fn;
}

// GitHub 风格标题锚点：去掉 Markdown 标记和标点，空格变 -，保留中文
export function slug(text: string) {
  return text
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*_~]/g, "")
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s-]/gu, "")
    .replace(/\s/g, "-");
}

export function inline(text: string, resolve = linkResolver) {
  const codes: string[] = [];
  let s = text.replace(/`([^`]+)`/g, (_, c) => {
    codes.push(`<code>${esc(c)}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  s = esc(s);
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, href) => {
    const raw = href.replace(/&amp;/g, "&");
    const r = resolve(raw);
    const target = r.href.replace(/[\u0000-\u0020]+/g, "");
    if (/^[a-z][a-z\d+.-]*:/i.test(target) && !/^(?:https?|mailto|tel|blob):/i.test(target)) return label;
    if (r.internal) return `<a href="${esc(r.href)}" class="qref">${label}</a>`;
    return `<a href="${esc(r.href)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
  });
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*\w])\*([^*\s][^*]*)\*(?!\*)/g, "$1<em>$2</em>");
  s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[+i]);
  s = s.replace(/&lt;br\s*\/?&gt;/gi, "<br>");
  return s;
}

const indentOf = (line: string) => (line.match(/^ */)?.[0] ?? "").length;
const LIST_RE = /^( *)([-*+]|\d+[.)])\s+(.*)$/;
const isBlank = (l: string) => /^\s*$/.test(l);
const fence = (l: string) => l.match(/^\s*(`{3,}|~{3,})(.*)$/);
const isTableSep = (l: string) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);

function dedent(lines: string[]) {
  const ind = lines.filter((l) => !isBlank(l)).map(indentOf);
  const min = ind.length ? Math.min(...ind) : 0;
  return lines.map((l) => l.slice(Math.min(min, indentOf(l))));
}

function splitRow(line: string) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|")) s = s.slice(0, -1);
  return s.split("|").map((c) => c.trim());
}

function isBlockStart(line: string) {
  return (
    fence(line) ||
    /^ {0,3}#{1,6}\s/.test(line) ||
    /^ {0,3}>/.test(line) ||
    /^ {0,3}(-{3,}|\*{3,})\s*$/.test(line) ||
    LIST_RE.test(line)
  );
}

export function render(src: string, resolve = linkResolver) {
  const lines = src.replace(/\t/g, "    ").replace(/\r/g, "").split("\n");
  return renderLines(dedent(lines), resolve);
}

function renderLines(lines: string[], resolve: typeof linkResolver): string {
  const format = (line: string) => inline(line, resolve);
  let out = "";
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      i++;
      continue;
    }
    // 代码块
    const marker = fence(line);
    if (marker) {
      const ind = indentOf(line);
      const lang = marker[2].trim();
      const body = [];
      i++;
      while (i < lines.length) {
        const close = fence(lines[i]);
        if (close?.[1].startsWith(marker[1]) && !close[2].trim() && indentOf(lines[i]) <= ind + 3) break;
        body.push(lines[i].slice(Math.min(ind, indentOf(lines[i]))));
        i++;
      }
      i++;
      out += `<pre><code${lang ? ` data-lang="${esc(lang)}"` : ""}>${esc(body.join("\n"))}</code></pre>`;
      continue;
    }
    // 标题
    const h = line.match(/^ {0,3}(#{1,6})\s+(.*)$/);
    if (h) {
      const lv = h[1].length;
      out += `<h${lv} id="${esc(slug(h[2]))}">${format(h[2])}</h${lv}>`;
      i++;
      continue;
    }
    // 分隔线
    if (/^ {0,3}(-{3,}|\*{3,})\s*$/.test(line)) {
      out += "<hr>";
      i++;
      continue;
    }
    // 表格
    if (line.trim().startsWith("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const head = splitRow(line);
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      out +=
        `<div class="table-wrap"><table><thead><tr>${head.map((c) => `<th>${format(c)}</th>`).join("")}</tr></thead><tbody>` +
        rows.map((r) => `<tr>${r.map((c) => `<td>${format(c)}</td>`).join("")}</tr>`).join("") +
        "</tbody></table></div>";
      continue;
    }
    // 引用
    if (/^ {0,3}>/.test(line)) {
      const body = [];
      while (i < lines.length && /^ {0,3}>/.test(lines[i])) {
        body.push(lines[i].replace(/^ {0,3}> ?/, ""));
        i++;
      }
      out += `<blockquote>${renderLines(body, resolve)}</blockquote>`;
      continue;
    }
    // 列表
    const m = line.match(LIST_RE);
    if (m) {
      const r = renderList(lines, i, resolve);
      out += r.html;
      i = r.next;
      continue;
    }
    // 段落
    const para = [line.trim()];
    i++;
    while (i < lines.length && !isBlank(lines[i]) && !isBlockStart(lines[i])) {
      para.push(lines[i].trim());
      i++;
    }
    out += `<p>${para.map(format).join("<br>")}</p>`;
  }
  return out;
}

function renderList(lines: string[], start: number, resolve: typeof linkResolver): { html: string; next: number } {
  const first = lines[start].match(LIST_RE)!;
  const baseIndent = first[1].length;
  const ordered = /\d/.test(first[2]);
  const items = [];
  let i = start;
  while (i < lines.length) {
    const m = lines[i].match(LIST_RE);
    if (!m || m[1].length !== baseIndent || /\d/.test(m[2]) !== ordered) break;
    const contentIndent = baseIndent + m[2].length + 1;
    const body = [m[3]];
    i++;
    while (i < lines.length) {
      const l = lines[i];
      if (isBlank(l)) {
        // 空行后若仍有更深缩进的内容，则属于本项
        let j = i + 1;
        while (j < lines.length && isBlank(lines[j])) j++;
        if (j < lines.length && indentOf(lines[j]) > baseIndent) {
          for (; i < j; i++) body.push("");
          continue;
        }
        break;
      }
      if (indentOf(l) <= baseIndent) break;
      body.push(l.slice(Math.min(indentOf(l), contentIndent)));
      i++;
    }
    items.push({ num: parseInt(m[2], 10), body });
  }
  const tag = ordered ? "ol" : "ul";
  const startAttr = ordered && items[0].num !== 1 ? ` start="${items[0].num}"` : "";
  const html =
    `<${tag}${startAttr}>` +
    items
      .map(({ body }) => {
        const inner = renderLines(dedentTail(body), resolve);
        // 单段落的列表项去掉 <p>，排版更紧凑
        const tight = inner.replace(/^<p>([\s\S]*?)<\/p>/, "$1");
        return `<li>${tight}</li>`;
      })
      .join("") +
    `</${tag}>`;
  return { html, next: i };
}

// 列表项首行没有缩进，后续行按自身最小缩进对齐
function dedentTail(body: string[]) {
  if (body.length <= 1) return body;
  const [head, ...rest] = body;
  return [head, ...dedent(rest)];
}
