import { DEMO_DIARY_PROJECT, type DiaryCategory, type DiaryDayAnalysis, type DiaryDayOp, type DiaryProject, type DiaryWeeklyReport } from "../../core";
import { addDays, taskDays } from "./util";

// 未配置模型（或选择「演示模式」预设）时的规则模拟，让开源用户无需 Key 也能体验完整流程。

export const SAMPLE_DIARY: DiaryProject = DEMO_DIARY_PROJECT;

const STUDY = /复习|学习|面试|面经|题|代码|算法|项目|刷|八股|默写|口述|源码|课程|读书|笔记|论文|Java|Redis|MySQL|Rust|TS/i;
const WORK = /工作|会议|需求|上线|开发|测试|bug|周报|汇报|实习|加班|评审/i;
const HEALTH = /跑步|运动|健身|散步|睡|早起|作息|饮食|体重|骑行|游泳|瑜伽/;
const POSITIVE = /顺利|收获|清晰|开心|完成|进步|满意|轻松|搞定|高兴|不错|状态好|连续/g;
const NEGATIVE = /累|焦虑|不熟|失败|难受|烦|卡住|拖延|疲惫|沮丧|漏了|没做完|压力/g;

export function mockCategories(): Omit<DiaryCategory, "color">[] {
  return [
    { id: "study", name: "学习成长", mode: "bars", desc: "复习、刷题、读书、项目学习" },
    { id: "work", name: "工作事务", mode: "bars", desc: "实习、需求、会议与交付" },
    { id: "health", name: "健康作息", mode: "bars", desc: "运动、睡眠、饮食" },
    { id: "mood", name: "情绪状态", mode: "daily", desc: "当天整体感受",
      tags: [{ id: "good", name: "积极" }, { id: "calm", name: "平稳" }, { id: "low", name: "低落" }] },
  ];
}

function classify(project: DiaryProject, text: string): string | undefined {
  const bars = project.categories.filter(c => c.mode === "bars");
  const pick = (re: RegExp, hint: RegExp) => re.test(text) ? bars.find(c => hint.test(c.name + (c.desc ?? "") + c.id)) : undefined;
  return (pick(STUDY, /学|成长|study|learn/i) ?? pick(WORK, /工作|work|事务/i) ?? pick(HEALTH, /健康|运动|health|作息/i))?.id
    ?? (STUDY.test(text) || WORK.test(text) || HEALTH.test(text) ? bars[0]?.id : undefined);
}

export function mockDayAnalysis(project: DiaryProject, date: string): DiaryDayAnalysis {
  const entry = project.entries.find(e => e.date === date);
  const paras = entry?.paras ?? [];
  const text = paras.join("\n");
  const byCat = new Map<string, number[]>();
  paras.forEach((p, i) => {
    const cat = classify(project, p);
    if (cat) byCat.set(cat, [...(byCat.get(cat) ?? []), i]);
  });
  const ops: DiaryDayOp[] = [];
  for (const [cat, refs] of byCat) {
    const recent = project.tasks
      .filter(t => t.cat === cat)
      .map(t => ({ t, last: [...taskDays(t).keys()].filter(d => d < date).sort().at(-1) ?? "" }))
      .filter(x => x.last >= addDays(date, -14))
      .sort((a, b) => b.last.localeCompare(a.last))[0];
    if (recent) ops.push({ type: "continue", task: recent.t.id, paras: refs });
    else {
      const name = project.categories.find(c => c.id === cat)?.name ?? "日常";
      ops.push({ type: "new_task", cat, name: `${name}推进`, stage: date.slice(5).replace("-", "/") + " 起", paras: refs });
    }
  }
  const pos = text.match(POSITIVE)?.length ?? 0;
  const neg = text.match(NEGATIVE)?.length ?? 0;
  const mood = Math.max(1, Math.min(5, 3 + Math.sign(pos - neg) + (Math.abs(pos - neg) > 2 ? Math.sign(pos - neg) : 0)));
  const daily = project.categories.filter(c => c.mode === "daily" && c.tags?.length).map(c => {
    const tags = c.tags!;
    const tag = mood >= 4 ? tags[0] : mood <= 2 ? tags[tags.length - 1] : tags[Math.min(1, tags.length - 1)];
    return { cat: c.id, label: (paras[0] ?? "").replace(/\s/g, "").slice(0, 6) || tag.name, tag: tag.id, paras: paras.length ? [0] : [] };
  });
  return {
    date, ops, daily, mood,
    moodNote: mood >= 4 ? "状态不错" : mood <= 2 ? "有点低落" : "平稳",
    summary: (paras[0] ?? "").replace(/\s+/g, " ").slice(0, 40),
  };
}

export function mockWeekly(project: DiaryProject, week: string): Omit<DiaryWeeklyReport, "week" | "generatedAt"> {
  const end = addDays(week, 6);
  const entries = project.entries.filter(e => e.date >= week && e.date <= end);
  const moods = entries.map(e => project.days[e.date]?.mood).filter((m): m is number => typeof m === "number");
  const avg = moods.length ? moods.reduce((a, b) => a + b, 0) / moods.length : 0;
  return {
    title: `记录了 ${entries.length} 天`,
    summary: `本周写了 ${entries.length} 篇日记${avg ? `，平均心情 ${avg.toFixed(1)}` : ""}。（演示模式：规则生成）`,
    highlights: entries.slice(0, 3).map(e => project.days[e.date]?.summary || e.paras[0]?.slice(0, 30) || e.date),
    concerns: avg && avg < 3 ? ["情绪偏低，注意休息"] : [],
  };
}
