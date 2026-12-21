import { markdownDocument } from "./import-writer";
import { relativeLibraryPath, resolveLibraryLink, TRASH_DIR } from "./library-tree";

export const TRASH_FILE = `${TRASH_DIR}/questions.md`;

const BLOCK_END = /^(?:<a id=|#{1,6}\s|---\s*$)/;
const heading = (line: string) => line.match(/^(#{1,6})\s+(.+?)\s*$/);

/** Cut one question block (anchor, heading, fields, answer) out of a card bank, keeping BOM and line endings. */
export function removeQuestionFromMarkdown(text: string, id: string): { text: string; block: string[] } | null {
  const doc = markdownDocument(text);
  const { lines } = doc;
  const isHeading = (line: string) => {
    const h = heading(line);
    return h?.[1].length === 5 && h[2].split(/\s+/, 1)[0] === id;
  };
  const question = lines.findIndex(isHeading);
  if (question < 0) return null;
  const start = question > 0 && lines[question - 1].trim() === `<a id="${id}"></a>` ? question - 1 : question;
  let end = question + 1;
  while (end < lines.length && !BLOCK_END.test(lines[end])) end++;
  const block = lines.slice(start, end);
  while (block.length && !block.at(-1)!.trim()) block.pop();
  for (let i = start; i < end; i++) doc.remove(start);
  return { text: doc.text(), block };
}

/** Append a removed block to the trash file with where it came from, so it can be pasted back by hand. */
export function appendToTrash(trashText: string, entry: {
  id: string; title: string; sourcePath: string; location: readonly string[]; block: readonly string[]; deletedAt: Date;
}): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const d = entry.deletedAt;
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const section = [
    `## ${stamp} ${entry.id} ${entry.title}`, "",
    `- 原文件：${entry.sourcePath}`,
    ...(entry.location.length ? [`- 原位置：${entry.location.join(" › ")}`] : []),
    "", ...entry.block,
  ];
  const head = trashText.replace(/\s+$/, "") ||
    "# 回收站\n\n从题库删除的题目按时间追加在这里。要恢复时，把题块（从 `<a id>` 那一行开始）剪切回原文件的原位置。";
  return `${head}\n\n---\n\n${section.join("\n")}\n`;
}

/**
 * In a posts index, replace links to the deleted question with a struck-through ID, so the post keeps the ask
 * but no longer references a missing question.
 */
export function markDeletedInPosts(text: string, postsPath: string, sourcePath: string, id: string): string {
  const doc = markdownDocument(text);
  let changed = false;
  doc.lines.forEach((line, i) => {
    if (!/^\d+\.\s/.test(line)) return;
    const next = line.replace(/\[([^\]]*)\]\(([^)\s]*#([^)\s]+))\)/g, (link, label: string, href: string, anchor: string) => {
      let target: string;
      try { target = decodeURIComponent(anchor); } catch { return link; }
      const file = href.startsWith("#") ? sourcePath : resolveLibraryLink(postsPath, href)?.repoPath;
      return target === id && file === sourcePath ? `~~${label}~~（已删除）` : link;
    });
    if (next !== line) { doc.lines[i] = next; changed = true; }
  });
  return changed ? doc.text() : text;
}

export interface TrashEntry {
  /** The entry's `##` heading line; identifies it when the file is read again. */
  key: string;
  deletedAt: string;
  id: string;
  title: string;
  sourcePath: string;
  location: string[];
  block: string[];
}

const SEPARATOR = /^---\s*$/;
const ENTRY_HEAD = /^##\s+(\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?)\s/;

/** Entries of the trash file, in file order, as [start, end) line ranges plus their fields. */
function trashEntries(lines: string[]): Array<TrashEntry & { start: number; end: number }> {
  const entries: Array<TrashEntry & { start: number; end: number }> = [];
  for (let start = 0; start < lines.length; start++) {
    const head = lines[start].match(ENTRY_HEAD);
    if (!head) continue;
    let end = start + 1;
    while (end < lines.length && !SEPARATOR.test(lines[end]) && !ENTRY_HEAD.test(lines[end])) end++;
    const body = lines.slice(start + 1, end);
    const field = (name: string) => body.find(line => line.startsWith(`- ${name}：`))?.slice(name.length + 3).trim() ?? "";
    const first = body.findIndex(line => /^(?:<a id=|#####\s)/.test(line));
    const block = first < 0 ? [] : body.slice(first);
    while (block.length && !block.at(-1)!.trim()) block.pop();
    const question = block.map(line => line.match(/^#####\s+(\S+)\s*(.*)$/)).find(Boolean);
    if (question) {
      entries.push({ key: lines[start].trim(), deletedAt: head[1], id: question[1], title: question[2].trim(),
        sourcePath: field("原文件"), location: field("原位置").split("›").map(part => part.trim()).filter(Boolean),
        block, start, end });
    }
    start = end - 1;
  }
  return entries;
}

export function parseTrash(text: string): TrashEntry[] {
  return trashEntries(markdownDocument(text).lines).map(({ start: _start, end: _end, ...entry }) => entry);
}

/** Remove one entry (and one separator next to it) from the trash file. */
export function removeTrashEntry(text: string, key: string): string | null {
  const doc = markdownDocument(text);
  const { lines } = doc;
  const entry = trashEntries(lines).find(item => item.key === key);
  if (!entry) return null;
  const blank = (i: number) => !lines[i].trim();
  let { start, end } = entry;
  if (end < lines.length && SEPARATOR.test(lines[end])) {
    end++;
    while (end < lines.length && blank(end)) end++;
  } else {
    while (start > 0 && blank(start - 1)) start--;
    if (start > 0 && SEPARATOR.test(lines[start - 1])) start--;
    while (start > 0 && blank(start - 1)) start--;
  }
  for (let i = start; i < end; i++) doc.remove(start);
  const result = doc.text();
  return result && !/\n$/.test(result) ? result + (text.includes("\r\n") ? "\r\n" : "\n") : result;
}

/**
 * Put a trashed block back into its card bank: under the deepest heading of its old location that still exists,
 * after that heading's own questions, or at the end of the file. A question ID taken in the meantime is renumbered.
 */
export function restoreQuestionToMarkdown(text: string, entry: Pick<TrashEntry, "id" | "location" | "block">)
  : { text: string; id: string; placed: boolean } {
  const doc = markdownDocument(text);
  const { lines } = doc;
  const used = new Set(lines.flatMap(line => {
    const match = line.match(/^(?:<a id="([^"]+)"><\/a>|#####\s+(\S+))/);
    return match ? [match[1] || match[2]] : [];
  }));
  let id = entry.id;
  if (used.has(id)) {
    const numbered = id.match(/^(.*?)(\d+)$/);
    const prefix = numbered ? numbered[1] : id + "-";
    let n = numbered ? Number(numbered[2]) : 1;
    do id = prefix + String(++n).padStart(numbered ? numbered[2].length : 2, "0"); while (used.has(id));
  }
  const block = entry.block.map(line => line === `<a id="${entry.id}"></a>` ? `<a id="${id}"></a>`
    : line.replace(/^(#####\s+)(\S+)/, (all, head: string, old: string) => old === entry.id ? head + id : all));

  const headings = lines.flatMap((line, index) => {
    const h = heading(line);
    return h && h[1].length >= 2 && h[1].length <= 4 ? [{ index, level: h[1].length, name: h[2].replace(/^链：/, "").trim() }] : [];
  });
  const parentOf = (i: number) => {
    for (let j = i - 1; j >= 0; j--) if (headings[j].level < headings[i].level) return headings[j].name;
    return undefined;
  };
  let target: number | undefined;
  for (let depth = entry.location.length - 1; depth >= 0 && target === undefined; depth--) {
    const matches = headings.flatMap((h, i) => h.name === entry.location[depth] ? [i] : []);
    target = matches.find(i => depth > 0 && parentOf(i) === entry.location[depth - 1]) ?? matches[0];
  }
  const lastContent = (from: number, to: number) => {
    while (to > from && !lines[to - 1].trim()) to--;
    return to;
  };
  let insertion: number;
  if (target === undefined) insertion = lastContent(0, lines.length);
  else {
    const h = headings[target];
    let stop = h.index + 1;
    const section = (line: string) => SEPARATOR.test(line) || (heading(line)?.[1].length ?? 5) <= 4;
    while (stop < lines.length && !section(lines[stop])) stop++;
    insertion = lastContent(h.index + 1, stop);
  }
  const suffix = insertion < lines.length && lines[insertion].trim() ? [""] : [];
  doc.insert(insertion, [...(insertion ? [""] : []), ...block, ...suffix]);
  return { text: doc.text(), id, placed: target !== undefined };
}

/** Undo markDeletedInPosts: turn struck-through references back into links to the restored question. */
export function relinkInPosts(text: string, postsPath: string, sourcePath: string, oldId: string, newId: string): string {
  const doc = markdownDocument(text);
  const marker = `~~${oldId}~~（已删除）`;
  const file = relativeLibraryPath(postsPath, sourcePath).replace(/ /g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29");
  let changed = false;
  doc.lines.forEach((line, i) => {
    if (!/^\d+\.\s/.test(line) || !line.includes(marker)) return;
    doc.lines[i] = line.split(marker).join(`[${newId}](${file}#${newId})`);
    changed = true;
  });
  return changed ? doc.text() : text;
}
