// 手机端的 GitHub REST API 同步客户端：拉取两份 Markdown、把本地复习操作合并后推送。
// 纯 ES 模块，浏览器和 Node.js（测试时注入 fetch mock）通用。
//
// 推送采用「拉最新 → 重放操作 → 带 sha 提交」的乐观并发：远端在这期间被电脑端改过（409 / 422）
// 就重新拉取、重新合并再提交，复习操作本身是幂等的，重试不会产生重复记录。

import { applyReviewOpsToMarkdown } from "./review-merge.js";

export const CONFIG_KEY = "offerlib.mobile.github";
export const DEFAULT_CONFIG = Object.freeze({
  ownerRepo: "zaughterCoding/myNotes",
  branch: "main",
  knowledgePath: "真题/真题-按知识点.md",
  postsPath: "真题/真题-按帖子.md",
  token: "",
});
const API = "https://api.github.com";

// ---------- UTF-8 安全的 Base64（分块，几 MB 的中文 Markdown 也不会爆栈） ----------
const CHUNK = 0x8000;

export function utf8ToBase64(str) {
  const bytes = new TextEncoder().encode(String(str ?? ""));
  let bin = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

export function base64ToUtf8(b64) {
  const bin = atob(String(b64 ?? "").replace(/\s+/g, ""));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  // ignoreBOM：保留开头的 ﻿，回写时才能逐字节一致
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

// ---------- 配置 ----------
export function normalizeConfig(cfg = {}) {
  const out = { ...DEFAULT_CONFIG };
  for (const k of Object.keys(DEFAULT_CONFIG)) {
    if (cfg[k] != null) out[k] = String(cfg[k]).trim();
  }
  // 允许直接粘贴仓库网址
  out.ownerRepo = out.ownerRepo
    .replace(/^https?:\/\/github\.com\//i, "")
    .replace(/^git@github\.com:/i, "")
    .replace(/\.git$/i, "")
    .replace(/^\/+|\/+$/g, "");
  out.branch = out.branch || DEFAULT_CONFIG.branch;
  out.knowledgePath = out.knowledgePath.replace(/^\/+/, "") || DEFAULT_CONFIG.knowledgePath;
  out.postsPath = out.postsPath.replace(/^\/+/, "");
  return out;
}

export function loadConfig(storage = globalThis.localStorage) {
  try {
    return normalizeConfig(JSON.parse(storage?.getItem(CONFIG_KEY) || "{}"));
  } catch {
    return normalizeConfig({});
  }
}

export function saveConfig(cfg, storage = globalThis.localStorage) {
  const norm = normalizeConfig(cfg);
  storage?.setItem(CONFIG_KEY, JSON.stringify(norm));
  return norm;
}

// 路径逐段编码：中文文件名必须编码，但 / 不能编码
export const encodePath = (path) =>
  String(path || "")
    .split("/")
    .filter(Boolean)
    .map(encodeURIComponent)
    .join("/");

// ---------- 错误 ----------
export class GitHubSyncError extends Error {
  constructor(message, { status = 0, code = "", path = "" } = {}) {
    super(message);
    this.name = "GitHubSyncError";
    this.status = status;
    this.code = code;
    this.path = path;
  }
}

function describeHttpError(status, { path = "", detail = "", rateLimited = false } = {}) {
  const tail = detail ? `（${detail}）` : "";
  if (status === 401) return "GitHub Token 无效或已过期，请到「同步」页重新填写";
  if (status === 403 && rateLimited) return "GitHub API 调用次数已达上限，稍后再试";
  if (status === 403) return `权限不足：Token 需要对该仓库开启 Contents 的 Read and write 权限${tail}`;
  if (status === 404) return `仓库 / 分支 / 文件路径不存在，或 Token 无权访问该私有仓库${path ? `：${path}` : ""}`;
  if (status === 409 || status === 422) return `远端文件刚被修改，提交冲突${tail}`;
  if (status === 429) return "请求太频繁，被 GitHub 限流了，稍后再试";
  if (status >= 500) return `GitHub 服务暂时不可用（HTTP ${status}），稍后再试`;
  return `GitHub 请求失败（HTTP ${status}）${tail}`;
}

function networkError(err) {
  const offline = typeof navigator !== "undefined" && navigator.onLine === false;
  return new GitHubSyncError(
    offline ? "网络离线：复习已保存在本机，联网后会自动同步" : `网络请求失败：${err?.message || err}（复习已保存在本机，稍后自动重试）`,
    { code: offline ? "offline" : "network" },
  );
}

// ---------- 提交信息 ----------
export function buildCommitMessage(ops) {
  const list = Array.isArray(ops) ? ops : [];
  const appends = list.filter((o) => o.type === "append");
  const undos = list.filter((o) => o.type === "undo");
  const parts = [];
  if (appends.length) parts.push(`${appends.length} review${appends.length > 1 ? "s" : ""}`);
  if (undos.length) parts.push(`${undos.length} undo${undos.length > 1 ? "s" : ""}`);
  const ids = [...new Set(list.map((o) => o.qid))];
  const shown = ids.slice(0, 5).join(", ") + (ids.length > 5 ? `, +${ids.length - 5} more` : "");
  const title = `Mobile review: ${parts.join(", ") || "no changes"}${shown ? ` (${shown})` : ""}`;
  const body = list
    .map((o) => (o.type === "undo" ? `- undo ${o.qid}: ${o.line}` : `- ${o.qid}: ${o.line}`))
    .join("\n");
  return body ? `${title}\n\n${body}` : title;
}

// ---------- 客户端 ----------
export class GitHubSyncClient {
  constructor(config = {}, { fetchImpl } = {}) {
    this.config = normalizeConfig(config);
    this.fetchImpl = fetchImpl || null;
  }

  static fromStorage(storage = globalThis.localStorage, opts) {
    return new GitHubSyncClient(loadConfig(storage), opts);
  }

  get configured() {
    return /^[^/\s]+\/[^/\s]+$/.test(this.config.ownerRepo) && !!this.config.token;
  }

  repoPath() {
    const [owner, repo] = this.config.ownerRepo.split("/");
    if (!owner || !repo) throw new GitHubSyncError("仓库格式应为 owner/repo", { code: "config" });
    return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  }

  headers(extra = {}) {
    return {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${this.config.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...extra,
    };
  }

  async request(method, url, { body, fetchImpl, path = "" } = {}) {
    if (!this.config.token) throw new GitHubSyncError("还没有填写 GitHub Token", { code: "config" });
    const doFetch = fetchImpl || this.fetchImpl || globalThis.fetch.bind(globalThis);
    let res;
    try {
      res = await doFetch(API + url, {
        method,
        headers: this.headers(body ? { "Content-Type": "application/json" } : {}),
        body: body ? JSON.stringify(body) : undefined,
        cache: "no-store",
      });
    } catch (err) {
      throw networkError(err);
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const remaining = res.headers?.get?.("x-ratelimit-remaining");
      throw new GitHubSyncError(
        describeHttpError(res.status, { path, detail: data?.message || "", rateLimited: remaining === "0" }),
        { status: res.status, code: "http", path },
      );
    }
    return data;
  }

  /** 读取一个文件；超过 1MB 时 Contents API 不返回内容，自动改用 Git Blobs API */
  async fetchFile(path, { fetchImpl } = {}) {
    const enc = encodePath(path);
    const ref = encodeURIComponent(this.config.branch);
    const data = await this.request("GET", `${this.repoPath()}/contents/${enc}?ref=${ref}`, { fetchImpl, path });
    if (Array.isArray(data) || (data && data.type && data.type !== "file")) {
      throw new GitHubSyncError(`${path} 是目录而不是文件`, { code: "notfile", path });
    }
    let text;
    if (data.content && data.encoding === "base64") {
      text = base64ToUtf8(data.content);
    } else {
      const blob = await this.request("GET", `${this.repoPath()}/git/blobs/${data.sha}`, { fetchImpl, path });
      text = blob.encoding === "base64" ? base64ToUtf8(blob.content || "") : String(blob.content || "");
    }
    return { text, sha: data.sha, path: data.path || path, size: data.size ?? text.length };
  }

  async fetchOptional(path, opts) {
    if (!path) return null;
    try {
      return await this.fetchFile(path, opts);
    } catch (e) {
      if (e.status === 404 || e.code === "notfile") return null;
      throw e;
    }
  }

  async testConnection({ fetchImpl } = {}) {
    const k = await this.fetchFile(this.config.knowledgePath, { fetchImpl });
    const posts = await this.fetchOptional(this.config.postsPath, { fetchImpl });
    const n = (k.text.match(/^<a id="[^"]+"><\/a>\s*$/gm) || []).length;
    return { ok: true, questionHint: n, sha: k.sha, size: k.size, hasPosts: !!(posts && posts.text) };
  }

  async pullLibrary({ fetchImpl } = {}) {
    const [k, p] = await Promise.all([
      this.fetchFile(this.config.knowledgePath, { fetchImpl }),
      this.fetchOptional(this.config.postsPath, { fetchImpl }),
    ]);
    return {
      knowledgeText: k.text,
      knowledgeSha: k.sha,
      postsText: p?.text || "",
      postsSha: p?.sha || "",
      fetchedAt: new Date().toISOString(),
    };
  }

  /** 拉最新 → 合并 → 带 sha 提交；远端并发修改（409/422）时自动重试 */
  async pushPendingOps(pendingOps, { maxRetries = 3, fetchImpl } = {}) {
    const ops = Array.isArray(pendingOps) ? pendingOps : [];
    const path = this.config.knowledgePath;
    let lastErr = null;
    for (let attempt = 0; attempt < Math.max(1, maxRetries); attempt++) {
      const latest = await this.fetchFile(path, { fetchImpl });
      const merged = applyReviewOpsToMarkdown(latest.text, ops);
      if (merged.text === latest.text) {
        return { ok: true, mergedText: latest.text, sha: latest.sha, pushed: false, appliedCount: 0, warnings: merged.warnings };
      }
      try {
        const resp = await this.request("PUT", `${this.repoPath()}/contents/${encodePath(path)}`, {
          fetchImpl,
          path,
          body: {
            message: buildCommitMessage(ops),
            content: utf8ToBase64(merged.text),
            sha: latest.sha,
            branch: this.config.branch,
          },
        });
        return {
          ok: true,
          mergedText: merged.text,
          sha: resp?.content?.sha || "",
          commitSha: resp?.commit?.sha || "",
          pushed: true,
          appliedCount: merged.appliedCount,
          warnings: merged.warnings,
          attempts: attempt + 1,
        };
      } catch (e) {
        if (e.status === 409 || e.status === 422) {
          lastErr = e;
          continue; // 远端刚变：重新拉取、重新合并
        }
        throw e;
      }
    }
    throw new GitHubSyncError(`远端文件持续变化，重试 ${maxRetries} 次仍冲突，稍后会再试`, {
      status: lastErr?.status || 409,
      code: "conflict",
      path,
    });
  }
}
