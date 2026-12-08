import { idbGet, idbSet } from "./idb";
import { libraryFiles } from "./library-tree";
import type { LibraryNode, LibraryTreeFile, StorageAdapter } from "./types";

type CacheEntry = { sha: string; text: string; cachedAt: number };
const cacheKey = (scope: string, repoPath: string) => `offerforge.fileCache.${encodeURIComponent(scope).replace(/\./g, "%2E")}.${repoPath}`;

export async function getCachedLibraryText(scope: string, file: LibraryTreeFile): Promise<string | undefined> {
  const cached = await idbGet<CacheEntry>(cacheKey(scope, file.repoPath)).catch(() => undefined);
  if (cached && cached.sha === file.sha) return cached.text;
}

export function saveLibraryText(scope: string, repoPath: string, sha: string, text: string): Promise<void> {
  return idbSet(cacheKey(scope, repoPath), { sha, text, cachedAt: Date.now() });
}

const reads = new WeakMap<StorageAdapter, Map<string, Promise<string>>>();

export async function readTextCached(adapter: StorageAdapter, scope: string, file: LibraryTreeFile): Promise<string> {
  const cached = await getCachedLibraryText(scope, file);
  if (cached !== undefined) return cached;
  const active = reads.get(adapter) ?? new Map<string, Promise<string>>();
  reads.set(adapter, active);
  const key = JSON.stringify([scope, file.repoPath, file.sha]);
  const existing = active.get(key);
  if (existing) return existing;
  const request = (async () => {
    const current = await adapter.readText(file.repoPath);
    if (!current) throw new Error(`找不到文档：${file.repoPath}`);
    if (current.sha !== file.sha) throw new Error(`文档已更新，请同步后重试：${file.repoPath}`);
    await saveLibraryText(scope, file.repoPath, current.sha, current.text).catch(() => undefined);
    return current.text;
  })().finally(() => active.delete(key));
  active.set(key, request);
  return request;
}

export async function cacheFolderForOffline(adapter: StorageAdapter, scope: string, nodes: LibraryNode[],
  onProgress?: (done: number, total: number) => void): Promise<void> {
  const files = libraryFiles(nodes);
  onProgress?.(0, files.length);
  for (const [i, file] of files.entries()) {
    await readTextCached(adapter, scope, file);
    if (await getCachedLibraryText(scope, file) === undefined) throw new Error(`无法保存离线文档：${file.repoPath}`);
    onProgress?.(i + 1, files.length);
  }
}
