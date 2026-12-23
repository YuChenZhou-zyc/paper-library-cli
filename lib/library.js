/**
 * Paper library core: the one implementation of every paper-library operation.
 * Plain Node module with no Cordis dependency; the agent tool and the web
 * routes in `index.js` both call these functions, so a UI action and a tool
 * call with the same meaning share one code path.
 *
 * The library layout follows the original 论文管理助手 workspace:
 *   <workspace>/PDFs/          papers, possibly in nested folders
 *   <workspace>/summaries/     reading notes (the knowledge base)
 *   <workspace>/chat_history/  legacy app chat logs (moved along, not read)
 *   <workspace>/.cache/        cached Markdown extractions from the old app
 *
 * @module @local/paper-library/library
 */

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { spawn } from 'node:child_process'

/** Default close-reading prompt, kept from the original application. */
export const DEFAULT_READING_PROMPT = `请你作为一名严谨的科研论文精读助手，完整通读我提供的论文全文，而不只是摘要。你的目标不是生成泛泛总结，而是产出一份面向组会汇报/科研复现的高质量中文精读笔记。

一、阅读原则
1. 必须基于论文全文作答，优先综合 Abstract、Introduction、Related Work、Method、Experiments、Conclusion，以及 Appendix / Supplementary Material。
2. 所有结论都要以论文内容为依据，不要补充论文没有明确支持的主观评价、猜测性判断或夸张表述。
3. 保留重要英文术语，如方法名、模型名、数据集名、指标名、符号名；中文解释要准确，但不要把关键术语全部翻掉。
4. 如果论文某处信息缺失、定义不清、实验设置不完整，必须明确指出"论文未说明"或"无法从文中确认"。
5. 必须整合 appendix 中对正文有帮助的信息，不要把 appendix 当作可忽略内容。
6. 如果图表很关键，请解释图表表达了什么；如果无法直接读取图像，也要依据正文和图注说明其含义。
7. 如果论文中有重要表格，请尽量用结构化方式重建其关键信息。
8. 如果某个 claim 只在局部实验中得到支持，请明确说明"证据范围有限"。
9. 不要输出空话、套话、营销式赞美或模板化评价。
10. 输出以中文为主，但保留必要英文术语。

二、输出格式要求
请严格输出为 Markdown，并使用以下固定结构。不要改变二级标题名称，不要新增其他二级标题；如需分层，请使用三级标题 \`###\`。

请先输出 YAML frontmatter：
---
title: 论文标题
authors:
  - 作者1
year: 年份
venue: 会议或期刊；如果无法确认，写 Unknown Venue
source: 论文链接或 Unknown Source
status: read
topics:
  - 主题1
keywords:
  - 关键词1
---

然后输出正文：

# 论文标题

## overview
### 一句话总结
### 论文速览
### 主要贡献

## motivation

## related

## method
### 整体框架
### 核心模块
### 关键公式
### 实现细节

## experiments
### 支撑核心 claim 的结果
### 证据力度有限的结果
### 实验设计潜在不足

## discussion
### 作者给出的讨论与局限
### 最终评价

## repro`

/** Directories the workspace owns. */
const SUBDIRS = ['PDFs', 'summaries', 'chat_history', '.cache']

/** gitignore entries the sync keeps in the workspace. */
const SYNC_GITIGNORE = ['.cache/', '.DS_Store', 'Thumbs.db', '*.tmp', '*.temp', '~$*']

/** Reading-prompt byte ceiling: the note is written by the model, not stored here. */
const MAX_NOTE_BYTES = 4 * 1024 * 1024

/** One chunk of a cached Markdown extraction. */
const READ_CHUNK_LINES = 400

/** sha1 hex of a string (chat-history file names use it). */
import { createHash } from 'node:crypto'
const sha1 = (text) => createHash('sha1').update(text, 'utf8').digest('hex')

/** Message of a thrown value. */
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * A library bound to one workspace path and one reading-prompt source.
 * Callers construct it with {@link createLibrary} and pass a `settings`
 * object whose `workspace` and `readingPrompt` fields they own.
 */
export function createLibrary(settings) {
  const paperappConfigPath = path.join(os.homedir(), '.paperapp', 'config.json')

  /** Effective workspace directory, or null when unset. */
  const workspace = () => {
    const value = String(settings.workspace ?? '').trim()
    return value.length > 0 ? value : null
  }

  /** The original application's config, when present. */
  const readPaperappConfig = () => fsp.readFile(paperappConfigPath, 'utf8')
    .then((text) => JSON.parse(text))
    .catch(() => ({}))

  /** Reading prompt: row config override, then the original app's, then the default. */
  const readingPrompt = async () => {
    const own = String(settings.readingPrompt ?? '').trim()
    if (own.length > 0) return own
    const legacy = await readPaperappConfig()
    const legacyPrompt = String(legacy.summarize_prompt ?? '').trim()
    if (legacyPrompt.length > 0) return legacyPrompt
    return DEFAULT_READING_PROMPT
  }

  /** Absolute workspace path of a library-relative name, refusing traversal. */
  const under = (base, name) => {
    const rel = String(name ?? '').replace(/\\/g, '/')
    const parts = rel.split('/').filter((part) => part !== '' && part !== '.' && part !== '..')
    return path.join(base, ...parts)
  }

  const pdfsDir = () => path.join(workspace(), 'PDFs')
  const summariesDir = () => path.join(workspace(), 'summaries')
  const cacheDir = () => path.join(workspace(), '.cache')

  /** Ensure the workspace and its subdirectories exist; returns the workspace path. */
  const ensureWorkspace = async () => {
    const ws = workspace()
    if (ws === null) throw new Error('workspace not set')
    await fsp.mkdir(ws, { recursive: true })
    for (const sub of SUBDIRS) await fsp.mkdir(path.join(ws, sub), { recursive: true })
    return ws
  }

  /** Sorted directory children as {name, isDirectory}. */
  const readChildren = async (dir) => {
    try {
      const entries = await fsp.readdir(dir, { withFileTypes: true })
      return entries
        .map((entry) => ({ name: entry.name, isDirectory: entry.isDirectory() }))
        .sort((a, b) => a.name.localeCompare(b.name, 'en'))
    } catch {
      return []
    }
  }

  /** Every directory under PDFs as workspace-relative paths, depth order. */
  const listFolders = async () => {
    const root = pdfsDir()
    const found = []
    const walk = async (relative) => {
      const children = await readChildren(path.join(root, relative))
      for (const child of children) {
        if (!child.isDirectory) continue
        const childRelative = relative.length === 0 ? child.name : `${relative}/${child.name}`
        found.push(childRelative)
        await walk(childRelative)
      }
    }
    await walk('')
    return found
  }

  /**
   * Note kind → file-name suffix. `read` is the AI close-reading note
   * (plain <stem>.md, the historical layout); `deep` is the paper-study
   * narrative note, kept as <stem>.研读.md so the two kinds never share a
   * file and one kind's save can never overwrite the other.
   */
  const noteKindSuffix = (kind) => (kind === 'deep' ? '.研读' : '')

  /** Normalize a note kind; anything other than "deep" is the close-read note. */
  const noteKindOf = (kind) => (kind === 'deep' ? 'deep' : 'read')

  /** Note path for one paper: summaries/<paper folders>/<stem><suffix>.md. */
  const summaryPathOf = (paperName, kind = 'read') => {
    const rel = String(paperName ?? '').replace(/\\/g, '/')
    const parts = rel.split('/').filter((part) => part !== '' && part !== '.' && part !== '..')
    const stem = parts.length === 0 ? 'untitled' : path.parse(parts[parts.length - 1]).name
    const suffix = noteKindSuffix(noteKindOf(kind))
    return path.join(summariesDir(), ...parts.slice(0, -1), `${stem}${suffix}.md`)
  }

  /** Flat legacy note path for one paper: summaries/<stem><suffix>.md. */
  const legacySummaryPathOf = (paperName, kind = 'read') => {
    const stem = path.parse(String(paperName ?? '')).name
    return path.join(summariesDir(), `${stem}${noteKindSuffix(noteKindOf(kind))}.md`)
  }

  /** The note path of one kind that exists for a paper, preferring the nested layout. */
  const existingSummaryPathOf = async (paperName, kind = 'read') => {
    const nested = summaryPathOf(paperName, kind)
    if (await fsp.stat(nested).then((s) => s.isFile()).catch(() => false)) return nested
    const legacy = legacySummaryPathOf(paperName, kind)
    if (await fsp.stat(legacy).then((s) => s.isFile()).catch(() => false)) return legacy
    return nested
  }

  /** Workspace-relative path with forward slashes. */
  const toRelative = (absolute) => path.relative(workspace(), absolute).replace(/\\/g, '/')

  /** Note name relative to summaries/, with forward slashes. */
  const toNoteName = (absolute) => path.relative(summariesDir(), absolute).replace(/\\/g, '/')

  /** Paper name relative to PDFs/, with forward slashes. */
  const toPaperName = (absolute) => path.relative(pdfsDir(), absolute).replace(/\\/g, '/')

  /** Move both note kinds and the legacy chat history after a paper rename/move. */
  const movePaperSidecars = async (oldPaper, newPaper) => {
    for (const kind of ['read', 'deep']) {
      const oldSummary = await existingSummaryPathOf(oldPaper, kind)
      const newSummary = summaryPathOf(newPaper, kind)
      if (oldSummary === newSummary) continue
      if (await fsp.stat(oldSummary).then((s) => s.isFile()).catch(() => false)) {
        await fsp.mkdir(path.dirname(newSummary), { recursive: true })
        if (!(await fsp.stat(newSummary).then((s) => s.isFile()).catch(() => false))) {
          await fsp.rename(oldSummary, newSummary)
        }
      }
    }
    const oldHistory = path.join(workspace(), 'chat_history', `${sha1(oldPaper)}.json`)
    const newHistory = path.join(workspace(), 'chat_history', `${sha1(newPaper)}.json`)
    if (await fsp.stat(oldHistory).then((s) => s.isFile()).catch(() => false)) {
      if (!(await fsp.stat(newHistory).then((s) => s.isFile()).catch(() => false))) {
        await fsp.mkdir(path.dirname(newHistory), { recursive: true })
        await fsp.rename(oldHistory, newHistory)
      }
    }
    await moveChatSessionKey(oldPaper, newPaper)
    await pruneEmptySummaryDirs()
  }

  /** Move summaries/<folder> after a folder rename. */
  const moveSummaryFolder = async (oldFolder, newFolder) => {
    const oldPath = under(summariesDir(), oldFolder)
    const newPath = under(summariesDir(), newFolder)
    if (oldPath === newPath) return
    if (await fsp.stat(oldPath).then((s) => s.isDirectory()).catch(() => false)) {
      await fsp.mkdir(path.dirname(newPath), { recursive: true })
      if (!(await fsp.stat(newPath).then((s) => s.isDirectory()).catch(() => false))) {
        await fsp.rename(oldPath, newPath)
      }
    }
  }

  /** Remove summaries subdirectories that became empty. */
  const pruneEmptySummaryDirs = async () => {
    const clean = async (dir) => {
      let removedAny = false
      for (const child of await readChildren(dir)) {
        if (!child.isDirectory) continue
        if (await clean(path.join(dir, child.name))) removedAny = true
      }
      const entries = await readChildren(dir)
      if (dir !== summariesDir() && entries.length === 0) {
        await fsp.rmdir(dir).catch(() => {})
        return true
      }
      return removedAny
    }
    await clean(summariesDir())
  }

  // ── paper chat sessions ─────────────────────────────────────────────────────
  // Each paper can own one dedicated DSH session id; the map lives in the
  // gitignored .cache directory and follows renames and moves.

  /** The chat-session map file path. */
  const chatSessionsPath = () => path.join(cacheDir(), 'paper-sessions.json')

  // ── field studies ───────────────────────────────────────────────────────────
  // Literature-study knowledge bases produced by the paper-study skill:
  // studies/<topic>/README.md plus one markdown page per strong paper.

  /** The studies directory. */
  const studiesDir = () => path.join(workspace(), 'studies')

  /** Every study markdown file, workspace-relative with forward slashes. */
  const listStudies = async () => {
    if (workspace() === null) return []
    const found = []
    const walk = async (relative) => {
      for (const child of await readChildren(path.join(studiesDir(), relative))) {
        const childRelative = relative.length === 0 ? child.name : `${relative}/${child.name}`
        if (child.isDirectory) {
          await walk(childRelative)
          continue
        }
        if (!child.name.toLowerCase().endsWith('.md')) continue
        const stat = await fsp.stat(path.join(studiesDir(), childRelative)).catch(() => null)
        found.push({
          name: childRelative,
          mtime: stat ? Math.floor(stat.mtimeMs / 1000) : 0,
        })
      }
    }
    await walk('')
    found.sort((a, b) => a.name.localeCompare(b.name, 'en'))
    return found
  }

  /** Read one study file by its studies-relative path. */
  const readStudyFile = async (name) => {
    if (workspace() === null) throw new Error('workspace not set')
    const target = under(studiesDir(), name)
    const content = await fsp.readFile(target, 'utf8').catch(() => null)
    if (content === null) throw new Error(`study file not found: ${name}`)
    return { name: path.relative(studiesDir(), target).replace(/\\/g, '/'), content }
  }

  /** One study sidecar file's byte ceiling for the serving route. */
  const MAX_STUDY_ASSET_BYTES = 8 * 1024 * 1024

  /**
   * Absolute path of one sidecar file under studies/ (audit scripts, data,
   * images) for the browser-serving route; traversal-safe and size-bounded.
   */
  const studyAssetPath = async (name) => {
    if (workspace() === null) throw new Error('workspace not set')
    const target = under(studiesDir(), name)
    const stat = await fsp.stat(target).catch(() => null)
    if (stat === null || !stat.isFile()) throw new Error(`study file not found: ${name}`)
    if (stat.size > MAX_STUDY_ASSET_BYTES) throw new Error(`study file too large to serve: ${name}`)
    return target
  }

  /** One study file's byte ceiling. */
  const MAX_STUDY_BYTES = 1024 * 1024

  /**
   * Write (or replace) one study file; the path stays under studies/ and
   * must end with .md so the skill cannot touch the PDFs or notes trees.
   */
  const writeStudyFile = async (name, content) => {
    await ensureWorkspace()
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new Error('study content must be a non-empty string')
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_STUDY_BYTES) {
      throw new Error('study content exceeds the 1 MiB ceiling')
    }
    const rel = String(name ?? '').replace(/\\/g, '/')
    const parts = rel.split('/').filter((part) => part !== '' && part !== '.' && part !== '..')
    if (parts.length === 0 || !parts[parts.length - 1].toLowerCase().endsWith('.md')) {
      throw new Error('study path must name a .md file, like "vla-study/README.md"')
    }
    const target = path.join(studiesDir(), ...parts)
    await fsp.mkdir(path.dirname(target), { recursive: true })
    await fsp.writeFile(target, content, 'utf8')
    return path.relative(studiesDir(), target).replace(/\\/g, '/')
  }

  /** Read the paper → session id map (empty when absent or unreadable). */
  const readChatSessions = async () => {
    const raw = await fsp.readFile(chatSessionsPath(), 'utf8').catch(() => null)
    if (raw === null) return {}
    try {
      const data = JSON.parse(raw)
      if (data === null || typeof data !== 'object' || Array.isArray(data)) return {}
      const map = {}
      for (const [paper, sessionId] of Object.entries(data)) {
        if (typeof sessionId === 'string' && sessionId.length > 0) map[paper] = sessionId
      }
      return map
    } catch {
      return {}
    }
  }

  /** Write the whole paper → session id map. */
  const writeChatSessions = async (map) => {
    await fsp.mkdir(cacheDir(), { recursive: true })
    await fsp.writeFile(chatSessionsPath(), JSON.stringify(map, null, 2), 'utf8')
  }

  /** Set (or clear, with an empty id) one paper's dedicated chat session. */
  const setChatSession = async (paperName, sessionId) => {
    await ensureWorkspace()
    const key = String(paperName ?? '').replace(/\\/g, '/')
    if (key.length === 0) throw new Error('paper must be a non-empty string')
    const map = await readChatSessions()
    if (typeof sessionId === 'string' && sessionId.length > 0) map[key] = sessionId
    else delete map[key]
    await writeChatSessions(map)
    return { paper: key, sessionId: map[key] ?? null }
  }

  /** Move mapping keys when a paper or folder is renamed/moved. */
  const moveChatSessionKey = async (from, to) => {
    const map = await readChatSessions()
    let changed = false
    for (const key of Object.keys(map)) {
      let next = null
      if (key === from) next = to
      else if (key.startsWith(`${from}/`)) next = `${to}/${key.slice(from.length + 1)}`
      if (next !== null && next !== key) {
        map[next] = map[key]
        delete map[key]
        changed = true
      }
    }
    if (changed) await writeChatSessions(map)
  }

  /** Drop mapping keys for a deleted paper or folder (the sessions stay). */
  const removeChatSessionKeys = async (target) => {
    const map = await readChatSessions()
    let changed = false
    for (const key of Object.keys(map)) {
      if (key === target || key.startsWith(`${target}/`)) {
        delete map[key]
        changed = true
      }
    }
    if (changed) await writeChatSessions(map)
  }

  /**
   * Folders and papers with note/cache availability. Papers carry their
   * workspace-relative name (folders included, forward slashes).
   */
  const listPapers = async () => {
    if (workspace() === null) return { folders: [], papers: [] }
    const folders = await listFolders()
    const papers = []
    const walk = async (relative) => {
      for (const child of await readChildren(path.join(pdfsDir(), relative))) {
        const childRelative = relative.length === 0 ? child.name : `${relative}/${child.name}`
        if (child.isDirectory) {
          await walk(childRelative)
          continue
        }
        if (!child.name.toLowerCase().endsWith('.pdf')) continue
        const notes = {}
        for (const kind of ['read', 'deep']) {
          const note = await existingSummaryPathOf(childRelative, kind)
          notes[kind] = await fsp.stat(note).then((s) => s.isFile()).catch(() => false)
        }
        const hasNote = notes.read || notes.deep
        const cacheFile = path.join(cacheDir(), `${path.parse(child.name).name}.md`)
        const hasCache = await fsp.stat(cacheFile).then((s) => s.isFile()).catch(() => false)
        papers.push({
          name: childRelative,
          display: child.name,
          folder: relative,
          hasNote,
          notes,
          hasCache,
        })
      }
    }
    await walk('')
    papers.sort((a, b) => (a.folder + '/' + a.display).localeCompare(b.folder + '/' + b.display, 'en'))
    return { folders, papers }
  }

  /** All notes (the knowledge base) with modification times. */
  const listNotes = async () => {
    if (workspace() === null) return []
    const notes = []
    const walk = async (relative) => {
      for (const child of await readChildren(path.join(summariesDir(), relative))) {
        const childRelative = relative.length === 0 ? child.name : `${relative}/${child.name}`
        if (child.isDirectory) {
          await walk(childRelative)
          continue
        }
        if (!child.name.toLowerCase().endsWith('.md')) continue
        const stat = await fsp.stat(path.join(summariesDir(), childRelative)).catch(() => null)
        notes.push({
          name: childRelative,
          kind: /\.研读\.md$/i.test(child.name) ? 'deep' : 'read',
          mtime: stat ? Math.floor(stat.mtimeMs / 1000) : 0,
        })
      }
    }
    await walk('')
    notes.sort((a, b) => a.name.localeCompare(b.name, 'en'))
    return notes
  }

  /** One note's Markdown content by its relative path or by its paper name (one kind). */
  const readNote = async (name, kind = 'read') => {
    if (workspace() === null) throw new Error('workspace not set')
    const rawName = String(name ?? '')
    const direct = under(summariesDir(), rawName.replace(/\.pdf$/i, '.md'))
    const viaPaper = rawName.toLowerCase().endsWith('.pdf')
      ? await existingSummaryPathOf(rawName, kind)
      : direct
    const target = viaPaper !== direct && (await fsp.stat(viaPaper).then((s) => s.isFile()).catch(() => false))
      ? viaPaper
      : direct
    const raw = await fsp.readFile(target, 'utf8').catch(() => null)
    if (raw === null) throw new Error(`note not found: ${name}`)
    // The old app wrapped saved records in HTML comment markers; strip them so
    // readers see clean Markdown while the files on disk stay untouched.
    const content = raw
      .replace(/<!--\s*paperapp-summary-record[\s\S]*?-->\s*/g, '')
      .replace(/<!--\s*\/paperapp-summary-record\s*-->\s*/g, '')
      .trim()
    return { name: toNoteName(target), content }
  }

  /**
   * Save one paper's note of one kind. Same-kind replacement requires
   * `overwrite: true` (the user confirmed); the other kind always lives in
   * its own file (see noteKindSuffix) and is never touched.
   */
  const saveNote = async (paperName, content, options = {}) => {
    await ensureWorkspace()
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new Error('note content must be a non-empty string')
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_NOTE_BYTES) {
      throw new Error('note content exceeds the 4 MiB ceiling')
    }
    const kind = noteKindOf(options.kind)
    const target = summaryPathOf(paperName, kind)
    const legacy = legacySummaryPathOf(paperName, kind)
    const existing = await existingSummaryPathOf(paperName, kind)
    const exists = await fsp.stat(existing).then((s) => s.isFile()).catch(() => false)
    if (exists && options.overwrite !== true) {
      throw new Error(
        `note already exists: ${toNoteName(existing)}; ask the user before overwriting, `
        + 'then retry save_note with overwrite: true (kind: "deep" keeps the close-read note untouched)',
      )
    }
    await fsp.mkdir(path.dirname(target), { recursive: true })
    await fsp.writeFile(target, content, 'utf8')
    if (legacy !== target) await fsp.rm(legacy, { force: true }).catch(() => {})
    return toNoteName(target)
  }

  /** Delete one note by relative path, pruning empty folders. */
  const deleteNote = async (name) => {
    const target = under(summariesDir(), String(name ?? '').replace(/\.pdf$/i, '.md'))
    await fsp.rm(target, { force: true }).catch(() => {})
    await pruneEmptySummaryDirs()
    return true
  }

  /** Case-insensitive substring search across all notes with snippets. */
  const searchNotes = async (query) => {
    const q = String(query ?? '').trim().toLowerCase()
    if (q.length === 0 || workspace() === null) return []
    const results = []
    const walk = async (relative) => {
      for (const child of await readChildren(path.join(summariesDir(), relative))) {
        const childRelative = relative.length === 0 ? child.name : `${relative}/${child.name}`
        if (child.isDirectory) {
          await walk(childRelative)
          continue
        }
        if (!child.name.toLowerCase().endsWith('.md')) continue
        const text = await fsp.readFile(path.join(summariesDir(), childRelative), 'utf8').catch(() => '')
        const lower = text.toLowerCase()
        const index = lower.indexOf(q)
        if (index < 0) continue
        results.push({
          name: childRelative,
          snippet: text.slice(Math.max(0, index - 80), index + 160).replace(/\s+/g, ' '),
        })
      }
    }
    await walk('')
    return results
  }

  /**
   * One paper's location and cached Markdown chunk. The cached Markdown was
   * produced by the original application; papers without one are read by the
   * agent itself from the returned absolute PDF path.
   */
  const readPaper = async (paperName, offset = 1, limit = READ_CHUNK_LINES) => {
    if (workspace() === null) throw new Error('workspace not set')
    const pdfPath = under(pdfsDir(), paperName)
    if (!(await fsp.stat(pdfPath).then((s) => s.isFile()).catch(() => false))) {
      throw new Error(`paper not found: ${paperName}`)
    }
    const cacheFile = path.join(cacheDir(), `${path.parse(path.basename(paperName)).name}.md`)
    const result = {
      paper: paperName,
      pdfPath,
      hasCache: await fsp.stat(cacheFile).then((s) => s.isFile()).catch(() => false),
      offset: Math.max(1, Number.isSafeInteger(offset) ? offset : 1),
      limit: Math.max(1, Math.min(2000, Number.isSafeInteger(limit) ? limit : READ_CHUNK_LINES)),
    }
    if (!result.hasCache) return result
    const text = await fsp.readFile(cacheFile, 'utf8')
    const lines = text.split(/\r?\n/)
    result.totalLines = lines.length
    result.eof = result.offset + result.limit >= lines.length
    result.text = lines.slice(result.offset - 1, result.offset - 1 + result.limit).join('\n')
    return result
  }

  /** Download one arXiv paper into a folder; returns the stored relative name. */
  const downloadArxiv = async (url, folder = '', filename = '') => {
    await ensureWorkspace()
    const match = /(\d{4}\.\d{4,5}(?:v\d+)?)/.exec(String(url ?? ''))
    if (match === null) throw new Error('no arXiv id in the URL')
    const arxivId = match[1]
    let name = String(filename ?? '').trim() || `${arxivId}.pdf`
    name = path.basename(name).replace(/[<>:"/\\|?*]+/g, '_').trim() || `${arxivId}.pdf`
    if (!name.toLowerCase().endsWith('.pdf')) name += '.pdf'
    const folderRel = String(folder ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (folderRel.split('/').some((part) => part === '..' || part === '.')) {
      throw new Error('invalid folder')
    }
    const destDir = folderRel.length === 0 ? pdfsDir() : path.join(pdfsDir(), folderRel)
    await fsp.mkdir(destDir, { recursive: true })
    const dest = path.join(destDir, name)
    const relative = toPaperName(dest)
    if (await fsp.stat(dest).then((s) => s.isFile()).catch(() => false)) {
      return { name: relative, status: 'exists' }
    }
    const response = await fetch(`https://arxiv.org/pdf/${arxivId}`, {
      headers: { 'User-Agent': 'Mozilla/5.0 (paper-library)' },
      signal: AbortSignal.timeout(180_000),
    })
    if (!response.ok) throw new Error(`arxiv download failed: HTTP ${response.status}`)
    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.length < 1024) throw new Error('arxiv download too small to be a PDF')
    await fsp.writeFile(dest, bytes)
    return { name: relative, status: 'downloaded' }
  }

  /** Create a folder under PDFs. */
  const createFolder = async (folder) => {
    await ensureWorkspace()
    const folderRel = String(folder ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (folderRel.length === 0 || folderRel.split('/').some((part) => part === '..' || part === '.')) {
      throw new Error('invalid folder name')
    }
    await fsp.mkdir(path.join(pdfsDir(), folderRel), { recursive: true })
    return folderRel
  }

  /** Rename one paper or folder inside PDFs, moving its note and history along. */
  const renameEntry = async (from, to) => {
    if (workspace() === null) throw new Error('workspace not set')
    const oldPath = under(pdfsDir(), from)
    const newName = path.basename(String(to ?? ''))
    if (newName.length === 0 || newName === '.' || newName === '..') throw new Error('invalid new name')
    const newPath = path.join(path.dirname(oldPath), newName)
    if (!(await fsp.stat(oldPath).catch(() => null))) throw new Error(`not found: ${from}`)
    await fsp.rename(oldPath, newPath)
    const newRelative = toPaperName(newPath)
    const isFile = (await fsp.stat(newPath)).isFile()
    if (isFile) await movePaperSidecars(from, newRelative)
    else {
      await moveSummaryFolder(from, newRelative)
      await moveChatSessionKey(from, newRelative)
    }
    return newRelative
  }

  /** Move one paper into another folder, moving its note and history along. */
  const movePaper = async (paper, folder) => {
    if (workspace() === null) throw new Error('workspace not set')
    const src = under(pdfsDir(), paper)
    if (!(await fsp.stat(src).then((s) => s.isFile()).catch(() => false))) {
      throw new Error(`paper not found: ${paper}`)
    }
    const folderRel = String(folder ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
    if (folderRel.split('/').some((part) => part === '..' || part === '.')) {
      throw new Error('invalid folder')
    }
    const destDir = folderRel.length === 0 ? pdfsDir() : path.join(pdfsDir(), folderRel)
    await fsp.mkdir(destDir, { recursive: true })
    const dest = path.join(destDir, path.basename(src))
    await fsp.rename(src, dest)
    const newRelative = toPaperName(dest)
    await movePaperSidecars(paper, newRelative)
    return newRelative
  }

  /** Delete one paper or folder under PDFs (the note and chat sessions are kept). */
  const deleteEntry = async (target) => {
    if (workspace() === null) throw new Error('workspace not set')
    const targetPath = under(pdfsDir(), target)
    const stat = await fsp.stat(targetPath).catch(() => null)
    if (stat === null) throw new Error(`not found: ${target}`)
    if (targetPath.toLowerCase() === pdfsDir().toLowerCase()) throw new Error('refusing to delete PDFs root')
    await fsp.rm(targetPath, { recursive: true, force: true })
    await removeChatSessionKeys(target)
    return true
  }

  /** Reveal one paper or folder in the system file explorer. */
  const revealEntry = async (target) => {
    if (workspace() === null) throw new Error('workspace not set')
    const targetPath = under(pdfsDir(), target)
    const stat = await fsp.stat(targetPath).catch(() => null)
    if (stat === null) throw new Error(`not found: ${target}`)
    if (process.platform === 'win32') {
      const child = stat.isFile()
        ? spawn('explorer', [`/select,${targetPath}`], { detached: true, stdio: 'ignore' })
        : spawn('explorer', [targetPath], { detached: true, stdio: 'ignore' })
      child.unref()
      return true
    }
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open'
    const child = spawn(opener, [path.dirname(targetPath)], { detached: true, stdio: 'ignore' })
    child.unref()
    return true
  }

  /** Absolute PDF path for serving bytes. */
  const pdfPathOf = async (paper) => {
    if (workspace() === null) throw new Error('workspace not set')
    const target = under(pdfsDir(), paper)
    const stat = await fsp.stat(target).catch(() => null)
    if (stat === null || !stat.isFile()) throw new Error(`paper not found: ${paper}`)
    return target
  }

  /** One git command run in the workspace. */
  const runGit = async (args, timeoutMs = 120_000) => {
    const ws = workspace()
    if (ws === null) throw new Error('workspace not set')
    const child = spawn('git', args, { cwd: ws, windowsHide: true })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    const code = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { child.kill(); resolve(-1) }, timeoutMs)
      child.on('error', (error) => {
        clearTimeout(timer)
        reject(error.code === 'ENOENT' ? new Error('git not found on PATH') : error)
      })
      child.on('close', (exitCode) => { clearTimeout(timer); resolve(exitCode ?? -1) })
    })
    return {
      ok: code === 0,
      code,
      out: stdout.trim().slice(0, 8000),
      err: stderr.trim().slice(0, 8000),
      cmd: `git ${args.join(' ')}`,
    }
  }

  /** Initialize the repo, identity, and remote; returns command logs. */
  const ensureGitRepo = async (remote) => {
    const ws = await ensureWorkspace()
    const logs = []
    if (!(await fsp.stat(path.join(ws, '.git')).then((s) => s.isDirectory()).catch(() => false))) {
      logs.push(await runGit(['init']))
    }
    const ignorePath = path.join(ws, '.gitignore')
    const existing = await fsp.readFile(ignorePath, 'utf8').catch(() => '')
    const lines = existing.split(/\r?\n/)
    let changed = false
    for (const item of SYNC_GITIGNORE) {
      if (!lines.includes(item)) { lines.push(item); changed = true }
    }
    if (changed) await fsp.writeFile(ignorePath, `${lines.join('\n').trim()}\n`, 'utf8')
    logs.push(await runGit(['config', 'user.name', 'PaperApp']))
    logs.push(await runGit(['config', 'user.email', 'paperapp@local']))
    if (String(remote ?? '').trim().length > 0) {
      const existingRemote = await runGit(['remote', 'get-url', 'origin'])
      logs.push(existingRemote.ok
        ? await runGit(['remote', 'set-url', 'origin', remote])
        : await runGit(['remote', 'add', 'origin', remote]))
    }
    return { workspace: ws, logs }
  }

  /** Workspace git snapshot for the panel. */
  const gitStatus = async () => {
    const result = { initialized: false, remote: '', branch: '', dirty: false, changes: 0, lastCommit: '' }
    if (workspace() === null) return result
    const hasRepo = await fsp.stat(path.join(workspace(), '.git')).then((s) => s.isDirectory()).catch(() => false)
    if (!hasRepo) return result
    result.initialized = true
    const remote = await runGit(['remote', 'get-url', 'origin'])
    if (remote.ok) result.remote = remote.out
    const branch = await runGit(['branch', '--show-current'])
    if (branch.ok) result.branch = branch.out
    const status = await runGit(['status', '--porcelain'])
    if (status.ok) {
      result.changes = status.out.split('\n').filter((line) => line.trim().length > 0).length
      result.dirty = result.changes > 0
    }
    const last = await runGit(['log', '-1', '--pretty=%h %ad %s', '--date=short'])
    if (last.ok) result.lastCommit = last.out
    return result
  }

  /** Stage, commit, and push the library; returns the command logs. */
  const gitSync = async () => {
    const remoteRow = await readPaperappConfig()
    let remote = String(settings.gitRemote ?? '').trim() || String(remoteRow.git_remote ?? '').trim()
    const { logs } = await ensureGitRepo(remote)
    logs.push(await runGit(['add', 'PDFs', 'summaries', 'chat_history', '.gitignore']))
    const staged = await runGit(['diff', '--cached', '--quiet'])
    if (staged.code === 1) {
      const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19)
      logs.push(await runGit(['commit', '-m', `PaperApp sync ${stamp}`]))
    }
    if (remote.length > 0) {
      const branch = await runGit(['branch', '--show-current'])
      const branchName = branch.ok && branch.out.length > 0 ? branch.out : 'main'
      const fetch = await runGit(['fetch', 'origin'])
      logs.push(fetch)
      if (fetch.ok) {
        const remoteBranch = await runGit(['rev-parse', '--verify', `origin/${branchName}`])
        if (remoteBranch.ok) {
          logs.push(await runGit(['pull', '--rebase', 'origin', branchName], 180_000))
        }
      }
      logs.push(await runGit(['push', '-u', 'origin', branchName], 180_000))
    }
    const critical = logs.filter((log) => !log.cmd.startsWith('git fetch'))
    return { ok: critical.every((log) => log.ok), logs, status: await gitStatus() }
  }

  /** Whole-library snapshot for the panel. */
  const state = async () => {
    const [papers, notes, git, chatSessions, studies] = await Promise.all([
      listPapers(), listNotes(), gitStatus(), readChatSessions(), listStudies(),
    ])
    return {
      workspace: workspace(),
      folders: papers.folders,
      papers: papers.papers,
      notes,
      git,
      chatSessions,
      studies,
    }
  }

  /** Sorted "name|mtime|size" lines for every file under one directory. */
  const fileSignature = async (base, relative = '') => {
    const lines = []
    for (const child of await readChildren(path.join(base, relative))) {
      const childRelative = relative.length === 0 ? child.name : `${relative}/${child.name}`
      if (child.isDirectory) {
        lines.push(...await fileSignature(base, childRelative))
        continue
      }
      const stat = await fsp.stat(path.join(base, childRelative)).catch(() => null)
      lines.push(`${childRelative}|${stat ? Math.floor(stat.mtimeMs) : 0}|${stat ? stat.size : 0}`)
    }
    return lines
  }

  /**
   * Cheap workspace fingerprint for the panel's auto-refresh poll: any file
   * change under PDFs/, summaries/, or studies/ yields a new signature.
   */
  const revision = async () => {
    if (workspace() === null) return { signature: '' }
    const [papers, notes, studies] = await Promise.all([
      fileSignature(pdfsDir()), fileSignature(summariesDir()), fileSignature(studiesDir()),
    ])
    return { signature: sha1([...papers, ...notes, ...studies].join('\n')) }
  }

  /** Persist a new workspace path to the original app's config file. */
  const persistLegacyWorkspace = async (value) => {
    await fsp.mkdir(path.dirname(paperappConfigPath), { recursive: true })
    const existing = await readPaperappConfig()
    existing.workspace = value
    await fsp.writeFile(paperappConfigPath, JSON.stringify(existing, null, 2), 'utf8')
  }

  /**
   * Persist the close-reading prompt to the original app's config file,
   * preserving every other field recorded there.
   */
  const saveReadingPrompt = async (content) => {
    if (typeof content !== 'string' || content.trim().length === 0) {
      throw new Error('prompt content must be a non-empty string')
    }
    if (Buffer.byteLength(content, 'utf8') > MAX_NOTE_BYTES) {
      throw new Error('prompt content exceeds the 4 MiB ceiling')
    }
    await fsp.mkdir(path.dirname(paperappConfigPath), { recursive: true })
    const existing = await readPaperappConfig()
    existing.summarize_prompt = content
    await fsp.writeFile(paperappConfigPath, JSON.stringify(existing, null, 2), 'utf8')
    return content
  }

  return {
    workspace,
    ensureWorkspace,
    readingPrompt,
    listPapers,
    listNotes,
    readNote,
    saveNote,
    deleteNote,
    searchNotes,
    readPaper,
    downloadArxiv,
    createFolder,
    renameEntry,
    movePaper,
    deleteEntry,
    revealEntry,
    pdfPathOf,
    gitStatus,
    gitSync,
    state,
    revision,
    setChatSession,
    readChatSessions,
    listStudies,
    readStudyFile,
    studyAssetPath,
    writeStudyFile,
    persistLegacyWorkspace,
    saveReadingPrompt,
    readPaperappConfig,
  }
}
