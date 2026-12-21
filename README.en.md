<div align="center">

<img src="assets/logo.svg" alt="OfferForge logo" width="120" height="120">

# OfferForge

**Forge interview questions, project deep-dives and daily growth into offer-ready muscle memory.**

[简体中文](README.md) · English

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

[Highlights](#-highlights) ·
[Tour](#-feature-tour) ·
[Mobile](#-on-your-phone) ·
[Quick start](#-quick-start) ·
[Your data](#-where-your-data-lives) ·
[Development](#-development) ·
[License](#-license)

<br>

<img src="docs/screenshots/hero.webp" alt="OfferForge: three-pane question library on desktop and card review on a phone" width="100%">

<sub>A three-pane workspace on desktop and a standalone app with a bottom tab bar on mobile. One codebase, and all data lives in your own private GitHub repo.</sub>

</div>

> [!NOTE]
> The UI is currently in Simplified Chinese. The screenshots below use the built-in demo data.

---

## 📖 Overview

Interview prep tends to sprawl. Interview write-ups are bookmarked on forums, concept notes live in Markdown, project docs sit in another folder, review progress exists only in your head, and nothing records what you actually learned each day.

OfferForge brings all of it into one workspace:

- **Collect**: paste an interview write-up and an LLM splits it into deduplicated questions. You review them before they are written to your library.
- **Practice**: spaced-repetition cards are scheduled every day. After you answer, the LLM checks your answer against each scoring point.
- **Explain your projects**: project docs are layered as outline → spoken version → code walkthrough → mock-interview log, so you can run through them before an interview.
- **See your progress**: the DiaryLens journal turns daily notes into a timeline, stats and weekly reviews.

Everything is stored as Markdown and JSON in **your own private GitHub repository**. OfferForge needs no server and collects no data.

## ✨ Highlights

- **🗂️ Markdown is the single source of truth.** Questions, scoring points, answers, status and every review record live in `.md` files. Edit them in Obsidian, VS Code or Claude Code, and OfferForge reads exactly what you wrote.
- **🔁 Spaced repetition with per-point scoring.** Intervals grow 1 / 2 / 4 / 7 / 15 / 30 / 60 days: a perfect answer moves a card up one step, and scoring under half sends it back to 1 day. Each question is split into scoring points with their own historical hit rate, so you find the one point you keep missing.
- **🤖 The LLM grades, you decide.** Type or speak your answer and the model marks each point as hit, missed or wrong, with a short reason. You confirm or correct every mark before submitting.
- **📥 Two import tracks.** Track A exports the library format spec and your project profiles so you can work through a write-up with Claude or another chat client. Track B runs inside the app: the LLM splits and deduplicates questions in two stages and generates answers and scoring points; after you review them, code writes them to the library deterministically, with one-click undo.
- **🧑‍💻 Project profiles keep the LLM honest.** Each project records the tech it really uses, plus an `excludedTech` list of what it does not. Import, answer generation and grading all consult the profile, so the model does not invent technology your project never used.
- **📱 One codebase, two experiences.** Wide screens get a three-pane workspace, narrow screens a bottom-tab app. Install it as a PWA with Safari's "Add to Home Screen"; the library is cached in IndexedDB, so you can review cards offline.
- **🔀 Conflict-free sync across devices.** A review only merges the `- 复习：` (review) and `- 状态：` (status) lines of the target question and keeps the file's BOM and CRLF line endings. The journal merges by date and the activity log by event, so phone and desktop can be used at the same time.
- **🔑 BYOK, keys stay on your device.** Presets for DeepSeek (default `deepseek-flash`), Kimi, Qwen, OpenAI and any OpenAI-compatible endpoint. The browser calls the provider directly and keys are stored only on the current device.
- **🪶 Almost no dependencies.** The front end is plain TypeScript + Vite with no UI framework. The optional desktop companion uses only the Python standard library, so there is nothing to `pip install`.

## 🧭 Feature tour

### Library: three panes and precise filters

<img src="docs/screenshots/library.webp" alt="Library: directory tree and categories on the left, filtered question list in the middle, question detail with scoring-point hit rates and review history on the right" width="100%">

- **Left pane**: the library directory and category tree. Every Markdown file under the library root is discovered recursively, and each folder or file can be set to "counts for review" or "read only"; rules are inherited downward.
- **Middle pane**: full-text search (press <kbd>/</kbd> or <kbd>Ctrl</kbd>+<kbd>K</kbd>) and filters by status (❌ 🟡 ⏳ ⏸ ✅ 📝), frequency and recitation mode. Any filtered list can be turned into a card deck in one click.
- **Right pane**: the question detail with each scoring point's hit rate, the full answer, the source write-ups, the original wording and every past review. Practice a single question, or switch to recitation mode with the answer hidden.
- Note documents open in a separate reader that follows relative links, and whole folders can be cached for offline reading.

### Card review: answer out loud, then check every point

<img src="docs/screenshots/cards.webp" alt="Card review: after answering, each scoring point is marked hit, missed or wrong, with the score and a submit button at the bottom" width="100%">

1. The deck page shows today's deck, the first-pass deck for new questions, and how many cards fall due over the next 7 days.
2. Each card starts with the question. Type your answer or use voice input (with the local companion, speech goes to Alibaba Cloud Bailian real-time ASR).
3. Click **AI grade** (or press <kbd>Ctrl</kbd>+<kbd>Enter</kbd>). The model checks your answer against each scoring point and returns hit / missed / wrong with a reason.
4. Adjust any mark and submit. The review is appended to the Markdown as one `- 复习：2026-12-01 2/3，漏：③ …` line, and the next due date updates accordingly.

You can also skip the LLM and grade yourself: <kbd>Space</kbd> flips the card and <kbd>Enter</kbd> submits.

### Import: paste a write-up, review, then save

<img src="docs/screenshots/import.webp" alt="Track B import: the raw write-up on the left, a review drawer on the right listing matched and new questions with editable section and follow-up chain" width="100%">

- **Track B (in-app)**: paste the write-up, choose which project profiles to take into account and click "split and deduplicate". The LLM breaks the text into separate questions and matches them against your library: a duplicate only gets its occurrence count increased, and new questions appear in a review drawer where you can edit the title, section and follow-up chain. After you confirm, the LLM writes answers and scoring points and code saves them with status ⏳ (first pass pending). A mistaken import can be undone in one click.
- **Track A (deep study)**: copy the library format spec and your project profiles in one click, paste them into Claude or another chat client, and go through the write-up as a mock interview while the results are saved. This suits write-ups that need real digging.

### Projects: layered docs for a fast pre-interview pass

Each project can have several layers of documents: an **outline** for self-testing, a **spoken version** to rehearse, a **code walkthrough** for implementation details and an **exam log** of mock interviews. Chapters, image galleries and standalone interactive explainer pages can all be browsed on desktop and mobile.

A **project profile** is a compact description with an allowlist of the real tech stack and an `excludedTech` blocklist. Copy a prompt that lets a local coding agent read your source and produce the profile, or paste the GitHub URL of an open-source project and let the model sample and analyse it in two steps. Configure it once and it is reused by import, answer generation and grading.

### DiaryLens journal: turn daily effort into a curve

<img src="docs/screenshots/diary-stats.webp" alt="DiaryLens stats: journal days, total characters, average mood, longest streak, active days per category and writing habits" width="100%">

The full [DiaryLens](https://github.com/zaughterCoding/DiaryLens) module is built in, with six views: timeline, stats, heat-map calendar, mood curve, weekly review and entry list. After you write, the LLM extracts tasks, habits and mood and files them under your categories.

"Insert today's study summary" writes the day's review count, perfect answers and first-pass count into your journal. Entries merge by date, so what you write on your phone and on your desktop never overwrite each other.

### Settings: five themes, three storage modes

<details>
<summary><b>Light theme preview</b></summary>
<br>
<img src="docs/screenshots/library-light.webp" alt="Library view in the light theme" width="100%">
</details>

- **Themes**: dark, navy, light, outlined light and outlined dark, or follow the system. Font size scales globally.
- **Storage**: demo data (works out of the box), a private GitHub repo (recommended, works on phone and desktop) or the local companion (reads and writes a library folder on your computer).
- **Models**: pick a preset or enter any OpenAI-compatible endpoint, and test the connection in one click.

## 📱 On your phone

<img src="docs/screenshots/mobile.webp" alt="Mobile: library list, card grading and DiaryLens stats" width="100%">

On narrow screens OfferForge switches to a bottom-tab layout with thumb-sized buttons and respects the iPhone safe areas. Open it in Safari and choose "Share → Add to Home Screen" (Chrome "Install app" on Android) to get a standalone app icon. See [Quick start](#-quick-start) for setup.

Review a few cards on your commute, and the same records are waiting on your desktop.

## 🚀 Quick start

The recommended setup is **one entry point on your phone and one on your computer, sharing one private GitHub repository**:

- **Phone (and any browser)**: open the web app you deployed yourself. It reads and writes the private repo through the GitHub API, and you can add it to your home screen as an app.
- **Computer**: run the local companion, which reads and writes a local clone of the same repo. It commits and pushes your changes automatically, and pulls the reviews you made on your phone on start and while running.

After the four steps below, both sides see the same library, review history and journal. If you only want one of them, see the notes at the end of this section.

### Requirements

| For | You need |
|---|---|
| Web app + phone | A GitHub account; Cloudflare Pages (or GitHub Pages, Vercel or any static host) |
| Desktop companion | [Node.js](https://nodejs.org/) 18+, [Python](https://www.python.org/) 3.9+, [Git](https://git-scm.com/). Windows gets the full experience (no console window, Edge app window); on macOS / Linux run `python server.py --open` |
| AI features (optional) | An API key for DeepSeek or any OpenAI-compatible endpoint; spoken answers need an Alibaba Cloud Bailian key (desktop only) |

### Step 1: deploy your own web app

OfferForge is a static site and can be deployed for free. With Cloudflare Pages:

1. Fork this repository.
2. Cloudflare Dashboard → **Workers & Pages** → **Create** → **Pages** → connect your fork.
3. Set the build command to `npm run build` and the output directory to `dist`, then deploy.

You get an address like `https://<project>.pages.dev`. The first visit opens **demo mode**, so you can try the library, cards, import, projects and journal right away.

### Step 2: create your private data repo

1. Create a **private** repository on GitHub (for example `myNotes`); no need to add a README.
2. Create a **fine-grained personal access token** limited to that repository with only **Contents: Read and write**.
3. In the web app open **设置 (Settings) → 存储与同步 (Storage & sync)**, choose **GitHub 私有仓库 (private GitHub repo)** and enter `owner/repo`, the branch (`main`) and the token.
   - Empty repo: click **一键初始化空私有仓库** to create the standard layout (see [Where your data lives](#-where-your-data-lives)).
   - Existing library: click **测试连接** (test connection); common paths such as `questions/knowledge.md` are detected automatically.
4. (Optional) Under **设置 → 模型配置 (Model)** enter a DeepSeek or other API key to unlock grading, import, project analysis and journal analysis.

### Step 3: install on your phone

1. Open the address from step 1 in your phone's browser and enter the same repo, token and model key as in step 2.
2. On iPhone, use Safari → **Share → Add to Home Screen**; on Android, use Chrome → **Add to Home screen** or **Install app**.

> [!TIP]
> The token and API key are stored only in this browser's local storage and are never uploaded to any server, so **enter them once on every device and browser**.

### Step 4: desktop companion

On top of the web app, the companion adds direct reads and writes to your local Markdown (edit with any editor or Claude Code and the page refreshes), debounced automatic `git commit` / `git push`, automatic merging of journal and activity-log conflicts, and Alibaba Cloud Bailian streaming speech recognition.

```powershell
# 1. Download and build OfferForge
git clone https://github.com/<your-name>/OfferForge.git
cd OfferForge
npm install
npm run build

# 2. Clone your private data repo from step 2 into notes/ (already in .gitignore)
git clone https://github.com/<your-name>/myNotes.git notes

# 3. Copy the config files
copy config.example.json config.json
copy secrets.example.json secrets.json    # optional: DeepSeek / Bailian keys, or fill them in later under Model settings

# 4. Start
python server.py --open
```

`config.example.json` already points at `notes/`: `repoDir` is the data repo root and `notesDir` + `knowledgeFile` is the question bank (`notes/questions/knowledge.md`). If your data repo lives elsewhere or uses different paths, change these fields (absolute paths work).

Make sure `git push` inside `notes` works without typing a password (Git Credential Manager, bundled with Git for Windows, or an SSH key), otherwise automatic pushes will fail.

The browser opens in local-companion mode automatically; no GitHub token is needed there. The model settings (including the API key) are written to `secrets.json` in this folder (git-ignored) and restored on startup, so changing the port or browser does not lose them.

On Windows you can create shortcuts (one in the project folder and one in the Start menu, plus a "停止 OfferForge" stop shortcut). They launch without a console window and open an Edge app window (or your default browser without Edge), which shares one taskbar button with the pinned shortcut:

```powershell
powershell -ExecutionPolicy Bypass -File tools\make_shortcuts.ps1
```

<details>
<summary><b>How the two sides stay in sync</b></summary>

- **Changes on the computer**: reviews and imports in the web page, or direct `.md` edits in an editor, are committed and pushed to the private repo after a few seconds of debounce, with a final push on exit.
- **Changes on the phone**: reviews are written straight to the private repo through the GitHub API.
- **The computer picks up phone changes**: the companion pulls on start and checks the remote every 5 minutes while running (`sync.remotePollSeconds`).
- Reviews only merge the `- 复习：` and `- 状态：` lines of the target question, the journal merges by date and the activity log by event, so using both at once does not overwrite anything.
- With `sync.checkAppUpdate` on, launching from the shortcut also checks OfferForge itself for new commits and fast-forwards when you have no local changes.

</details>

<details>
<summary><b>Already have a local Markdown library?</b></summary>

Point `notesDir` in `config.json` at the folder with your question bank and set `knowledgeFile` / `postsFile`, then turn that folder into a Git repo and push it to a new private GitHub repo (requires a signed-in [GitHub CLI](https://cli.github.com/)):

```powershell
powershell -ExecutionPolicy Bypass -File tools\setup_notes_sync.ps1 -GitHubRepo <your-name>/myNotes
```

If the remote repo already exists, use `-RemoteUrl https://github.com/<your-name>/myNotes.git` instead. Then enter that repo under **设置 → 存储与同步** in the web app and click **测试连接**.

</details>

<details>
<summary><b>Using only one side</b></summary>

- **Web / phone only**: steps 1–3 are enough; no Node, Python or companion needed.
- **Computer only, no GitHub**: do step 4 but skip cloning the data repo. Create `notes/questions/` with two empty files, `knowledge.md` and `posts.md`, and set `sync.enabled` to `false` in `config.json`.
- **No web deployment**: step 4 alone gives you the full desktop experience; the phone needs a reachable deployment.

</details>

## 🗃️ Where your data lives

After one-click initialization your private repo looks like this. Existing layouts can be mapped with the `paths` field in `workspace.json`.

```text
<your-private-repo>/
├── workspace.json          # workspace config: modules, path mapping, projects, review-scope rules
├── profile/
│   └── projects.json       # project profiles (tech allowlist + excludedTech blocklist)
├── questions/
│   ├── knowledge.md        # library by topic: questions, scoring points, answers, status, reviews
│   └── posts.md            # index by interview write-up
├── projects/               # layered project docs and interactive explainer pages
├── diary/
│   └── lens-state.json     # DiaryLens entries, categories, tasks, mood and weekly reviews
└── meta/
    └── activity.json       # cross-device study activity log
```

<details>
<summary><b>Library Markdown format</b></summary>

The field labels are in Chinese because they are what the parser reads: 来源 = source, 原问法 = original wording, 状态 = status, 复习 = review, 得分点 = scoring points, 答案 = answer.

```markdown
## 1. 后端                 ← category
### 1.4 Redis              ← section
#### 链：缓存与数据库一致性  ← follow-up chain (optional)

<a id="真题-Redis-01"></a>
##### 真题-Redis-01 Question title
- 来源：2026-11-20 某厂一面（出现 1 次）
- 原问法：wording A／wording B      ← optional
- 状态：✅ | 🟡 | ❌ | ⏳ | ⏸ | 📝
- 复习：2026-12-01 3/4，漏：② …   ← one line appended per review
- 得分点（4）：point 1｜point 2｜…  ← optional
- 答案：…… (everything until the next question is the answer)
```

Status: ✅ correct · 🟡 minor issues · ❌ wrong · ⏳ first pass pending · ⏸ not answered · 📝 coding question.

</details>

<details>
<summary><b>Library folder and review scope</b></summary>

Set `library.root` in `workspace.json` to your library folder (for example `题库` or `library`) and OfferForge discovers every Markdown file under it. `paths.knowledge` and `paths.posts` remain the default targets for imports.

`library.reviewRules` decides which files count for review by relative path: a file rule wins, then the nearest parent-folder rule. Without a match, question banks count for review and plain notes follow `library.defaultReviewable` (default `false`). The same rules can be toggled in the library directory panel.

</details>

## 🛠️ Development

```powershell
npm install
npm run dev          # Vite dev server; /api is proxied to the companion at 127.0.0.1:8790
npm run typecheck    # TypeScript type check
npm test             # Vitest: parsing, merging, scheduling and other core logic
npm run build        # output in dist/

python -m unittest discover -s tests -p "test_git_sync.py" -v   # companion Git sync tests
```

<details>
<summary><b>Project layout</b></summary>

```text
src/
├── core/        # UI-free engine: Markdown parser, SRS scheduling, review merge, storage adapters, LLM client
├── modules/     # library / cards / import / projects / DiaryLens / settings
├── shell/       # top bar, side rail, mobile tab bar, dialogs
└── styles/      # design tokens and five themes
server.py        # optional local companion (Python stdlib)
git_sync.py      # automatic pull / push and JSON conflict merge
launcher.pyw     # windowless launcher for Windows
public/sw.js     # service worker for offline caching
```

</details>

## 🔗 Related projects

- [DiaryLens](https://github.com/zaughterCoding/DiaryLens): the growth journal built into OfferForge, also usable on its own.
- [InterviewGrill](https://github.com/zaughterCoding/InterviewGrill): an agent skill that turns interview write-ups into a deduplicated question bank and grades your closed-book answers in batches.
- [InterviewRecall](https://github.com/zaughterCoding/InterviewRecall): a personalised concept-drill skill built from JavaGuide, your résumé and your projects.

## 📄 License

[MIT](LICENSE) © 2026 Haokun Zheng

<div align="center">
<sub>May every review bring you one step closer to the offer.</sub>
</div>
