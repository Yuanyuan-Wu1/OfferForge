<div align="center">

<img src="assets/logo.svg" alt="OfferForge logo" width="120" height="120">

# OfferForge

**把面经、八股、项目和每天的成长，锻造成拿得到 Offer 的肌肉记忆。**

简体中文 · [English](README.en.md)

<p>
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white">
  <img alt="Vite" src="https://img.shields.io/badge/Vite-6-646CFF?style=flat-square&logo=vite&logoColor=white">
  <img alt="PWA" src="https://img.shields.io/badge/PWA-offline_ready-5A0FC8?style=flat-square&logo=pwa&logoColor=white">
  <img alt="No UI framework" src="https://img.shields.io/badge/UI_framework-none-8a94a6?style=flat-square">
  <img alt="Python" src="https://img.shields.io/badge/Python-stdlib_only-3776AB?style=flat-square&logo=python&logoColor=white">
</p>
<p>
  <img alt="Storage" src="https://img.shields.io/badge/storage-your_private_GitHub_repo-181717?style=flat-square&logo=github&logoColor=white">
  <img alt="BYOK" src="https://img.shields.io/badge/LLM-BYOK_·_DeepSeek_default-4D6BFE?style=flat-square">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-yellow?style=flat-square"></a>
  <img alt="Tests" src="https://img.shields.io/badge/tests-36_vitest_·_23_unittest-2ea44f?style=flat-square">
</p>

[亮点](#-亮点) ·
[功能导览](#-功能导览) ·
[手机端](#-手机端) ·
[快速开始](#-快速开始) ·
[添加题目与笔记](#-添加题目与笔记) ·
[常见问题](#-常见问题) ·
[数据怎么存](#-数据怎么存) ·
[本地开发](#-本地开发) ·
[许可证](#-许可证)

<br>

<a href="https://offerlib.pages.dev/promo"><img src="docs/promo/preview.webp" alt="OfferForge 推广动画预览，点击观看完整视频" width="100%"></a>

<sub><a href="https://offerlib.pages.dev/promo">▶ 观看完整视频（50 秒，有配乐）</a></sub>

<br><br>

<img src="docs/screenshots/hero.webp" alt="OfferForge 电脑端三栏题库与手机端卡片复习" width="100%">

<sub>电脑端是三栏工作台，手机端是底部导航的独立 App。两端是同一套代码，数据都在你自己的 GitHub 私有仓库里。</sub>

</div>

---

## 📖 简介

求职准备通常散落在好几个地方：面经收藏在小红书和牛客，八股写在 Markdown，项目文档在另一个文件夹，复习进度记在脑子里，每天学了什么也没有地方回看。

OfferForge 把这些放进一个工作台：

- **面经进来**：粘贴一篇面经，AI 拆成去重后的真题，你审阅后写入题库。
- **题目练熟**：按间隔重复安排每天的卡片，作答后 AI 逐条对照得分点判分。
- **项目讲透**：项目文档按「大纲 → 口述 → 走读 → 考核」分层组织，面试前可以快速过一遍。
- **成长看得见**：DiaryLens 日记把每天的学习记录变成时间轴、统计和周报。

所有数据都是 Markdown 和 JSON，存放在**你自己的 GitHub 私有仓库**。OfferForge 不需要服务器，也不收集任何数据。

## ✨ 亮点

- **🗂️ Markdown 是唯一数据源。** 题目、得分点、答案、状态和每一次复习记录都写在 `.md` 里。你可以用 Obsidian、VS Code 或 Claude Code 直接编辑，OfferForge 读到的就是你写的内容。
- **🔁 间隔重复 + 得分点判分。** 艾宾浩斯式排期（1 / 2 / 4 / 7 / 15 / 30 / 60 天），全中升一档，得分不到一半从 1 天重新开始。每道题拆成若干得分点，记录每个点的历史命中率，帮你找到总是漏掉的那一条。
- **🤖 AI 判分，人工拍板。** 写下或说出你的回答，大模型逐条判断「答出 / 漏 / 错」并给出理由。最终结果由你点按确认，AI 判错了改一下再提交。
- **📥 双轨面经导入。** Track A 导出题库规范和项目画像，配合 Claude 等对话客户端边聊边整理；Track B 在应用内粘贴原文，由 AI 两阶段拆题去重、生成答案与得分点，审阅后确定性写入，支持一键撤销。
- **🧑‍💻 项目画像防胡编。** 为每个项目记录真实使用的技术栈，并用 `excludedTech` 列出明确没用过的技术。导入题目、生成答案和 AI 判分时都会参考画像，避免 AI 给你的项目编造不存在的技术细节。
- **📱 一套代码，两种体验。** 宽屏是三栏工作区，窄屏是底部导航的独立 App。可以通过 Safari「添加到主屏幕」安装成 PWA，题库缓存在 IndexedDB，没网也能刷卡。
- **🔀 多端同步不冲突。** 提交复习时只合并目标题目的 `- 复习：` 和 `- 状态：` 两行，保留原文件的 BOM 和 CRLF。日记按日期合并，活动日志按事件合并，手机和电脑可以同时使用。
- **🔑 BYOK，Key 留在本机。** 内置 DeepSeek（默认 `deepseek-flash`）、Kimi、通义千问、OpenAI 和任意 OpenAI 兼容接口。浏览器直连模型服务，Key 只保存在当前设备。
- **🪶 几乎零依赖。** 前端是纯 TypeScript + Vite，没有 UI 框架；可选的桌面本地伴侣只用 Python 标准库，不需要 `pip install`。

## 🧭 功能导览

### 题库：三栏浏览与精准筛选

<img src="docs/screenshots/library.webp" alt="题库三栏：左侧知识库目录与分类，中间题目列表与筛选，右侧题目详情、得分点命中率与复习历史" width="100%">

- **左栏**是知识库目录和题目分类树。整个目录下的 Markdown 都会被递归发现，可以按目录或单个文件设置「计入复习 / 仅阅读」，规则向下继承。
- **中栏**支持全文搜索（按 <kbd>/</kbd> 或 <kbd>Ctrl</kbd>+<kbd>K</kbd> 唤起），可以按状态（❌ 🟡 ⏳ ⏸ ✅ 📝）、高频题和背诵模式筛选。筛选出的列表可以一键「做成卡片」。
- **右栏**是题目详情：每个得分点的历史命中率、完整答案、出处面经、原始问法和逐次复习记录。可以单题练习，也可以切到背诵模式先遮住答案。
- 笔记类文档有独立的阅读器，支持相对链接跳转，也能整目录缓存供离线阅读。

### 卡片复习：说出来，再让 AI 对照得分点

<img src="docs/screenshots/cards.webp" alt="卡片复习：作答后 AI 按得分点逐条判断答出、漏、错，底部显示得分并提交" width="100%">

1. 卡片首页给出「今日牌组」「首刷牌组」和未来 7 天的到期分布。
2. 每张卡片先展示题干。你可以打字，也可以用语音输入（本地伴侣模式下接入阿里云百炼实时识别）。
3. 点击 **AI 判分**（或 <kbd>Ctrl</kbd>+<kbd>Enter</kbd>），模型逐条对照得分点，给出「答出 / 漏 / 错」和简短理由。
4. 你可以手动修正每一条，确认后提交。复习记录以一行 `- 复习：2026-12-01 2/3，漏：③ …` 追加到 Markdown，下次复习日期随之更新。

不想用 AI 也可以直接翻面自评，<kbd>Space</kbd> 翻面，<kbd>Enter</kbd> 提交。

### 面经导入：粘贴原文，审阅后入库

<img src="docs/screenshots/import.webp" alt="Track B 导入：左侧粘贴面经原文，右侧审核抽屉列出已有题与新题，可修改小节与追问链后写入" width="100%">

- **Track B（应用内）**：粘贴面经原文，选择要结合的项目画像，点击「拆题去重」。AI 先把原文拆成独立问题，并与题库中已有题目比对：重复的题只给出现次数加一，新题进入审核抽屉，你可以修改标题、归属小节和追问链。确认后 AI 生成答案与得分点，代码确定性写入题库，新题状态为 ⏳ 待首刷。写错了可以一键撤销。
- **Track A（深度伴学）**：一键复制题库格式规范和你的项目画像，粘贴到 Claude 等对话客户端，一边模拟面试一边整理入库，适合需要深挖的面经。

### 项目深挖：分层文档，面试前快速过一遍

每个项目可以配置多层文档：**链路大纲**用于自测，**口述版**用于背诵，**实现走读**记录代码细节，**考核记录**追踪模拟面试结果。章节、图集和独立的交互式精讲 HTML 都能在电脑和手机上浏览。

**项目画像**是一份紧凑的项目描述，包含真实技术栈白名单和 `excludedTech` 黑名单。你可以复制一段指令让本地 AI 读源码生成画像，也可以填入开源项目的 GitHub 地址，让模型分两步采样分析。画像配置一次，导入、生成答案和判分三处都会复用。

### DiaryLens 成长日记：把每天的努力变成曲线

<img src="docs/screenshots/diary-stats.webp" alt="DiaryLens 统计视图：日记天数、总字数、平均心情、最长连续、分类活跃天数与写作习惯" width="100%">

内置完整的 [DiaryLens](https://github.com/zaughterCoding/DiaryLens) 模块，包含时间轴、统计、热力日历、状态曲线、周报和日记列表六个视图。写完日记后，AI 会提取任务、习惯和心情，并按你的分类归档。

点击「插入今日学习摘要」，当天的复习题数、全中数和首刷数会自动写进日记。日记按日期合并同步，手机上写的和电脑上写的不会互相覆盖。

### 设置：六套主题，三种存储模式

<details>
<summary><b>浅色主题预览</b></summary>
<br>
<img src="docs/screenshots/library-light.webp" alt="浅色主题下的题库视图" width="100%">
</details>

- **主题**：深色、海军蓝、浅色、线框浅色、线框深色、街区霓虹，以及跟随系统。字号可以整体缩放。
- **存储**：演示数据（开箱即用）、GitHub 私有仓库（推荐，手机电脑都能用）、本地伴侣（直接读写电脑上的知识库目录）。
- **模型**：选择预设或填写任意 OpenAI 兼容接口，可以一键测试连接。

## 📱 手机端

<img src="docs/screenshots/mobile.webp" alt="手机端：题库列表、卡片判分、DiaryLens 统计" width="100%">

在窄屏上，OfferForge 自动切换为底部导航布局，按钮尺寸适合拇指点按，并适配 iPhone 安全区。用 Safari 打开后选择「分享 → 添加到主屏幕」（Android 用 Chrome「安装应用」），就会得到一个独立图标的 App。安装步骤见[快速开始](#-快速开始)。

通勤路上刷几张卡，回到电脑前就能看到同一份复习记录。

## 🚀 快速开始

推荐的用法是**手机和电脑各一个入口，共用一个 GitHub 私有仓库**：

- **手机（以及任何浏览器）**：打开网页版（用现成的或自己部署），通过 GitHub API 直接读写私有仓库，可以添加到主屏幕当 App 用。
- **电脑**：运行本地伴侣，直接读写私有仓库的本地克隆。改动会自动 `commit` 和 `push`，启动时和运行期间也会自动 `pull` 手机端的复习记录。

下面四步做完，两端看到的就是同一份题库、复习记录和日记。只想用其中一端的话，看本节末尾的说明。

### 准备

| 用途 | 需要 |
|---|---|
| 网页版 + 手机 | GitHub 账号；选择自己部署时，还需要 Cloudflare Pages（或 GitHub Pages、Vercel 等任意静态托管） |
| 电脑端本地伴侣 | [Node.js](https://nodejs.org/) 18+、[Python](https://www.python.org/) 3.9+、[Git](https://git-scm.com/)；Windows 体验最完整（无黑窗启动、Edge 应用窗口），macOS / Linux 可直接用 `python server.py --open` |
| AI 功能（可选） | DeepSeek 或任意 OpenAI 兼容接口的 API Key；语音作答需要阿里云百炼 API Key（仅电脑端） |

### 第 1 步：选择网页版（二选一）

| | 方式 A：直接用现成网站 | 方式 B：自己部署 |
|---|---|---|
| 适合 | 不改代码，想马上开始 | 想改代码，或不想把令牌填进别人维护的网站 |
| 要做的 | 打开网址 | Fork 仓库，在 Cloudflare 部署一次 |
| 版本更新 | 自动跟随本仓库 | 自己决定什么时候更新 |

两种方式的功能和后续步骤完全相同，数据都存在你自己的 GitHub 私有仓库里。

#### 方式 A：直接用现成网站

打开 **[offerlib.pages.dev](https://offerlib.pages.dev)**，看到「正在体验演示数据」的横幅就可以了，直接进入[第 2 步](#第-2-步创建私有数据仓库并连接)。

> [!IMPORTANT]
> 这个网站没有后端。令牌和 API Key 只保存在你的浏览器里，笔记由浏览器直接读写 GitHub，AI 请求直接发给你选择的模型服务商，都不经过本站。但网页代码由本项目维护者发布，使用它就意味着信任维护者。请务必让令牌**只授权笔记仓库这一个仓库**；介意的话请选方式 B。
>
> 网站由个人维护，不保证一直可用。你的笔记在自己的仓库里，不受影响；换网址后重新填写设置即可。

#### 方式 B：自己部署

OfferForge 是纯静态站点，可以免费部署。以 Cloudflare Pages 为例：

1. [Fork 本仓库](https://github.com/zaughterCoding/OfferForge/fork)到你的 GitHub 账号。
2. 打开 [Cloudflare Dashboard](https://dash.cloudflare.com/) → **Workers & Pages** → **Create application**，在页面底部选择继续使用 **Pages**（**Get started** 或 **Continue to Pages**）→ **Import an existing Git repository**。
3. 选择 GitHub 并授权，选中你 Fork 的 `OfferForge` → **Begin setup**。
4. 按下表填写，其余保持默认，点击 **Save and Deploy**：

   | 字段 | 填写 |
   |---|---|
   | Framework preset | `None` |
   | Build command | `npm run build` |
   | Build output directory | `dist` |

完成后会得到一个 `https://<项目名>.pages.dev` 地址。打开它，看到「正在体验演示数据」的横幅就说明部署成功，可以先用示例数据体验全部功能。

### 第 2 步：创建私有数据仓库并连接

你的题库、笔记和日记都存在这个仓库里，与 OfferForge 的代码仓库是分开的。

**2.1 新建仓库**：打开 [github.com/new](https://github.com/new)，仓库名填 `myNotes`（可自定），选择 **Private**，不要勾选 README，点击 **Create repository**。

**2.2 生成访问令牌**：打开[这个预填好的链接](<https://github.com/settings/personal-access-tokens/new?name=OfferForge&description=OfferForge+notes+sync&contents=write&expires_in=366>)（名称、366 天有效期和 Contents 写权限已填好），然后：

1. **Repository access** 选 **Only select repositories**，勾选刚建的 `myNotes`。
2. 确认 **Permissions** 里有 **Contents: Read and write**。
3. 点击 **Generate token**，立刻复制 `github_pat_…`，关闭页面后就看不到了。第 3 步手机上还要用一次，可以先存进密码管理器。

> [!IMPORTANT]
> 令牌会过期，自己手动创建时 GitHub 默认只给 30 天。过期后同步会报 `GitHub 401`，重新生成一个填进设置即可，数据不受影响。

**2.3 在网页版里连接**：打开第 1 步的地址 → 左下角 **设置** → **存储与同步**，按图中编号操作：

<img src="docs/screenshots/setup/connect-github.webp" alt="存储与同步设置，编号标出连接 GitHub 私有仓库的七个步骤" width="100%">

1. 选择 **GitHub 私有仓库**。
2. 填写仓库 `你的用户名/myNotes`，分支填 `main`。
3. 粘贴访问令牌。
4. **勾选「在本机记住令牌」**。默认不勾选，关掉浏览器或 App 后就要重新填写；公用电脑请不要勾选。
5. 点击 **测试连接**，空仓库会显示「GitHub 仓库为空，可以初始化工作区」。
6. 点击 **一键初始化空私有仓库** 并确认，会创建 6 个文件（见[数据怎么存](#-数据怎么存)）。仓库里已有题库时跳过这一步，常见路径会自动识别。
7. 点击 **保存并连接**。左上角的「演示模式」变成 **GitHub**，就连接好了。

**2.4 配置模型（可选）**：AI 判分、面经导入、项目分析和日记分析需要一个模型 API Key，例如在 [DeepSeek 开放平台](https://platform.deepseek.com/api_keys)创建。不配置也能刷卡，自己对照得分点打分。

<img src="docs/screenshots/setup/model.webp" alt="模型配置，编号标出选择预设、填写 API Key、测试和保存" width="100%">

1. 选择预设。用其他 OpenAI 兼容接口时选「自定义」，再填接口地址和模型名。
2. 填写 API Key。
3. 点击 **测试模型连接**。
4. 点击 **保存模型配置**。

### 第 3 步：手机安装

1. 用手机浏览器打开第 1 步的网页地址。
2. 安装成 App：
   - **iPhone**：必须用 Safari，点「分享」→「添加到主屏幕」。
   - **Android**：用 Chrome，点右上角菜单 →「添加到主屏幕」或「安装应用」。
3. **从主屏幕图标打开**，进入底部的 **设置**，像 2.3 那样填写同一个仓库和令牌，**勾选「在本机记住令牌」**，直接点 **保存并连接**（不用再初始化）。需要 AI 判分的话，再填一次模型 Key。

<img src="docs/screenshots/setup/phone.webp" alt="手机端：填写仓库与令牌、同步后的题库、开始首刷" width="100%">

<sub>从左到右：填写仓库和令牌 → 同步后看到同一份题库 → 在「卡片」里开始刷题。</sub>

> [!TIP]
> 令牌和 API Key 只保存在当前浏览器里，不会随仓库同步，所以**每台设备、每个浏览器都要填一次**。iPhone 上主屏幕 App 和 Safari 的数据是分开的，请先添加到主屏幕，再填写设置。

### 第 4 步：电脑端本地伴侣

> [!NOTE]
> 请先完成第 2 步的「一键初始化」再克隆数据仓库，否则克隆下来是空的，启动时会提示找不到 `knowledge.md`。

本地伴侣在第 1 步网页版的基础上额外提供：直接读写本地 Markdown（用编辑器或 Claude Code 改完，点网页右上角的同步按钮即可看到）、改动后防抖自动 `git commit` / `git push`、日记和活动日志冲突自动合并，以及阿里云百炼流式语音识别。

```powershell
# 1. 下载并构建 OfferForge
git clone https://github.com/zaughterCoding/OfferForge.git    # 要改代码的话，换成你 Fork 的地址
cd OfferForge
npm install
npm run build

# 2. 把第 2 步的私有数据仓库克隆到 notes 目录（notes/ 已在 .gitignore 中）
git clone https://github.com/<你的用户名>/myNotes.git notes

# 3. 复制配置
copy config.example.json config.json
copy secrets.example.json secrets.json    # 可选：DeepSeek / 百炼 Key，也可以稍后在网页「模型配置」里填

# 4. 启动
python server.py --open
```

`config.example.json` 默认就指向 `notes/`：`repoDir` 是数据仓库根目录，`notesDir` + `knowledgeFile` 是题库文件（`notes/questions/knowledge.md`）。如果你的数据仓库放在别处，或者题库路径不同，改这几个字段即可（支持绝对路径）。

请确认在 `notes` 目录里执行 `git push` 不需要手动输入密码（Git for Windows 自带的 Git Credential Manager 或 SSH key 都可以），否则自动推送会失败。

启动成功后，终端会显示 `OfferForge 已启动：http://127.0.0.1:8790/`，浏览器自动打开，左上角显示 **本地伴侣**。存储方式会自动识别，不需要再填 GitHub Token。用完在终端按 <kbd>Ctrl</kbd>+<kbd>C</kbd> 停止。模型配置（含 API Key）会写进本目录的 `secrets.json`（不进 git），换端口、换浏览器后自动读回。

Windows 用户可以生成快捷方式（项目目录和开始菜单各一个，另有一个「停止 OfferForge」）。启动时不弹黑窗，用 Edge 应用窗口打开（没装 Edge 时用默认浏览器），窗口和固定到任务栏的图标合并成一个按钮：

```powershell
powershell -ExecutionPolicy Bypass -File tools\make_shortcuts.ps1
```

<details>
<summary><b>以后怎么更新 OfferForge</b></summary>

- **网页版和手机**：用现成网站的话不用管，会自动更新。自己部署的，在你 Fork 的仓库页面点 **Sync fork** → **Update branch**，Cloudflare 会自动重新部署。
- **电脑端**：在 `OfferForge` 目录运行（克隆的是自己的 Fork 时，先点 Sync fork）：

```powershell
git pull
npm install
npm run build
```

然后重启本地伴侣。你的 `notes/`、`config.json` 和 `secrets.json` 不受影响。

</details>

<details>
<summary><b>两端是怎么同步的</b></summary>

- **电脑上改**：网页里提交复习、导入面经，或者直接用编辑器改 `.md`，本地伴侣会在几秒的防抖后自动 `commit` 并 `push` 到私有仓库；关闭前会再推送一次。
- **手机上改**：提交复习时直接通过 GitHub API 写入私有仓库。
- **电脑拉取手机的改动**：本地伴侣启动时 `pull` 一次，运行期间每 5 分钟检查一次远端（`sync.remotePollSeconds`）。
- **看到对方的最新内容**：打开应用时会自动加载；已经开着的页面，点右上角的同步按钮。
- 复习记录只合并目标题目的 `- 复习：` 和 `- 状态：` 两行，日记按日期合并，活动日志按事件合并，两端同时使用也不会互相覆盖。
- `sync.checkAppUpdate` 开启时，快捷方式启动会顺便检查 OfferForge 程序本身有没有新提交，并在本地没有改动时自动快进更新。

</details>

<details>
<summary><b>已经有本地 Markdown 题库？</b></summary>

把 `config.json` 的 `notesDir` 指向题库所在目录、`knowledgeFile` / `postsFile` 填题库文件名，然后用下面的脚本把这个目录初始化成 Git 仓库并推到一个新的 GitHub 私有仓库（需要 [GitHub CLI](https://cli.github.com/) 已登录）：

```powershell
powershell -ExecutionPolicy Bypass -File tools\setup_notes_sync.ps1 -GitHubRepo <你的用户名>/myNotes
```

已经建好远端仓库的话，改用 `-RemoteUrl https://github.com/<你的用户名>/myNotes.git`。之后在网页版的 **设置 → 存储与同步** 填这个仓库，点 **测试连接** 即可。

</details>

<details>
<summary><b>只用其中一端</b></summary>

- **只用网页版 / 手机**：做完第 1–3 步即可，不需要 Node、Python 和本地伴侣。
- **只用电脑、不要 GitHub**：做第 4 步，但跳过克隆数据仓库：新建 `notes/questions/` 目录，放两个空文件 `knowledge.md` 和 `posts.md`，并把 `config.json` 里的 `sync.enabled` 改成 `false`。
- **不想自己部署**：手机用第 1 步方式 A 的现成网站，电脑端做第 4 步，两端照样同步。

</details>

## 📝 添加题目与笔记

新建的题库是空的。有三种方式把内容放进去，可以混用：

| 你手上有 | 用这个方式 | 需要模型 Key |
|---|---|---|
| 一篇面经原文 | [方式一：在应用里导入](#方式一在应用里导入面经) | 是 |
| 很长的面经，想边聊边整理 | [方式二：让 Claude Code 等工具整理](#方式二让-claude-code-等工具整理) | 否 |
| 自己写的题目、八股笔记 | [方式三：直接放 Markdown 文件](#方式三直接放-markdown-文件) | 否 |

### 方式一：在应用里导入面经

打开 **导入** → **Track B · 应用内导入**：

<img src="docs/screenshots/setup/import-1-paste.webp" alt="导入第一步：填写标题、粘贴面经原文、点击拆题去重" width="100%">

1. 填写帖子标题，例如「某厂后端二面」。
2. 粘贴面经原文，每行一个问题效果最好。
3. 点击 **DeepSeek 拆题去重**（使用你在设置里配置的模型）。

拆题完成后会打开审核抽屉：

<img src="docs/screenshots/setup/import-2-review.webp" alt="导入第二步：在审核抽屉里勾选新题、修改题干和小节、写入题库" width="100%">

4. 取消勾选不想要的题。
5. 修改题干。
6. 填写所属小节（例如 `1.4 Redis`），需要时填写追问链。
7. 点击 **生成答案并写入题库**。

写入后，到 **卡片 → 新题首刷** 就能开始练。导错了可以在导入页点 **撤销本次导入**；它会把题库恢复到导入前，之后产生的复习记录也会一起回退，所以请尽早撤销。

### 方式二：让 Claude Code 等工具整理

1. 打开 **导入** → **Track A · Claude 伴学**，点击 **复制伴学规范与项目画像**。
2. 在能修改你数据仓库的 AI 工具（例如 Claude Code）里打开仓库目录，电脑端就是 `notes/`。
3. 把规范和面经原文一起发给它，让它写入题库。
4. 回到 OfferForge，点右上角的同步按钮。

### 方式三：直接放 Markdown 文件

所有内容都放在数据仓库的 `questions/` 目录里，这个目录就是应用里的「知识库目录」。放在它外面的文件不会显示。

**文件放进去的办法**

- **电脑**：把 `.md` 文件复制到 `notes/questions/`，可以建子文件夹。本地伴侣会自动提交并推送。
- **手机或没有装本地伴侣**：在 GitHub 打开你的 `myNotes` 仓库 → 进入 `questions` → **Add file** → **Upload files** → 拖入文件 → **Commit changes**。

放好后点应用右上角的同步按钮。只识别 UTF-8 编码的 `.md` 文件，Word 和 PDF 需要先转成 Markdown；笔记里的图片目前不会直接显示。

**普通笔记**：任意 Markdown 都可以，在题库里阅读和搜索，不会变成卡片。

**能刷的题目**：按下面的格式写进 `questions/knowledge.md`，可以直接复制这道题再改：

```markdown
## 1. 后端

### 1.4 Redis

<a id="真题-Redis-01"></a>
##### 真题-Redis-01 Redis 的 RDB 和 AOF 怎么选？
- 来源：2026-12-20 自己整理（出现 1 次）
- 状态：⏳
- 得分点（3）：RDB 是定时快照，恢复快｜AOF 追加写命令，丢失少｜生产环境通常两者同开
- 答案：RDB 按时间点生成快照，文件小、恢复快，但会丢失最后一次快照之后的数据。
  AOF 记录每条写命令，默认每秒刷盘，最多丢约 1 秒数据，但文件更大、恢复更慢。
```

- `题号` 在全库唯一，`<a id>` 和五级标题里的题号要一致。
- 得分点之间用全角竖线 `｜` 分隔。没有得分点的题不能做成卡片。
- `答案` 必须是最后一个字段，写在它后面的内容都会算作答案。
- `状态` 写 `⏳`，题目就会出现在「新题首刷」里。

完整字段见[题库 Markdown 格式](#-数据怎么存)。题多了可以拆成多个文件，新文件默认是「仅读」，需要手动切换：

<img src="docs/screenshots/setup/library.webp" alt="题库页：编号标出复习和仅读标签，以及新加入的题目" width="100%">

1. **🃏 复习**：里面的题目会进入卡片和复习排期。
2. **📖 仅读**：只能阅读和搜索。点一下标签就能切换，文件夹的设置对里面的文件都生效。
3. 刚放进去的题目，点开可以看到得分点和答案。

### 添加项目文档

「项目」页需要先登记才会显示内容：

1. 在数据仓库新建 `projects/my-project/`，放入 `outline.md`、`walkthrough.md`、`exams.md`。每个文件用 `## 1. 核心链路` 这样的二级标题分章，编号与下面的 `key` 对应。
2. 编辑仓库根目录的 `workspace.json`，把 `"projects": []` 换成：

```json
"projects": [{
  "id": "my-project",
  "name": "我的项目",
  "subtitle": "一句话简介",
  "root": "projects/my-project",
  "layout": "chapters",
  "chapters": [{ "key": "1", "title": "核心链路" }],
  "layers": [
    { "label": "链路大纲", "file": "outline.md", "kind": "outline" },
    { "label": "实现走读", "file": "walkthrough.md" },
    { "label": "考核", "file": "exams.md", "kind": "exam" }
  ]
}]
```

3. 点右上角的同步按钮，打开 **项目** 页：

<img src="docs/screenshots/setup/project.webp" alt="项目页：左侧章节，右侧大纲、走读、考核三层标签" width="100%">

三类文件的写法：

```markdown
<!-- outline.md：→ 后面的关键词在背诵模式下会被遮住 -->
## 1. 核心链路
- 下单 → 校验库存并预留

<!-- walkthrough.md：普通 Markdown -->
## 1. 核心链路
在同一个事务里写订单和预留记录。

<!-- exams.md：L 开头的编号，下一行写状态（✅ ⚠️ ❗ ⏳）和日期 -->
## 1. 核心链路
### L1.1 如何避免超卖
✅ 讲通 · 2026-12-20

用带剩余量检查的单条 UPDATE。
```

想让 AI 在导入和判分时了解你的项目，还需要到 **设置 → 项目画像** 添加画像，页面上有两种采集方式的说明。

## ❓ 常见问题

| 现象 | 处理 |
|---|---|
| 手机每次打开都回到未连接状态 | 设置里没有勾选「在本机记住令牌」。勾选后重新填写令牌，再点「保存并连接」 |
| 报 `GitHub 401` | 令牌过期或复制不完整，重新生成并填写 |
| 报 `GitHub 403` 或 `404` | 仓库名写错，或令牌没有授权这个仓库、缺少 Contents 写权限 |
| 放进去的文件看不到 | 确认文件是 `.md`、在 `questions/` 目录里，然后点右上角的同步按钮 |
| 题目能看到，但卡片里没有 | 确认所在文件是「🃏 复习」，题目写了得分点，状态是 `⏳` 或已经复习过 |
| 手机看不到电脑上的改动 | 电脑端推送需要几秒，之后在手机点同步按钮；仍没有就在电脑的 `notes` 目录运行 `git push` 看报错 |
| 打开 `127.0.0.1:8790` 提示还没有构建前端 | 在 `OfferForge` 目录运行 `npm install` 和 `npm run build` |
| 启动时提示端口已被占用 | 可能已经在运行，直接打开网页；否则修改 `config.json` 的 `port` |

## 🗃️ 数据怎么存

一键初始化后，你的私有仓库结构如下。已有的目录可以通过 `workspace.json` 的 `paths` 字段自由映射。

```text
<your-private-repo>/
├── workspace.json          # 工作区配置：模块开关、路径映射、项目清单、复习范围规则
├── profile/
│   └── projects.json       # 项目画像（技术栈白名单 + excludedTech 黑名单）
├── questions/
│   ├── knowledge.md        # 按知识点组织的题库：题目、得分点、答案、状态、复习记录
│   └── posts.md            # 按面经帖子索引
├── projects/               # 项目分层文档与交互精讲 HTML
├── diary/
│   └── lens-state.json     # DiaryLens 日记、分类、任务、心情与周报
└── meta/
    └── activity.json       # 跨端学习活动日志
```

<details>
<summary><b>题库 Markdown 格式</b></summary>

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

状态含义：✅ 答对 · 🟡 有小问题 · ❌ 答错 · ⏳ 待首刷 · ⏸ 未作答 · 📝 手撕题。

</details>

<details>
<summary><b>知识库目录与复习范围</b></summary>

在 `workspace.json` 中用 `library.root` 指定整个知识库目录（例如 `题库` 或 `library`），OfferForge 会递归发现目录下所有 Markdown。`paths.knowledge` 和 `paths.posts` 仍是面经导入的默认写入目标。

`library.reviewRules` 按相对路径设置哪些文件计入复习：文件规则优先，其次是最近的上级目录规则。没有匹配规则时，题库默认计入复习，普通笔记使用 `library.defaultReviewable`（默认 `false`）。这些规则也可以在「知识库目录」面板中直接切换。

</details>

## 🛠️ 本地开发

```powershell
npm install
npm run dev          # Vite 热更新，/api 代理到本地伴侣 127.0.0.1:8790
npm run typecheck    # TypeScript 类型检查
npm test             # Vitest：解析、合并、排期等核心逻辑
npm run build        # 产物输出到 dist/

python -m unittest discover -s tests -p "test_git_sync.py" -v   # 本地伴侣 Git 同步测试
```

<details>
<summary><b>项目结构</b></summary>

```text
src/
├── core/        # 与 UI 无关的引擎：Markdown 解析、SRS 排期、复习合并、存储适配器、LLM 客户端
├── modules/     # 题库 / 卡片 / 导入 / 项目 / DiaryLens / 设置 六个模块
├── shell/       # 顶栏、侧边栏、手机底栏、弹窗等外壳
└── styles/      # 设计令牌与六套主题
server.py        # 可选本地伴侣（Python 标准库）
git_sync.py      # 自动 pull / push 与 JSON 冲突合并
launcher.pyw     # Windows 无窗口启动器
public/sw.js     # Service Worker，离线缓存
```

</details>

## 🔗 相关项目

- [DiaryLens](https://github.com/zaughterCoding/DiaryLens)：OfferForge 内置的成长日记模块，也可以单独使用。
- [InterviewGrill](https://github.com/zaughterCoding/InterviewGrill)：把面经帖拆成去重真题库，分批闭卷作答、逐题批改的 Agent Skill。
- [InterviewRecall](https://github.com/zaughterCoding/InterviewRecall)：基于 JavaGuide、简历与项目构建的个性化八股拷打 Skill。

## 📄 许可证

[MIT](LICENSE) © 2026 zaughterCoding

<div align="center">
<sub>愿你的每一次复习，都离 Offer 更近一步。</sub>
</div>
