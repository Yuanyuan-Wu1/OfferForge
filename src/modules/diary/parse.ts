import type { DiaryEntry } from "../../core";
import { todayStr } from "./util";

// 日记文本解析：支持
//   - 多天合集：以日期标题分隔（# 2026-11-23 标题 / ## 11月23日 / **2026/11/23** / 2026年11月23日 周一）
//   - 单篇：frontmatter date / 文件名中的日期 / 指定日期
// 段落按空行切分；整篇没有空行时按行切分。

const pad = (n: number) => String(n).padStart(2, "0");

function validDate(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1970 || y > 2100) return null;
  const dt = new Date(y, m - 1, d);
  if (dt.getMonth() !== m - 1) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
}

export function detectDate(text: string, defaultYear = new Date().getFullYear()): { date: string; rest: string } | null {
  let m = text.match(/(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?/);
  if (m) {
    const date = validDate(+m[1], +m[2], +m[3]);
    if (date) return { date, rest: text.replace(m[0], "") };
  }
  m = text.match(/(?<!\d)(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]/);
  if (m) {
    const date = validDate(defaultYear, +m[1], +m[2]);
    if (date) return { date, rest: text.replace(m[0], "") };
  }
  m = text.match(/(?<!\d)(\d{4})(\d{2})(\d{2})(?!\d)/);
  if (m) {
    const date = validDate(+m[1], +m[2], +m[3]);
    if (date) return { date, rest: text.replace(m[0], "") };
  }
  return null;
}

const cleanTitle = (s: string) => s.replace(/^[#*\s>]+|[*\s]+$/g, "").replace(/^[\s·:：,，|\-—()（）]+|[\s·:：,，|\-—()（）]+$/g, "")
  .replace(/^周[一二三四五六日天]\s*/, "").replace(/^星期[一二三四五六日天]\s*/, "").trim();

export function extractHashtags(text: string): string[] {
  const tags = new Set<string>();
  for (const m of text.matchAll(/(?:^|\s)#([\p{L}\p{N}_-]{1,24})(?=\s|$|[，。,.!！?？])/gu)) tags.add(m[1]);
  return [...tags];
}

export function splitParas(text: string): string[] {
  const norm = text.replace(/\r\n?/g, "\n").trim();
  if (!norm) return [];
  let blocks = norm.split(/\n\s*\n+/).map(b => b.trim()).filter(Boolean);
  if (blocks.length === 1 && norm.split("\n").length > 2) blocks = norm.split("\n").map(l => l.trim()).filter(Boolean);
  return blocks.map(b => b.split("\n").map(l => l.trim()).join("\n")).filter(b => !/^-{3,}$/.test(b));
}

function isDateHeading(line: string, year: number): { date: string; title: string } | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 60) return null;
  const heading = /^#{1,6}\s+/.test(trimmed);
  const bold = /^\*\*.+\*\*$/.test(trimmed);
  const found = detectDate(trimmed, year);
  if (!found) return null;
  const rest = cleanTitle(found.rest);
  // 非标题行：只有日期本身（或很短的修饰）才视为分隔
  if (!heading && !bold && rest.length > 16) return null;
  if (!heading && !bold && !/^[\s*]*(\d{4}|\d{1,2}\s*月)/.test(trimmed)) return null;
  return { date: found.date, title: rest };
}

export interface ParseOptions {
  fileName?: string;
  defaultDate?: string;
  source?: string;
}

export function parseDiaryText(raw: string, opts: ParseOptions = {}): DiaryEntry[] {
  let text = raw.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const now = Date.now();
  const year = Number((opts.defaultDate || todayStr()).slice(0, 4));
  let fmDate = "", fmTitle = "";
  const fm = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (fm) {
    for (const line of fm[1].split("\n")) {
      const kv = line.match(/^(\w+)\s*:\s*(.*)$/);
      if (!kv) continue;
      if (kv[1] === "date") fmDate = detectDate(kv[2], year)?.date ?? "";
      if (kv[1] === "title") fmTitle = kv[2].replace(/^["']|["']$/g, "").trim();
    }
    text = text.slice(fm[0].length);
  }

  const lines = text.split("\n");
  const sections: Array<{ date: string; title: string; lines: string[] }> = [];
  let cur: (typeof sections)[number] | null = null;
  const pre: string[] = [];
  for (const line of lines) {
    const h = isDateHeading(line, year);
    if (h) {
      cur = { date: h.date, title: h.title, lines: [] };
      sections.push(cur);
      continue;
    }
    (cur ? cur.lines : pre).push(line);
  }

  const make = (date: string, title: string, body: string): DiaryEntry | null => {
    const paras = splitParas(body);
    if (!paras.length) return null;
    const hashtags = extractHashtags(body);
    return {
      date, paras, importedAt: now,
      ...(title ? { title } : {}), ...(hashtags.length ? { hashtags } : {}),
      ...(opts.source || opts.fileName ? { source: opts.source || opts.fileName } : {}),
    };
  };

  const byDate = new Map<string, DiaryEntry>();
  const add = (e: DiaryEntry | null) => {
    if (!e) return;
    const prev = byDate.get(e.date);
    if (prev) {
      prev.paras.push(...e.paras);
      if (!prev.title && e.title) prev.title = e.title;
      if (e.hashtags) prev.hashtags = [...new Set([...(prev.hashtags ?? []), ...e.hashtags])];
    } else byDate.set(e.date, e);
  };

  if (sections.length) {
    // 合集文件：首个日期之前的内容（如总标题）忽略
    for (const s of sections) add(make(s.date, s.title, s.lines.join("\n")));
  } else {
    const titleLine = text.match(/^#\s+(.+)$/m)?.[1]?.trim() ?? "";
    const date = fmDate || detectDate(opts.fileName ?? "", year)?.date || detectDate(titleLine, year)?.date || opts.defaultDate || todayStr();
    const title = fmTitle || cleanTitle(detectDate(titleLine, year)?.rest ?? titleLine);
    const body = titleLine ? text.replace(/^#\s+.+$/m, "") : text;
    add(make(date, title, body));
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}
