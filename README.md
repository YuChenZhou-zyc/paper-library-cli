# paper-library-cli

本地论文库的命令行工具，豆包「论文库」插件的运行时。所有命令输出一个 JSON 对象，方便 Agent 解析。

## 安装

```sh
npm install -g github:<owner>/paper-library-cli
```

需要 Node.js ≥ 20 与 git。安装后命令为 `paper-library`。

## 命令

| 命令 | 作用 |
| --- | --- |
| `version` | 输出版本 |
| `status` | 当前工作区、是否存在、论文/笔记/调研数量、Git 概况 |
| `list [--notes]` | 列论文库：文件夹、论文（含是否有笔记/全文缓存）、调研文件、Git 状态 |
| `read <paper> [--offset N] [--limit N]` | 读一篇论文（优先返回 `.cache` 全文 Markdown 分块，无缓存时返回 PDF 绝对路径） |
| `reading-prompt` | 输出当前精读提示词模板 |
| `set-reading-prompt --content-file <path>` | 更新精读提示词模板 |
| `read-note <name\|paper.pdf> [--kind read\|deep]` | 读一篇笔记（`read` 精读笔记 / `deep` 五问研读笔记） |
| `save-note <paper> --content-file <path> [--kind read\|deep] [--overwrite]` | 保存笔记；同名已存在时必须带 `--overwrite` |
| `delete-note <name>` | 删除一篇笔记 |
| `search-notes <query>` | 在全部笔记中搜索关键词 |
| `download <arxiv-url\|id> [--folder <dir>] [--filename <name>]` | 下载 arXiv 论文到论文库 |
| `rename <from> <to>` | 重命名论文或文件夹（笔记与会话映射跟随） |
| `move <paper> [--folder <dir>]` | 移动论文到另一个文件夹（笔记跟随） |
| `delete <target>` | 删除论文或文件夹（保留笔记） |
| `create-folder <folder>` | 在 PDFs/ 下建文件夹 |
| `reveal <target>` | 在文件资源管理器中定位 |
| `git-status` / `git-sync` | 查看 / 执行论文库 Git 同步 |
| `set-workspace <绝对路径>` | 设置论文库工作区 |
| `study-list` / `study-read <path>` / `study-write <path> --content-file <path>` | 领域调研知识库（`studies/`）的列出、读取、写入 |

## 工作区

工作区取值顺序：`--workspace <dir>` → 环境变量 `PAPER_LIBRARY_WORKSPACE` → `~/.paper-library/config.json` → `~/.paperapp/config.json`（原「论文管理助手」配置）。

目录结构沿用原应用：

```
<workspace>/PDFs/        论文（可多层文件夹）
<workspace>/summaries/   精读笔记与研读笔记
<workspace>/studies/     领域调研知识库
<workspace>/.cache/      全文 Markdown 缓存（gitignore）
```

## 约定

- 论文名是相对 `PDFs/` 的路径，用正斜杠，例如 `vla/openvla.pdf`。
- 笔记类型：`read` 存 `summaries/<文件夹>/<stem>.md`；`deep` 存 `<stem>.研读.md`，两者互不覆盖。
- 长文本通过 `--content-file <path>` 或 `--content-file -`（stdin）传入，避免命令行转义。
- 失败时输出 `{"ok": false, "error": "..."}` 并以非零码退出。
