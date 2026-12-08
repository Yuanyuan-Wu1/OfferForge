/** OfferForge 共享类型契约（Core / Modules / Companion 统一遵循） */

export type DateStr = string; // YYYY-MM-DD
export type QuestionStatus = "✅" | "🟡" | "❌" | "⏳" | "⏸" | "📝";
export type GradedStatus = "✅" | "🟡" | "❌";
export type ThemeId = "auto" | "dark" | "navy" | "light" | "border" | "border-dark" | "neon";
export type StorageMode = "github" | "local" | "demo";

/* ───── 工作台配置（存在用户私有库 workspace.json） ───── */

export interface ProjectPageEntry {
  title: string;
  file: string; // 相对仓库根路径（本地伴侣也兼容绝对路径）
}

export interface ProjectSourceConfig {
  id: string;
  name: string;
  subtitle?: string;
  root: string; // 相对仓库根路径（本地伴侣也兼容绝对路径）
  layout: "chapters" | "sections";
  pages?: ProjectPageEntry[];
  chapters?: Array<{ key: string; title: string }>;
  layers?: Array<{ label: string; file: string; kind?: string }>;
  headingMap?: Record<string, Record<string, string>>;
  sections?: Array<{
    name: string;
    file?: string;
    match?: string;
    split?: "tabs" | "toc";
    tabOrder?: string[];
    gallery?: Array<{ title: string; files?: string[]; dir?: string; link?: string }>;
  }>;
}

export interface WorkspacePaths {
  knowledge: string;
  posts: string;
  profiles: string;
  diaryState: string;
  diaryEntriesDir: string;
  activity: string;
}

export type LibraryDocKind = "card-bank" | "posts-index" | "doc";

export interface LibraryConfig {
  root: string;
  defaultReviewable: boolean;
  reviewRules: Record<string, boolean>;
  order?: string[];
}

export interface LibraryTreeFile {
  relPath: string;
  repoPath: string;
  name: string;
  sha: string;
  size: number;
}

export interface LibraryNode {
  name: string;
  relPath: string;
  repoPath: string;
  type: "dir" | "file";
  sha?: string;
  size?: number;
  kind?: LibraryDocKind;
  reviewable: boolean;
  inherited: boolean;
  explicitRule?: boolean;
  matchedRule?: string;
  questionCount?: number;
  children?: LibraryNode[];
}

export interface DocSection {
  id: string;
  level: number;
  title: string;
  markdown: string;
  hasReciteBlocks: boolean;
  promptMarkdown?: string;
  answerBlocks?: Array<{ label: string; markdown: string }>;
}

export interface ParsedDocNote {
  relPath: string;
  repoPath: string;
  title: string;
  introMarkdown: string;
  sections: DocSection[];
  rawMarkdown: string;
}

export interface WorkspaceConfig {
  schemaVersion: 1;
  name: string;
  modules: {
    questions: boolean;
    projects: boolean;
    diary: boolean;
  };
  paths: WorkspacePaths;
  library?: LibraryConfig;
  projects: ProjectSourceConfig[];
}

/* ───── 本机设备设置（仅存本机浏览器 localStorage，永不进仓库） ───── */

export interface LLMSettings {
  preset: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  jsonMode: boolean;
  temperature: number;
  rememberKey: boolean;
}

export interface LLMPreset {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  jsonMode: boolean;
  note?: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface GitHubConfig {
  ownerRepo: string;
  branch: string;
  token: string;
  rememberToken: boolean;
  /** 可选覆盖：若仓库无 workspace.json 时使用的默认路径 */
  knowledgePath?: string;
  postsPath?: string;
}

export interface DeviceSettings {
  storageMode: StorageMode;
  github: GitHubConfig;
  localCompanion: {
    baseUrl: string;
    autoRefresh: boolean;
  };
  llm: LLMSettings;
  ui: {
    theme: ThemeId;
    fontScale: number;
  };
}

/* ───── 题库与卡片复习 ───── */

export interface ReviewRecord {
  date: DateStr;
  score: number | null;
  total: number | null;
  note: string;
}

export interface Question {
  id: string;
  sourcePath?: string;
  /** Original Markdown anchor when the in-app ID is qualified by its bank. */
  sourceId?: string;
  title: string;
  line: number;
  path: string[];
  h2: string;
  h3: string;
  h4: string;
  sources: string[];
  freqWritten: number | null;
  freq: number;
  variants: string[];
  status: string;
  project: string;
  reviews: ReviewRecord[];
  lastReview: ReviewRecord | null;
  points: string[];
  answer: string;
  extra: string[];
  posts: number[];
  asks: Array<{ post: number; ask: string }>;
}

export interface TreeNode {
  name: string;
  isChain?: boolean;
  children: TreeNode[];
}

export interface PostItem {
  no: number;
  ask: string;
  ids: string[];
}

export interface PostSection {
  name: string;
  intro: string[];
  items: PostItem[];
}

export interface Post {
  index: number;
  title: string;
  date: DateStr;
  name: string;
  link: string;
  notes: string[];
  sections: PostSection[];
  summary: string;
  line: number;
}

export interface LibraryData {
  questions: Question[];
  byId: Map<string, Question>;
  tree: TreeNode[];
  preamble: string;
  posts: Post[];
  checks: string[];
}

export type ReviewMark = "hit" | "miss" | "wrong";

export interface ReviewOp {
  opId: string;
  type: "append" | "undo";
  qid: string;
  targetPath?: string;
  line: string;
  status: GradedStatus;
  prevStatus?: QuestionStatus | string;
  pointsCount?: number;
  createdAt: string;
}

export interface ReviewMergeResult {
  text: string;
  appliedCount: number;
  skippedCount: number;
  warnings: string[];
}

export interface GradePointResult {
  verdict: ReviewMark;
  evidence: string;
  reason: string;
}

export interface GradeResult {
  points: GradePointResult[];
  corrections: Array<{ from: string; to: string; why: string }>;
  summary: string;
  model: string;
  tokens?: number;
}

/* ───── 项目画像中心 ───── */

export interface ProjectFlow {
  name: string;
  detail: string;
}

export interface ProjectProfile {
  id: string;
  name: string;
  enabled: boolean;
  source: {
    kind: "ai_paste" | "github_url" | "manual";
    repoUrl?: string;
    updatedAt: string;
  };
  summary: string;
  techStack: string[];
  excludedTech: string[];
  coreFlows: ProjectFlow[];
  highlights: string[];
  rawMarkdown?: string;
}

export interface ProfilesStoreData {
  schemaVersion: 1;
  profiles: ProjectProfile[];
  updatedAt: string;
}

/* ───── Track B 粘贴文本面经导入 ───── */

export interface ImportMatchedItem {
  ask: string;
  existingId: string;
  section?: string;
}

export interface ImportNewQuestionDraft {
  tempId: string;
  ask: string;
  title: string;
  section: string;
  chain?: string;
  projectId?: string;
  rewriteReason?: string;
  selected?: boolean;
  points?: string[];
  answer?: string;
}

export interface ImportSkippedItem {
  ask: string;
  reason: string;
}

export interface ImportStage1Result {
  postTitle: string;
  postDate: DateStr;
  postLink?: string;
  summary?: string;
  matched: ImportMatchedItem[];
  newQuestions: ImportNewQuestionDraft[];
  skipped: ImportSkippedItem[];
}

export interface ImportBatchRecord {
  batchId: string;
  createdAt: string;
  postTitle: string;
  addedIds: string[];
  matchedIds: string[];
  prevKnowledgeText: string;
  prevPostsText: string;
  files?: Array<{ path: string; text: string }>;
}

export interface ImportApplyResult {
  knowledgeText: string;
  postsText: string;
  addedIds: string[];
  matchedIds: string[];
  warnings: string[];
  bankTexts?: Map<string, string>;
}

/* ───── DiaryLens 日记时间轴模块（对齐 DiaryLens/src/types.ts） ───── */

export interface DiaryEntry {
  date: DateStr;
  label?: string;
  title?: string;
  url?: string;
  paras: string[];
  hashtags?: string[];
  source?: string;
  importedAt: number;
}

export interface DiaryDailyTag {
  id: string;
  name: string;
}

export interface DiaryCategory {
  id: string;
  name: string;
  color: string;
  mode: "bars" | "daily";
  desc?: string;
  tags?: DiaryDailyTag[];
}

export type DiaryRefs = Record<DateStr, number[]>;

export interface DiarySegment {
  name: string;
  refs: DiaryRefs;
}

export interface DiaryTask {
  id: string;
  cat: string;
  name: string;
  desc?: string;
  segments: DiarySegment[];
}

export interface DiaryDailyCell {
  cat: string;
  date: DateStr;
  label: string;
  tag: string;
  paras: number[];
}

export interface DiaryDayMeta {
  mood?: number;
  moodNote?: string;
  summary?: string;
  analyzedAt?: number;
}

export interface DiaryWeeklyReport {
  week: DateStr;
  title: string;
  summary: string;
  highlights: string[];
  concerns: string[];
  generatedAt: number;
}

export interface DiaryProject {
  version: 1;
  name: string;
  entries: DiaryEntry[];
  categories: DiaryCategory[];
  categoriesLocked: boolean;
  tasks: DiaryTask[];
  daily: DiaryDailyCell[];
  days: Record<DateStr, DiaryDayMeta>;
  weekly: Record<DateStr, DiaryWeeklyReport>;
  createdAt: number;
  updatedAt: number;
}

export type DiaryDayOp =
  | { type: "continue"; task: string; paras: number[]; desc?: string }
  | { type: "new_stage"; task: string; stage: string; paras: number[] }
  | { type: "new_task"; cat: string; name: string; desc?: string; stage?: string; paras: number[] };

export interface DiaryDayAnalysis {
  date: DateStr;
  ops: DiaryDayOp[];
  daily: Omit<DiaryDailyCell, "date">[];
  mood?: number;
  moodNote?: string;
  summary?: string;
}

export interface DiaryCategoryProposal {
  categories: Omit<DiaryCategory, "color">[];
}

/* ───── 跨端活动日志与 DiaryLens 联动 ───── */

export interface ActivityEvent {
  date: DateStr;
  at: string;
  type: "post" | "question" | "graded";
  id?: string;
  title?: string;
  ids?: string[];
  status?: string;
  from?: string;
  to?: string;
}

export interface ActivityData {
  since: string;
  events: ActivityEvent[];
}

export interface DailyStudyDigest {
  date: DateStr;
  reviewedCount: number;
  fullHitCount: number;
  newlyGradedCount: number;
  importedPosts: string[];
  topics: string[];
  markdownSnippet: string;
}

/* ───── 存储适配与同步状态 ───── */

export interface RemoteFile {
  path: string;
  text: string;
  sha: string;
  size: number;
}

export interface SyncStatusInfo {
  mode: StorageMode;
  state: "disabled" | "idle" | "syncing" | "pending" | "error" | "offline";
  label: string;
  detail: string;
  pendingOps: number;
  lastPullAt?: string | null;
  lastPushAt?: string | null;
  lastCommit?: string;
  lastError?: string;
  repoLabel?: string;
}

export interface LoadedProjectDoc {
  config: ProjectSourceConfig;
  files: Record<string, string>;
  assets: string[];
  /** 本地模式或 GitHub raw URL 解析 */
  assetUrl: (rel: string) => string;
  pageUrl: (index: number) => string;
}

export interface StorageAdapter {
  readonly mode: StorageMode;
  testConnection(): Promise<{ ok: boolean; message: string; repoEmpty?: boolean; questionCount?: number }>;
  initSkeleton?(name?: string): Promise<{ ok: boolean; created: string[] }>;
  loadWorkspace(): Promise<WorkspaceConfig>;
  saveWorkspace(cfg: WorkspaceConfig): Promise<void>;
  readText(path: string): Promise<RemoteFile | null>;
  writeText(path: string, text: string, message: string, expectedSha?: string): Promise<{ sha: string; commitSha?: string }>;
  listDir(dirPath: string): Promise<Array<{ name: string; path: string; type: "file" | "dir"; size?: number }>>;
  listTree(rootDir: string): Promise<LibraryTreeFile[]>;
  applyReviewOps(knowledgePath: string, ops: ReviewOp[]): Promise<{ mergedText: string; sha: string; pushed: boolean; appliedCount: number; warnings: string[] }>;
  loadProjectDoc(proj: ProjectSourceConfig): Promise<LoadedProjectDoc>;
  syncNow?(): Promise<{ ok: boolean; updated: boolean; message: string }>;
  getStatus(): SyncStatusInfo;
}
