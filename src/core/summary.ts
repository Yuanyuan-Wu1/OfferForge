import type { ActivityData, ActivityEvent, DailyStudyDigest, LibraryData, Question } from "./types";
import type { ParsedProject, ProjectExam } from "./projects-parser";

export type StudyRange = ReturnType<typeof rangeOf>;
export type StudyCollection = ReturnType<typeof collect>;
export interface StudyCount { review: number; learned: number; exam: number; total: number }
export interface DatedExam { date: string; project: string; item: string; exam: ProjectExam }

// 学习总结：按天 / 周 / 月汇总复习、首次批改、导入的面经和项目考核，热力图，以及可复制的总结文本。
// 数据来源：
//   - 复习：Markdown 里带日期的「- 复习：」行（权威）；
//   - 导入面经、新增题目、首次批改：服务端的活动日志（/api/activity，md 里没有这些日期，只能从开始记录那天算起）；
//   - 项目考核：项目学习文档里带日期的考核记录。
import { addDays, daysBetween, todayStr } from "./srs.js";

const WEEKDAY = ["日", "一", "二", "三", "四", "五", "六"];
const GRADED = new Set(["✅", "🟡", "❌"]);
const parseDate = (s: string) => {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
};
export const weekday = (s: string) => `周${WEEKDAY[parseDate(s).getDay()]}`;

// 周一开始的一周
export function weekStart(s: string) {
  const dow = (parseDate(s).getDay() + 6) % 7;
  return addDays(s, -dow);
}

export function rangeOf(mode: "day" | "week" | "month", anchor: string) {
  if (mode === "week") {
    const start = weekStart(anchor);
    const end = addDays(start, 6);
    return { mode, start, end, label: `${start} ~ ${end.slice(5)}`, short: "本周", prev: addDays(start, -7), next: addDays(start, 7) };
  }
  if (mode === "month") {
    const [y, m] = anchor.split("-").map(Number);
    const start = `${y}-${String(m).padStart(2, "0")}-01`;
    const nextMonth = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
    const end = addDays(nextMonth, -1);
    return { mode, start, end, label: `${y} 年 ${m} 月`, short: "本月", prev: addDays(start, -1), next: nextMonth };
  }
  return { mode: "day" as const, start: anchor, end: anchor, label: `${anchor}（${weekday(anchor)}）`, short: "今天", prev: addDays(anchor, -1), next: addDays(anchor, 1) };
}

const inRange = (d: string, r: StudyRange) => d && d >= r.start && d <= r.end;
const STATUS_CHANGE_RE = /；\s*(✅|🟡|❌|⏳|⏸)\s*→\s*(✅|🟡|❌)/;

// 项目考核记录：[{ date, project, item, exam }]
export function projectExams(projects: readonly Pick<ParsedProject, "name" | "items">[]) {
  const out = [];
  for (const p of projects)
    for (const it of p.items || [])
      for (const e of it.exams || []) if (e.date) out.push({ date: e.date, project: p.name, item: it.title, exam: e });
  return out;
}

// 一段时间内发生的事
export function collect(lib: LibraryData, activity: ActivityData | null | undefined, exams: readonly DatedExam[], r: StudyRange) {
  const reviews = [];
  for (const q of lib.questions)
    for (const rv of q.reviews) {
      if (!inRange(rv.date, r)) continue;
      const m = (rv.note || "").match(STATUS_CHANGE_RE);
      reviews.push({ date: rv.date, q, r: rv, from: m ? m[1] : "", to: m ? m[2] : "" });
    }
  reviews.sort((a, b) => a.date.localeCompare(b.date) || a.q.line - b.q.line);

  const events = (activity?.events || []).filter((e) => inRange(e.date, r));
  const learnedById = new Map<string | undefined, ActivityEvent>();
  for (const e of events) if (e.type === "graded" && e.id && lib.byId.has(e.id)) learnedById.set(e.id, e);
  const learned = [...learnedById.values()].map((e) => ({ date: e.date, id: e.id, q: e.id ? lib.byId.get(e.id) : undefined, to: e.to }));

  const newIds = new Set(events.filter((e) => e.type === "question" && e.id && lib.byId.has(e.id)).map((e) => e.id));
  const imports = events
    .filter((e) => e.type === "post")
    .map((e) => {
      const post = lib.posts.find((p) => p.title === e.title);
      const ids = (e.ids || []).filter(id => lib.byId.has(id));
      const dist: Record<string, number> = {};
      for (const id of ids) {
        const s = lib.byId.get(id)?.status || "?";
        dist[s] = (dist[s] || 0) + 1;
      }
      const answered = ids.filter((id) => GRADED.has(lib.byId.get(id)?.status ?? "")).length;
      return { date: e.date, title: e.title, name: post?.name || e.title, post, ids, fresh: ids.filter((id) => newIds.has(id)).length, answered, dist };
    });

  const ex = exams.filter((e) => inRange(e.date, r));
  return { range: r, reviews, learned, imports, newQuestions: [...newIds], exams: ex };
}

export function reviewStats(reviews: StudyCollection["reviews"]) {
  let got = 0, total = 0, full = 0, up = 0, down = 0;
  const rank: Record<string, number> = { "❌": 0, "🟡": 1, "✅": 2 };
  for (const x of reviews) {
    if (x.r.score != null && x.r.total) {
      got += x.r.score;
      total += x.r.total;
      if (x.r.score >= x.r.total) full++;
    }
    if (x.from && x.to && x.from !== x.to) (rank[x.to] > (rank[x.from] ?? -1) ? up++ : down++);
  }
  return { n: reviews.length, got, total, rate: total ? Math.round((got / total) * 100) : null, full, up, down };
}

// 涉及的知识点：按「小类 · 主题」聚合，出现多的在前
export function topics(data: StudyCollection) {
  const c = new Map<string, number>();
  for (const q of [...data.reviews.map((x) => x.q), ...data.learned.map((x) => x.q)]) {
    if (!q) continue;
    const key = q.path.slice(1).join(" · ") || q.path.join(" · ");
    c.set(key, (c.get(key) || 0) + 1);
  }
  return [...c.entries()].sort((a, b) => b[1] - a[1]).map(([name, n]) => ({ name, n }));
}

// 每天的活动量（热力图用）：复习题次 + 首次批改 + 项目考核
export function dailyCounts(lib: LibraryData, activity: ActivityData | null | undefined, exams: readonly DatedExam[]) {
  const m = new Map<string, StudyCount>();
  const at = (d: string) => {
    const count = m.get(d) ?? { review: 0, learned: 0, exam: 0, total: 0 };
    m.set(d, count);
    return count;
  };
  for (const q of lib.questions) for (const r of q.reviews) if (r.date) at(r.date).review++;
  const seen = new Set();
  for (const e of activity?.events || [])
    if (e.type === "graded" && e.id && lib.byId.has(e.id) && !seen.has(e.date + e.id)) {
      seen.add(e.date + e.id);
      at(e.date).learned++;
    }
  for (const e of exams) at(e.date).exam++;
  for (const v of m.values()) v.total = v.review + v.learned + v.exam;
  return m;
}

// 连续学习天数：今天还没学就从昨天往前数
export function streak(counts: ReadonlyMap<string, StudyCount>, today = todayStr()) {
  let d = (counts.get(today)?.total || 0) > 0 ? today : addDays(today, -1);
  let n = 0;
  while ((counts.get(d)?.total || 0) > 0) {
    n++;
    d = addDays(d, -1);
  }
  return n;
}

export const level = (n: number) => (n <= 0 ? 0 : n <= 2 ? 1 : n <= 5 ? 2 : n <= 9 ? 3 : 4);
export const LEVEL_LABEL = ["0", "1–2", "3–5", "6–9", "10+"];

// 热力图：最近 weeks 周，周一在上；返回按列（周）排好的格子
export function heatmapGrid(counts: ReadonlyMap<string, StudyCount>, weeks = 53, today = todayStr()) {
  const lastMonday = weekStart(today);
  const first = addDays(lastMonday, -(weeks - 1) * 7);
  const cols = [];
  for (let w = 0; w < weeks; w++) {
    const col = [];
    for (let d = 0; d < 7; d++) {
      const date = addDays(first, w * 7 + d);
      col.push({ date, future: date > today, ...(counts.get(date) || { review: 0, learned: 0, exam: 0, total: 0 }) });
    }
    cols.push(col);
  }
  return cols;
}

// 复制给 Claude 做小红书封面的总结文本
export function summaryText(data: StudyCollection, ctx: { streak?: number; totalDays?: number; solid?: number; scorable?: number }) {
  const r = data.range;
  const s = reviewStats(data.reviews);
  const tp = topics(data);
  const head = r.mode === "day" ? `${r.start} ${weekday(r.start)}` : r.mode === "week" ? `本周（${r.start} ~ ${r.end}）` : r.label;
  const lines = [`📅 ${head} · 后端面试准备${r.mode === "day" ? "打卡" : "总结"}${ctx.streak ? ` · 连续学习第 ${ctx.streak} 天` : ""}`];
  if (s.n) {
    const parts = [`复习 ${s.n} 道八股题`];
    if (s.rate != null) parts.push(`得分率 ${s.rate}%`);
    if (s.full) parts.push(`全中 ${s.full} 道`);
    if (s.up) parts.push(`${s.up} 道状态提升`);
    if (s.down) parts.push(`${s.down} 道降级待巩固`);
    lines.push("🔁 " + parts.join("，"));
  }
  if (data.learned.length) {
    const res: Record<string, number> = { "✅": 0, "🟡": 0, "❌": 0 };
    for (const x of data.learned) if (x.to && x.to in res) res[x.to]++;
    lines.push(`📘 新学 ${data.learned.length} 道题（首次作答：答对 ${res["✅"]}、有小问题 ${res["🟡"]}、答错 ${res["❌"]}）`);
  }
  for (const im of data.imports) {
    lines.push(`📥 导入面经：${im.name}（${im.ids.length} 道题，其中新题 ${im.fresh} 道；已作答 ${im.answered} 道）`);
  }
  if (data.exams.length) {
    const byItem = new Map();
    for (const e of data.exams) byItem.set(`${e.project} · ${e.item}`, (byItem.get(`${e.project} · ${e.item}`) || 0) + 1);
    lines.push(`🛠 项目复盘 ${data.exams.length} 条：${[...byItem.keys()].slice(0, 4).join("、")}`);
  }
  if (tp.length) lines.push(`🧩 涉及知识点：${tp.slice(0, 8).map((t) => t.name).join("、")}${tp.length > 8 ? " 等" : ""}`);
  const weak = data.reviews.filter((x) => x.r.score != null && x.r.total && x.r.score / x.r.total < 0.5).map((x) => x.q.title);
  if (weak.length) lines.push(`⚠️ 还要再练：${weak.slice(0, 3).join("；")}`);
  if (lines.length === 1) lines.push("这段时间还没有学习记录。");
  if (ctx.totalDays) lines.push(`📈 题库进度：${ctx.solid}/${ctx.scorable} 道已掌握，累计学习 ${ctx.totalDays} 天`);
  return lines.join("\n");
}

// 交给 DeepSeek 生成知识点清单的题目列表：去重，按章节顺序
export function knowledgeItems(data: StudyCollection) {
  const seen = new Map<string, Question>();
  for (const q of [...data.reviews.map((x) => x.q), ...data.learned.map((x) => x.q)]) if (q && !seen.has(q.id)) seen.set(q.id, q);
  return [...seen.values()]
    .sort((a, b) => a.line - b.line)
    .map((q) => ({ id: q.id, path: q.path.slice(1).join(" › ") || q.path.join(" › "), title: q.title, points: q.points }));
}

export const isFutureRange = (r: StudyRange, today = todayStr()) => r.start > today;
export const spanDays = (r: StudyRange) => daysBetween(r.start, r.end) + 1;

export function buildDailyStudyDigest(lib: LibraryData, activity: ActivityData | null | undefined, date: string): DailyStudyDigest {
  const data = collect(lib, activity, [], rangeOf("day", date));
  const stats = reviewStats(data.reviews);
  const importedPosts = [...new Set(data.imports.map(item => item.name).filter((name): name is string => Boolean(name)))];
  const names = topics(data).map(topic => topic.name).filter(Boolean);
  const markdownSnippet = [
    '### OfferForge 学习记录',
    '- 复习 ' + stats.n + ' 题次，全中 ' + stats.full + ' 题次，首次作答 ' + data.learned.length + ' 题',
    ...(importedPosts.length ? ['- 导入面经：' + importedPosts.join('、')] : []),
    ...(names.length ? ['- 知识点：' + names.slice(0, 8).join('、')] : []),
  ].join('\n');
  return { date, reviewedCount: stats.n, fullHitCount: stats.full, newlyGradedCount: data.learned.length, importedPosts, topics: names, markdownSnippet };
}
