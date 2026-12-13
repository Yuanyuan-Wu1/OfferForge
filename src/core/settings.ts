import type { DeviceSettings, LLMPreset, LLMSettings } from "./types";

export const LLM_PRESETS: LLMPreset[] = [
  { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com", model: "deepseek-flash", jsonMode: true },
  { id: "moonshot", name: "Kimi (Moonshot)", baseUrl: "https://api.moonshot.cn/v1", model: "moonshot-v1-32k", jsonMode: true },
  { id: "qwen", name: "通义千问 (DashScope)", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus", jsonMode: true },
  { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini", jsonMode: true },
  { id: "custom", name: "自定义（OpenAI 兼容）", baseUrl: "", model: "", jsonMode: false },
  { id: "mock", name: "演示模式（不调用 AI）", baseUrl: "mock://", model: "mock", jsonMode: true,
    note: "用规则模拟 AI 输出，供演示使用。" },
];

export function presetFields(id: string) {
  const { id: preset, baseUrl, model, jsonMode } = LLM_PRESETS.find(x => x.id === id) ?? LLM_PRESETS[0];
  return { preset, baseUrl, model, jsonMode };
}

export const DEFAULT_DEVICE_SETTINGS: DeviceSettings = {
  storageMode: "demo",
  github: { ownerRepo: "", branch: "", token: "", rememberToken: false },
  localCompanion: { baseUrl: "", autoRefresh: true },
  llm: { ...presetFields("deepseek"), apiKey: "", temperature: 0.3, rememberKey: true },
  ui: { theme: "auto", fontScale: 1 },
};

const KEY = "offerforge.settings.v1";
const TOKEN = KEY + ".token";
const API_KEY = KEY + ".apiKey";

export const isMockLLM = (s: LLMSettings) => s.preset === "mock" || s.baseUrl.startsWith("mock://");

export function loadDeviceSettings(): DeviceSettings {
  const defaults = structuredClone(DEFAULT_DEVICE_SETTINGS);
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) || "{}") as Partial<DeviceSettings> | null;
    const settings = {
      ...defaults, ...saved,
      github: { ...defaults.github, ...saved?.github },
      localCompanion: { ...defaults.localCompanion, ...saved?.localCompanion },
      llm: { ...defaults.llm, ...saved?.llm },
      ui: { ...defaults.ui, ...saved?.ui },
    };
    try {
      if (!settings.github.rememberToken) settings.github.token = sessionStorage.getItem(TOKEN) || "";
      if (!settings.llm.rememberKey) settings.llm.apiKey = sessionStorage.getItem(API_KEY) || "";
    } catch {
      if (!settings.github.rememberToken) settings.github.token = "";
      if (!settings.llm.rememberKey) settings.llm.apiKey = "";
    }
    if (settings.llm.preset === "deepseek" && settings.llm.model === "deepseek-chat") {
      settings.llm.model = presetFields("deepseek").model;
    }
    return settings;
  } catch {
    return defaults;
  }
}

export function saveDeviceSettings(settings: DeviceSettings): void {
  try {
    localStorage.setItem(KEY, JSON.stringify({
      ...settings,
      github: { ...settings.github, token: settings.github.rememberToken ? settings.github.token : "" },
      llm: { ...settings.llm, apiKey: settings.llm.rememberKey ? settings.llm.apiKey : "" },
    }));
  } catch { /* Storage can be disabled by the browser. */ }
  try {
    if (settings.github.rememberToken) sessionStorage.removeItem(TOKEN);
    else sessionStorage.setItem(TOKEN, settings.github.token);
    if (settings.llm.rememberKey) sessionStorage.removeItem(API_KEY);
    else sessionStorage.setItem(API_KEY, settings.llm.apiKey);
  } catch { /* Storage can be disabled by the browser. */ }
}

/* 本地伴侣：模型配置（含 API Key）存在伴侣的 secrets.json，换端口、换浏览器都不丢。 */
type CompanionLLM = Partial<Pick<LLMSettings, "preset" | "baseUrl" | "model" | "apiKey">>;
const companionUrl = (base: string) => base.trim().replace(/\/+$/, "") + "/api/llm-settings";

export async function loadCompanionLLM(base: string): Promise<CompanionLLM | null> {
  try {
    const res = await fetch(companionUrl(base), { cache: "no-store", headers: { "X-OfferForge": "1" }, signal: AbortSignal.timeout(3000) });
    return res.ok ? await res.json() as CompanionLLM : null;
  } catch {
    return null;
  }
}

export async function saveCompanionLLM(base: string, llm: LLMSettings): Promise<boolean> {
  const { preset, baseUrl, model } = llm;
  const apiKey = llm.rememberKey ? llm.apiKey : "";
  try {
    const res = await fetch(companionUrl(base), {
      method: "POST", cache: "no-store", headers: { "X-OfferForge": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ preset, baseUrl, model, apiKey }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/** 伴侣里有 Key 就以伴侣为准；返回合并后的设置，没有变化时返回 null。 */
export function mergeCompanionLLM(settings: DeviceSettings, saved: CompanionLLM | null): DeviceSettings | null {
  if (!saved?.apiKey) return null;
  const llm = { ...settings.llm, ...saved, rememberKey: true };
  return JSON.stringify(llm) === JSON.stringify(settings.llm) ? null : { ...settings, llm };
}
