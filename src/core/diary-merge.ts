import type {
  DiaryCategory, DiaryDailyCell, DiaryDayMeta, DiaryEntry, DiaryProject, DiaryRefs, DiaryTask, DiaryWeeklyReport,
} from "./types";

const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const str = (value: unknown): string => typeof value === "string" ? value : "";
const strings = (value: unknown) => list(value).filter((text): text is string => typeof text === "string");
const timestamp = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : 0;
const dateKey = (date: string) => /^\d{4}-\d{2}-\d{2}$/.test(date);
const indices = (value: unknown) => [...new Set(list(value).filter((i): i is number =>
  typeof i === "number" && Number.isInteger(i) && i >= 0))].sort((a, b) => a - b);

export function emptyDiaryProject(now = Date.now()): DiaryProject {
  return { version: 1, name: "我的日记", entries: [], categories: [], categoriesLocked: false, tasks: [],
    daily: [], days: {}, weekly: {}, createdAt: now, updatedAt: now };
}

function keyed<T>(items: readonly T[], key: (item: T) => string, merge: (a: T, b: T) => T): T[] {
  const result = new Map<string, T>();
  for (const item of items) {
    const id = key(item);
    const existing = result.get(id);
    result.set(id, existing ? merge(existing, item) : item);
  }
  return [...result.values()];
}

function newer<T>(a: T, b: T, timeA: number, timeB: number): T {
  return timeB > timeA || (timeA === timeB && JSON.stringify(b) > JSON.stringify(a)) ? b : a;
}

const dailyKey = (cell: DiaryDailyCell) => JSON.stringify([cell.date, cell.cat, cell.label, cell.tag]);
const mergeEntry = (a: DiaryEntry, b: DiaryEntry) => newer(a, b, a.importedAt, b.importedAt);
const mergeCell = (a: DiaryDailyCell, b: DiaryDailyCell) => ({ ...a, paras: indices([...a.paras, ...b.paras]) });

export function normalizeDiaryProject(raw: unknown): DiaryProject {
  const value = object(raw);
  const result = emptyDiaryProject(timestamp(value.createdAt) || timestamp(value.updatedAt));
  result.name = str(value.name) || result.name;
  result.updatedAt = Math.max(result.createdAt, timestamp(value.updatedAt));
  result.categoriesLocked = value.categoriesLocked === true;
  const entries: DiaryEntry[] = list(value.entries).map(object).flatMap(item => {
    const date = str(item.date);
    if (!dateKey(date)) return [];
    const label = str(item.label), title = str(item.title), url = str(item.url), source = str(item.source);
    return [{ date, paras: strings(item.paras), importedAt: timestamp(item.importedAt),
      ...(label ? { label } : {}), ...(title ? { title } : {}), ...(url ? { url } : {}),
      ...(Array.isArray(item.hashtags) ? { hashtags: strings(item.hashtags) } : {}), ...(source ? { source } : {}) }];
  });
  result.entries = keyed(entries, item => item.date, mergeEntry).sort((a, b) => a.date.localeCompare(b.date));
  result.categories = list(value.categories).map(object).flatMap(item => {
    const id = str(item.id), name = str(item.name);
    if (!id || !name) return [];
    const mode = item.mode === "daily" ? "daily" : "bars";
    const tags = list(item.tags).map(object).map(tag => ({ id: str(tag.id), name: str(tag.name) })).filter(tag => tag.id && tag.name);
    return [{ id, name, mode, color: str(item.color), ...(str(item.desc) ? { desc: str(item.desc) } : {}),
      ...(Array.isArray(item.tags) ? { tags } : {}) }];
  });
  result.tasks = list(value.tasks).map(object).flatMap(item => {
    const id = str(item.id), cat = str(item.cat), name = str(item.name);
    if (!id || !cat || !name) return [];
    const segments = list(item.segments).map(object).filter(seg => str(seg.name)).map(seg => ({
      name: str(seg.name), refs: Object.fromEntries(Object.entries(object(seg.refs))
        .filter(([date]) => dateKey(date)).map(([date, refs]) => [date, indices(refs)])),
    }));
    return [{ id, cat, name, ...(str(item.desc) ? { desc: str(item.desc) } : {}), segments }];
  });
  const daily: DiaryDailyCell[] = list(value.daily).map(object).flatMap(item => {
    const date = str(item.date), cat = str(item.cat);
    return dateKey(date) && cat ? [{ cat, date, label: str(item.label), tag: str(item.tag), paras: indices(item.paras) }] : [];
  });
  result.daily = keyed(daily, dailyKey, mergeCell).sort((a, b) => dailyKey(a).localeCompare(dailyKey(b)));
  for (const [date, item] of Object.entries(object(value.days))) {
    if (!dateKey(date)) continue;
    const day = object(item);
    const moodNote = str(day.moodNote), summary = str(day.summary), analyzedAt = timestamp(day.analyzedAt);
    result.days[date] = {
      ...(typeof day.mood === "number" && Number.isFinite(day.mood) ? { mood: day.mood } : {}),
      ...(moodNote ? { moodNote } : {}), ...(summary ? { summary } : {}), ...(analyzedAt ? { analyzedAt } : {}),
    };
  }
  for (const [week, item] of Object.entries(object(value.weekly))) {
    if (!dateKey(week)) continue;
    const report = object(item);
    result.weekly[week] = { week, title: str(report.title), summary: str(report.summary),
      highlights: strings(report.highlights), concerns: strings(report.concerns), generatedAt: timestamp(report.generatedAt) };
  }
  return result;
}

function byDate<T>(a: Record<string, T>, b: Record<string, T>, merge: (x: T, y: T) => T): Record<string, T> {
  return Object.fromEntries([...new Set([...Object.keys(a), ...Object.keys(b)])].sort()
    .map(date => [date, a[date] === undefined ? b[date] : b[date] === undefined ? a[date] : merge(a[date], b[date])]));
}

export function mergeDiaryProjects(local: unknown, remote: unknown): DiaryProject {
  const a = normalizeDiaryProject(local), b = normalizeDiaryProject(remote);
  const first = newer(a, b, a.updatedAt, b.updatedAt);
  const second = first === a ? b : a;
  const entries = keyed([...a.entries, ...b.entries], item => item.date, mergeEntry).sort((x, y) => x.date.localeCompare(y.date));
  const entryByDate = new Map(entries.map(entry => [entry.date, entry]));
  // DiaryLens references are zero-based paragraph indices. Rebase references from a superseded entry by text.
  function align(project: DiaryProject) {
    const prior = new Map(project.entries.map(entry => [entry.date, entry]));
    const rebase = (date: string, refs: number[]) => {
      const previous = prior.get(date), current = entryByDate.get(date);
      if (!previous || !current || previous === current || JSON.stringify(previous.paras) === JSON.stringify(current.paras)) return refs;
      return indices(refs.map(index => current.paras.indexOf(previous.paras[index])));
    };
    const daily = project.daily.flatMap(cell => {
      const paras = rebase(cell.date, cell.paras);
      return cell.paras.length && !paras.length ? [] : [{ ...cell, paras }];
    });
    const tasks = project.tasks.map(task => ({ ...task, segments: task.segments.map(segment => ({
      ...segment, refs: Object.fromEntries(Object.entries(segment.refs)
        .map(([date, refs]) => [date, rebase(date, refs)] as const).filter(([, refs]) => refs.length)),
    })) }));
    return { daily, tasks };
  }
  const preferred = align(first), other = align(second);
  const categories = keyed<DiaryCategory>([...first.categories, ...second.categories], item => item.id, (x, y) => ({
    ...x, ...(x.tags || y.tags ? { tags: keyed([...(x.tags ?? []), ...(y.tags ?? [])], tag => tag.id, tag => tag) } : {}),
  }));
  const tasks = keyed<DiaryTask>([...preferred.tasks, ...other.tasks], item => item.id, (x, y) => ({
    ...x, segments: keyed([...x.segments, ...y.segments], segment => segment.name,
      (left, right) => ({ ...left, refs: byDate<number[]>(left.refs, right.refs, (p, q) => indices([...p, ...q])) as DiaryRefs })),
  }));
  const createdAt = [a.createdAt, b.createdAt].filter(Boolean).sort((x, y) => x - y)[0] ?? 0;
  return {
    version: 1, name: first.name, entries, categories, categoriesLocked: a.categoriesLocked || b.categoriesLocked, tasks,
    daily: keyed([...preferred.daily, ...other.daily], dailyKey, mergeCell).sort((x, y) => dailyKey(x).localeCompare(dailyKey(y))),
    days: byDate<DiaryDayMeta>(a.days, b.days, (x, y) => {
      const day = newer(x, y, x.analyzedAt ?? a.updatedAt, y.analyzedAt ?? b.updatedAt);
      return { ...(day === x ? y : x), ...day };
    }),
    weekly: byDate<DiaryWeeklyReport>(a.weekly, b.weekly, (x, y) => newer(x, y, x.generatedAt, y.generatedAt)),
    createdAt,
    updatedAt: Math.max(a.updatedAt, b.updatedAt),
  };
}
