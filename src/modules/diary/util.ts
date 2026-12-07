import { addDays, daysBetween, todayStr, weekStart, type DiaryEntry, type DiaryProject, type DiaryTask } from "../../core";

export { addDays, daysBetween, todayStr, weekStart };

/** 分类配色：在 5 套主题下都有足够对比度的中饱和色 */
export const PALETTE = ["#228B84", "#DD8749", "#5B7FD6", "#C2577A", "#7A9A3A", "#8E6CC9", "#D1A23B", "#3E9BC9", "#B5654A", "#4F9D6B"];

export const WEEKDAY = ["日", "一", "二", "三", "四", "五", "六"];

export const parseDay = (s: string): Date => {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, (m || 1) - 1, d || 1);
};

export const weekdayOf = (s: string): string => "周" + WEEKDAY[parseDay(s).getDay()];

export function dateSpan(start: string, end: string): string[] {
  const out: string[] = [];
  if (!start || !end || start > end) return out;
  for (let d = start; d <= end && out.length < 3700; d = addDays(d, 1)) out.push(d);
  return out;
}

export function uid(prefix = "t"): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function slugId(name: string, fallback: string): string {
  const ascii = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  return ascii || fallback;
}

export function entryChars(e: DiaryEntry): number {
  return e.paras.reduce((n, p) => n + p.replace(/\s/g, "").length, 0);
}

export function moodEmoji(mood?: number): string {
  if (mood == null) return "";
  return ["", "😣", "😕", "😐", "🙂", "😄"][Math.max(1, Math.min(5, Math.round(mood)))];
}

export function moodColor(mood?: number): string {
  if (mood == null) return "transparent";
  return ["", "var(--mood-1)", "var(--mood-2)", "var(--mood-3)", "var(--mood-4)", "var(--mood-5)"][Math.max(1, Math.min(5, Math.round(mood)))];
}

export function catColor(project: DiaryProject, catId: string): string {
  const i = project.categories.findIndex(c => c.id === catId);
  return project.categories[i]?.color || PALETTE[Math.max(0, i) % PALETTE.length];
}

/** 某任务在每天引用到的阶段下标（同一天多个阶段取最后一个） */
export function taskDays(task: DiaryTask): Map<string, number> {
  const out = new Map<string, number>();
  task.segments.forEach((seg, i) => {
    for (const [date, refs] of Object.entries(seg.refs)) if (refs.length) out.set(date, i);
  });
  return out;
}

/** 分类在哪些天有内容 */
export function categoryDays(project: DiaryProject, catId: string): Set<string> {
  const days = new Set<string>();
  const cat = project.categories.find(c => c.id === catId);
  if (cat?.mode === "daily") {
    for (const cell of project.daily) if (cell.cat === catId) days.add(cell.date);
  } else {
    for (const task of project.tasks) if (task.cat === catId) for (const d of taskDays(task).keys()) days.add(d);
  }
  return days;
}

export function clone<T>(value: T): T {
  return structuredClone(value);
}

export function hexAlpha(hex: string, alpha: number): string {
  const m = hex.match(/^#([0-9a-f]{6})$/i);
  if (!m) return hex;
  const n = parseInt(m[1], 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${alpha})`;
}
