/**
 * paper-library CLI: one command per paper-library operation.
 *
 * The command surface mirrors the 18 actions of the original DSH plugin tool,
 * plus a few housekeeping commands (version, status, delete-note,
 * set-reading-prompt). Every command prints one JSON object on stdout so an
 * agent can parse the result without scraping prose.
 *
 * Workspace resolution order: --workspace flag → PAPER_LIBRARY_WORKSPACE env →
 * ~/.paper-library/config.json → ~/.paperapp/config.json (the original app).
 */

import { promises as fsp } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createLibrary, messageOf } from './library.js'

/** This package's own config, written by set-workspace. */
const CONFIG_PATH = path.join(os.homedir(), '.paper-library', 'config.json')

/** The original 论文管理助手 config (workspace, summarize_prompt, git_remote). */
const LEGACY_CONFIG_PATH = path.join(os.homedir(), '.paperapp', 'config.json')

/** CLI version reported by `version`. */
const VERSION = '1.0.0'

/** Read a JSON object file, or an empty object when it is missing/broken. */
const readJsonFile = async (file) => {
  try {
    const data = JSON.parse(await fsp.readFile(file, 'utf8'))
    return data !== null && typeof data === 'object' && !Array.isArray(data) ? data : {}
  } catch {
    return {}
  }
}

/** Write a JSON object file, creating its directory. */
const writeJsonFile = async (file, value) => {
  await fsp.mkdir(path.dirname(file), { recursive: true })
  await fsp.writeFile(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/** Collect stdin as UTF-8 text. */
const readStdin = async () => {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

/**
 * Split argv into positionals and flags. `--key=value`, `--key value`, and a
 * bare `--flag` (boolean true) are all accepted; `-` is a value, not a flag.
 */
const parseArgs = (argv) => {
  const positional = []
  const flags = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = String(argv[index])
    if (token === '--') {
      positional.push(...argv.slice(index + 1))
      break
    }
    if (token.startsWith('--') && token.length > 2) {
      const eq = token.indexOf('=')
      if (eq > 2) {
        flags[token.slice(2, eq)] = token.slice(eq + 1)
        continue
      }
      const name = token.slice(2)
      const next = argv[index + 1]
      if (next === undefined || (String(next).startsWith('--') && String(next).length > 2)) {
        flags[name] = true
        continue
      }
      flags[name] = String(next)
      index += 1
      continue
    }
    positional.push(token)
  }
  return { positional, flags }
}

/** One flag as a string, or undefined when absent/boolean. */
const flagString = (flags, name) => {
  const value = flags[name]
  if (value === undefined || value === true) return undefined
  const text = String(value).trim()
  return text.length > 0 ? text : undefined
}

/** One flag as a positive integer, or undefined. */
const flagInt = (flags, name) => {
  const raw = flagString(flags, name)
  if (raw === undefined) return undefined
  const value = Number(raw)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** One flag as a boolean (accepts `--flag`, `--flag true`, `--flag=false`). */
const flagBool = (flags, name) => {
  const value = flags[name]
  if (value === true) return true
  if (value === undefined) return false
  return /^(true|1|yes)$/i.test(String(value).trim())
}

/** A required positional argument. */
const arg = (positional, index, name) => {
  const value = positional[index]
  if (value === undefined || String(value).trim().length === 0) {
    throw new Error(`missing argument: ${name}`)
  }
  return String(value)
}

/**
 * Markdown content from `--content-file <path>` (`-` reads stdin) or
 * `--content <text>`. Large notes go through a file or stdin so the shell
 * never has to quote them.
 */
const contentOf = async (flags, { required = true } = {}) => {
  const file = flagString(flags, 'content-file')
  if (file !== undefined) {
    const text = file === '-' ? await readStdin() : await fsp.readFile(path.resolve(file), 'utf8')
    if (text.trim().length === 0 && required) throw new Error('content is empty')
    return text
  }
  const inline = typeof flags.content === 'string' ? flags.content : undefined
  if (inline !== undefined && inline.trim().length > 0) return inline
  if (required) throw new Error('missing content: pass --content-file <path> (or "-" to read stdin) or --content <text>')
  return undefined
}

/** Note kind from `--kind`, defaulting to the close-read note. */
const kindOf = (flags) => {
  const kind = flagString(flags, 'kind')
  if (kind === undefined) return 'read'
  if (kind !== 'read' && kind !== 'deep') throw new Error('invalid --kind: use "read" or "deep"')
  return kind
}

/** Effective workspace: flag → env → own config → original app config. */
const resolveWorkspace = async (flags) => {
  const flagged = flagString(flags, 'workspace')
  if (flagged !== undefined) return flagged
  const fromEnv = String(process.env.PAPER_LIBRARY_WORKSPACE ?? '').trim()
  if (fromEnv.length > 0) return fromEnv
  const own = await readJsonFile(CONFIG_PATH)
  const ownWorkspace = String(own.workspace ?? '').trim()
  if (ownWorkspace.length > 0) return ownWorkspace
  const legacy = await readJsonFile(LEGACY_CONFIG_PATH)
  const legacyWorkspace = String(legacy.workspace ?? '').trim()
  return legacyWorkspace.length > 0 ? legacyWorkspace : ''
}

/** Compact library listing: papers, folders, studies and git state. */
const listLibrary = async (lib, flags) => {
  const state = await lib.state()
  const payload = {
    workspace: state.workspace,
    folders: state.folders,
    papers: state.papers,
    studies: state.studies,
    git: state.git,
    counts: {
      papers: state.papers.length,
      notes: state.notes.length,
      folders: state.folders.length,
      studies: state.studies.length,
      withNote: state.papers.filter((paper) => paper.hasNote).length,
      withCache: state.papers.filter((paper) => paper.hasCache).length,
    },
  }
  if (flagBool(flags, 'notes')) payload.notes = state.notes
  return payload
}

/** Command table: name → { usage, run }. */
const COMMANDS = {
  version: {
    usage: 'version',
    run: async () => ({ name: 'paper-library-cli', version: VERSION }),
  },

  status: {
    usage: 'status',
    run: async (positional, flags, lib) => {
      const workspace = lib.workspace()
      if (workspace === null) {
        return {
          ok: true,
          version: VERSION,
          workspace: null,
          configured: false,
          hint: 'run "paper-library set-workspace <绝对路径>" to point the library at a folder',
        }
      }
      const exists = await fsp.stat(workspace).then((stat) => stat.isDirectory()).catch(() => false)
      const state = await lib.state()
      return {
        ok: true,
        version: VERSION,
        workspace,
        configured: true,
        exists,
        counts: {
          papers: state.papers.length,
          notes: state.notes.length,
          studies: state.studies.length,
        },
        git: { initialized: state.git.initialized, branch: state.git.branch, changes: state.git.changes },
      }
    },
  },

  list: {
    usage: 'list [--notes]',
    run: async (positional, flags, lib) => listLibrary(lib, flags),
  },

  read: {
    usage: 'read <paper> [--offset N] [--limit N]',
    run: async (positional, flags, lib) => {
      const paper = arg(positional, 0, 'paper')
      return lib.readPaper(paper, flagInt(flags, 'offset') ?? 1, flagInt(flags, 'limit') ?? 400)
    },
  },

  'reading-prompt': {
    usage: 'reading-prompt',
    run: async (positional, flags, lib) => ({ prompt: await lib.readingPrompt() }),
  },

  'set-reading-prompt': {
    usage: 'set-reading-prompt --content-file <path>|--content <text>',
    run: async (positional, flags, lib) => {
      const content = await contentOf(flags)
      await lib.saveReadingPrompt(content)
      return { ok: true, saved: true, file: LEGACY_CONFIG_PATH }
    },
  },

  'read-note': {
    usage: 'read-note <name|paper.pdf> [--kind read|deep]',
    run: async (positional, flags, lib) => {
      const name = arg(positional, 0, 'name')
      return lib.readNote(name, kindOf(flags))
    },
  },

  'save-note': {
    usage: 'save-note <paper> --content-file <path>|--content <text> [--kind read|deep] [--overwrite]',
    run: async (positional, flags, lib) => {
      const paper = arg(positional, 0, 'paper')
      const content = await contentOf(flags)
      const kind = kindOf(flags)
      const file = await lib.saveNote(paper, content, { kind, overwrite: flagBool(flags, 'overwrite') })
      return { ok: true, file, kind }
    },
  },

  'delete-note': {
    usage: 'delete-note <name>',
    run: async (positional, flags, lib) => {
      const name = arg(positional, 0, 'name')
      await lib.deleteNote(name)
      return { ok: true, name }
    },
  },

  'search-notes': {
    usage: 'search-notes <query>',
    run: async (positional, flags, lib) => {
      const query = arg(positional, 0, 'query')
      const results = await lib.searchNotes(query)
      return { ok: true, query, count: results.length, results }
    },
  },

  download: {
    usage: 'download <arxiv-url|id> [--folder <dir>] [--filename <name>]',
    run: async (positional, flags, lib) => {
      const url = arg(positional, 0, 'url')
      const value = await lib.downloadArxiv(url, flagString(flags, 'folder') ?? '', flagString(flags, 'filename') ?? '')
      return { ok: true, ...value }
    },
  },

  rename: {
    usage: 'rename <from> <to>',
    run: async (positional, flags, lib) => {
      const from = arg(positional, 0, 'from')
      const to = arg(positional, 1, 'to')
      const name = await lib.renameEntry(from, to)
      return { ok: true, name }
    },
  },

  move: {
    usage: 'move <paper> [--folder <dir>]',
    run: async (positional, flags, lib) => {
      const paper = arg(positional, 0, 'paper')
      const name = await lib.movePaper(paper, flagString(flags, 'folder') ?? '')
      return { ok: true, name }
    },
  },

  delete: {
    usage: 'delete <target>',
    run: async (positional, flags, lib) => {
      const target = arg(positional, 0, 'target')
      await lib.deleteEntry(target)
      return { ok: true, target }
    },
  },

  'create-folder': {
    usage: 'create-folder <folder>',
    run: async (positional, flags, lib) => {
      const folder = arg(positional, 0, 'folder')
      const created = await lib.createFolder(folder)
      return { ok: true, folder: created }
    },
  },

  reveal: {
    usage: 'reveal <target>',
    run: async (positional, flags, lib) => {
      const target = arg(positional, 0, 'target')
      await lib.revealEntry(target)
      return { ok: true, target }
    },
  },

  'git-status': {
    usage: 'git-status',
    run: async (positional, flags, lib) => ({ ok: true, ...(await lib.gitStatus()) }),
  },

  'git-sync': {
    usage: 'git-sync',
    run: async (positional, flags, lib) => lib.gitSync(),
  },

  'set-workspace': {
    usage: 'set-workspace <absolute-path>',
    run: async (positional, flags, lib) => {
      const target = arg(positional, 0, 'path')
      await lib.persistLegacyWorkspace(target)
      await writeJsonFile(CONFIG_PATH, { ...(await readJsonFile(CONFIG_PATH)), workspace: target })
      return { ok: true, workspace: target }
    },
  },

  'study-list': {
    usage: 'study-list',
    run: async (positional, flags, lib) => {
      const studies = await lib.listStudies()
      return { ok: true, count: studies.length, studies }
    },
  },

  'study-read': {
    usage: 'study-read <studies-relative .md path>',
    run: async (positional, flags, lib) => {
      const studyPath = arg(positional, 0, 'path')
      return { ok: true, ...(await lib.readStudyFile(studyPath)) }
    },
  },

  'study-write': {
    usage: 'study-write <studies-relative .md path> --content-file <path>|--content <text>',
    run: async (positional, flags, lib) => {
      const studyPath = arg(positional, 0, 'path')
      const content = await contentOf(flags)
      const file = await lib.writeStudyFile(studyPath, content)
      return { ok: true, file }
    },
  },
}

/** Printed by --help, help, and a bare invocation. */
const HELP = `paper-library — 本地论文库命令行

用法: paper-library <command> [args] [--workspace <dir>]

命令:
${Object.entries(COMMANDS).map(([name, entry]) => `  ${entry.usage}`).join('\n')}

说明:
  - 每条命令输出一个 JSON 对象：成功含 "ok": true，失败含 "ok": false 与 "error"。
  - 工作区取值顺序：--workspace → PAPER_LIBRARY_WORKSPACE → ~/.paper-library/config.json → ~/.paperapp/config.json。
  - 长文本（笔记、调研页）用 --content-file <path> 或 --content-file -（stdin）传入，避免命令行转义问题。
  - 论文名是相对 PDFs/ 的路径，用正斜杠，例如 "vla/openvla.pdf"。
`

/** Run one command; returns the process exit code. */
export async function run(argv) {
  const { positional, flags } = parseArgs(argv)
  const command = positional.shift()

  if (command === undefined || command === 'help' || command === '-h' || flagBool(flags, 'help')) {
    process.stdout.write(HELP)
    return command === undefined ? 2 : 0
  }

  const entry = COMMANDS[command]
  if (entry === undefined) {
    process.stdout.write(`${JSON.stringify({ ok: false, error: `unknown command: ${command}`, commands: Object.keys(COMMANDS) }, null, 2)}\n`)
    return 2
  }

  const workspace = await resolveWorkspace(flags)
  const lib = createLibrary({ workspace, readingPrompt: '', gitRemote: '' })

  try {
    const value = await entry.run(positional, flags, lib)
    process.stdout.write(`${JSON.stringify(value ?? { ok: true }, null, 2)}\n`)
    return 0
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ ok: false, command, error: messageOf(error) }, null, 2)}\n`)
    return 1
  }
}
