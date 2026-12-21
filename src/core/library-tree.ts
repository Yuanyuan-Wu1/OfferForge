import { slug } from "./md";
import { buildLibrary, linkLibraryPosts, parsePosts } from "./parser";
import type { DocSection, LibraryConfig, LibraryData, LibraryDocKind, LibraryNode, LibraryTreeFile, ParsedDocNote, WorkspacePaths } from "./types";

export const normalizeLibraryPath = (path: string) => path.replace(/\\/g, "/").split("/")
  .filter(part => part && part !== ".").join("/");
export const libraryParent = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

/** Repository folder for deleted questions. Visible, because the companion's git sync skips dot folders. */
export const TRASH_DIR = "trash";
export const isTrashPath = (repoPath: string) => repoPath === TRASH_DIR || repoPath.startsWith(TRASH_DIR + "/");

export function libraryFile(root: string, repoPath: string, sha: string, size: number): LibraryTreeFile | undefined {
  const prefix = root ? root + "/" : "";
  const relPath = repoPath.slice(prefix.length);
  if (!repoPath.startsWith(prefix) || !/\.md$/i.test(relPath) || isTrashPath(repoPath) ||
    repoPath.split("/").some(part => part.startsWith("."))) return;
  return { relPath, repoPath, name: relPath.split("/").at(-1)!, sha, size };
}

export function normalizeLibraryConfig(raw: unknown, paths: Pick<WorkspacePaths, "knowledge">): LibraryConfig {
  const value = raw && typeof raw === "object" ? raw as Partial<LibraryConfig> : {};
  const knowledge = normalizeLibraryPath(paths.knowledge);
  const parent = libraryParent(knowledge);
  const legacyRoot = /(?:^|\/)题库\/面经$/.test(parent) ? libraryParent(parent) : parent;
  const hasRoot = typeof value.root === "string";
  const root = hasRoot ? normalizeLibraryPath(value.root!.trim()) : legacyRoot;
  const reviewRules = Object.fromEntries(Object.entries(value.reviewRules ?? {}).flatMap(([path, rule]) =>
    typeof rule === "boolean" ? [[normalizeLibraryPath(path), rule]] : []));
  if (!raw && knowledge) reviewRules[knowledge.slice(root ? root.length + 1 : 0)] = true;
  const order = Array.isArray(value.order) ? value.order.filter((path): path is string => typeof path === "string").map(normalizeLibraryPath) : undefined;
  return { root, defaultReviewable: value.defaultReviewable === true, reviewRules, ...(order ? { order } : {}) };
}

export function resolveReviewable(relPath: string, kind: LibraryDocKind | undefined, cfg: LibraryConfig)
  : Pick<LibraryNode, "reviewable" | "inherited" | "explicitRule" | "matchedRule"> {
  if (kind === "posts-index") return { reviewable: false, inherited: true };
  const path = normalizeLibraryPath(relPath);
  for (let candidate = path; ; candidate = libraryParent(candidate)) {
    if (Object.hasOwn(cfg.reviewRules, candidate)) {
      const reviewable = cfg.reviewRules[candidate];
      return { reviewable, inherited: candidate !== path, matchedRule: candidate,
        ...(candidate === path ? { explicitRule: reviewable } : {}) };
    }
    if (!candidate) break;
  }
  return { reviewable: kind === "card-bank" || cfg.defaultReviewable, inherited: true };
}

export function setReviewRule(cfg: LibraryConfig, relPath: string, value: boolean | null): LibraryConfig {
  const path = normalizeLibraryPath(relPath);
  const reviewRules = { ...cfg.reviewRules, ...(value === null ? {} : { [path]: value }) };
  if (value === null) delete reviewRules[path];
  return { ...cfg, reviewRules };
}

export function detectDocKind(relPath: string, text?: string): LibraryDocKind {
  const name = relPath.split("/").at(-1) ?? "";
  if (text === undefined) {
    if (/按帖子|^posts\.md$/i.test(name)) return "posts-index";
    if (/按知识点|^knowledge\.md$/i.test(name)) return "card-bank";
  } else {
    if (/<a\s+id="[^"]+"/i.test(text) && /^(?: {0,3}#####\s|[ \t]*- 状态：)/m.test(text)) return "card-bank";
    if (/^ {0,3}##\s/m.test(text) && /→\s*\[[^\]]+\]\([^)]*#[^)]+\)/.test(text)) return "posts-index";
  }
  return "doc";
}

export function buildLibraryTree(files: LibraryTreeFile[], cfg: LibraryConfig,
  metaByRelPath?: Map<string, { kind?: LibraryDocKind; questionCount?: number }>): LibraryNode[] {
  const tree: LibraryNode[] = [];
  const folders = new Map<string, LibraryNode[]>();
  for (const file of files) {
    const relPath = normalizeLibraryPath(file.relPath);
    const parts = relPath.split("/");
    if (!/\.md$/i.test(relPath) || parts.some(part => part.startsWith("."))) continue;
    const name = parts.pop()!;
    let siblings = tree;
    let path = "";
    for (const folder of parts) {
      path = path ? `${path}/${folder}` : folder;
      let children = folders.get(path);
      if (!children) {
        children = [];
        folders.set(path, children);
        siblings.push({ name: folder, relPath: path, repoPath: [cfg.root, path].filter(Boolean).join("/"),
          type: "dir", children, ...resolveReviewable(path, undefined, cfg) });
      }
      siblings = children;
    }
    const meta = metaByRelPath?.get(relPath);
    const kind = meta?.kind ?? detectDocKind(relPath);
    siblings.push({ ...file, relPath, name, type: "file", kind, questionCount: meta?.questionCount,
      ...resolveReviewable(relPath, kind, cfg) });
  }
  const ranks = new Map([...new Set(cfg.order)].map((name, index) => [name, index]));
  const rank = (node: LibraryNode) => ranks.get(node.relPath) ?? ranks.get(node.name) ?? ranks.size;
  const sort = (nodes: LibraryNode[]) => {
    nodes.sort((a, b) => rank(a) - rank(b) || Number(a.type === "file") - Number(b.type === "file") ||
      a.name.localeCompare(b.name, "zh-CN", { numeric: true }));
    for (const node of nodes) if (node.children) sort(node.children);
  };
  sort(tree);
  return tree;
}

export function libraryFiles(nodes: LibraryNode[]): Array<LibraryNode & LibraryTreeFile> {
  return nodes.flatMap(node => node.type === "dir" ? libraryFiles(node.children ?? []) : [node as LibraryNode & LibraryTreeFile]);
}

function markdownHeadings(lines: string[]) {
  let fence = "";
  return lines.flatMap((line, index) => {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (marker && !fence) fence = marker[1];
    else if (marker && marker[1].startsWith(fence) && !marker[2].trim()) fence = "";
    else if (!fence) {
      const h = line.match(/^ {0,3}(#{1,6})\s+(.+?)\s*$/);
      if (h) return [{ index, level: h[1].length, title: h[2].replace(/\s+#+$/, "") }];
    }
    return [];
  });
}

export function parseDocNote(text: string, relPath: string, repoPath: string): ParsedDocNote {
  const lines = text.replace(/^\ufeff/, "").split(/\r\n?|\n/);
  const headings = markdownHeadings(lines);
  const titleHeading = headings.find(h => h.level === 1);
  const title = titleHeading?.title ?? relPath.split("/").at(-1)!.replace(/\.md$/i, "");
  const starts = headings.filter(h => h.level === 2 || h.level === 3);
  const introMarkdown = lines.slice(0, starts[0]?.index ?? lines.length).filter((_, i) => i !== titleHeading?.index).join("\n").trim();
  const ids = new Set<string>();
  const reciteHeading = /^(?:我的原话|纠错要点|口述版|答案|解析)/;
  const sections: DocSection[] = starts.map(({ index, level, title }, i) => {
    const base = slug(title) || "section";
    let id = base;
    for (let suffix = 1; ids.has(id); suffix++) id = `${base}-${suffix}`;
    ids.add(id);
    const end = starts[i + 1]?.index ?? lines.length;
    const markdown = lines.slice(index + 1, end).join("\n").trim();
    const blocks = level === 3 ? headings.filter(h => h.level === 4 && h.index > index && h.index < end) : [];
    const firstBlock = blocks.findIndex(h => reciteHeading.test(h.title));
    if (firstBlock < 0) return { id, level, title, markdown, hasReciteBlocks: false };
    return { id, level, title, markdown, hasReciteBlocks: true,
      promptMarkdown: lines.slice(index + 1, blocks[firstBlock].index).join("\n").trim(),
      answerBlocks: blocks.slice(firstBlock).map(({ index, title }, i) => ({ label: title,
        markdown: lines.slice(index + 1, blocks[firstBlock + i + 1]?.index ?? end).join("\n").trim() })) };
  });
  return { relPath, repoPath, title, introMarkdown, sections, rawMarkdown: text };
}

/** Path of toFile as written in a Markdown link from fromFile; both are repository paths. */
export function relativeLibraryPath(fromFile: string, toFile: string): string {
  const from = fromFile.split("/").slice(0, -1);
  const to = toFile.split("/");
  let i = 0;
  while (i < from.length && i < to.length - 1 && from[i] === to[i]) i++;
  return [...from.slice(i).map(() => ".."), ...to.slice(i)].join("/");
}

/** Resolve Markdown links against their source file without allowing a path above the repository. */
export function resolveLibraryLink(repoPath: string, href: string): { repoPath: string; anchor: string } | undefined {
  if (/^(?:[a-z][a-z\d+.-]*:|\/)/i.test(href)) return;
  try {
    const [file, anchor = ""] = href.split("#", 2);
    const path = decodeURIComponent(file);
    if (!path) return { repoPath, anchor: decodeURIComponent(anchor) };
    if (!/\.md$/i.test(path) || /[\\:\0]/.test(path)) return;
    const parts = repoPath.split("/").slice(0, -1);
    for (const segment of path.split("/")) {
      if (segment === "..") {
        if (!parts.length) return;
        parts.pop();
      } else if (segment && segment !== ".") parts.push(segment);
    }
    return { repoPath: parts.join("/"), anchor: decodeURIComponent(anchor) };
  } catch { return; }
}

type PostsFile = { repoPath: string; text: string };
type Bank = { repoPath: string; relPath: string; knowledgeText: string; postsText?: string; postsFiles?: PostsFile[] };

export function mergeMultiBankLibraries(banks: Bank[], primaryPath?: string): LibraryData {
  const merged = buildLibrary("", "");
  const parsed = banks.map(bank => ({ bank, lib: buildLibrary(bank.knowledgeText, "", false) }));
  const ids = new Map<string, number>();
  const anchors = new Map<string, string>();
  for (const { lib } of parsed) for (const q of lib.questions) ids.set(q.id, (ids.get(q.id) ?? 0) + 1);
  const postsFiles = new Map<string, { file: PostsFile; fallback: string }>();
  for (const { bank, lib } of parsed) {
    const label = bank.relPath.replace(/\.md$/i, "");
    for (const q of lib.questions) {
      q.sourcePath = bank.repoPath;
      if (banks.length > 1) q.path = [label, ...q.path];
      if (primaryPath !== undefined ? bank.repoPath !== primaryPath : (ids.get(q.id) ?? 0) > 1) {
        q.sourceId = q.id;
        q.id = `${encodeURIComponent(bank.repoPath)}::${q.id}`;
      }
      anchors.set(`${bank.repoPath}#${q.sourceId ?? q.id}`, q.id);
      merged.byId.set(q.id, q);
      merged.questions.push(q);
    }
    merged.tree.push(...(banks.length > 1 ? [{ name: label, children: lib.tree }] : lib.tree));
    merged.checks.push(...lib.checks);
    if (lib.preamble) merged.preamble += (merged.preamble ? "\n\n" : "") + lib.preamble;
    for (const file of bank.postsFiles ?? (bank.postsText ? [{ repoPath: bank.repoPath + ":posts", text: bank.postsText }] : [])) {
      if (!postsFiles.has(file.repoPath)) postsFiles.set(file.repoPath, { file, fallback: bank.repoPath });
    }
  }
  for (const { file, fallback } of postsFiles.values()) {
    const { posts, warnings } = parsePosts(file.text, (id, href) => {
      const target = resolveLibraryLink(file.repoPath, href);
      const path = target && !href.startsWith("#") && !file.repoPath.endsWith(":posts") ? target.repoPath : fallback;
      return anchors.get(`${path}#${id}`) ?? (path === primaryPath || primaryPath === undefined && !merged.byId.has(id) ? id : `${encodeURIComponent(path)}::${id}`);
    });
    for (const post of posts) { post.index = merged.posts.length; merged.posts.push(post); }
    merged.checks.push(...warnings);
  }
  linkLibraryPosts(merged);
  return merged;
}
