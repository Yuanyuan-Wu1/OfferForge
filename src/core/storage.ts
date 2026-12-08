import { DEMO_ACTIVITY, DEMO_DIARY_PROJECT, DEMO_KNOWLEDGE_MD, DEMO_POSTS_MD, DEMO_LIBRARY_NOTES, DEMO_PROFILES, DEMO_PROJECT_DOCS, DEMO_WORKSPACE } from "./demo-data";
import { emptyDiaryProject } from "./diary-merge";
import { idbGet, idbUpdate } from "./idb";
import type { FetchImpl } from "./llm";
import { libraryFile, normalizeLibraryConfig } from "./library-tree";
import { buildLibrary } from "./parser";
import { DEFAULT_PROFILES_DATA } from "./profile";
import { applyReviewOpsToMarkdown } from "./review-merge";
import { DEFAULT_WORKSPACE_CONFIG, detectLegacyWorkspace, normalizeWorkspaceConfig } from "./workspace";
import type { DeviceSettings, GitHubConfig, LibraryTreeFile, LoadedProjectDoc, ProjectSourceConfig, RemoteFile, ReviewOp, StorageAdapter, SyncStatusInfo, WorkspaceConfig } from "./types";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const MEBIBYTE = 1024 * 1024;
const ASSET = /\.(?:png|jpe?g|gif|webp|svg|html)$/i;
type Directory = Awaited<ReturnType<StorageAdapter["listDir"]>>;
type WriteResult = Awaited<ReturnType<StorageAdapter["writeText"]>>;
type Connection = Awaited<ReturnType<StorageAdapter["testConnection"]>>;

export function utf8ToBase64(text: string): string {
  const bytes = encoder.encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const binary = atob(text.replace(/\s/g, ""));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
export const base64ToUtf8 = (text: string): string => decoder.decode(fromBase64(text));
export const encodePath = (path: string): string => path.split("/").filter(Boolean).map(encodeURIComponent).join("/");

export class GitHubSyncError extends Error {
  override name = "GitHubSyncError";
  readonly status: number;
  readonly code: string;
  readonly path: string;

  constructor(message: string, { status = 0, code = "", path = "" } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.path = path;
  }
}

class CompanionError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

function repoPath(path: string): string {
  if (path.startsWith("/") || /[\\:\0]/.test(path) || path.split("/").includes("..")) throw new Error(`无效的仓库路径：${path}`);
  return path.split("/").filter(part => part && part !== ".").join("/");
}

function projectHTMLUrl(source: string): string {
  // The wrapper remains safe to open in its own tab, while the embedded page runs with an opaque origin.
  const srcdoc = source.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const page = '<!doctype html><meta charset="utf-8"><title>OfferForge</title>' +
    '<style>html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block}</style>' +
    '<iframe title="Project page" sandbox="allow-scripts" srcdoc="' + srcdoc + '"></iframe>';
  return URL.createObjectURL(new Blob([page], { type: "text/html; charset=utf-8" }));
}

const pathOf = (root: string, rel: string) => [repoPath(root), repoPath(rel)].filter(Boolean).join("/");
const jsonText = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const parseJSON = (text: string): unknown => JSON.parse(text.replace(/^\ufeff/, ""));
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const conflict = (error: unknown) =>
  (error instanceof GitHubSyncError || error instanceof CompanionError) && (error.status === 409 || error.status === 422);
const configuredMarkdown = (proj: ProjectSourceConfig) => [
  ...(proj.layers ?? []).map(layer => layer.file), ...(proj.sections ?? []).flatMap(section => section.file ? [section.file] : []),
];

abstract class BaseAdapter implements StorageAdapter {
  abstract readonly mode: StorageAdapter["mode"];
  abstract testConnection(): Promise<Connection>;
  abstract loadWorkspace(): Promise<WorkspaceConfig>;
  abstract saveWorkspace(cfg: WorkspaceConfig): Promise<void>;
  abstract readText(path: string): Promise<RemoteFile | null>;
  abstract writeText(path: string, text: string, message: string, expectedSha?: string): Promise<WriteResult>;
  abstract listDir(path: string): Promise<Directory>;
  abstract listTree(rootDir: string): Promise<LibraryTreeFile[]>;
  abstract loadProjectDoc(proj: ProjectSourceConfig): Promise<LoadedProjectDoc>;
  abstract getStatus(): SyncStatusInfo;

  async applyReviewOps(knowledgePath: string, ops: ReviewOp[]) {
    for (let attempt = 0; ; attempt++) {
      const current = await this.readText(knowledgePath);
      if (!current) throw new Error(`找不到题库文件：${knowledgePath}`);
      const { text, appliedCount, warnings } = applyReviewOpsToMarkdown(current.text, ops);
      if (!appliedCount) return { mergedText: text, sha: current.sha, pushed: false, appliedCount, warnings };
      const ids = [...new Set(ops.map(op => op.qid))].slice(0, 5).join(", ");
      try {
        const write = await this.writeText(knowledgePath, text, `OfferForge review: ${ids}`, current.sha);
        return { mergedText: text, sha: write.sha, pushed: true, appliedCount, warnings };
      } catch (error) {
        if (!conflict(error) || attempt === 2) throw error;
      }
    }
  }

  protected async loadProjectFiles(proj: ProjectSourceConfig): Promise<{ files: Record<string, string>; assets: string[] }> {
    const root = repoPath(proj.root);
    const entries = await this.listDir(root);
    const files: Record<string, string> = Object.create(null);
    const markdown = new Set([...configuredMarkdown(proj),
      ...entries.filter(entry => entry.type === "file" && /\.md$/i.test(entry.name)).map(entry => entry.name)]);
    const assets: string[] = [];
    async function walk(adapter: BaseAdapter, children: Directory, prefix = "") {
      for (const child of children) {
        if (child.name.startsWith(".") || ["node_modules", "vendor"].includes(child.name)) continue;
        const rel = prefix + child.name;
        if (child.type === "dir") await walk(adapter, await adapter.listDir(pathOf(root, rel)), rel + "/");
        else if (ASSET.test(rel)) assets.push(rel);
      }
    }
    await Promise.all([
      ...[...markdown].map(async file => {
        const result = await this.readText(pathOf(root, file));
        if (result) files[file] = result.text;
      }),
      walk(this, entries),
    ]);
    return { files, assets: assets.sort() };
  }
}

type GitFile = { type?: string; mode?: string; path?: string; name?: string; size?: number; sha: string; content?: string; encoding?: string };
type GitWrite = { content?: { sha: string }; commit?: { sha: string } };
type GitRepo = { default_branch: string; private?: boolean; name?: string };

export class GitHubStorageAdapter extends BaseAdapter {
  readonly mode = "github" as const;
  private readonly config: GitHubConfig;
  private readonly doFetch: FetchImpl;
  private repository?: Promise<GitRepo>;
  private tree?: Promise<GitFile[]>;
  private state: SyncStatusInfo;

  constructor(config: GitHubConfig, options: { fetchImpl?: FetchImpl } | FetchImpl = {}) {
    super();
    const customFetch = typeof options === "function" ? options : options.fetchImpl;
    this.doFetch = customFetch ? (input, init) => customFetch(input, init) : (input, init) => globalThis.fetch(input, init);
    this.config = { ...config, branch: config.branch.trim(), token: config.token.trim(),
      ownerRepo: config.ownerRepo.trim().replace(/^(?:https?:\/\/github\.com\/|git@github\.com:)/i, "").replace(/\/+$/, "").replace(/\.git$/i, "") };
    this.state = { mode: this.mode, state: "idle", label: "GitHub", detail: this.config.ownerRepo, pendingOps: 0,
      repoLabel: this.config.ownerRepo };
  }

  private get base(): string {
    const slug = this.config.ownerRepo;
    if (!/^[\w.-]+\/[\w.-]+$/.test(slug) || slug.split("/").some(segment => segment === "." || segment === "..")) {
      throw new GitHubSyncError("仓库格式应为 owner/repo", { code: "config" });
    }
    return "https://api.github.com/repos/" + encodePath(slug);
  }

  private async request<T>(suffix: string, method = "GET", body?: object, path = "",
    accept = "application/vnd.github+json"): Promise<T> {
    const base = this.base;
    let response: Response;
    try {
      response = await this.doFetch(base + suffix, {
        method, cache: "no-store",
        headers: {
          Accept: accept, "X-GitHub-Api-Version": "2022-11-28",
          ...(this.config.token ? { Authorization: `Bearer ${this.config.token}` } : {}),
          ...(body ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      const offline = typeof navigator !== "undefined" && navigator.onLine === false;
      throw new GitHubSyncError(`GitHub 网络请求失败：${errorText(error)}`, { code: offline ? "offline" : "network", path });
    }
    const payload = await response.json().catch(() => undefined);
    if (!response.ok) {
      const detail = typeof payload?.message === "string" ? payload.message : "";
      const code = response.status === 409 && /repository is empty/i.test(detail) ? "empty" : "http";
      throw new GitHubSyncError(`GitHub ${response.status}${path ? `（${path}）` : ""}${detail ? `：${detail}` : ""}`,
        { status: response.status, code, path });
    }
    return payload as T;
  }

  private metadata(): Promise<GitRepo> {
    return this.repository ??= this.request<GitRepo>("").catch(error => {
      this.repository = undefined;
      throw error;
    });
  }

  private async branch() { return this.config.branch || (await this.metadata()).default_branch || "main"; }
  private contents(path: string) { return "/contents" + (path ? "/" + encodePath(path) : ""); }

  private async getFile(path: string, ref: string): Promise<GitFile | null> {
    try {
      // The object media type supplies the blob SHA even when Contents omits files over 1 MiB.
      const entry = await this.request<GitFile | GitFile[]>(this.contents(path) + "?ref=" + encodeURIComponent(ref),
        "GET", undefined, path, "application/vnd.github.object+json");
      if (!entry || Array.isArray(entry) || (entry.type && entry.type !== "file")) return null;
      return entry;
    } catch (error) {
      if (error instanceof GitHubSyncError && (error.status === 404 || error.code === "empty")) return null;
      throw error;
    }
  }

  private async blob(file: GitFile, path: string): Promise<Uint8Array<ArrayBuffer>> {
    if ((file.size ?? 0) <= MEBIBYTE && file.encoding === "base64" && typeof file.content === "string") {
      return fromBase64(file.content);
    }
    const data = await this.request<GitFile>("/git/blobs/" + encodeURIComponent(file.sha), "GET", undefined, path);
    if (typeof data?.content !== "string") throw new GitHubSyncError("GitHub 未返回文件内容", { path });
    return data.encoding === "base64" ? fromBase64(data.content) : encoder.encode(data.content);
  }

  async readText(input: string): Promise<RemoteFile | null> {
    const path = repoPath(input);
    const file = await this.getFile(path, await this.branch());
    if (!file) return null;
    const bytes = await this.blob(file, path);
    return { path: file.path ?? path, text: decoder.decode(bytes), sha: file.sha, size: file.size ?? bytes.length };
  }

  async listDir(input: string): Promise<Directory> {
    const path = repoPath(input);
    try {
      const entries = await this.request<GitFile[] | GitFile>(this.contents(path) + "?ref=" + encodeURIComponent(await this.branch()), "GET", undefined, path);
      return Array.isArray(entries) ? entries.flatMap(entry => {
        const type = entry.type;
        return (type === "file" || type === "dir") && entry.name && entry.path
          ? [{ name: entry.name, path: entry.path, type, size: entry.size }]
          : [];
      }) : [];
    } catch (error) {
      if (error instanceof GitHubSyncError && (error.status === 404 || error.code === "empty")) return [];
      throw error;
    }
  }

  async loadWorkspace(): Promise<WorkspaceConfig> {
    this.tree = undefined;
    const manifest = await this.readText("workspace.json");
    if (manifest) return normalizeWorkspaceConfig(parseJSON(manifest.text));
    const config = await detectLegacyWorkspace(async path => !!await this.getFile(path, await this.branch()), this.config.ownerRepo.split("/")[1]);
    if (this.config.knowledgePath) {
      config.paths.knowledge = repoPath(this.config.knowledgePath);
      if (!this.config.postsPath && /(?:^|\/)真题-按知识点\.md$/.test(config.paths.knowledge)) {
        config.paths.posts = config.paths.knowledge.replace(/真题-按知识点\.md$/, "真题-按帖子.md");
      }
    }
    if (this.config.postsPath) config.paths.posts = repoPath(this.config.postsPath);
    config.library = normalizeLibraryConfig(undefined, config.paths);
    return config;
  }

  async listTree(input: string): Promise<LibraryTreeFile[]> {
    const root = repoPath(input);
    const files = await (this.tree ??= (async () => {
      try {
        const result = await this.request<{ tree: GitFile[]; truncated?: boolean }>(
          `/git/trees/${encodeURIComponent(await this.branch())}?recursive=1`);
        if (result.truncated) throw new GitHubSyncError("GitHub 返回的仓库目录不完整");
        return result.tree;
      } catch (error) {
        if (error instanceof GitHubSyncError && (error.code === "empty" || error.status === 404)) return [];
        this.tree = undefined;
        throw error;
      }
    })());
    return files.flatMap(entry => {
      const file = entry.type === "blob" && entry.mode !== "120000" && entry.path && libraryFile(root, entry.path, entry.sha, entry.size ?? 0);
      return file ? [file] : [];
    });
  }

  async saveWorkspace(cfg: WorkspaceConfig): Promise<void> {
    await this.writeText("workspace.json", jsonText(normalizeWorkspaceConfig(cfg)), "OfferForge: update workspace");
  }

  async testConnection(): Promise<Connection> {
    this.state = { ...this.state, state: "syncing" };
    try {
      await this.metadata();
      const entries = await this.listDir("");
      const repoEmpty = !entries.length;
      const text = repoEmpty ? "" : (await this.readText((await this.loadWorkspace()).paths.knowledge))?.text ?? "";
      const questionCount = buildLibrary(text, "").questions.length;
      const message = repoEmpty ? "GitHub 仓库为空，可以初始化工作区" : `GitHub 已连接：${questionCount} 道题`;
      this.state = { ...this.state, state: "idle", detail: message, lastPullAt: new Date().toISOString(), lastError: undefined };
      return { ok: true, message, repoEmpty, questionCount };
    } catch (error) {
      const message = errorText(error);
      this.state = { ...this.state, state: error instanceof GitHubSyncError && error.code === "offline" ? "offline" : "error", lastError: message, detail: message };
      return { ok: false, message };
    }
  }

  async initSkeleton(name?: string): Promise<{ ok: boolean; created: string[] }> {
    const manifest = await this.readText("workspace.json");
    const cfg = manifest ? normalizeWorkspaceConfig(parseJSON(manifest.text)) : await this.loadWorkspace();
    if (!manifest && name?.trim()) cfg.name = name.trim();
    const paths = cfg.paths;
    const diary = emptyDiaryProject();
    const files: Array<[string, string]> = [
      ["workspace.json", jsonText(cfg)], [paths.knowledge, "# 按知识点整理\n"], [paths.posts, "# 按帖子整理\n"],
      [paths.profiles, jsonText(DEFAULT_PROFILES_DATA)], [paths.diaryState, jsonText(diary)],
      [paths.activity, jsonText({ since: "", events: [] })],
    ];
    const created: string[] = [];
    const branch = await this.branch();
    const defaultBranch = (await this.metadata()).default_branch;
    const message = "OfferForge: initialize workspace";
    for (const [path, content] of files) {
      if (await this.getFile(path, branch)) continue;
      try {
        if (path === "workspace.json" && branch === defaultBranch) {
          // Contents initializes the default branch even when the repository has no refs.
          await this.request(this.contents(path), "PUT", { message, content: utf8ToBase64(content) }, path);
        } else {
          await this.writeText(path, content, message, "");
        }
        created.push(path);
      } catch (error) {
        if (!conflict(error) || !await this.getFile(path, await this.branch())) throw error;
      }
    }
    return { ok: true, created };
  }

  async writeText(input: string, text: string, message: string, expectedSha?: string): Promise<WriteResult> {
    const path = repoPath(input);
    const branch = await this.branch();
    const size = encoder.encode(text).length;
    this.state = { ...this.state, state: "syncing" };
    try {
      let result: WriteResult;
      if (size > MEBIBYTE) {
        result = await this.writeLarge(path, text, message, branch, expectedSha);
      } else {
        const sha = expectedSha ?? (await this.getFile(path, branch))?.sha;
        const response = await this.request<GitWrite>(this.contents(path), "PUT", {
          message, content: utf8ToBase64(text), ...(sha ? { sha } : {}), ...(this.config.branch ? { branch } : {}),
        }, path);
        result = { sha: response.content?.sha ?? "", commitSha: response.commit?.sha };
      }
      if (/\.md$/i.test(path)) this.tree = undefined;
      this.state = { ...this.state, state: "idle", lastCommit: result.commitSha, lastPushAt: new Date().toISOString(), lastError: undefined };
      return result;
    } catch (error) {
      this.state = { ...this.state, state: error instanceof GitHubSyncError && error.code === "offline" ? "offline" : "error", lastError: errorText(error) };
      throw error;
    }
  }

  private async writeLarge(path: string, text: string, message: string, branch: string, expectedSha?: string): Promise<WriteResult> {
    const refPath = "/heads/" + encodePath(branch);
    const ref = await this.request<{ object: { sha: string } }>("/git/ref" + refPath);
    const head = ref.object.sha;
    const current = await this.getFile(path, head);
    if (expectedSha !== undefined && (current?.sha ?? "") !== expectedSha) {
      throw new GitHubSyncError(`远端文件已更新：${path}`, { status: 409, code: "conflict", path });
    }
    const [base, blob] = await Promise.all([
      this.request<{ tree: { sha: string } }>("/git/commits/" + encodeURIComponent(head)),
      this.request<{ sha: string }>("/git/blobs", "POST", { content: utf8ToBase64(text), encoding: "base64" }, path),
    ]);
    const tree = await this.request<{ sha: string }>("/git/trees", "POST", {
      base_tree: base.tree.sha, tree: [{ path, mode: "100644", type: "blob", sha: blob.sha }],
    }, path);
    const commit = await this.request<{ sha: string }>("/git/commits", "POST", { message, tree: tree.sha, parents: [head] }, path);
    await this.request("/git/refs" + refPath, "PATCH", { sha: commit.sha, force: false }, path);
    return { sha: blob.sha, commitSha: commit.sha };
  }

  private assetCache = new Map<string, { sha: string; url: string }>();
  async loadProjectDoc(proj: ProjectSourceConfig): Promise<LoadedProjectDoc> {
    const [data, branch, repo] = await Promise.all([this.loadProjectFiles(proj), this.branch(), this.metadata()]);
    const root = `https://raw.githubusercontent.com/${encodePath(this.config.ownerRepo)}/refs/heads/${encodePath(branch)}/`;
    const isPublic = repo.private === false || !this.config.token;
    const makeUrl = async (path: string) => {
      if (isPublic && !/\.html$/i.test(path)) return root + encodePath(path);
      const file = await this.getFile(path, branch);
      return file ? this.assetObjectUrl(path, file) : "";
    };
    const urls = new Map(await Promise.all(data.assets.map(async rel => [rel, await makeUrl(pathOf(proj.root, rel))] as const)));
    const pages = await Promise.all((proj.pages ?? []).map(page => makeUrl(repoPath(page.file))));
    return { config: proj, ...data, assetUrl: rel => urls.get(rel) ?? "", pageUrl: index => pages[index] ?? "" };
  }

  private async assetObjectUrl(path: string, file: GitFile): Promise<string> {
    const saved = this.assetCache.get(path);
    if (saved?.sha === file.sha) return saved.url;
    const ext = path.split(".").at(-1)?.toLowerCase() ?? "";
    const types: Record<string, string> = { html: "text/html; charset=utf-8", png: "image/png", jpg: "image/jpeg",
      jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml" };
    const bytes = await this.blob(file, path);
    const url = ext === "html" ? projectHTMLUrl(decoder.decode(bytes))
      : URL.createObjectURL(new Blob([bytes], { type: types[ext] ?? "application/octet-stream" }));
    const existing = this.assetCache.get(path);
    if (existing?.sha === file.sha) {
      URL.revokeObjectURL(url);
      return existing.url;
    }
    if (existing) URL.revokeObjectURL(existing.url);
    this.assetCache.set(path, { sha: file.sha, url });
    return url;
  }

  getStatus(): SyncStatusInfo { return { ...this.state }; }
}

type CompanionStatus = {
  enabled?: boolean; state?: string; reason?: string; repoRoot?: string; branch?: string;
  lastPullAt?: string | null; lastPushAt?: string | null; lastCommit?: string; pendingChanges?: boolean;
  dirtyFiles?: string[]; lastAction?: string; lastError?: string;
};

export class LocalCompanionAdapter extends BaseAdapter {
  readonly mode = "local" as const;
  private base: string;
  private readonly doFetch: FetchImpl;
  private state: SyncStatusInfo = { mode: "local", state: "idle", label: "本地伴侣", detail: "", pendingOps: 0 };

  constructor(config: DeviceSettings["localCompanion"] | string, options: { fetchImpl?: FetchImpl } | FetchImpl = {}) {
    super();
    this.base = (typeof config === "string" ? config : config.baseUrl).trim().replace(/\/+$/, "");
    const customFetch = typeof options === "function" ? options : options.fetchImpl;
    this.doFetch = customFetch ? (input, init) => customFetch(input, init) : (input, init) => globalThis.fetch(input, init);
  }

  private url(path: string, query?: Record<string, string>) {
    return this.base + path + (query ? "?" + new URLSearchParams(query) : "");
  }

  private async request<T>(url: string, body?: object): Promise<T> {
    let res: Response;
    try {
      res = await this.doFetch(url, body ? {
        method: "POST", headers: { "Content-Type": "application/json", "X-OfferLib": "1" },
        body: JSON.stringify(body), cache: "no-store",
      } : { cache: "no-store" });
    } catch (error) {
      this.state = { ...this.state, state: "offline", lastError: errorText(error) };
      throw error;
    }
    const payload = await res.json().catch(() => undefined);
    if (!res.ok) throw new CompanionError(typeof payload?.error === "string" ? payload.error : `本地伴侣 HTTP ${res.status}`, res.status);
    if (payload === undefined) throw new CompanionError("本地伴侣没有返回 JSON", res.status);
    return payload as T;
  }

  private updateStatus(s: CompanionStatus) {
    const state = s.lastError ? "error" : !s.enabled ? "disabled" : s.state === "syncing" ? "syncing" : s.pendingChanges ? "pending" : "idle";
    this.state = { mode: this.mode, state, label: "本地伴侣", detail: s.lastError || s.lastAction || s.reason || "",
      pendingOps: s.dirtyFiles?.length || (s.pendingChanges ? 1 : 0), lastPullAt: s.lastPullAt, lastPushAt: s.lastPushAt,
      lastCommit: s.lastCommit, lastError: s.lastError, repoLabel: s.repoRoot };
  }

  async refreshStatus(): Promise<SyncStatusInfo> {
    this.updateStatus(await this.request<CompanionStatus>(this.url("/api/sync/status")));
    return this.getStatus();
  }

  async testConnection(): Promise<Connection> {
    try {
      const [cfg] = await Promise.all([this.loadWorkspace(), this.refreshStatus()]);
      const file = await this.readText(cfg.paths.knowledge);
      const questionCount = buildLibrary(file?.text ?? "", "").questions.length;
      return { ok: true, message: `本地伴侣已连接：${questionCount} 道题`, questionCount };
    } catch (error) {
      const message = errorText(error);
      this.state = { ...this.state, state: "offline", lastError: message };
      return { ok: false, message };
    }
  }

  async loadWorkspace(): Promise<WorkspaceConfig> {
    return normalizeWorkspaceConfig(await this.request(this.url("/api/workspace")));
  }

  async saveWorkspace(cfg: WorkspaceConfig): Promise<void> {
    await this.request(this.url("/api/workspace"), normalizeWorkspaceConfig(cfg));
  }

  async readText(path: string): Promise<RemoteFile | null> {
    try { return await this.request<RemoteFile>(this.url("/api/file", { path })); }
    catch (error) {
      if (error instanceof CompanionError && error.status === 404) return null;
      throw error;
    }
  }

  async writeText(path: string, text: string, message: string, expectedSha?: string): Promise<WriteResult> {
    const response = await this.request<WriteResult>(this.url("/api/file"), { path, text, expectedSha });
    if (this.state.state !== "disabled") {
      this.state = { ...this.state, state: "pending", pendingOps: Math.max(this.state.pendingOps, 1) };
    }
    return { sha: response.sha };
  }

  async listDir(path: string): Promise<Directory> {
    try { return (await this.request<{ entries: Directory }>(this.url("/api/list", { path }))).entries; }
    catch (error) {
      if (error instanceof CompanionError && error.status === 404) return [];
      throw error;
    }
  }

  async loadData(): Promise<{ version: string; errors: string[]; files: Record<string, { name: string; mtime: string; text: string }> }> {
    return this.request(this.url("/api/data"));
  }

  async listTree(path: string): Promise<LibraryTreeFile[]> {
    return (await this.request<{ files: LibraryTreeFile[] }>(this.url("/api/tree", { path }))).files;
  }

  async listProjects(): Promise<Array<{ id: string; name: string; subtitle?: string; exists: boolean }>> {
    return (await this.request<{ projects: Awaited<ReturnType<LocalCompanionAdapter["listProjects"]>> }>(this.url("/api/projects"))).projects;
  }

  async loadProjectDoc(proj: ProjectSourceConfig): Promise<LoadedProjectDoc> {
    let data: { files: Record<string, string>; assets: string[] };
    try { data = await this.request(this.url("/api/project", { id: proj.id })); }
    catch (error) {
      if (!(error instanceof CompanionError) || error.status !== 404) throw error;
      data = await this.loadProjectFiles(proj);
    }
    return {
      config: proj, files: data.files, assets: data.assets,
      assetUrl: path => this.url("/api/project-asset", { id: proj.id, path }),
      pageUrl: index => this.url("/api/project-page", { id: proj.id, i: String(index) }),
    };
  }

  private async sync(action: "pull" | "push") {
    const result = await this.request<{ ok: boolean; updated?: boolean; pushed?: boolean; message: string; status: CompanionStatus }>(
      this.url(`/api/sync/${action}`), {});
    this.updateStatus(result.status);
    return { ok: result.ok, updated: Boolean(result.updated || result.pushed), message: result.message };
  }

  syncNow() { return this.sync("push"); }
  pullLatest() { return this.sync("pull"); }
  getStatus(): SyncStatusInfo { return { ...this.state }; }
}

const DEMO_KEY = "demo.files.v1";
const demoPaths = DEMO_WORKSPACE.paths;
const initialDemoFiles = new Map<string, string>([
  ["workspace.json", jsonText(DEMO_WORKSPACE)], [demoPaths.knowledge, DEMO_KNOWLEDGE_MD], [demoPaths.posts, DEMO_POSTS_MD],
  [demoPaths.profiles, jsonText(DEMO_PROFILES)], [demoPaths.diaryState, jsonText(DEMO_DIARY_PROJECT)], [demoPaths.activity, jsonText(DEMO_ACTIVITY)],
  ...DEMO_LIBRARY_NOTES,
  ...DEMO_PROJECT_DOCS.flatMap(doc => Object.entries(doc.files).map(([file, text]): [string, string] => [pathOf(doc.config.root, file), text])),
]);

function demoChanges(stored?: Array<[string, string]>): Map<string, string> {
  const changes = new Map(stored);
  const old = DEFAULT_WORKSPACE_CONFIG.paths;
  for (const kind of ["knowledge", "posts"] as const) {
    const text = changes.get(old[kind]);
    if (text !== undefined && !changes.has(demoPaths[kind])) changes.set(demoPaths[kind],
      kind === "posts" ? text.replace(/\]\(knowledge\.md#/g, "](真题-按知识点.md#") : text);
    changes.delete(old[kind]);
  }
  return changes;
}

function demoFile(path: string, text: string): RemoteFile {
  const bytes = encoder.encode(text);
  // Demo revisions compare writes inside the local store and do not authenticate content.
  let revision = 2166136261;
  for (const byte of bytes) revision = Math.imul(revision ^ byte, 16777619);
  return { path, text, sha: `demo-${bytes.length}-${(revision >>> 0).toString(16)}`, size: bytes.length };
}

export class DemoStorageAdapter extends BaseAdapter {
  readonly mode = "demo" as const;

  async testConnection(): Promise<Connection> {
    const cfg = await this.loadWorkspace();
    const file = await this.readText(cfg.paths.knowledge);
    return { ok: true, message: "演示工作区已连接", questionCount: buildLibrary(file?.text ?? "", "").questions.length };
  }

  async loadWorkspace(): Promise<WorkspaceConfig> {
    const raw = parseJSON((await this.readText("workspace.json"))?.text ?? jsonText(DEMO_WORKSPACE)) as WorkspaceConfig;
    if (!raw.library && raw.paths?.knowledge === DEFAULT_WORKSPACE_CONFIG.paths.knowledge) {
      return normalizeWorkspaceConfig({ ...raw, library: DEMO_WORKSPACE.library,
        paths: { ...raw.paths, knowledge: demoPaths.knowledge, posts: demoPaths.posts } });
    }
    return normalizeWorkspaceConfig(raw);
  }

  async saveWorkspace(cfg: WorkspaceConfig): Promise<void> {
    await this.writeText("workspace.json", jsonText(normalizeWorkspaceConfig(cfg)), "Update demo workspace");
  }

  private async files(): Promise<Map<string, string>> {
    const changes = await idbGet<Array<[string, string]>>(DEMO_KEY);
    return new Map([...initialDemoFiles, ...demoChanges(changes)]);
  }

  async readText(input: string): Promise<RemoteFile | null> {
    const path = repoPath(input);
    const text = (await this.files()).get(path);
    return text === undefined ? null : demoFile(path, text);
  }

  async writeText(input: string, text: string, _message: string, expectedSha?: string): Promise<WriteResult> {
    const path = repoPath(input);
    await idbUpdate<Array<[string, string]>>(DEMO_KEY, stored => {
      const changes = demoChanges(stored);
      const currentText = changes.get(path) ?? initialDemoFiles.get(path);
      const currentSha = currentText === undefined ? "" : demoFile(path, currentText).sha;
      if (expectedSha !== undefined && currentSha !== expectedSha) throw new CompanionError("演示文件已更新", 409);
      changes.set(path, text);
      return [...changes];
    });
    return { sha: demoFile(path, text).sha };
  }

  async listDir(input: string): Promise<Directory> {
    const path = repoPath(input);
    const prefix = path ? path + "/" : "";
    const entries = new Map<string, Directory[number]>();
    for (const [file, text] of await this.files()) {
      if (!file.startsWith(prefix)) continue;
      const [name, next] = file.slice(prefix.length).split("/");
      if (!name) continue;
      entries.set(name, next === undefined ? { name, type: "file", path: file, size: encoder.encode(text).length }
        : { name, type: "dir", path: prefix + name });
    }
    return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  async listTree(input: string): Promise<LibraryTreeFile[]> {
    const root = repoPath(input);
    return [...await this.files()].flatMap(([path, text]) => {
      const { sha, size } = demoFile(path, text);
      const file = libraryFile(root, path, sha, size);
      return file ? [file] : [];
    });
  }

  async loadProjectDoc(proj: ProjectSourceConfig): Promise<LoadedProjectDoc> {
    const data = await this.loadProjectFiles(proj);
    const urls = new Map(await Promise.all([
      ...data.assets.map(rel => pathOf(proj.root, rel)),
      ...(proj.pages ?? []).map(page => repoPath(page.file)),
    ].map(async path => {
      const file = await this.readText(path);
      const ext = path.split(".").at(-1)?.toLowerCase();
      const mime = ext === "html" ? "text/html" : ext === "svg" ? "image/svg+xml" : `image/${ext === "jpg" ? "jpeg" : ext}`;
      const url = file ? ext === "html" ? projectHTMLUrl(file.text)
        : URL.createObjectURL(new Blob([file.text], { type: mime })) : "";
      return [path, url] as const;
    })));
    return { config: proj, ...data, assetUrl: rel => urls.get(pathOf(proj.root, rel)) ?? "",
      pageUrl: i => proj.pages?.[i] ? urls.get(repoPath(proj.pages[i].file)) ?? "" : "" };
  }

  getStatus(): SyncStatusInfo {
    return { mode: this.mode, state: "idle", label: "演示工作区", detail: "本机保存", pendingOps: 0 };
  }
}

export function createStorageAdapter(settings: DeviceSettings, options: { fetchImpl?: FetchImpl } | FetchImpl = {}): StorageAdapter {
  if (settings.storageMode === "github") return new GitHubStorageAdapter(settings.github, options);
  if (settings.storageMode === "local") return new LocalCompanionAdapter(settings.localCompanion, options);
  return new DemoStorageAdapter();
}
