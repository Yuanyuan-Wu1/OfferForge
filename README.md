# OfferForge · 个人求职与成长工作台

> **Your GitHub Repo is Your Database.**
> 开源、本地优先、零后端费用的个人求职备战与成长工作台：融合**面经题库与间隔重复卡片复习**、**双轨面经导入**、**项目画像与分层项目精讲**、以及 **DiaryLens 成长日记时间轴**，电脑端与手机端 PWA 一套代码无冲突同步。

- **零服务器费用、数据 100% 私有**：你的题库、项目文档、项目画像和成长日记全部保存在**你自己的 GitHub 私有仓库**，以纯 Markdown / JSON 开放格式存储。
- **双端统一 PWA**：电脑宽屏三栏工作区 + 手机窄屏底栏独立 App（Safari「添加到主屏幕」即独立图标），支持 IndexedDB 离线缓存与离线刷卡。
- **BYOK（自带大模型 Key）**：浏览器直连 DeepSeek / Kimi / 通义千问 / OpenAI 兼容接口（默认 `deepseek-flash`），Key 仅保存在你的设备本地。
- **零运行时依赖**：前端纯 TypeScript 5 + Vite 6（无重型 UI 框架）；可选桌面本地伴侣纯 Python 标准库（零 `pip install`）。

---

## 核心功能

| 模块 | 能力说明 |
|---|---|
| **题库与间隔重复卡片** | 按知识点树、状态（`✅ 🟡 ❌ ⏳ ⏸ 📝`）、高频度筛选与搜索；艾宾浩斯间隔排期（1/2/4/7/15/30/60 天）；支持 `⏳` 新题首刷牌组、逐条得分点命中率统计、浏览器直连 DeepSeek AI 判分与语音输入；提交复习时只合并目标题目的 `- 复习：` 与 `- 状态：`，保留 BOM/CRLF 且自动处理并发冲突。 |
| **双轨面经导入** | **Track A（推荐 · 深度伴学）**：一键导出标准规范 + 个人项目画像，配合 Claude 客户端/Claude Code 边聊边答边入库。<br>**Track B（应用内一键导入）**：粘贴面经纯文本 → DeepSeek 两阶段去重拆题与生成答案/得分点 → 人工审阅确认 → 代码确定性写入（状态 `⏳`）+ 一键撤销。 |
| **项目画像中心** | 维护多份紧凑项目画像（含真实技术栈白名单 + `excludedTech` 明确未用技术黑名单），支持**复制指令让本地 AI 读源码后粘贴**或**填开源项目 GitHub URL 由 DeepSeek 自动两步采样分析**；一次配置，在 Track A、Track B 与卡片 AI 判分三处自动复用。 |
| **项目文档与交互精讲** | 支持分层项目文档（大纲自测 / 口述版 / 走读细节 / 考核记录）、图集展示与独立交互精讲 HTML，电脑端与手机端均可浏览。 |
| **DiaryLens 成长日记** | 内置完整 DiaryLens 模块（时间轴 / 统计 / 热力日历 / 状态曲线 / 周报 / 日记列表），共享统一 LLM 与主题，支持一键插入**「今日 OfferForge 学习摘要」**并通过日期级合并引擎跨端同步至私有库。 |
| **可选桌面本地伴侣** | 90% 用户直接开网页填 GitHub Token 即可零安装使用；深度用户可在电脑运行 `server.py` / `launcher.pyw`，额外获得本地磁盘热重载、修改 `.md` 防抖自动 `git push`、启动自动 `git pull`、退出自动刷盘与阿里云百炼流式语音识别。 |

---

## 快速开始

### 方式 A：纯网页 / 手机 PWA（零安装，推荐）

1. **打开托管好的 OfferForge 网页**（首次打开自动进入内置 **Demo 演示模式**，3 秒即可体验题库、卡片、项目、DiaryLens 与导入）。
2. **创建私有数据仓库**：在 GitHub 新建一个私有仓库（例如 `myNotes`）。
3. **生成最小权限 Token**：GitHub → Settings → Developer settings → **Fine-grained personal access tokens** → 只授权给该私有仓库，权限仅开启 **Contents: Read and write**。
4. **应用内绑定与一键初始化**：进入 **「设置」→「存储与同步」**，切换为 **GitHub 私有仓库**，填入 `owner/repo`、分支（默认 `main`）和 Token：
   - 全新空仓库：点击 **「一键初始化空私有仓库」** 自动生成标准目录骨架；
   - 已有题库仓库：直接点 **「测试连接」** 即可自动识别 `questions/knowledge.md`、`真题/真题-按知识点.md` 或 `题库/面经/真题-按知识点.md`。
5. **配置大模型（可选）**：在 **「设置」→「模型配置」** 填入你的 DeepSeek（或其他 OpenAI 兼容）API Key，手机与电脑立即解锁卡片 AI 判分、Track B 导题、GitHub URL 项目分析与 DiaryLens 日记分析。
6. **iPhone 添加到主屏幕**：Safari 打开网址 → 底部「分享」→ **「添加到主屏幕」**。

### 方式 B：自行免费部署到 Cloudflare Pages

1. Fork 或推送本仓库到你的 GitHub（`OfferForge`）。
2. 登录 Cloudflare Dashboard → **Workers & Pages** → **Create** → **Pages** → 连接你的仓库：
   - **Build command**：`npm run build`
   - **Build output directory**：`dist`
3. 点击部署即可获得免费 HTTPS 域名，推送到 `main` 自动更新。

### 方式 C：可选桌面本地伴侣（本地文件热重载 + 自动 Git 同步）

适合习惯用 Claude Code / Obsidian 直接编辑本地 Markdown 的用户：

```powershell
# 1. 构建前端产物（dist/）
npm install
npm run build

# 2. 复制配置模板并按需修改本地知识库目录
copy config.example.json config.json
copy projects.example.json projects.json

# 3. 启动本地伴侣服务
python server.py --open
```

Windows 桌面一键快捷方式（无黑窗 + 任务栏图标合并 + 启动拉取 + 退出自动 push）：

```powershell
powershell -ExecutionPolicy Bypass -File tools\make_shortcuts.ps1
```

---

## 私有知识库目录规范

一键初始化生成的标准目录结构（已有自定义目录可通过根目录 `workspace.json` 的 `paths` 字段自由映射）：

```text
<your-private-repo>/
├── workspace.json          # 工作台配置（模块开关、路径映射、相对路径项目清单）
├── profile/
│   └── projects.json       # 项目画像（白名单技术栈 + excludedTech 黑名单）
├── questions/              # 题库 Markdown（Markdown 是唯一数据源）
│   ├── knowledge.md        # 题目、得分点、答案、状态与复习记录
│   └── posts.md            # 按帖子索引
├── projects/               # 项目分层文档与交互精讲 HTML
├── diary/
│   └── lens-state.json     # DiaryLens 时间轴、分类、任务、情绪与周报
└── meta/
    └── activity.json       # 跨端学习活动日志
```

在 `workspace.json` 中可以通过 `library.root` 指定整个知识库目录，例如 `题库` 或 `library`。OfferForge 会递归发现目录下的 Markdown。`paths.knowledge` 和 `paths.posts` 仍是面经导入的默认目标。旧仓库会从 `paths.knowledge` 推导目录。

`library.reviewRules` 按根目录内的相对路径设置复习范围，文件规则优先，其次是最近的上级目录规则。没有匹配规则时，题库默认计入复习，普通文档使用 `library.defaultReviewable`（默认 `false`）。可在「知识库目录」切换复习范围或恢复继承，也可在目录和笔记阅读器中缓存整目录供离线阅读。

---

## 本地开发与测试

```powershell
# 开发模式（Vite 热更新，自动代理 /api 到本地伴侣 8765）
npm run dev

# 类型检查与生产构建
npm run typecheck
npm run build

# 运行前端核心引擎 Vitest 单测
npm test

# 运行本地伴侣与 Git 同步 Python 单测
python -m unittest discover -s tests -p "test_git_sync.py" -v
```

---

## Markdown 题库格式约定

```markdown
## 1. 后端                 ← 大类
### 1.4 Redis              ← 小类
#### 链：缓存与数据库一致性  ← 追问链（可选）

<a id="真题-Redis-01"></a>
##### 真题-Redis-01 题干
- 来源：2026-11-20 某厂一面（出现 1 次）
- 原问法：问法 A／问法 B          ← 可选
- 状态：✅ | 🟡 | ❌ | ⏳ | ⏸ | 📝
- 复习：2026-12-01 3/4，漏：② …   ← 可多行，每次复习追加一行
- 得分点（4）：要点 1｜要点 2｜…   ← 可选
- 答案：……（之后直到下一题的内容都算答案）
```
