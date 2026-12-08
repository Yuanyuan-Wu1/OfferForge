import type { ReviewMergeResult, ReviewOp } from "./types";

type MarkdownLines = { bom: string; lines: string[]; eols: string[]; nl: string };

// 手机端复习记录的「无冲突合并」引擎：把本地排队的复习操作（append / undo）重放到最新的 Markdown 上。
// 纯 ES 模块，浏览器和 Node.js 通用（tests/test_mobile_merge.mjs 直接 import）。
//
// 规则与 server.py 的 ReviewWriter 保持一致：
//   - 用 `<a id="题号"></a>` 锚点行定位题目；块在下一行以 `<a id=`、`#` 开头或 `---` 处结束（从锚点后第 2 行开始找）
//   - 只扫描「- 答案：」之前的字段行
//   - 复习行插在「- 得分点…」之前（即已有复习行之后）
// 只改目标题的「- 复习：」和「- 状态：」两类行；BOM、换行符（\r\n / \n，甚至混用）逐字节保留。

export const FIELD_RE = /^- (来源|原问法|状态|项目|复习|得分点(?:（\d+）)?|答案)：/;
const STATUSES = new Set(["✅", "🟡", "❌"]);
const DATE_RE = /^(\d{4}-\d{2}-\d{2})/;
const REVIEW_PREFIX = "- 复习：";

// 拆成「行 + 各自的换行符」，拼回时逐字节一致
function splitLines(raw: string) {
  let bom = "";
  let text = raw;
  if (text.startsWith("﻿")) {
    bom = "﻿";
    text = text.slice(1);
  }
  const lines = [];
  const eols = [];
  const re = /\r\n|\n|\r/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    lines.push(text.slice(last, m.index));
    eols.push(m[0]);
    last = re.lastIndex;
  }
  lines.push(text.slice(last));
  eols.push("");
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  return { bom, lines, eols, nl };
}

const joinLines = ({ bom, lines, eols }: MarkdownLines) => bom + lines.map((l, i) => l + eols[i]).join("");

// 在 idx 处插入一行（idx === lines.length 表示追加到文件末尾）
function insertLine(doc: MarkdownLines, idx: number, line: string) {
  if (idx >= doc.lines.length) {
    const last = doc.lines.length - 1;
    if (!doc.eols[last]) doc.eols[last] = doc.nl;
    doc.lines.push(line);
    doc.eols.push("");
    return;
  }
  doc.lines.splice(idx, 0, line);
  doc.eols.splice(idx, 0, doc.nl);
}

// 删除一行，连同它的换行符；删的是最后一行时，把上一行的换行符也去掉，避免多出空行
function deleteLine(doc: MarkdownLines, idx: number) {
  const isLast = idx === doc.lines.length - 1;
  doc.lines.splice(idx, 1);
  doc.eols.splice(idx, 1);
  if (isLast && doc.lines.length) doc.eols[doc.lines.length - 1] = "";
}

function locate(lines: string[], qid: string) {
  const anchor = `<a id="${qid}"></a>`;
  const start = lines.findIndex((l) => l.trim() === anchor);
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 2; i < lines.length; i++) {
    if (lines[i].startsWith("<a id=") || lines[i].startsWith("#") || lines[i].trim() === "---") {
      end = i;
      break;
    }
  }
  const info = { start, end, status: -1, points: -1, answer: -1, reviews: [] as number[], lastField: -1 };
  for (let i = start + 1; i < end; i++) {
    const m = lines[i].match(FIELD_RE);
    if (!m) continue;
    const key = m[1];
    if (key === "答案") {
      info.answer = i;
      break;
    }
    info.lastField = i;
    if (key === "状态") info.status = i;
    else if (key === "复习") info.reviews.push(i);
    else if (key.startsWith("得分点")) info.points = i;
  }
  return info;
}

const valueOf = (line: string) => line.slice(line.indexOf("：") + 1).trim();
const dateOf = (s: string) => (String(s || "").match(DATE_RE) || [])[1] || "";

function latestReviewDate(lines: string[], info: NonNullable<ReturnType<typeof locate>>) {
  let max = "";
  for (const i of info.reviews) {
    const d = dateOf(lines[i].slice(REVIEW_PREFIX.length));
    if (d > max) max = d;
  }
  return max;
}

function validLine(line: unknown) {
  return typeof line === "string" && line.trim() !== "" && !/[\r\n]/.test(line);
}

function applyAppend(doc: MarkdownLines, op: ReviewOp, warnings: string[]) {
  if (!validLine(op.line)) {
    warnings.push(`${op.qid}：复习记录格式不对，已跳过`);
    return false;
  }
  const info = locate(doc.lines, op.qid);
  if (!info) {
    warnings.push(`找不到题目 ${op.qid}，这条复习记录没有写入`);
    return false;
  }
  const full = REVIEW_PREFIX + op.line;
  // 幂等：这条记录已经在远端（例如上次推送成功但本地没收到响应）
  if (info.reviews.some((i) => doc.lines[i] === full)) return false;

  const latest = latestReviewDate(doc.lines, info);
  const opDate = dateOf(op.line);

  // 先改状态（插入行在状态行之后，不影响状态行下标）
  if (STATUSES.has(op.status) && (!latest || (opDate && opDate >= latest))) {
    if (info.status >= 0) {
      if (valueOf(doc.lines[info.status]) !== op.status) doc.lines[info.status] = `- 状态：${op.status}`;
    } else {
      warnings.push(`${op.qid}：缺少「状态」行，只追加了复习记录`);
    }
  } else if (STATUSES.has(op.status) && latest && opDate < latest) {
    warnings.push(`${op.qid}：远端已有 ${latest} 的更新复习，保留其状态，只补上 ${opDate} 这条记录`);
  }

  let at;
  if (info.points >= 0) at = info.points;
  else if (info.answer >= 0) at = info.answer;
  else if (info.reviews.length) at = info.reviews[info.reviews.length - 1] + 1;
  else if (info.lastField >= 0) at = info.lastField + 1;
  else at = Math.min(info.start + 2, info.end);
  // 状态行在插入点之后时插入会让下标 +1，但状态已经改过，不再用到
  insertLine(doc, at, full);
  return true;
}

function applyUndo(doc: MarkdownLines, op: ReviewOp, warnings: string[]) {
  const info = locate(doc.lines, op.qid);
  if (!info) {
    warnings.push(`找不到题目 ${op.qid}，撤销没有执行`);
    return false;
  }
  const full = REVIEW_PREFIX + op.line;
  const lastIdx = info.reviews[info.reviews.length - 1];
  if (lastIdx == null || doc.lines[lastIdx] !== full) {
    // 已经撤销过，或远端在这之后又有新的复习：不动
    if (info.reviews.some((i) => doc.lines[i] === full)) {
      warnings.push(`${op.qid}：这条记录之后已有更新的复习，没有撤销`);
    }
    return false;
  }
  if (info.status >= 0 && STATUSES.has(op.prevStatus ?? "") && valueOf(doc.lines[info.status]) === op.status) {
    doc.lines[info.status] = `- 状态：${op.prevStatus}`;
  } else if (info.status >= 0 && op.status && valueOf(doc.lines[info.status]) !== op.status) {
    warnings.push(`${op.qid}：状态已被改成 ${valueOf(doc.lines[info.status])}，只删除了复习记录`);
  }
  deleteLine(doc, lastIdx);
  return true;
}

/**
 * 把复习操作按顺序重放到 Markdown 上。
 * @returns {{ text: string, appliedCount: number, skippedCount: number, warnings: string[] }}
 */
export function applyReviewOpsToMarkdown(rawText: string, ops: readonly ReviewOp[]): ReviewMergeResult {
  const raw = String(rawText ?? "");
  const list = Array.isArray(ops) ? ops : [];
  if (!list.length) return { text: raw, appliedCount: 0, skippedCount: 0, warnings: [] };
  const doc = splitLines(raw);
  const warnings: string[] = [];
  let appliedCount = 0;
  let skippedCount = 0;
  for (const op of list) {
    let ok = false;
    if (op && op.type === "append") ok = applyAppend(doc, op, warnings);
    else if (op && op.type === "undo") ok = applyUndo(doc, op, warnings);
    else warnings.push(`未知的操作类型：${op && op.type}`);
    if (ok) appliedCount++;
    else skippedCount++;
  }
  return { text: appliedCount ? joinLines(doc) : raw, appliedCount, skippedCount, warnings };
}

/**
 * 往待同步队列里加一条操作。撤销一条还没推送的 append 时，直接在本地抵消，不必把 append + undo 都推到 GitHub。
 * @param {object[]} ops 当前待同步队列
 * @param {object} newOp 新操作
 * @param {{ lockedIds?: Set<string>|string[] }} [opts] lockedIds：正在推送中的 opId，这些不能在本地抵消
 */
export function compactPendingOps(ops: readonly ReviewOp[], newOp: ReviewOp, { lockedIds }: { lockedIds?: Set<string> | string[] } = {}): ReviewOp[] {
  const list = Array.isArray(ops) ? [...ops] : [];
  if (!newOp) return list;
  const locked = lockedIds instanceof Set ? lockedIds : new Set(lockedIds || []);
  if (newOp.type === "undo") {
    for (let i = list.length - 1; i >= 0; i--) {
      const op = list[i];
      if (op.type === "append" && op.targetPath === newOp.targetPath && op.qid === newOp.qid && op.line === newOp.line && !locked.has(op.opId)) {
        list.splice(i, 1);
        return list;
      }
    }
  }
  if (newOp.opId && list.some((o) => o.opId === newOp.opId)) return list;
  list.push(newOp);
  return list;
}

let seq = 0;
export function newOpId() {
  seq = (seq + 1) % 1e6;
  const rnd = Math.random().toString(36).slice(2, 8);
  return `${Date.now().toString(36)}-${seq.toString(36)}-${rnd}`;
}
