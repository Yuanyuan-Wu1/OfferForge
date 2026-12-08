import type { ProjectSourceConfig, WorkspaceConfig, WorkspacePaths } from "./types";
import { normalizeLibraryConfig } from "./library-tree";

export const DEFAULT_WORKSPACE_CONFIG: WorkspaceConfig = {
  schemaVersion: 1,
  name: "OfferForge",
  modules: { questions: true, projects: true, diary: true },
  paths: {
    knowledge: "questions/knowledge.md",
    posts: "questions/posts.md",
    profiles: "profile/projects.json",
    diaryState: "diary/lens-state.json",
    diaryEntriesDir: "diary/entries",
    activity: "meta/activity.json",
  },
  projects: [],
  library: { root: "questions", defaultReviewable: false, reviewRules: { "knowledge.md": true } },
};

const object = (value: unknown): Record<string, unknown> => value && typeof value === "object" && !Array.isArray(value)
  ? value as Record<string, unknown> : {};
const string = (value: unknown) => typeof value === "string" ? value.trim() : "";
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const strings = (value: unknown) => list(value).map(string).filter(Boolean);

function project(raw: unknown): ProjectSourceConfig | undefined {
  const value = object(raw);
  const id = string(value.id), name = string(value.name);
  if (!id || !name || typeof value.root !== "string") return undefined;
  const optional = (key: string) => {
    const text = string(value[key]);
    return text ? { [key]: text } : {};
  };
  return {
    id, name, root: value.root.trim(), layout: value.layout === "sections" ? "sections" : "chapters",
    ...optional("subtitle"),
    ...(Array.isArray(value.pages) ? { pages: value.pages.map(object)
      .map(page => ({ title: string(page.title), file: string(page.file) })).filter(page => page.title && page.file) } : {}),
    ...(Array.isArray(value.chapters) ? { chapters: value.chapters.map(object)
      .map(chapter => ({ key: string(chapter.key), title: string(chapter.title) })).filter(chapter => chapter.key && chapter.title) } : {}),
    ...(Array.isArray(value.layers) ? { layers: value.layers.map(object)
      .map(layer => ({ label: string(layer.label), file: string(layer.file), kind: string(layer.kind) || undefined }))
      .filter(layer => layer.label && layer.file) } : {}),
    ...(value.headingMap ? { headingMap: Object.fromEntries(Object.entries(object(value.headingMap)).map(([file, map]) =>
      [file, Object.fromEntries(Object.entries(object(map)).filter((entry): entry is [string, string] => typeof entry[1] === "string"))])) } : {}),
    ...(Array.isArray(value.sections) ? { sections: value.sections.map(object).flatMap(section => {
      const name = string(section.name);
      const split = section.split === "tabs" || section.split === "toc" ? section.split : undefined;
      const gallery = Array.isArray(section.gallery) ? section.gallery.map(object)
        .map(item => ({ title: string(item.title), files: Array.isArray(item.files) ? strings(item.files) : undefined,
          dir: string(item.dir) || undefined, link: string(item.link) || undefined })).filter(item => item.title) : undefined;
      return name ? [{
        name, file: string(section.file) || undefined, match: string(section.match) || undefined,
        split, tabOrder: strings(section.tabOrder), gallery,
      }] : [];
    }) } : {}),
  };
}

export function normalizeWorkspaceConfig(raw: unknown): WorkspaceConfig {
  const value = object(raw);
  const defaults = DEFAULT_WORKSPACE_CONFIG;
  const paths = { ...defaults.paths };
  const suppliedPaths = object(value.paths);
  for (const key of Object.keys(paths) as Array<keyof WorkspacePaths>) {
    paths[key] = string(suppliedPaths[key]) || paths[key];
  }
  const modules = { ...defaults.modules };
  const suppliedModules = object(value.modules);
  for (const key of Object.keys(modules) as Array<keyof typeof modules>) {
    if (typeof suppliedModules[key] === "boolean") modules[key] = suppliedModules[key];
  }
  return {
    schemaVersion: 1, name: string(value.name) || defaults.name, paths, modules, library: normalizeLibraryConfig(value.library, paths),
    projects: list(value.projects).map(project).filter((item): item is ProjectSourceConfig => !!item),
  };
}

export async function detectLegacyWorkspace(exists: (path: string) => Promise<boolean>, name?: string): Promise<WorkspaceConfig> {
  const config = normalizeWorkspaceConfig({ name });
  for (const prefix of ["题库/面经/", "真题/", ""]) {
    const knowledge = prefix + "真题-按知识点.md";
    if (await exists(knowledge)) {
      config.paths.knowledge = knowledge;
      config.paths.posts = prefix + "真题-按帖子.md";
      break;
    }
  }
  config.library = normalizeLibraryConfig(undefined, config.paths);
  return config;
}
