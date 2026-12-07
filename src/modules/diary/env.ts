import type { DiaryProject } from "../../core";
import type { AppContext } from "../../shell/shell";

export type DiaryView = "timeline" | "stats" | "calendar" | "mood" | "weekly" | "entries";

export interface DiaryUIState {
  view: DiaryView;
  range: "30" | "90" | "365" | "all";
  hiddenCats: Set<string>;
  calMonth: string; // YYYY-MM
  search: string;
  expanded: Set<string>;
  weeklyBusy: string;
}

export interface DiaryEnv {
  ctx: AppContext;
  ui: DiaryUIState;
  project(): DiaryProject;
  save(project: DiaryProject, opts?: { replace?: boolean }): Promise<void>;
  openDay(date: string, focusTask?: string): void;
  openEditor(opts?: { date?: string; edit?: boolean; insertDigest?: boolean }): void;
  rerender(): void;
}
