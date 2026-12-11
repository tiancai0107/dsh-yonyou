---
name: knowledge-pack-builder
description: 把本地文件整理成 DSH 用友知识包（Knowledge Pack）。当用户要把一堆资料（PDF/Word/网页/图片/Excel）提炼成可导入「用友交付」插件的知识库，或要生成/校验/打包 knowledge pack（manifest.json + KNOWLEDGE.md + wiki/ + sources/normalized/ 带行锚点）时使用。
---
# 知识包构建（Knowledge Pack Builder）

把本地资料整理成插件可导入的知识包。产出结构（与平台知识库同格式）：

```
<pack>/
  manifest.json          # 元数据（id / name / revision / sources）
  KNOWLEDGE.md           # 包导览（建议有）
  wiki/                  # 主题页（检索主力，短小、关键词多）
    topics/xxx.md
  sources/normalized/    # 规范化原文（每行带 <a id="Ln"></a> 锚点）
    doc-001.md
  dist/<id>-r<rev>.zip   # 默认构建产物，用于导入插件（可用 --out 改路径）
```

## 何时使用

- 用户提供一批资料，希望以后在对话里检索/引用；
- 需要把已有 wiki/文档整理成插件知识库；
- 需要校验或重新打包一个知识包。

## 步骤

1. **准备目录**：新建工作目录，把转换后的 Markdown 放进 `sources/normalized/`，文件名就是来源 id（如 `doc-001.md`，id 可含点/下划线/短横线）。PDF/Word/网页先用可用工具转成 Markdown（office 技能、或 pandoc/markitdown 等）；转换结果按“一行一段”整理，保留标题。
2. **加锚点**：运行构建脚本。脚本在技能目录下（`knowledge-pack-builder/scripts/build.mjs`），用它的**绝对路径**调用即可与当前 cwd 无关：

   ```bash
   KPB=/absolute/path/to/skills/knowledge-pack-builder/scripts/build.mjs
   node "$KPB" --dir /absolute/path/to/my-kb --id my-kb --name "我的知识库" --revision 1
   ```

   脚本会：给 `sources/normalized/*.md` 每行补 `<a id="Ln"></a>` 锚点 → 生成/补全 `manifest.json` → 生成 `KNOWLEDGE.md`（若缺失）→ 校验引用 → 打包 `dist/<id>-r<rev>.zip`（或 `--out` 指定路径）。
3. **写主题页**：在 `wiki/topics/*.md` 按主题写摘要/步骤/结论（每页 ≤ 100 行，标题带关键词），每条结论后用 `[source:doc-001:L12]` 标注原文行。
4. **再跑一次 build** 校验引用；有错按提示修正（错误会报文件与行号）。
5. **导入插件**：用友交付 → 知识库 → 导入本地包，选择输出 JSON 里的 `zip`（默认 `dist/<id>-r<rev>.zip`），然后勾选绑定到当前工作区。

## 规则（重要）

- `sources/normalized/` 是**不可变原文**：锚点加好后不要再改这些文件（改了行号，引用就错）；内容修订请新增文件或提高 revision。
- 引用格式固定：`source:<来源id>:L<行号>`，来源 id 就是 `sources/normalized/<id>.md` 的文件名（不含 .md）。
- `wiki` 只放提炼后的知识，原文放 `sources`；检索是关键词逐行匹配，页面越短小、关键词越具体，命中越好（同一概念可写多种叫法）。
- 单个 wiki 页建议 ≤ 100 行；插件一次最多扫 120 个 wiki 页、40 个原文页（超出部分不检索）。
- `revision` 每次发布递增；导入同 id 的新 revision 会生成新版本，可在插件里选择。
- `errors` 非空时不要导入；只有 `errors` 为空时才会写 `manifest.json` 和 zip（`--no-zip` 也必须无错误才写 manifest）。

## 命令

示例把 `$KPB` 定义为技能脚本的绝对路径，因此可在任意 cwd 执行：

```bash
KPB=/absolute/path/to/skills/knowledge-pack-builder/scripts/build.mjs

# 构建（加锚点 + manifest + 导览 + 校验 + 打包）
node "$KPB" --dir /absolute/path/to/my-kb --id my-kb --name "我的交付知识库" --revision 1

# 只校验、不打包；errors 为空时仍会写 manifest.json
node "$KPB" --dir /absolute/path/to/my-kb --no-zip

# 新增/删除 sources/normalized/ 原文后，忽略 manifest 里已有的 sources，按磁盘现状重建
node "$KPB" --dir /absolute/path/to/my-kb --rebuild-sources

# 指定打包输出文件（默认 <dir>/dist/<id>-r<revision>.zip）
node "$KPB" --dir /absolute/path/to/my-kb --out /absolute/path/to/my-kb-r1.zip

# 重新编号所有锚点（仅在确定没有引用时使用）
node "$KPB" --dir /absolute/path/to/my-kb --reanchor
```

## 输出 JSON

```json
{ "ok": true, "id": "my-kb", "name": "我的交付知识库", "revision": 1, "dir": "/absolute/path/to/my-kb", "sources": 12, "wiki": 8, "zip": "/absolute/path/to/my-kb/dist/my-kb-r1.zip", "warnings": [], "errors": [] }
```

- `ok` 等价于 `errors.length === 0`；`errors` 非空时退出码非 0。
- `sources` / `wiki` 分别是原文页数、主题页数；`--no-zip` 时 `zip` 为 `null`。
- 目录参数不存在或不是目录时，脚本不写任何文件，直接输出 `{ ok: false, …, errors: [...] }` 并以非 0 退出。
