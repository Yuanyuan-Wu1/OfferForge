import type { LibraryData, Post, PostSection, Question, ReviewRecord, TreeNode } from "./types";

// 把两份 Markdown 解析成结构化数据。解析规则对应笔记里的固定格式：
//   按知识点：## 大类 / ### 小类 / #### 链 / <a id> + ##### 题号 题干 / - 字段：值
//   按帖子：  ## 日期 帖子名 / 链接： / > 已略去 / ### 小节 / N. 问法 → [题号](...#题号) / **小结**：

const FIELD_RE = /^- (来源|原问法|状态|项目|复习|得分点(?:（\d+）)?|答案)：\s?(.*)$/;
const STATUS_RE = /✅|🟡|❌|⏳|⏸|📝/gu;
export const STATUS_ORDER = ["❌", "🟡", "⏳", "⏸", "✅", "📝"];
export const STATUS_LABEL = {
  "✅": "答对",
  "🟡": "有小问题",
  "❌": "答错",
  "⏳": "待作答",
  "⏸": "未作答",
  "📝": "手撕题",
};

export function parseKnowledge(text: string) {
  const lines = text.replace(/^\ufeff/, "").replace(/\r/g, "").split("\n");
  const questions: Question[] = [];
  const tree: TreeNode[] = []; // [{ name, children: [{ name, children: [{ name }] }] }]
  const warnings: string[] = [];
  const preamble = [];
  let h2: TreeNode | null = null, h3: TreeNode | null = null, h4: TreeNode | null = null;
  let current: (Question & { body: string[] }) | null = null;
  let seenHeading = false;

  const finish = () => {
    if (!current) return;
    const { body, ...question } = current;
    parseQuestionBody(question, body, warnings);
    questions.push(question);
    current = null;
  };

  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    const head = line.match(/^(#{1,5})\s+(.*)$/);
    if (/^<a id="[^"]+"><\/a>\s*$/.test(line)) {
      finish();
      continue;
    }
    if (/^---\s*$/.test(line) && current) {
      finish();
      continue;
    }
    if (head) {
      const level = head[1].length;
      const title = head[2].trim();
      if (level === 1) continue;
      seenHeading = true;
      finish();
      if (level === 2) {
        h2 = { name: title, children: [] };
        h3 = h4 = null;
        tree.push(h2);
      } else if (level === 3) {
        h3 = { name: title, children: [] };
        h4 = null;
        (h2 || ensureRoot(tree)).children.push(h3);
      } else if (level === 4) {
        h4 = { name: title.replace(/^链：/, ""), isChain: title.startsWith("链："), children: [] };
        (h3 || ensureChild(h2 || ensureRoot(tree))).children.push(h4);
      } else if (level === 5) {
        const m = title.match(/^(\S+)\s+(.*)$/);
        if (!m) {
          warnings.push(`第 ${n + 1} 行：五级标题缺少题号：${title}`);
          continue;
        }
        // 大类下直接放题（如「4. 手撕代码」没有 ### 小类）时，用大类名充当小类
        if (!h3) {
          const parent = h2 || ensureRoot(tree);
          h3 = { name: parent.name, children: [] };
          parent.children.push(h3);
        }
        current = {
          id: m[1],
          title: m[2],
          line: n + 1,
          path: [...new Set([h2?.name, h3?.name, h4?.name].filter((name): name is string => Boolean(name)))],
          h2: h2?.name || "",
          h3: h3?.name || "",
          h4: h4?.name || "",
          body: [],
          sources: [], freqWritten: null, freq: 0, variants: [], status: "", project: "",
          reviews: [], lastReview: null, points: [], answer: "", extra: [], posts: [], asks: [],
        };
      }
      continue;
    }
    if (current) current.body.push(line);
    else if (!seenHeading) preamble.push(line);
  }
  finish();

  // 重复题号检查
  const seen = new Map();
  for (const q of questions) {
    if (seen.has(q.id)) warnings.push(`题号重复：${q.id}（第 ${seen.get(q.id)} 行和第 ${q.line} 行）`);
    else seen.set(q.id, q.line);
  }
  return { questions, tree, warnings, preamble: preamble.join("\n").trim() };
}

function ensureRoot(tree: TreeNode[]) {
  if (!tree.length) tree.push({ name: "未分类", children: [] });
  return tree[tree.length - 1];
}
function ensureChild(node: TreeNode) {
  if (!node.children.length) node.children.push({ name: "未分类", children: [] });
  return node.children[node.children.length - 1];
}

function parseQuestionBody(q: Question, body: string[], warnings: string[]) {
  // 去掉尾部空行
  while (body.length && /^\s*$/.test(body[body.length - 1])) body.pop();
  q.sources = [];
  q.freqWritten = null;
  q.variants = [];
  q.status = "";
  q.reviews = [];
  q.points = [];
  q.answer = "";
  q.project = "";
  q.extra = [];

  for (let i = 0; i < body.length; i++) {
    const m = body[i].match(FIELD_RE);
    if (!m) {
      if (body[i].trim()) q.extra.push(body[i]);
      continue;
    }
    const [, key, value] = m;
    if (key === "答案") {
      // 答案 = 本行剩余 + 之后全部内容；两格缩进的续行去掉缩进
      const misplaced = body.slice(i + 1).find((l) => /^- (来源|原问法|状态|项目|复习|得分点)/.test(l));
      if (misplaced) warnings.push(`${q.id}：「${misplaced.slice(2, 8)}…」写在了「答案」之后，会被当成答案正文；字段行必须放在答案前面`);
      const rest = body.slice(i + 1).map((l) => (l.startsWith("  ") ? l.slice(2) : l));
      q.answer = [value, ...rest].join("\n").trim();
      break;
    }
    if (key === "来源") {
      const fm = value.match(/（出现\s*(\d+)\s*次）\s*$/);
      if (fm) q.freqWritten = +fm[1];
      q.sources = value
        .replace(/（出现\s*\d+\s*次）\s*$/, "")
        .split("；")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (key === "原问法") {
      q.variants = value.split("／").map((s) => s.trim()).filter(Boolean);
    } else if (key === "状态") {
      // 规范要求只写当前一个状态；若写成「❌ → 🟡」这类轨迹，取最后一个作为当前状态并提示
      const found = value.match(STATUS_RE) || [];
      q.status = found.length ? found[found.length - 1] : (value.trim().match(/^\S+/) || [""])[0];
      if (found.length > 1) warnings.push(`${q.id}：「状态」行应只写当前状态，现在是「${value.trim()}」`);
    } else if (key === "项目") {
      q.project = value.trim();
    } else if (key === "复习") {
      q.reviews.push(parseReview(value));
    } else if (key.startsWith("得分点")) {
      q.points = value.split("｜").map((s) => s.trim()).filter(Boolean);
    }
  }
  if (!q.status) warnings.push(`${q.id}：缺少「状态」行`);
}

function parseReview(value: string): ReviewRecord {
  const m = value.match(/^(\d{4}-\d{2}-\d{2})\s*(?:([\d.]+)\s*\/\s*(\d+))?\s*[，,]?\s*(.*)$/);
  if (!m) return { date: "", score: null, total: null, note: value };
  return {
    date: m[1],
    score: m[2] != null ? +m[2] : null,
    total: m[3] != null ? +m[3] : null,
    note: m[4] || "",
  };
}

export function parsePosts(text: string, resolveId: (id: string, href: string) => string = id => id) {
  const lines = text.replace(/^\ufeff/, "").replace(/\r/g, "").split("\n");
  const posts: Post[] = [];
  const warnings: string[] = [];
  let post: Post | null = null;
  let section: PostSection | null = null;

  for (let n = 0; n < lines.length; n++) {
    const line = lines[n];
    let m;
    if ((m = line.match(/^##\s+(.*)$/))) {
      const title = m[1].trim();
      const dm = title.match(/^(\d{4}-\d{2}-\d{2})\s*(.*)$/);
      post = {
        index: posts.length,
        title,
        date: dm ? dm[1] : "",
        name: dm ? dm[2] : title,
        link: "",
        notes: [],
        sections: [],
        summary: "",
        line: n + 1,
      };
      section = null;
      posts.push(post);
      continue;
    }
    if (!post) continue;
    if ((m = line.match(/^###\s+(.*)$/))) {
      section = { name: m[1].trim(), intro: [], items: [] };
      post.sections.push(section);
      continue;
    }
    if ((m = line.match(/^链接[:：]\s*(\S+)/))) {
      post.link = m[1];
      continue;
    }
    if ((m = line.match(/^>\s?(.*)$/))) {
      (section ? section.intro : post.notes).push(m[1]);
      continue;
    }
    if ((m = line.match(/^\*\*小结\*\*[:：]\s*(.*)$/))) {
      post.summary = m[1];
      continue;
    }
    if ((m = line.match(/^(\d+)\.\s+(.*)$/))) {
      if (!section) {
        section = { name: "", intro: [], items: [] };
        post.sections.push(section);
      }
      const ids = [...m[2].matchAll(/\]\(([^)]*#([^)\s]+))\)/g)].map((x) => {
        try { return resolveId(decodeURIComponent(x[2]), x[1]); }
        catch { return x[2]; }
      });
      const ask = m[2].replace(/\s*→\s*\[.*$/, "").trim();
      if (!ids.length && !m[2].includes("（已删除）")) warnings.push(`「${post.title}」第 ${m[1]} 题没有关联题号：${ask}`);
      section.items.push({ no: +m[1], ask, ids });
    }
  }
  return { posts, warnings };
}

// 合并两份数据：计算出现次数、来源帖子、一致性检查
export function buildLibrary(kText: string, pText: string, linkPosts = true): LibraryData {
  const k = parseKnowledge(kText);
  const p = parsePosts(pText);
  const byId = new Map(k.questions.map((q) => [q.id, q]));
  const checks = [...k.warnings, ...p.warnings];
  const lib = { questions: k.questions, byId, tree: k.tree, preamble: k.preamble, posts: p.posts, checks };
  if (linkPosts) linkLibraryPosts(lib);
  return lib;
}

export function linkLibraryPosts({ questions, byId, posts, checks }: LibraryData): void {
  for (const q of questions) {
    q.posts = [];
    q.asks = [];
  }
  for (const post of posts) {
    const idsInPost = new Set<string>();
    for (const sec of post.sections) {
      for (const item of sec.items) {
        for (const id of item.ids) {
          const q = byId.get(id);
          if (!q) {
            checks.push(`「${post.title}」引用了不存在的题号：${id}`);
            continue;
          }
          q.asks.push({ post: post.index, ask: item.ask });
          idsInPost.add(id);
        }
      }
    }
    for (const id of idsInPost) byId.get(id)?.posts.push(post.index);
  }

  for (const q of questions) {
    q.freq = q.posts.length;
    if (q.freqWritten != null && q.freqWritten !== q.freq) {
      checks.push(`${q.id}：写的是「出现 ${q.freqWritten} 次」，按帖子统计是 ${q.freq} 次`);
    }
    if (q.freq === 0) checks.push(`${q.id}：没有任何帖子引用它`);
    q.lastReview = q.reviews.length ? q.reviews[q.reviews.length - 1] : null;
  }

}
