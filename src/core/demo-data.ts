import { emptyDiaryProject } from "./diary-merge";
import { normalizeWorkspaceConfig } from "./workspace";
import type { ActivityData, DiaryProject, LoadedProjectDoc, ProfilesStoreData, ProjectSourceConfig } from "./types";

const project: ProjectSourceConfig = {
  id: "dispatch-lab", name: "Dispatch Lab", subtitle: "库存预留与发货服务",
  root: "projects/dispatch", layout: "chapters",
  chapters: [{ key: "1", title: "订单与库存预留" }, { key: "2", title: "可靠发货" }],
  layers: [
    { label: "链路大纲", file: "outline.md", kind: "outline" },
    { label: "实现走读", file: "walkthrough.md" },
    { label: "考核", file: "exams.md", kind: "exam" },
  ],
};
export const DEMO_WORKSPACE = normalizeWorkspaceConfig({ name: "OfferForge 演示工作区", projects: [project],
  paths: { knowledge: "library/面经/真题-按知识点.md", posts: "library/面经/真题-按帖子.md" },
  library: { root: "library", defaultReviewable: false, reviewRules: { 面经: true }, order: ["面经", "八股笔记", "wiki"] },
});

export const DEMO_LIBRARY_NOTES: Array<[string, string]> = [
  ["library/八股笔记/Redis原理精讲.md", [
    "# Redis 原理精讲", "从数据结构和持久化两方面准备口述。延伸阅读 [一致性速查](../wiki/分布式一致性速查.md)。",
    "## 基础", "### Redis-基础-01", "为什么 Redis 的命令执行通常很快？", "#### 我的原话", "因为它用内存，而且只有一个线程。",
    "#### 纠错要点", "单线程主要指命令执行。网络 I/O 和持久化任务可由其他线程或进程处理。",
    "#### 口述版", "内存访问、简洁的数据结构和事件循环减少了等待和调度开销。",
    "## 持久化", "对比 RDB 快照与 AOF 日志的恢复速度和数据丢失窗口。",
  ].join("\n\n")],
  ["library/八股笔记/AI/Agent架构笔记.md", [
    "# Agent 架构笔记", "## 工具调用", "### AI-Agent-01", "如何让执行过程可以重试？", "#### 答案",
    "为工具调用记录输入、结果和幂等键。重试前读取已有结果。", "回顾 [Redis 笔记](../Redis原理精讲.md)。",
  ].join("\n\n")],
  ["library/wiki/分布式一致性速查.md", "# 分布式一致性速查\n\n## 线性一致性\n\n每次操作可视为在调用与返回之间的某个时刻生效。\n\n## 最终一致性\n\n停止更新后，各副本最终收敛到同一个值。"],
];
const dates = ["2026-11-23", "2026-11-24", "2026-11-25", "2026-11-26", "2026-11-27"];
const posts = ["后端实习一面", "订单平台二面"];
const questions = [
  { module: "Java", n: 1, section: "1.1 Java", title: "HashMap 为什么在扩容时拆成两条链？", status: "✅",
    points: ["容量翻倍", "检查 hash 与 oldCap 的按位与", "位置保持或加 oldCap"],
    answer: "容量是二次幂，翻倍后只新增一个索引位。因此节点要么留在原桶，要么移动到原索引加 oldCap。",
    reviews: ["2026-11-24 3/3 全中", "2026-11-27 3/3 全中"], post: 0 },
  { module: "Java", n: 2, section: "1.1 Java", title: "线程池满了会如何处理任务？", status: "🟡",
    points: ["优先创建核心线程", "队列满后增至最大线程数", "达到上限执行拒绝策略"],
    answer: "达到核心线程数后先入队，队列满才继续增线程。达到最大线程数或关闭后，由拒绝策略决定下一步。",
    reviews: ["2026-11-27 2/3，漏：③ 拒绝策略"], post: 0 },
  { module: "MySQL", n: 1, section: "1.3 MySQL", title: "库存预留如何防止超卖？", status: "✅",
    points: ["条件更新保证库存非负", "预留与订单同事务", "用唯一键实现幂等"],
    answer: "事务中以 UPDATE 的 WHERE 条件检查剩余量，按受影响行数判断成功。订单号唯一键避免重复提交。",
    reviews: ["2026-11-26 3/3 全中"], post: 1 },
  { module: "MySQL", n: 2, section: "1.3 MySQL", title: "联合索引的最左前缀规则是什么？", status: "❌",
    points: ["索引按列顺序排列", "缺少前导列通常无法有效定位", "用 EXPLAIN 检查访问路径"],
    answer: "索引按从左到右的列顺序排序，跳过前导列通常无法直接定位连续范围。实际计划用 EXPLAIN 核实。",
    reviews: ["2026-11-27 1/3，漏：② 前导列｜错：③ 执行计划"], post: 0 },
  { module: "Redis", n: 1, section: "1.4 Redis", title: "如何减轻缓存击穿带来的数据库压力？", status: "🟡",
    points: ["热点键识别", "同键请求合并", "谨慎使用旧值兜底"],
    answer: "用请求合并限制同一键的重建并发，并结合业务一致性要求选择是否在重建期间短暂使用旧值。",
    reviews: [], post: 0 },
  { module: "Redis", n: 2, section: "1.4 Redis", title: "订单库存为何不直接以缓存为准？", status: "⏳",
    points: ["区分展示与扣减", "数据库作为权威源", "确认失败时重新读取来源"],
    answer: "缓存适合展示近似库存，扣减必须在权威数据库原子校验。失败时读数据库并向用户返回实际结果。",
    reviews: [], post: 1 },
  { module: "MQ", n: 1, section: "1.6 MQ", title: "事务发件箱如何避免丢失发货事件？", status: "⏳",
    points: ["业务行与 outbox 同事务提交", "异步投递并重试", "消费者基于事件 ID 幂等"],
    answer: "先把事件与业务更新用同一数据库事务落盘，由后台任务投递。允许重复投递，消费者做幂等。",
    reviews: [], post: 1 },
  { module: "MQ", n: 2, section: "1.6 MQ", title: "消费者如何处理重复的订单事件？", status: "❌",
    points: ["用稳定事件 ID 识别重复", "去重写入与副作用同事务", "提交后确认消息"],
    answer: "利用事件 ID 的唯一约束，把去重标记与业务副作用放进同一事务。成功提交后再确认消息。",
    reviews: ["2026-11-25 1/3，漏：② 原子性｜错：③ 确认时机"], post: 1 },
];
const id = (q: typeof questions[number]) => `真题-${q.module}-${String(q.n).padStart(2, "0")}`;
const postDate = (i: number) => dates[i === 0 ? 0 : 3];
const postTitle = (i: number) => `${postDate(i)} ${posts[i]}`;

export const DEMO_KNOWLEDGE_MD = [
  "# OfferForge 题库", "", "## 1. 后端开发",
  ...[...new Set(questions.map(q => q.section))].flatMap(section => [
    "", `### ${section}`,
    ...questions.filter(q => q.section === section).flatMap(q => [
      "", `<a id="${id(q)}"></a>`, `##### ${id(q)} ${q.title}`, `- 来源：${postTitle(q.post)}（出现 1 次）`,
      `- 状态：${q.status}`, ...q.reviews.map(review => `- 复习：${review}`),
      `- 得分点（${q.points.length}）：${q.points.join("｜")}`, `- 答案：${q.answer}`,
    ]),
  ]), "",
].join("\n");

export const DEMO_POSTS_MD = "# 按帖子整理\n\n" + posts.map((_, index) => [
  `## ${postTitle(index)}`, "", "### 技术面",
  ...questions.filter(q => q.post === index).map((q, i) => `${i + 1}. ${q.title} → [${id(q)}](真题-按知识点.md#${id(q)})`),
  "", `**小结**：${index ? "重点是库存一致性与可靠投递。" : "重点是 Java 基础与查询性能。"}`,
].join("\n")).join("\n\n---\n\n") + "\n";

const projectFiles = {
  "outline.md": "# 自测大纲\n\n## 1. 订单与库存预留\n\n- 请求去重 → 订单号唯一约束\n- 扣减防超卖 → 条件 UPDATE\n\n## 2. 可靠发货\n\n- 原子写入 → 事务发件箱\n- 消费确认 → 幂等提交后确认\n",
  "walkthrough.md": "# 实现走读\n\n## 1. 订单与库存预留\n\n### 保存订单\n\n在 MySQL 事务中创建订单并写入库存扣减。\n\n## 2. 可靠发货\n\n### 后台投递\n\n发件箱中保留未投递事件，由 TS worker 按下次执行时间领取。\n",
  "exams.md": "# 项目考核\n\n## 1. 订单与库存预留\n\n### L1.1 如何避免超卖\n✅ 讲通 · 2026-11-26\n> 如何处理两条同时扣减库存的请求？\n\n用带剩余量检查的单条 UPDATE。\n",
};

export const DEMO_PROJECT_DOCS: LoadedProjectDoc[] = [{
  config: project, files: projectFiles, assets: [], assetUrl: () => "", pageUrl: () => "",
}];

export const DEMO_PROFILES: ProfilesStoreData = {
  schemaVersion: 1, updatedAt: "2026-11-27T18:00:00Z",
  profiles: [{
    id: project.id, name: project.name, enabled: true,
    source: { kind: "manual", updatedAt: "2026-11-27T18:00:00Z" },
    summary: "针对小型仓库的订单、库存预留与发货平台。重点是事务一致性和可重试的后台投递。",
    techStack: ["TypeScript", "Node.js", "MySQL"], excludedTech: ["Kafka", "Redis", "Kubernetes"],
    coreFlows: [
      { name: "库存预留", detail: "订单写入与条件库存 UPDATE 在同一 MySQL 事务内。" },
      { name: "发货通知", detail: "同一事务写入 outbox，Node worker 扫描并重试，事件 ID 保证幂等。" },
    ],
    highlights: ["有界退避重试", "结构化记录订单 ID 和事件 ID"],
  }],
};

const notes = [
  ["整理一面问题，把线程池处理顺序画成图。", "晚饭后散步二十分钟。"],
  ["默写 HashMap 扩容过程，发现漏了高位链。", "重新用 16 和 32 两个容量验证。"],
  ["尝试口述重复消费处理，提交与确认的顺序还不熟。", "补写一次失败重投的例子。"],
  ["用库存不足的用例检验条件更新，补齐事务边界。", "记录二面问到的发件箱问题。"],
  ["完成联合索引与线程池复习，周末准备重新练执行计划。", "连续学习第五天。"],
];
const moodNotes = ["起步顺利", "有收获", "需要巩固", "思路清晰", "本周收尾"];

export const DEMO_DIARY_PROJECT: DiaryProject = {
  ...emptyDiaryProject(Date.parse(dates[0])),
  name: "面试准备周记", updatedAt: Date.parse(dates[4]),
  entries: dates.map((date, i) => ({ date, title: `备考第 ${i + 1} 天`, paras: notes[i], importedAt: Date.parse(date) })),
  categories: [
    { id: "study", name: "面试学习", color: "#228B84", mode: "bars" },
    { id: "rhythm", name: "学习节奏", color: "#DD8749", mode: "daily", tags: [{ id: "steady", name: "平稳" }, { id: "practice", name: "加练" }] },
  ],
  categoriesLocked: true,
  tasks: [
    { id: "backend", cat: "study", name: "后端知识复习", segments: [
      { name: "Java 基础", refs: { [dates[0]]: [0], [dates[1]]: [0, 1] } },
      { name: "存储与消息", refs: { [dates[2]]: [0, 1], [dates[3]]: [0, 1], [dates[4]]: [0] } },
    ] },
  ],
  daily: dates.map((date, i) => ({ date, cat: "rhythm", label: moodNotes[i], tag: i === 2 ? "practice" : "steady", paras: [0] })),
  days: Object.fromEntries(dates.map((date, i) => [date, { mood: [4, 4, 3, 5, 4][i], moodNote: moodNotes[i], summary: notes[i][0], analyzedAt: Date.parse(date) }])),
  weekly: {
    [dates[0]]: { week: dates[0], title: "完成两套面经", summary: "摸清订单与库存事务的边界。",
      highlights: ["HashMap 扩容", "库存预留"], concerns: ["复习执行计划"], generatedAt: Date.parse(dates[4]) },
  },
};

export const DEMO_ACTIVITY: ActivityData = {
  since: dates[0],
  events: [
    ...posts.map((_, i) => ({ type: "post" as const, date: postDate(i), at: `${postDate(i)}T10:00:00Z`,
      title: postTitle(i), ids: questions.filter(q => q.post === i).map(id) })),
    ...questions.map(q => ({ type: "question" as const, date: postDate(q.post), at: `${postDate(q.post)}T10:00:00Z`,
      id: id(q), title: q.title, status: q.status })),
    { date: dates[3], at: `${dates[3]}T18:00:00Z`, type: "graded", id: id(questions[2]), from: "⏳", to: "✅" },
  ],
};
