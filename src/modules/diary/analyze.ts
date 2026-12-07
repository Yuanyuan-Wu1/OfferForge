import {
  chatJSON, isMockLLM,
  type DiaryCategory, type DiaryDailyCell, type DiaryDayAnalysis, type DiaryDayOp, type DiaryProject, type DiaryWeeklyReport,
  type LLMSettings,
} from "../../core";
import { mockCategories, mockDayAnalysis, mockWeekly } from "./mock";
import { categoryMessages, dayMessages, weeklyMessages } from "./prompts";
import { clone, PALETTE, slugId, uid } from "./util";

const rec = (v: unknown): Record<string, unknown> => v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const str = (v: unknown) => typeof v === "string" ? v.trim() : "";
const nums = (v: unknown, max: number) => [...new Set((Array.isArray(v) ? v : [])
  .map(Number).filter(n => Number.isInteger(n) && n >= 0 && n < max))].sort((a, b) => a - b);

/** 需要（重新）分析的日期：从未分析，或日记在分析后又被修改 */
export function pendingDates(project: DiaryProject): string[] {
  return project.entries
    .filter(e => e.paras.length && (!project.days[e.date]?.analyzedAt || project.days[e.date]!.analyzedAt! < e.importedAt))
    .map(e => e.date);
}

/* ───── 分类建议 ───── */

export async function proposeCategories(llm: LLMSettings, project: DiaryProject, signal?: AbortSignal): Promise<DiaryCategory[]> {
  let raw: Omit<DiaryCategory, "color">[];
  if (isMockLLM(llm)) raw = mockCategories();
  else {
    const value = rec(await chatJSON(llm, categoryMessages(project), { signal, maxTokens: 4000 }));
    raw = (Array.isArray(value.categories) ? value.categories : []).map(rec).flatMap((c, i) => {
      const name = str(c.name);
      if (!name) return [];
      const mode = c.mode === "daily" ? "daily" as const : "bars" as const;
      const tags = (Array.isArray(c.tags) ? c.tags : []).map(rec)
        .map((t, j) => ({ id: slugId(str(t.id) || str(t.name), `tag-${j + 1}`), name: str(t.name) })).filter(t => t.name);
      return [{ id: slugId(str(c.id) || name, `cat-${i + 1}`), name, mode, ...(str(c.desc) ? { desc: str(c.desc) } : {}),
        ...(mode === "daily" ? { tags: tags.length ? tags : [{ id: "good", name: "好" }, { id: "ok", name: "一般" }, { id: "bad", name: "差" }] } : {}) }];
    });
  }
  const seen = new Set<string>();
  return raw.filter(c => !seen.has(c.id) && seen.add(c.id)).slice(0, 8).map((c, i) => ({ ...c, color: PALETTE[i % PALETTE.length] }));
}

/* ───── 单日分析 ───── */

function normalizeAnalysis(project: DiaryProject, date: string, value: Record<string, unknown>): DiaryDayAnalysis {
  const n = project.entries.find(e => e.date === date)?.paras.length ?? 0;
  const cats = new Map(project.categories.map(c => [c.id, c]));
  const findTask = (ref: string) => project.tasks.find(t => t.id === ref) ?? project.tasks.find(t => t.name === ref);
  const ops: DiaryDayOp[] = [];
  for (const op of (Array.isArray(value.ops) ? value.ops : []).map(rec)) {
    const paras = nums(op.paras, n);
    if (!paras.length) continue;
    if (op.type === "continue" || op.type === "new_stage") {
      const task = findTask(str(op.task));
      if (!task) continue;
      if (op.type === "continue") ops.push({ type: "continue", task: task.id, paras, ...(str(op.desc) ? { desc: str(op.desc) } : {}) });
      else if (str(op.stage)) ops.push({ type: "new_stage", task: task.id, stage: str(op.stage), paras });
      else ops.push({ type: "continue", task: task.id, paras });
    } else if (op.type === "new_task") {
      const cat = str(op.cat);
      const name = str(op.name);
      if (!name || cats.get(cat)?.mode !== "bars") continue;
      const existing = project.tasks.find(t => t.cat === cat && t.name === name);
      if (existing) ops.push({ type: "continue", task: existing.id, paras });
      else ops.push({ type: "new_task", cat, name, paras, ...(str(op.desc) ? { desc: str(op.desc) } : {}), ...(str(op.stage) ? { stage: str(op.stage) } : {}) });
    }
  }
  const daily: Omit<DiaryDailyCell, "date">[] = [];
  for (const cell of (Array.isArray(value.daily) ? value.daily : []).map(rec)) {
    const cat = cats.get(str(cell.cat));
    if (!cat || cat.mode !== "daily") continue;
    const tagRef = str(cell.tag);
    const tag = cat.tags?.find(t => t.id === tagRef || t.name === tagRef)?.id ?? cat.tags?.[0]?.id ?? "";
    daily.push({ cat: cat.id, label: str(cell.label).slice(0, 16), tag, paras: nums(cell.paras, n) });
  }
  const mood = Number(value.mood);
  return {
    date, ops, daily,
    ...(Number.isFinite(mood) && mood >= 1 && mood <= 5 ? { mood: Math.round(mood) } : {}),
    ...(str(value.moodNote) ? { moodNote: str(value.moodNote).slice(0, 12) } : {}),
    ...(str(value.summary) ? { summary: str(value.summary).slice(0, 80) } : {}),
  };
}

export async function analyzeDay(llm: LLMSettings, project: DiaryProject, date: string, signal?: AbortSignal): Promise<DiaryDayAnalysis> {
  if (isMockLLM(llm)) return mockDayAnalysis(project, date);
  const value = rec(await chatJSON(llm, dayMessages(project, date), { signal, maxTokens: 4000 }));
  return normalizeAnalysis(project, date, value);
}

/** 去掉某天已有的归档（重新分析或编辑日记后使用） */
export function clearDay(project: DiaryProject, date: string): DiaryProject {
  const p = clone(project);
  p.daily = p.daily.filter(c => c.date !== date);
  for (const task of p.tasks) {
    for (const seg of task.segments) delete seg.refs[date];
    task.segments = task.segments.filter(seg => Object.keys(seg.refs).length);
  }
  p.tasks = p.tasks.filter(t => t.segments.length);
  if (p.days[date]) {
    const { analyzedAt: _a, ...rest } = p.days[date];
    p.days[date] = rest;
  }
  return p;
}

export function applyDayAnalysis(project: DiaryProject, a: DiaryDayAnalysis): DiaryProject {
  const p = clearDay(project, a.date);
  for (const op of a.ops) {
    if (op.type === "continue") {
      const task = p.tasks.find(t => t.id === op.task);
      if (!task) continue;
      if (op.desc) task.desc = op.desc;
      let seg = task.segments.at(-1);
      if (!seg) { seg = { name: task.name, refs: {} }; task.segments.push(seg); }
      seg.refs[a.date] = [...new Set([...(seg.refs[a.date] ?? []), ...op.paras])].sort((x, y) => x - y);
    } else if (op.type === "new_stage") {
      const task = p.tasks.find(t => t.id === op.task);
      if (!task) continue;
      const existing = task.segments.find(s => s.name === op.stage);
      if (existing) existing.refs[a.date] = op.paras;
      else task.segments.push({ name: op.stage, refs: { [a.date]: op.paras } });
    } else {
      p.tasks.push({ id: uid("task"), cat: op.cat, name: op.name, ...(op.desc ? { desc: op.desc } : {}),
        segments: [{ name: op.stage || op.name, refs: { [a.date]: op.paras } }] });
    }
  }
  for (const cell of a.daily) p.daily.push({ ...cell, date: a.date });
  p.days[a.date] = {
    ...p.days[a.date],
    ...(a.mood != null ? { mood: a.mood } : {}),
    ...(a.moodNote ? { moodNote: a.moodNote } : {}),
    ...(a.summary ? { summary: a.summary } : {}),
    analyzedAt: Date.now(),
  };
  return p;
}

/* ───── 增量分析 ───── */

export interface IncrementalOptions {
  all?: boolean;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number, date: string) => void;
  onDay?: (project: DiaryProject) => Promise<void> | void;
}

export async function runIncremental(llm: LLMSettings, project: DiaryProject, opts: IncrementalOptions = {}): Promise<DiaryProject> {
  let p = clone(project);
  if (!p.categories.length) {
    p.categories = await proposeCategories(llm, p, opts.signal);
    await opts.onDay?.(p);
  }
  const dates = opts.all ? p.entries.filter(e => e.paras.length).map(e => e.date) : pendingDates(p);
  for (let i = 0; i < dates.length; i++) {
    if (opts.signal?.aborted) break;
    opts.onProgress?.(i, dates.length, dates[i]);
    const analysis = await analyzeDay(llm, p, dates[i], opts.signal);
    p = applyDayAnalysis(p, analysis);
    await opts.onDay?.(p);
  }
  opts.onProgress?.(dates.length, dates.length, "");
  return p;
}

/* ───── 周报 ───── */

export async function generateWeekly(llm: LLMSettings, project: DiaryProject, week: string, signal?: AbortSignal): Promise<DiaryWeeklyReport> {
  if (isMockLLM(llm)) return { ...mockWeekly(project, week), week, generatedAt: Date.now() };
  const v = rec(await chatJSON(llm, weeklyMessages(project, week), { signal, maxTokens: 3000 }));
  const list = (x: unknown) => (Array.isArray(x) ? x : []).map(str).filter(Boolean).slice(0, 5);
  return { week, title: str(v.title) || "本周回顾", summary: str(v.summary), highlights: list(v.highlights), concerns: list(v.concerns), generatedAt: Date.now() };
}
