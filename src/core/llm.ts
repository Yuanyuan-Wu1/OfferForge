import type { ChatMessage, GradeResult, LLMSettings, ProjectProfile } from "./types";
import { isMockLLM } from "./settings";

const GRADE_SYSTEM = `你是面试复习的判分助手。用户在复习一道后端 / AI 面试题，下面给出题目、标准得分点和用户的回答。
你的任务：逐条判断每个得分点在用户回答里是「hit（答出）」「miss（没提到）」还是「wrong（提到了但说错）」。

【关于语音识别】用户的回答多半来自语音识别，中英混杂（中文叙述夹英文术语、类名、命令）。识别会出错：
英文术语被听成发音相近的英文词或中文谐音，中文被听成同音字。判分时按以下规则处理：
1. 只纠正「读音相同或相近」的识别错误，而且纠正成和原词读音对应的那个词（不是纠正成得分点里的术语）。
   例：look → lock，Cloud → Claude，卡斯 → CAS，锁升机 → 锁升级，red is → Redis，围了泰 → volatile，县城 → 线程。
2. 纠正后的词和得分点要求的术语如果是不同概念，那就是用户真的说成了这个词，不能替用户换成正确术语：
   例：县城 → 线程（读音纠正），但得分点要求的是「事务」—— 用户说的是线程，属于概念说错，按 wrong 或 miss 判，并在 reason 里点明。
   读音不像的词更不能纠正：说的是 lock，得分点要求 volatile，就是没答出或答错。
3. 拿不准是识别错误还是真的说错 → 不替用户圆，判 miss，并在 reason 里写出原词，方便用户复核。
4. 你做的每一处纠正都要列进 corrections（from 是识别出的原词，to 是读音对应的词）。

【判分标准】
- hit：用户表达出了这条得分点的核心意思（措辞可以不同、可以更简略，但关键信息不能缺）。
- miss：没提到，或只沾了边、缺少这条的关键信息。
- wrong：提到了，但关键事实说错、概念用反或张冠李戴。
- 只按得分点判，不因为答了得分点之外的内容加分或扣分；得分点之外的明显错误写进 summary。

只输出一个 JSON 对象，不要输出其他内容，格式：
{"points": [{"i": 1, "verdict": "hit", "evidence": "用户原话里的对应片段（没有就留空）", "reason": "一句话理由"}],
 "corrections": [{"from": "识别出的原词", "to": "理解为", "why": "依据"}],
 "summary": "一两句话总评：主要漏了什么、错了什么"}
points 必须按得分点顺序给出全部 N 条，i 从 1 开始。`;

const KNOWLEDGE_SYSTEM = `你帮用户把一段时间里学过、复习过的面试八股题整理成「知识点清单」，用户会复制去发笔记，越省字越好。
输入是若干道题：【所属章节】题目，以及这道题的得分点（得分点只用来帮你理解考点，不要往清单里抄答案）。

输出格式（严格遵守，纯文本，不要 Markdown、不要编号、不要任何解释）：
- 按主题分块，一块一行，块与块之间空一行；同一主题的题合并成一块，一块通常 2～8 个知识点。
- 每块写成「块标题：知识点；知识点；知识点」，冒号和分号都用中文全角。
- 块标题：只写本块的主题名，几个主题用中文逗号连，如「RocketMQ架构，顺序消息」「HashMap扩容，锁」，不要加「Java并发」这类章节前缀。
- 知识点：把「问的是什么」压成一个考点短语，一般 4～15 个字，像目录条目，不是答案。
  - 一道题通常只写 1 个知识点，题目本身包含几个明显不同的问法时最多拆 2～3 个。
  - 只有关键结论很短（不超过 8 个字）时才放进括号，如「为什么用NameServer（无状态+相互独立）」「@Transactional失效4个原因」；不要在括号里罗列步骤和细节。
- 去掉「请问」「是什么」「有哪些」「如何」这类虚词；英文术语保持原样。

示例：
RocketMQ架构，顺序消息：三特性/优势（异步/解耦/削峰）；核心组件；为什么用NameServer（无状态+相互独立）不用ZooKeeper（强一致）；Topic/队列/消费组关系；全局有序/分区有序；顺序消费一直失败怎么处理

Spring声明式事务：@Transactional如何生效（AOP+代理）；编程式/声明式事务；@Transactional失效4个原因；传播行为（REQUIRES_NEW和NESTED）`;

export class LLMError extends Error {
  override name = "LLMError";
}

export const llmUsage = { prompt: 0, completion: 0, calls: 0 };
export type FetchImpl = typeof fetch;

export interface ChatOptions {
  fetchImpl?: FetchImpl;
  signal?: AbortSignal;
  maxTokens?: number;
}

const endpoint = (base: string, path: string) => base.replace(/\/+$/, "") + path;

function options(input?: ChatOptions | AbortSignal | FetchImpl): ChatOptions {
  if (typeof input === "function") return { fetchImpl: input };
  return input && "aborted" in input ? { signal: input } : input ?? {};
}

async function requestChat(settings: LLMSettings, messages: readonly ChatMessage[], opts: ChatOptions) {
  if (!settings.baseUrl || !settings.model) throw new LLMError("请先在模型设置中填写接口地址和模型名");
  if (!settings.apiKey) throw new LLMError("请先在模型设置中填写 API Key");
  const ctrl = new AbortController();
  const cancel = () => ctrl.abort();
  const timer = setTimeout(cancel, 180_000);
  opts.signal?.addEventListener("abort", cancel, { once: true });
  if (opts.signal?.aborted) cancel();
  let response: Response;
  let text: string;
  try {
    response = await (opts.fetchImpl ?? fetch)(endpoint(settings.baseUrl, "/chat/completions"), {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${settings.apiKey}` },
      body: JSON.stringify({
        model: settings.model,
        messages,
        temperature: settings.temperature,
        ...(settings.jsonMode ? { response_format: { type: "json_object" } } : {}),
        ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
      }),
      signal: ctrl.signal,
    });
    text = await response.text();
  } catch (error) {
    if (opts.signal?.aborted) throw new LLMError("已取消");
    if (ctrl.signal.aborted) throw new LLMError("请求超时（180 秒）");
    throw new LLMError(`网络请求失败：${String(error)}。请检查接口地址及浏览器跨域访问设置。`);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", cancel);
  }
  if (!response.ok) {
    let message = text;
    try { message = JSON.parse(text)?.error?.message ?? text; } catch { /* Plain-text error. */ }
    throw new LLMError(`接口返回 ${response.status}：${String(message).slice(0, 300)}`);
  }
  let data: {
    model?: string;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  try { data = JSON.parse(text); } catch { throw new LLMError("接口没有返回合法的 JSON"); }
  llmUsage.calls++;
  llmUsage.prompt += data?.usage?.prompt_tokens ?? 0;
  llmUsage.completion += data?.usage?.completion_tokens ?? 0;
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new LLMError("接口返回里没有 message.content");
  return { content, model: data.model ?? settings.model, tokens: data.usage?.total_tokens };
}

export async function chat(settings: LLMSettings, messages: readonly ChatMessage[], input?: ChatOptions | AbortSignal | FetchImpl): Promise<string> {
  if (isMockLLM(settings)) return settings.jsonMode ? "{}" : "你好";
  return (await requestChat(settings, messages, options(input))).content;
}

export function extractJSON<T = unknown>(text: string): T {
  const trimmed = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try { return JSON.parse(trimmed) as T; } catch { /* The model may add prose around the object. */ }
  const start = trimmed.indexOf("{"), end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try { return JSON.parse(trimmed.slice(start, end + 1)) as T; } catch { /* Invalid embedded JSON. */ }
  }
  throw new LLMError("模型输出不是 JSON");
}

async function requestJSON<T>(settings: LLMSettings, messages: readonly ChatMessage[], opts: ChatOptions) {
  const first = await requestChat(settings, messages, opts);
  try {
    return { ...first, value: extractJSON<T>(first.content) };
  } catch (error) {
    if (!(error instanceof LLMError)) throw error;
    const retry = await requestChat(settings, [
      ...messages,
      { role: "assistant", content: first.content },
      { role: "user", content: "上面的输出无法解析为 JSON。请只输出一个合法的 JSON 对象，不要任何解释或代码块标记。" },
    ], opts);
    return { ...retry, value: extractJSON<T>(retry.content) };
  }
}

export async function chatJSON<T = unknown>(settings: LLMSettings, messages: readonly ChatMessage[], input?: ChatOptions | AbortSignal | FetchImpl): Promise<T> {
  if (isMockLLM(settings)) return extractJSON<T>("{}");
  return (await requestJSON<T>(settings, messages, options(input))).value;
}

export async function testLLMConnection(settings: LLMSettings, input?: ChatOptions | AbortSignal | FetchImpl): Promise<string> {
  if (isMockLLM(settings)) return "演示模式已启用";
  const opts = options(input);
  if (settings.baseUrl && settings.apiKey) {
    try {
      const response = await (opts.fetchImpl ?? fetch)(endpoint(settings.baseUrl, "/models"), {
        headers: { Authorization: `Bearer ${settings.apiKey}` }, signal: opts.signal ?? AbortSignal.timeout(15_000),
      });
      if (response.ok) {
        const data: { data?: Array<{ id?: string }> } = await response.json();
        const ids = data.data?.map(model => model.id).filter(Boolean) ?? [];
        if (ids.length) return `连接成功。可用模型：${ids.slice(0, 12).join("、")}${ids.length > 12 ? " 等" : ""}`;
      }
    } catch { /* Some providers only expose chat completions. */ }
  }
  const content = await chat({ ...settings, jsonMode: false }, [{ role: "user", content: "回复两个字：你好" }], opts);
  return `连接成功，模型回复：${content.slice(0, 40)}`;
}

interface GradeInput {
  title: string;
  points: readonly string[];
  answer: string;
  profile?: ProjectProfile;
  fetchImpl?: FetchImpl;
}

export async function gradeCardAnswer(settings: LLMSettings, { title, points, answer, profile, fetchImpl }: GradeInput): Promise<GradeResult> {
  if (!points.length || !answer.trim()) throw new LLMError("没有得分点或回答为空");
  if (isMockLLM(settings)) {
    return {
      points: points.map(point => {
        const hit = answer.toLowerCase().includes(point.toLowerCase());
        return { verdict: hit ? "hit" : "miss", evidence: hit ? point : "", reason: "演示模式按字面匹配" };
      }),
      corrections: [], summary: "演示判分", model: settings.model,
    };
  }
  const context = profile ? [
    "", "项目背景（供术语核对，仍只按得分点判分）：",
    JSON.stringify({
      name: profile.name, summary: profile.summary.slice(0, 700), techStack: profile.techStack.slice(0, 16),
      excludedTech: profile.excludedTech.slice(0, 16),
      coreFlows: profile.coreFlows.slice(0, 3).map(flow => ({ name: flow.name, detail: flow.detail.slice(0, 250) })),
    }),
  ] : [];
  const content = [
    `题目：${title}`, `得分点（共 ${points.length} 条）：`, ...points.map((point, i) => `${i + 1}. ${point}`),
    ...context, "", "用户的回答（语音识别或手打）：", answer.trim().slice(0, 6000),
  ].join("\n");
  type RawGrade = {
    points?: Array<{ i?: unknown; verdict?: string; evidence?: string; reason?: string }>;
    corrections?: GradeResult["corrections"];
    summary?: string;
  };
  const { value, model, tokens } = await requestJSON<RawGrade>({ ...settings, temperature: 0 }, [
    { role: "system", content: GRADE_SYSTEM }, { role: "user", content },
  ], { fetchImpl, maxTokens: 8000 });
  const byIndex = new Map((Array.isArray(value?.points) ? value.points : []).filter(p => p && typeof p === "object").map(p => [Number(p.i), p]));
  return {
    points: points.map((_, i) => {
      const p = byIndex.get(i + 1);
      const verdict = p?.verdict === "hit" || p?.verdict === "wrong" ? p.verdict : "miss";
      return { verdict, evidence: String(p?.evidence || ""), reason: String(p?.reason || "") };
    }),
    corrections: (Array.isArray(value?.corrections) ? value.corrections : [])
      .filter(c => c && typeof c === "object")
      .map(c => ({ from: String(c.from || ""), to: String(c.to || ""), why: String(c.why || "") })),
    summary: String(value?.summary || ""), model, tokens,
  };
}

export async function generateKnowledgeList(settings: LLMSettings, input: {
  label: string; items: readonly { id?: string; path: string; title: string; points?: readonly string[] }[]; fetchImpl?: FetchImpl;
}): Promise<{ text: string; model: string; tokens?: number }> {
  const items = input.items.slice(0, 120);
  if (!items.length) throw new LLMError("这段时间没有学过或复习过的题");
  if (isMockLLM(settings)) return { text: items.map(item => `${item.path}：${item.title}`).join("\n\n"), model: settings.model };
  const lines = items.flatMap(item => [
    `【${item.path}】${item.title}`, ...(item.points?.length ? ["  得分点：" + item.points.join("｜")] : []),
  ]);
  const content = (`范围：${input.label}，共 ${items.length} 道题。\n\n` + lines.join("\n")).slice(0, 24000);
  const result = await requestChat({ ...settings, jsonMode: false, temperature: 0 }, [
    { role: "system", content: KNOWLEDGE_SYSTEM }, { role: "user", content },
  ], { fetchImpl: input.fetchImpl, maxTokens: 16000 });
  const text = result.content.trim().replace(/^```\w*\n|\n```$/g, "").trim();
  if (!text) throw new LLMError("模型没有返回知识点清单，可以减少范围后重试");
  return { text, model: result.model, tokens: result.tokens };
}
