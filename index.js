/**
 * External editor — Host half.
 *
 * Opens the composer draft in a terminal editor or a GUI editor, waits for it
 * to exit, and returns the edited text to the browser half.
 *
 * The browser half never shells out: it calls the Connection RPC channel
 * registered here (`/external-editor`) through the page's own Connection
 * client. Framing, body limits, admission, and error envelopes belong to
 * Connection, so this plugin owns only the endpoints. The handler refuses every
 * non-owner Peer, so only a locally authenticated page can ask for an editor.
 * The edited draft is handed back through the same channel and the temporary
 * directory is removed afterwards.
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

/** Cordis plugin name. */
export const name = 'external-editor'

/** Required Host services: the Connection RPC carrier that mounts this plugin's channel on the WebServer, process spawning, and timers (`std:timer` since DSH 0.4). */
export const inject = ['connection', 'subprocess', 'std:timer', 'webServer']

/** Absolute Connection channel; the browser half posts `<channel>/<endpoint>`. */
const CHANNEL = '/external-editor'

/** Inclusive cap on one draft handed to the editor (the whole text travels as JSON). */
const MAX_TEXT_BYTES = 2 * 1024 * 1024

/** Concurrent editor windows allowed for this Host. */
const MAX_ACTIVE_JOBS = 3

/** Finished outcomes kept for the final poll that consumes them. */
const RECENT_LIMIT = 16

/** How long a terminal may run before publishing its launcher PID. */
const LAUNCH_GRACE_MS = 15_000

/** Default editors: terminal presets plus GUI Emacs. */
const DEFAULT_EDITORS = Object.freeze([
  { id: 'nvim', label: 'Neovim', command: 'nvim', args: Object.freeze([]), terminal: true },
  { id: 'vim', label: 'Vim', command: 'vim', args: Object.freeze([]), terminal: true },
  { id: 'emacs', label: 'Emacs', command: 'emacs', args: Object.freeze(['-nw']), terminal: true },
  { id: 'emacs-gui', label: 'Emacs (GUI)', command: 'emacs', args: Object.freeze([]), terminal: false },
])

/**
 * Terminal emulators tried in order by `terminal: auto`. Each entry maps a
 * launch script path to the argv that runs it. The script is executable, so
 * every form below works regardless of whether the emulator takes a command
 * string or a command plus arguments.
 */
const TERMINALS = Object.freeze([
  { id: 'kgx', label: 'GNOME Console', command: 'kgx', prefix: ['-e'] },
  { id: 'ghostty', label: 'Ghostty', command: 'ghostty', prefix: ['-e'] },
  { id: 'gnome-terminal', label: 'GNOME Terminal', command: 'gnome-terminal', prefix: ['--'] },
  { id: 'konsole', label: 'Konsole', command: 'konsole', prefix: ['-e'] },
  { id: 'xfce4-terminal', label: 'Xfce Terminal', command: 'xfce4-terminal', prefix: ['-x'] },
  { id: 'kitty', label: 'kitty', command: 'kitty', prefix: [] },
  { id: 'alacritty', label: 'Alacritty', command: 'alacritty', prefix: ['-e'] },
  { id: 'wezterm', label: 'WezTerm', command: 'wezterm', prefix: ['start', '--'] },
  { id: 'foot', label: 'foot', command: 'foot', prefix: [] },
  { id: 'xterm', label: 'xterm', command: 'xterm', prefix: ['-e'] },
  { id: 'urxvt', label: 'rxvt-unicode', command: 'urxvt', prefix: ['-e'] },
  { id: 'st', label: 'st', command: 'st', prefix: ['-e'] },
  { id: 'tilix', label: 'Tilix', command: 'tilix', prefix: ['-e'] },
  { id: 'mate-terminal', label: 'MATE Terminal', command: 'mate-terminal', prefix: ['-x'] },
  { id: 'lxterminal', label: 'LXTerminal', command: 'lxterminal', prefix: ['-e'] },
  { id: 'qterminal', label: 'QTerminal', command: 'qterminal', prefix: ['-e'] },
  { id: 'terminator', label: 'Terminator', command: 'terminator', prefix: ['-x'] },
  { id: 'terminology', label: 'Terminology', command: 'terminology', prefix: ['-e'] },
  { id: 'sakura', label: 'Sakura', command: 'sakura', prefix: ['-x'] },
  { id: 'x-terminal-emulator', label: 'System terminal', command: 'x-terminal-emulator', prefix: ['-e'] },
])

/** Quiet stdio: the terminal owns its window; nothing is read back here. */
const QUIET_STDIO = Object.freeze({
  stdin: 'ignore',
  stdout: Object.freeze({ maxBytes: 64 * 1024 }),
  stderr: Object.freeze({ maxBytes: 64 * 1024 }),
})

/** Failure with a wire code; any other thrown value is reported as internal. */
class EditorError extends Error {
  /**
   * @param {string} code - stable wire code for the browser half.
   * @param {string} message - human-readable English failure.
   */
  constructor(code, message) {
    super(message)
    this.name = 'EditorError'
    this.code = code
  }
}

/** Full terminal argv prefix, including the emulator command. */
function terminalPrefix(candidate) {
  return [candidate.command, ...candidate.prefix]
}

/** Compare two argv arrays element by element. */
function sameArgv(left, right) {
  return Array.isArray(left) && Array.isArray(right)
    && left.length === right.length && left.every((value, index) => value === right[index])
}

/**
 * Host plugin body.
 * @param {import('@deepseek-ai/cordis').Context} ctx - owning Host context.
 * @param {unknown} rawConfig - row config from the bundle patch or profile patch.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  /** @type {Map<string, EditorJob>} live editor windows by job id. */
  const jobs = new Map()
  /** @type {Map<string, object>} finished outcomes awaiting their last poll. */
  const recent = new Map()

  /** Take the finished outcome for one job, if it is still waiting for its poll. */
  function takeRecent(jobId) {
    const finished = recent.get(jobId)
    if (finished === undefined) return undefined
    recent.delete(jobId)
    return finished
  }

  /** Record a finished outcome and drop the oldest when the ring is full. */
  function remember(jobId, outcome) {
    recent.set(jobId, outcome)
    while (recent.size > RECENT_LIMIT) {
      const oldest = recent.keys().next().value
      if (oldest === undefined) break
      recent.delete(oldest)
    }
  }

  /** Stop the process, timer, and temporary directory of one job. */
  function teardown(job) {
    if (job.done) return
    job.done = true
    jobs.delete(job.id)
    try {
      job.timer?.()
    } catch {
      /* a disposed timer is already gone */
    }
    job.timer = undefined
    if (typeof job.pid === 'number') {
      try {
        process.kill(job.pid, 'SIGTERM')
      } catch {
        /* the launcher already exited */
      }
    }
    try {
      job.child?.terminate()
    } catch {
      /* the process may have exited on its own */
    }
    job.child = undefined
    void rm(job.dir, { recursive: true, force: true }).catch(() => {})
  }

  /**
   * Settle one job: read the edited file, tear down, and remember the outcome.
   * @param {EditorJob} job - job whose editor ended.
   * @param {number | undefined} exitCode - launcher exit status; undefined when the window disappeared.
   * @returns {Promise<object>} wire outcome for the browser half.
   */
  function settle(job, exitCode) {
    if (job.finishing !== undefined) return job.finishing
    job.finishing = (async () => {
      let text = null
      try {
        text = await readFile(job.file, 'utf8')
      } catch (error) {
        if (exitCode !== undefined) {
          teardown(job)
          const outcome = {
            state: 'error',
            code: 'read',
            message: `The edited draft could not be read: ${messageOf(error)}`,
          }
          remember(job.id, outcome)
          return outcome
        }
        /* a disappeared window with an unreadable file is an untouched draft */
      }
      const normalized = text === null ? null : stripTrailingNewline(text)
      const changed = normalized !== null && normalized !== job.originalText
      teardown(job)
      let outcome
      if (exitCode === undefined) {
        outcome = changed
          ? { state: 'done', changed: true, text: normalized, editor: job.editor.label }
          : { state: 'cancelled' }
      } else if (exitCode !== 0 && !changed) {
        outcome = {
          state: 'error',
          code: 'editor-exit',
          exitCode,
          message: `The editor exited with status ${String(exitCode)} without changing the draft.`,
        }
      } else {
        outcome = {
          state: 'done',
          changed,
          text: normalized,
          exitCode,
          editor: job.editor.label,
        }
      }
      remember(job.id, outcome)
      return outcome
    })()
    return job.finishing
  }

  /** Timeout path: close the window and remember a timeout outcome. */
  function expire(job) {
    if (job.done) return
    teardown(job)
    remember(job.id, {
      state: 'error',
      code: 'timeout',
      message: `The editor was still open after ${formatDuration(config.timeoutMs)}; the session was closed.`,
    })
  }

  /** Cached executable lookup; the environment is stable until the plugin restarts. */
  const availability = new Map()
  function commandAvailable(command) {
    let pending = availability.get(command)
    if (pending === undefined) {
      pending = ctx.subprocess.resolveExecutable(command).then(() => true, () => false)
      availability.set(command, pending)
    }
    return pending
  }

  /** Resolve the effective terminal for this call, or explain why none is usable. */
  async function resolveTerminal() {
    if (Array.isArray(config.terminal)) {
      const argv = config.terminal
      const preset = TERMINALS.find((candidate) => sameArgv(terminalPrefix(candidate), argv))
      const command = argv[0]
      const available = await commandAvailable(command)
      return {
        id: preset?.id ?? 'custom',
        label: preset?.label ?? argv.join(' '),
        available,
        reason: available ? undefined : `The configured terminal "${command}" is not available on the Host.`,
        args: (script) => [...argv, script],
      }
    }
    const preferred = typeof process.env.TERMINAL === 'string' ? process.env.TERMINAL.trim() : ''
    const candidates = preferred === ''
      ? TERMINALS
      : [{ id: 'environment', label: preferred, command: preferred, prefix: ['-e'] }, ...TERMINALS]
    for (const candidate of candidates) {
      if (await commandAvailable(candidate.command)) {
        return {
          id: candidate.id,
          label: candidate.label,
          available: true,
          args: (script) => [...terminalPrefix(candidate), script],
        }
      }
    }
    return {
      id: 'none',
      label: '',
      available: false,
      reason: 'No terminal emulator was found. Set `terminal` in the plugin configuration to an argv array such as ["kgx", "-e"].',
    }
  }

  /** Build the browser-facing catalog: editors, terminals, and the current selection. */
  async function catalog() {
    const editors = await Promise.all(config.editors.map(async (editor) => {
      const available = await commandAvailable(editor.command)
      return {
        id: editor.id,
        label: editor.label,
        command: editor.command,
        terminal: editor.terminal,
        available,
        ...(available ? {} : { reason: `The editor "${editor.command}" is not available on the Host.` }),
      }
    }))
    const terminals = await Promise.all(TERMINALS.map(async (candidate) => {
      const available = await commandAvailable(candidate.command)
      return {
        id: candidate.id,
        label: candidate.label,
        command: candidate.command,
        prefix: terminalPrefix(candidate),
        available,
        ...(available ? {} : { reason: `The terminal "${candidate.command}" is not available on the Host.` }),
      }
    }))
    const terminal = await resolveTerminal()
    return {
      editors,
      defaultEditor: config.defaultEditor,
      timeoutMs: config.timeoutMs,
      terminal: { id: terminal.id, label: terminal.label, available: terminal.available, reason: terminal.reason },
      terminals,
      terminalChoice: Array.isArray(config.terminal)
        ? { kind: 'custom', argv: [...config.terminal] }
        : { kind: 'auto' },
    }
  }

  /** Start one editor and return its job identity immediately. */
  async function open(payload) {
    const request = asObject(payload)
    const text = typeof request.text === 'string' ? request.text : ''
    if (Buffer.byteLength(text, 'utf8') > MAX_TEXT_BYTES) {
      throw new EditorError('external-editor/too-large', `The draft is larger than ${formatBytes(MAX_TEXT_BYTES)}.`)
    }
    const editorId = typeof request.editor === 'string' && request.editor !== '' ? request.editor : config.defaultEditor
    const editor = config.editors.find((candidate) => candidate.id === editorId)
    if (editor === undefined) {
      throw new EditorError('external-editor/unknown-editor', `Unknown editor "${editorId}".`)
    }
    let active = 0
    for (const job of jobs.values()) if (!job.done) active += 1
    if (active >= MAX_ACTIVE_JOBS) {
      throw new EditorError('external-editor/busy', `Close one of the ${String(MAX_ACTIVE_JOBS)} open editors before starting another.`)
    }
    try {
      await ctx.subprocess.resolveExecutable(editor.command)
    } catch (error) {
      throw new EditorError('external-editor/unavailable', `The editor "${editor.label}" is not available: ${messageOf(error)}`)
    }
    let terminal
    if (editor.terminal) {
      terminal = await resolveTerminal()
      if (!terminal.available) throw new EditorError('external-editor/no-terminal', terminal.reason)
    }

    const dir = await mkdtemp(join(tmpdir(), 'dsh-external-editor-'))
    const file = join(dir, `draft.${config.fileExtension}`)
    const exitFile = join(dir, 'exit')
    const pidFile = editor.terminal ? join(dir, 'pid') : undefined
    const job = {
      id: randomUUID(),
      dir,
      file,
      exitFile,
      pidFile,
      pid: undefined,
      editor,
      originalText: text,
      startedAt: Date.now(),
      done: false,
      finishing: undefined,
      child: undefined,
      timer: undefined,
    }
    try {
      await writeFile(file, text, { mode: 0o600 })
      if (editor.terminal) {
        const script = join(dir, 'launch.sh')
        await writeFile(script, launcherScript(editor, file, exitFile, pidFile), { mode: 0o700 })
        const argv = terminal.args(script)
        job.child = ctx.subprocess.spawn({
          argv,
          cwd: homedir(),
          stdio: QUIET_STDIO,
          graceMs: 3_000,
        })
      } else {
        job.child = ctx.subprocess.spawn({
          argv: [editor.command, ...editor.args, file],
          cwd: homedir(),
          stdio: QUIET_STDIO,
          graceMs: 3_000,
        })
        const child = job.child
        void child.done.then(
          (outcome) => {
            if (job.done) return
            void settle(job, outcome.exitCode ?? 1)
          },
          (error) => {
            if (job.done) return
            teardown(job)
            remember(job.id, { state: 'error', code: 'spawn', message: `The editor could not run: ${messageOf(error)}` })
          },
        )
      }
    } catch (error) {
      await rm(dir, { recursive: true, force: true }).catch(() => {})
      throw error instanceof EditorError
        ? error
        : new EditorError('external-editor/spawn', `The editor or terminal could not be started: ${messageOf(error)}`)
    }
    job.timer = ctx.std.timer.timeout(() => { expire(job) }, config.timeoutMs)
    jobs.set(job.id, job)
    return {
      jobId: job.id,
      editor: { id: editor.id, label: editor.label },
      terminal: terminal === undefined ? null : { id: terminal.id, label: terminal.label },
      timeoutMs: config.timeoutMs,
    }
  }

  /** Poll one job once; the browser half repeats until it settles. */
  async function status(payload) {
    const request = asObject(payload)
    const jobId = typeof request.jobId === 'string' ? request.jobId : ''
    const job = jobs.get(jobId)
    if (job === undefined) {
      const finished = takeRecent(jobId)
      if (finished !== undefined) return finished
      throw new EditorError('external-editor/expired', 'The editor session is no longer available. Open the editor again.')
    }
    if (job.done) {
      const finished = takeRecent(job.id)
      if (finished !== undefined) return finished
      throw new EditorError('external-editor/expired', 'The editor session is no longer available. Open the editor again.')
    }
    const marker = await readExitMarker(job.exitFile)
    if (marker !== undefined) {
      if (marker.kind === 'terminated') {
        return settle(job)
      }
      return settle(job, marker.code)
    }
    if (job.pidFile !== undefined) {
      const pid = await readPid(job.pidFile)
      if (pid !== undefined) {
        job.pid = pid
        if (!processAlive(pid)) {
          return settle(job)
        }
      } else if (Date.now() - job.startedAt > LAUNCH_GRACE_MS) {
        // The launcher never started (bad terminal argv or a failed window):
        // stop waiting instead of holding the draft until the timeout.
        return settle(job)
      }
    }
    return { state: 'running', startedAt: job.startedAt, editor: job.editor.label }
  }

  /** Close one editor window and remove its temporary directory. */
  async function cancel(payload) {
    const request = asObject(payload)
    const jobId = typeof request.jobId === 'string' ? request.jobId : ''
    const job = jobs.get(jobId)
    if (job === undefined) return { state: 'cancelled' }
    teardown(job)
    recent.delete(jobId)
    return { state: 'cancelled' }
  }

  /** Persist the default editor and terminal selection through the profile Config editor. */
  async function saveConfig(payload) {
    const request = asObject(payload)
    const next = {}
    if (request.defaultEditor !== undefined) {
      const defaultEditor = typeof request.defaultEditor === 'string' ? request.defaultEditor : ''
      if (!config.editors.some((editor) => editor.id === defaultEditor)) {
        throw new EditorError('external-editor/unknown-editor', `Unknown editor "${defaultEditor}".`)
      }
      next.defaultEditor = defaultEditor
    }
    if (request.terminal !== undefined) {
      if (request.terminal === 'auto') {
        next.terminal = 'auto'
      } else {
        const argv = request.terminal
        if (!Array.isArray(argv) || argv.length === 0 || argv.length > 32
          || argv.some((value) => typeof value !== 'string' || value === '' || value.includes('\0'))) {
          throw new EditorError('external-editor/bad-terminal', 'The terminal selection is invalid.')
        }
        next.terminal = [...argv]
      }
    }
    if (Object.keys(next).length === 0) {
      throw new EditorError('external-editor/bad-request', 'Nothing to save.')
    }
    const entry = ctx.fiber?.entry
    const configEditor = ctx.get('configEditor')
    if (entry === undefined || configEditor === undefined) {
      throw new EditorError('external-editor/no-config', 'This profile cannot save plugin configuration.')
    }
    await configEditor.edit(entry, (current) => ({ ...current, ...next }))
    return next
  }

  /** Authenticated RPC endpoint dispatcher. */
  async function handle(endpoint, payload, _signal, peer) {
    if (peer?.principal?.kind !== 'owner') {
      return { ok: false, error: { code: 'gateway/forbidden', message: 'The external editor is available to the owner only.', details: {} } }
    }
    try {
      switch (endpoint) {
        case 'catalog':
          return { ok: true, value: await catalog() }
        case 'open':
          return { ok: true, value: await open(payload) }
        case 'status':
          return { ok: true, value: await status(payload) }
        case 'cancel':
          return { ok: true, value: await cancel(payload) }
        case 'save':
          return { ok: true, value: await saveConfig(payload) }
        default:
          return { ok: false, error: { code: 'gateway/not-found', message: `Unknown endpoint "${String(endpoint)}".`, details: {} } }
      }
    } catch (error) {
      const code = error instanceof EditorError ? error.code : 'gateway/internal'
      return { ok: false, error: { code, message: messageOf(error), details: {} } }
    }
  }

  // Connection owns the route, the client-request envelope, request-body limits,
  // source and credential admission, and the method/endpoint match; this plugin
  // supplies only handle(), which receives the already-admitted Peer.
  ctx.effect(() => ctx.connection.rpc.handle(CHANNEL, handle), 'external-editor: rpc channel')
  ctx.effect(() => () => {
    for (const job of jobs.values()) teardown(job)
    jobs.clear()
    recent.clear()
  }, 'external-editor: editor sessions')
}

/**
 * Validate the row config and fill defaults.
 * @param {unknown} raw - config object from the bundle or profile patch.
 * @returns {ResolvedConfig} normalized configuration.
 */
function resolveConfig(raw) {
  const input = asObject(raw)
  const editors = normalizeEditors(input.editors)
  const ids = new Set(editors.map((editor) => editor.id))
  const requestedDefault = typeof input.defaultEditor === 'string' ? input.defaultEditor : undefined
  if (requestedDefault !== undefined && !ids.has(requestedDefault)) {
    throw new Error(`external-editor: defaultEditor "${requestedDefault}" is not one of the configured editors`)
  }
  const timeoutMs = normalizeTimeout(input.timeoutMs)
  const fileExtension = typeof input.fileExtension === 'string' && /^[A-Za-z0-9]+$/u.test(input.fileExtension)
    ? input.fileExtension
    : 'md'
  let terminal = 'auto'
  if (Array.isArray(input.terminal)) {
    const argv = input.terminal.map((value, index) => {
      if (typeof value !== 'string' || value === '') {
        throw new Error(`external-editor: terminal[${String(index)}] must be a non-empty string`)
      }
      return value
    })
    if (argv.length > 0) terminal = argv
  } else if (input.terminal !== undefined && input.terminal !== 'auto') {
    throw new Error('external-editor: terminal must be "auto" or an argv array')
  }
  return {
    editors: Object.freeze(editors.map((editor) => Object.freeze(editor))),
    defaultEditor: requestedDefault ?? editors[0].id,
    timeoutMs,
    fileExtension,
    terminal,
  }
}

/** Normalize the editor list, allowing a bare command string as shorthand. */
function normalizeEditors(value) {
  if (value === undefined) return DEFAULT_EDITORS.map((editor) => ({ ...editor, args: [...editor.args] }))
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error('external-editor: editors must be a non-empty array')
  }
  const ids = new Set()
  return value.map((entry, index) => {
    const source = typeof entry === 'string' ? { command: entry } : asObject(entry)
    const command = typeof source.command === 'string' ? source.command.trim() : ''
    if (command === '') {
      throw new Error(`external-editor: editors[${String(index)}].command must be a non-empty string`)
    }
    const id = typeof source.id === 'string' && source.id !== '' ? source.id : command
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(id)) {
      throw new Error(`external-editor: editors[${String(index)}].id "${id}" may only use letters, digits, "_" and "-"`)
    }
    if (ids.has(id)) throw new Error(`external-editor: editor id "${id}" is duplicated`)
    ids.add(id)
    const args = source.args === undefined ? [] : source.args
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== 'string')) {
      throw new Error(`external-editor: editors[${String(index)}].args must be an array of strings`)
    }
    return {
      id,
      label: typeof source.label === 'string' && source.label !== '' ? source.label : command,
      command,
      args: [...args],
      terminal: source.terminal !== false,
    }
  })
}

/** Clamp the editor timeout to a sane range (one minute to six hours). */
function normalizeTimeout(value) {
  if (value === undefined) return 60 * 60_000
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('external-editor: timeoutMs must be a finite number')
  }
  return Math.min(Math.max(value, 60_000), 6 * 60 * 60_000)
}

/** POSIX shell single-quote one argv element. */
function shellQuote(value) {
  return `'${value.replaceAll("'", "'\\''")}'`
}

/** Launcher that runs the editor, publishes its PID, and records how it ended. */
function launcherScript(editor, file, exitFile, pidFile) {
  const argv = [...editor.args, file].map(shellQuote).join(' ')
  return [
    '#!/bin/sh',
    `exit_file=${shellQuote(exitFile)}`,
    `pid_file=${shellQuote(pidFile)}`,
    'printf \'%s\' "$$" > "$pid_file"',
    'trap \'printf "terminated" > "$exit_file"; exit 129\' HUP TERM INT',
    `editor=${shellQuote(editor.command)}`,
    `"$editor" ${argv}`,
    'status=$?',
    'trap - HUP TERM INT',
    'printf \'%s\' "$status" > "$exit_file"',
    'exit "$status"',
    '',
  ].join('\n')
}

/** Read one small launcher file; undefined while it does not exist yet. */
async function readTrimmed(path) {
  try {
    return (await readFile(path, 'utf8')).trim()
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/** Read the launcher's ending marker; undefined while the editor is still open. */
async function readExitMarker(path) {
  const raw = await readTrimmed(path)
  if (raw === undefined) return undefined
  if (raw === 'terminated') return { kind: 'terminated' }
  const value = Number.parseInt(raw, 10)
  return { kind: 'code', code: Number.isSafeInteger(value) ? value : 1 }
}

/** Read the launcher's published PID; undefined before it writes the file. */
async function readPid(path) {
  const raw = await readTrimmed(path)
  if (raw === undefined) return undefined
  const value = Number.parseInt(raw, 10)
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** Whether a process id still exists in this execution world. */
function processAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** Editors add one final newline; keep the composer's original trailing-newline shape. */
function stripTrailingNewline(text) {
  if (text.endsWith('\r\n')) return text.slice(0, -2)
  if (text.endsWith('\n')) return text.slice(0, -1)
  return text
}

/** Coerce an unknown wire value to a plain object. */
function asObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {}
}

/** Error text for a thrown value. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/** Compact duration for the timeout message. */
function formatDuration(ms) {
  if (ms >= 3_600_000) return `${String(Math.round(ms / 3_600_000))} h`
  return `${String(Math.round(ms / 60_000))} min`
}

/** Compact size for the draft cap message. */
function formatBytes(bytes) {
  return `${String(Math.round(bytes / 1024 / 1024))} MiB`
}

/**
 * @typedef {{ id: string, label: string, command: string, args: string[], terminal: boolean }} EditorSpec
 * @typedef {{ id: string, dir: string, file: string, exitFile: string, pidFile: string | undefined, pid: number | undefined, editor: EditorSpec, originalText: string, startedAt: number, done: boolean, finishing: Promise<object> | undefined, child: import('@deepseek-ai/dsh-subprocess').SubprocessHandle | undefined, timer: (() => void) | undefined }} EditorJob
 * @typedef {{ editors: readonly EditorSpec[], defaultEditor: string, timeoutMs: number, fileExtension: string, terminal: 'auto' | string[] }} ResolvedConfig
 */
