"""把 Claude 导入时输出的结构化 JSON（格式见 agent/CLAUDE.md §3.6）按格式契约写进两份 Markdown。

去重、合并、插在哪道题旁边这些判断都由 Claude 做；这里只负责照着执行，保证格式：
锚点 + 五级标题、字段顺序、分隔符、出现次数、来源表、按帖子章节、CRLF 换行。

apply_import() 只在内存里改文本，出错时抛 WriteError，调用方什么都不写。
放不进指定位置的题会退到所属小节末尾，并在 problems 里报出来。
"""

from __future__ import annotations

import re

STATUSES = {"✅", "🟡", "❌", "⏳", "⏸", "📝"}
# 题号模块 → 按知识点文档的小节标题前缀（指定位置找不到时的兜底）
MODULE_SECTION = {
    "Java": "1.1", "JVM": "1.2", "MySQL": "1.3", "Redis": "1.4", "Spring": "1.5", "MQ": "1.6", "分布式": "1.7",
    "高可用": "1.8", "场景": "1.9", "网络": "2.1", "OS": "2.2", "数据结构": "2.3", "大模型": "3.1", "RAG": "3.2",
    "Agent": "3.3", "AI系统": "3.4", "手撕": "4.",
}
ID_RE = re.compile(r"^真题-(\S+?)-(\d{2,})$")
BOUNDARY = re.compile(r"^(<a id=|#{1,5} |---\s*$)")


class WriteError(Exception):
    pass


def _clean(s) -> str:
    return re.sub(r"\s+", " ", str(s or "")).strip()


def _field(s) -> str:
    """单行字段值：去掉换行，避免把字段拆成两行。"""
    return _clean(s)


# ---------- 定位 ----------

def find_question(lines: list[str], qid: str) -> tuple[int, int] | None:
    """返回 (锚点行, 最后一行非空内容的下一行)。"""
    anchor = f'<a id="{qid}"></a>'
    for i, l in enumerate(lines):
        if l.strip() == anchor:
            j = i + 2
            while j < len(lines) and not BOUNDARY.match(lines[j]):
                j += 1
            while j > i + 2 and not lines[j - 1].strip():
                j -= 1
            return i, j
    return None


def _heading_range(lines: list[str], level: int, title: str, lo: int = 0, hi: int | None = None) -> tuple[int, int] | None:
    """找标题（按前缀匹配，如「1.4 Redis」「4. 手撕代码」「链：缓存击穿」），返回 (标题行, 本节结束行)。"""
    hi = len(lines) if hi is None else hi
    prefix = "#" * level + " "
    title = title.strip()
    for i in range(lo, hi):
        l = lines[i]
        if l.startswith(prefix) and (l[len(prefix):].strip() == title or l[len(prefix):].strip().startswith(title)):
            stop = re.compile(r"^(#{1,%d} |---\s*$)" % level)
            j = i + 1
            while j < hi and not stop.match(lines[j]):
                j += 1
            return i, j
    return None


def find_section(lines: list[str], section: str) -> tuple[int, int] | None:
    section = section.strip()
    m = re.match(r"^(\d+)\.\s*(.*)$", section)
    if m and not re.match(r"^\d+\.\d", section):  # 「4. 手撕代码」这种一级章节
        return _heading_range(lines, 2, section) or _heading_range(lines, 2, m.group(1) + ".")
    return _heading_range(lines, 3, section) or (_heading_range(lines, 3, section.split()[0]) if section else None)


def _last_content(lines: list[str], lo: int, hi: int) -> int:
    """[lo, hi) 里最后一行非空内容的下一行。"""
    j = hi
    while j > lo and not lines[j - 1].strip():
        j -= 1
    return j


def _drop_empty_marker(lines: list[str], rng: tuple[int, int]) -> None:
    for i in range(rng[1] - 1, rng[0], -1):
        if lines[i].strip() == "（暂无）":
            del lines[i]
            if i < len(lines) and not lines[i].strip() and i > 0 and not lines[i - 1].strip():
                del lines[i]


# ---------- 渲染 ----------

def render_answer(answer: str) -> list[str]:
    raw = [l.rstrip() for l in str(answer or "").replace("\r", "").split("\n")]
    raw = [l for l in raw if l.strip()]
    if not raw:
        return ["- 答案：（待作答）"]
    lead, rest = raw[0].strip(), raw[1:]
    if any(re.match(r"^(- |\d+\. |\||```)", l) for l in rest):
        rest = ["  " + l for l in rest]  # 顶格的展开行统一缩进两格
    else:
        rest = [l if l.startswith("  ") else "  " + l for l in rest]
    if lead.startswith("- "):  # 没有口述主干、直接是列表
        return ["- 答案："] + ["  " + lead] + rest
    return [f"- 答案：{lead}"] + rest


def render_question(q: dict, date: str, name: str) -> list[str]:
    qid = q["id"]
    # 导入的新题一律 ⏳（答案写好、还没做过，不计入学习总结）；手撕题 📝
    status = "📝" if q.get("status") == "📝" else "⏳"
    out = [f'<a id="{qid}"></a>', f"##### {qid} {_field(q['title'])}", f"- 来源：{date} {name}（出现 1 次）"]
    if _field(q.get("ask")) and _field(q.get("ask")) != _field(q["title"]):
        out.append(f"- 原问法：{_field(q['ask'])}")
    out.append(f"- 状态：{status}")
    if status == "📝":
        return out
    if _field(q.get("project")):
        out.append(f"- 项目：{_field(q['project'])}")
    points = [_field(p).replace("｜", "/") for p in q.get("points") or [] if _field(p)]
    if points:
        out.append(f"- 得分点（{len(points)}）：" + "｜".join(points))
    out += render_answer(q.get("answer"))
    return out


# ---------- 写入 ----------

def insert_question(lines: list[str], q: dict, block: list[str], problems: list[str]) -> None:
    place = q.get("place") or {}
    qid = q["id"]

    def put(idx: int, before_blank: bool = True) -> None:
        lines[idx:idx] = ([""] if before_blank else []) + block + ([] if before_blank else [""])

    if place.get("after"):
        r = find_question(lines, place["after"])
        if r:
            return put(r[1])
        problems.append(f"{qid}：找不到要接在后面的 {place['after']}，已放到所属小节末尾")
    elif place.get("before"):
        r = find_question(lines, place["before"])
        if r:
            return put(r[0], before_blank=False)
        problems.append(f"{qid}：找不到要放在前面的 {place['before']}，已放到所属小节末尾")
    elif place.get("chain"):
        sec = find_section(lines, place.get("section", "")) if place.get("section") else (0, len(lines))
        rng = _heading_range(lines, 4, place["chain"], *(sec or (0, len(lines))))
        if rng:
            if place.get("position") == "start":
                i = rng[0] + 1
                while i < rng[1] and (not lines[i].strip() or lines[i].startswith(">")):
                    i += 1
                return put(i, before_blank=False) if i < rng[1] else put(_last_content(lines, rng[0] + 1, rng[1]))
            return put(_last_content(lines, rng[0] + 1, rng[1]))
        problems.append(f"{qid}：找不到「{place.get('section', '')} · {place['chain']}」，已放到所属小节末尾")
    elif place.get("newChain"):
        sec = find_section(lines, place.get("section", ""))
        if sec:
            _drop_empty_marker(lines, sec)
            sec = find_section(lines, place.get("section", ""))
            title = place["newChain"] if place["newChain"].startswith("链：") else "链：" + place["newChain"]
            head = ["", f"#### {_field(title)}"]
            if _field(place.get("premise")):
                head += ["", f"> 题设：{_field(place['premise'])}"]
            lines[_last_content(lines, sec[0] + 1, sec[1]):_last_content(lines, sec[0] + 1, sec[1])] = head + [""] + block
            return
        problems.append(f"{qid}：找不到小节「{place.get('section')}」，已放到所属小节末尾")
    elif place.get("section"):
        sec = find_section(lines, place["section"])
        if sec:
            _drop_empty_marker(lines, sec)
            sec = find_section(lines, place["section"])
            return put(_last_content(lines, sec[0] + 1, sec[1]))
        problems.append(f"{qid}：找不到小节「{place['section']}」，已放到所属小节末尾")
    else:
        problems.append(f"{qid}：没有给插入位置，已放到所属小节末尾")

    mod = ID_RE.match(qid).group(1)
    sec = find_section(lines, MODULE_SECTION.get(mod, ""))
    if not sec:
        raise WriteError(f"{qid}：模块「{mod}」对应的小节找不到，没法放")
    _drop_empty_marker(lines, sec)
    sec = find_section(lines, MODULE_SECTION.get(mod, ""))
    put(_last_content(lines, sec[0] + 1, sec[1]))


def merge_question(lines: list[str], m: dict, date: str, name: str, problems: list[str]) -> int | None:
    qid = m["id"]
    r = find_question(lines, qid)
    if not r:
        problems.append(f"合并：找不到 {qid}，没有改出现次数")
        return None
    a, b = r
    src_i = next((i for i in range(a, b) if lines[i].startswith("- 来源：")), None)
    if src_i is None:
        problems.append(f"合并：{qid} 没有来源行")
        return None
    body = lines[src_i][len("- 来源："):]
    fm = re.search(r"（出现\s*(\d+)\s*次）\s*$", body)
    n = int(fm.group(1)) if fm else 1
    sources = [s.strip() for s in re.sub(r"（出现\s*\d+\s*次）\s*$", "", body).split("；") if s.strip()]
    entry = f"{date} {name}"
    if entry not in sources:
        sources.append(entry)
        sources.sort(key=lambda s: s[:10])
        n += 1
    lines[src_i] = f"- 来源：{'；'.join(sources)}（出现 {n} 次）"
    ask = _field(m.get("ask"))
    if ask:
        ask_i = next((i for i in range(a, b) if lines[i].startswith("- 原问法：")), None)
        if ask_i is None:
            lines.insert(src_i + 1, f"- 原问法：{ask}")
            b += 1
        elif ask not in lines[ask_i]:
            lines[ask_i] += f"／{ask}"
    fill = m.get("fill")
    if fill:
        a, b = find_question(lines, qid)
        st_i = next((i for i in range(a, b) if lines[i].startswith("- 状态：")), None)
        if st_i is None or lines[st_i].split("：", 1)[-1].strip() not in ("⏳", "⏸"):
            problems.append(f"合并：{qid} 已经有答案，忽略 fill")
        else:
            # 去掉旧答案（占位）和它的续行
            ans_i = next((i for i in range(a, b) if lines[i].startswith("- 答案：")), b)
            keep = [l for l in lines[a:ans_i] if not re.match(r"^- (项目|得分点(?:（\d+）)?)：", l)]
            keep = [("- 状态：⏳" if l.startswith("- 状态：") else l) for l in keep]
            filled = render_question({"id": qid, "title": "x", **fill}, date, name)
            extra = [l for l in filled if re.match(r"^- (项目|得分点)", l)] + filled[next(i for i, l in enumerate(filled) if l.startswith("- 答案：")):]
            proj = [l for l in extra if l.startswith("- 项目：")]
            rest = [l for l in extra if not l.startswith("- 项目：")]
            st_k = next(i for i, l in enumerate(keep) if l.startswith("- 状态："))
            keep[st_k + 1:st_k + 1] = proj
            lines[a:b] = keep + rest
    return n


def add_source_row(lines: list[str], date: str, name: str, url: str, platform: str) -> None:
    label = "小红书" if re.search(r"xiaohongshu|xhslink|rednote", url) else "牛客" if "nowcoder" in url else (platform or "原帖")
    row = f"| {date} | {name} | [{label}]({url}) |"
    rows = [i for i, l in enumerate(lines) if re.match(r"^\| \d{4}-\d{2}-\d{2} \|", l)]
    if not rows:
        raise WriteError("按知识点文档里找不到「0. 面经来源」表")
    pos = rows[-1] + 1
    for i in rows:
        if lines[i][2:12] > date:
            pos = i
            break
    lines.insert(pos, row)


def render_post(post: dict, date: str, name: str, url: str) -> list[str]:
    out = [f"## {date} {name}", "", f"链接：{url}", ""]
    skipped = _field(post.get("skipped"))
    if skipped:
        out += [f"> 已略去：{skipped.rstrip('。')}。", ""]
    for sec in post.get("sections") or []:
        items = [it for it in sec.get("items") or [] if _field(it.get("ask")) and it.get("id")]
        if not items:
            continue
        out.append(f"### {_field(sec.get('title')) or '原帖问题'}")
        out += [f"{k}. {_field(it['ask'])} → [{it['id']}](真题-按知识点.md#{it['id']})" for k, it in enumerate(items, 1)]
        out.append("")
    if _field(post.get("summary")):
        out.append(f"**小结**：{_field(post['summary'])}")
    while out and not out[-1]:
        out.pop()
    return out


def insert_post(lines: list[str], chapter: list[str], date: str) -> None:
    """各章之间用 `---` 分隔（`---` 在章前，最后一章后面没有），按日期升序插入。"""
    heads = [i for i, l in enumerate(lines) if re.match(r"^## \d{4}-\d{2}-\d{2} ", l)]
    later = next((i for i in heads if lines[i][3:13] > date), None)
    if later is not None:
        lines[later:later] = chapter + ["", "---", ""]
        return
    end = _last_content(lines, 0, len(lines))
    sep = [""] if lines[end - 1].strip() == "---" else ["", "---", ""]
    lines[end:end] = sep + chapter


def apply_import(knowledge: str, posts: str, data: dict, url: str, platform: str = "") -> tuple[str, str, dict]:
    nl = "\r\n" if "\r\n" in knowledge else "\n"
    klines = knowledge.split(nl)
    plines = posts.split("\r\n" if "\r\n" in posts else "\n")
    problems: list[str] = []

    src = data.get("source") or {}
    date, name = _field(src.get("date")), _field(src.get("name"))
    if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", date) or not name:
        raise WriteError("Claude 没给出来源日期或来源名")
    existing = set(re.findall(r'^<a id="(真题-[^"]+)"></a>', knowledge, re.M))

    questions = [q for q in data.get("questions") or [] if isinstance(q, dict)]
    new_ids: list[str] = []
    for q in questions:
        qid = _field(q.get("id"))
        if not ID_RE.match(qid) or not _field(q.get("title")):
            raise WriteError(f"新题的题号或题干不合法：{qid or '（空）'}")
        if qid in existing or qid in new_ids:
            raise WriteError(f"题号 {qid} 已经存在（题号只能递增、不能复用）")
        q["id"] = qid
        new_ids.append(qid)
    merges, seen = [], set()
    for m in data.get("merges") or []:
        mid = _field((m or {}).get("id"))
        if mid and mid not in seen:
            seen.add(mid)
            merges.append({**m, "id": mid})

    post = data.get("post") or {}
    refs = [it.get("id") for s in post.get("sections") or [] for it in s.get("items") or []]
    for rid in refs:
        if rid and rid not in existing and rid not in new_ids:
            problems.append(f"按帖子章节引用了不存在的 {rid}")
    for qid in new_ids:
        if qid not in refs:
            problems.append(f"{qid}：按帖子章节没有引用它")
    for m in merges:
        if m["id"] not in refs:
            problems.append(f"合并的 {m['id']}：按帖子章节没有引用它")

    # 先合并（只改已有题），再插新题，最后来源表
    merged = []
    for m in merges:
        n = merge_question(klines, m, date, name, problems)
        if n is not None:
            merged.append({"id": m["id"], "freq": n, "filled": bool(m.get("fill"))})
    added = []
    for q in questions:
        block = render_question(q, date, name)
        insert_question(klines, q, block, problems)
        added.append({"id": q["id"], "title": _field(q["title"]), "status": "📝" if q.get("status") == "📝" else "⏳",
                      "points": len(q.get("points") or []), "project": _field(q.get("project"))})
    add_source_row(klines, date, name, url, platform)
    insert_post(plines, render_post(post, date, name, url), date)
    # 连续三行以上的空行压成一行
    klines = re.sub(r"(\n){3,}", "\n\n", "\n".join(klines)).split("\n")
    pnl = "\r\n" if "\r\n" in posts else "\n"
    return nl.join(klines), pnl.join(plines), {"added": added, "merged": merged, "problems": problems}
