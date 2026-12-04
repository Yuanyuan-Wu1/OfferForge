// 卡片复习的排期与记录格式。
// 排期全部从 Markdown 里的「- 复习：」行推算，不另存数据：md 是唯一的数据来源。
//
// 间隔（艾宾浩斯式递增）：全中 → 档位 +1；得分不到一半 → 回到第 0 档；其余档位不变。
//   档位 0  1  2  3  4   5   6
//   间隔 1  2  4  7  15  30  60 天

export const INTERVALS = [1, 2, 4, 7, 15, 30, 60];
export const CIRCLED = "①②③④⑤⑥⑦⑧⑨⑩";
// ⏳ = 导入时已写好得分点和答案、还没做过的题：可以做卡片，第一次做完按结果变成 ✅ / 🟡 / ❌
const STATUS_RANK = { "❌": 0, "⏳": 0.5, "🟡": 1, "✅": 2 };

const pad = (n) => String(n).padStart(2, "0");
export const fmtDate = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const todayStr = () => fmtDate(new Date());
const parseDate = (s) => {
  const [y, m, d] = s.split("-").map(Number);
  return new Date(y, m - 1, d);
};
export const addDays = (s, n) => {
  const d = parseDate(s);
  d.setDate(d.getDate() + n);
  return fmtDate(d);
};
export const daysBetween = (a, b) => Math.round((parseDate(b) - parseDate(a)) / 86400000);

// 可以做卡片的题：有得分点，且已批改（✅ 🟡 ❌）或导入后还没做过（⏳）
export const isCardable = (q) => q.points.length > 0 && q.status in STATUS_RANK;

// 按复习记录推算档位和下次到期日；没有带分数的复习记录就是「新题」
export function schedule(reviews) {
  const scored = reviews.filter((r) => r.date && r.score != null && r.total);
  if (!scored.length) return { isNew: true, level: 0, last: "", due: "" };
  let level = 0;
  for (const r of scored) {
    const ratio = r.score / r.total;
    if (ratio >= 1) level += 1;
    else if (ratio < 0.5) level = 0;
  }
  const last = scored.reduce((m, r) => (r.date > m ? r.date : m), "");
  const interval = INTERVALS[Math.min(level, INTERVALS.length - 1)];
  return { isNew: false, level, last, interval, due: addDays(last, interval) };
}

const priority = (q) => [q.freq >= 2 ? 0 : 1, STATUS_RANK[q.status] ?? 3];
function byPriority(a, b, key) {
  const pa = priority(a), pb = priority(b);
  return pa[0] - pb[0] || pa[1] - pb[1] || (key ? key(a).localeCompare(key(b)) : 0) || a.line - b.line;
}

// 今天的牌组：到期的旧题全部要做；新题按上限取。顺序：高频 → ❌ → 🟡 → ✅，到期早的在前
export function buildDeck(questions, today = todayStr()) {
  const due = [], fresh = [], later = [];
  for (const q of questions) {
    if (!isCardable(q)) continue;
    const s = schedule(q.reviews);
    if (s.isNew) fresh.push(q);
    else if (s.due <= today) due.push(q);
    else later.push(q);
  }
  const dueKey = (q) => schedule(q.reviews).due;
  due.sort((a, b) => byPriority(a, b, dueKey));
  fresh.sort((a, b) => byPriority(a, b));
  later.sort((a, b) => dueKey(a).localeCompare(dueKey(b)));
  return { due, fresh, later };
}

// 任意一组题（例如当前列表）按同样的优先级排序
export const sortForCards = (qs) => [...qs].filter(isCardable).sort((a, b) => byPriority(a, b));

// 复习后的状态 = 这一次的结果（可升可降）：全中 ✅；中一半及以上 🟡；不到一半 ❌
export function nextStatus(status, score, total) {
  if (score >= total) return "✅";
  if (score / total >= 0.5) return "🟡";
  return "❌";
}

const short = (s, n = 30) => (s.length > n ? s.slice(0, n) + "…" : s);

// 写进 Markdown 的复习行（不含「- 复习：」前缀），得分点用 ①② 编号，方便统计每条的命中情况：
//   2026-12-04 2/4，漏：② 第一次 put 懒加载…｜错：④ 迁移时用 hash & oldCap…；❌ → 🟡
export function reviewLine(date, marks, points, from, to) {
  const n = points.length;
  const score = marks.filter((m) => m === "hit").length;
  const item = (i) => `${CIRCLED[i] || `(${i + 1})`} ${short(points[i])}`;
  const miss = marks.map((m, i) => (m === "miss" ? item(i) : null)).filter(Boolean);
  const wrong = marks.map((m, i) => (m === "wrong" ? item(i) : null)).filter(Boolean);
  let line = `${date} ${score}/${n}`;
  if (score === n) line += " 全中";
  else {
    const parts = [];
    if (miss.length) parts.push("漏：" + miss.join("｜"));
    if (wrong.length) parts.push("错：" + wrong.join("｜"));
    line += "，" + parts.join("｜");
  }
  if (from !== to) line += `；${from} → ${to}`;
  return line;
}

// 从复习行的说明里读出 ①② 编号：属于「漏：」还是「错：」看它前面最近的那个前缀
export function parseMarks(note) {
  const miss = [], wrong = [];
  let mode = null;
  for (const m of note.matchAll(/漏：|错：|[①-⑩]/g)) {
    if (m[0] === "漏：") mode = miss;
    else if (m[0] === "错：") mode = wrong;
    else if (mode) mode.push(CIRCLED.indexOf(m[0]));
  }
  return { miss, wrong };
}

// 每条得分点的历史：只统计能逐条判断的记录（带 ①② 编号的，或者全中的）
export function pointStats(q) {
  const n = q.points.length;
  const stats = q.points.map(() => ({ tries: 0, hit: 0, miss: 0, wrong: 0 }));
  for (const r of q.reviews) {
    if (r.total !== n || r.score == null) continue;
    const { miss, wrong } = parseMarks(r.note || "");
    const full = r.score >= r.total;
    if (!full && !miss.length && !wrong.length) continue;
    stats.forEach((s, i) => {
      s.tries++;
      if (wrong.includes(i)) s.wrong++;
      else if (miss.includes(i)) s.miss++;
      else s.hit++;
    });
  }
  return stats;
}

// 未来几天每天到期多少题（今天包含已逾期的）
export function forecast(questions, days = 7, today = todayStr()) {
  const out = Array.from({ length: days }, (_, i) => ({ date: addDays(today, i), n: 0 }));
  for (const q of questions) {
    if (!isCardable(q)) continue;
    const s = schedule(q.reviews);
    if (s.isNew) continue;
    const d = Math.max(0, daysBetween(today, s.due));
    if (d < days) out[d].n++;
  }
  return out;
}
