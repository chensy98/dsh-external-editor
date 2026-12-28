/**
 * Host-half pipeline test for the external-editor bundle.
 *
 * Runs the real apply() with stub Cordis services (web route, peer admission,
 * subprocess, timers) and real child processes: a fake "editor" writes text into
 * the draft file, the launcher records the exit status, and the Connection
 * envelope is posted to the registered route exactly as the browser half does.
 * Run with: node --test test/host-pipeline.test.mjs
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'

const CHANNEL = '/external-editor'

/** Build a stub Host context whose registered route can be called over fake HTTP. */
function makeHarness(config, options = {}) {
  const { principal = { kind: 'owner' }, manualTimers = false, configEditor, spawnOverride } = options
  const channels = new Map()
  const cleanups = []
  const timers = new Set()
  const timeoutCallbacks = []
  const ctx = {
    fiber: { entry: { id: 'external-editor' } },
    get(name) { return name === 'configEditor' ? configEditor : undefined },
    effect(effect) {
      const dispose = effect()
      if (typeof dispose === 'function') cleanups.push(dispose)
      return dispose
    },
    connection: {
      rpc: {
        handle(channel, handler) {
          channels.set(channel, handler)
          return () => { channels.delete(channel) }
        },
      },
    },
    subprocess: {
      async resolveExecutable(command) {
        if (command === 'sh' || command === 'fake-editor' || command === 'fake-terminal' || command === 'ghostty' || command === 'kgx') return command
        throw new Error(`executable not found: ${command}`)
      },
      spawn(spec) {
        if (spawnOverride !== undefined) return spawnOverride(spec)
        const child = spawn(spec.argv[0], spec.argv.slice(1), { cwd: spec.cwd, stdio: 'ignore' })
        const done = new Promise((resolve, reject) => {
          child.once('error', reject)
          child.once('exit', (exitCode, signal) => resolve({ exitCode, signal }))
        })
        return {
          done,
          terminate() { child.kill('SIGTERM') },
          waitForExit() { return done.then(() => true, () => false) },
        }
      },
    },
    std: {
      timer: {
        timeout(callback, delay) {
          if (manualTimers) {
            timeoutCallbacks.push(callback)
            return () => {}
          }
          const handle = setTimeout(callback, delay)
          timers.add(handle)
          return () => { clearTimeout(handle); timers.delete(handle) }
        },
      },
    },
  }
  apply(ctx, config)
  const handler = channels.get(CHANNEL)
  assert.equal(typeof handler, 'function', 'plugin registered its RPC channel')

  /**
   * Call the registered RPC handler the way Connection's bridge does and return
   * the `server-response` envelope the client half receives. Framing, admission,
   * and the method/endpoint match live in Connection, not in this plugin.
   */
  async function post(endpoint, payload) {
    const rpcId = `test-${Math.random().toString(36).slice(2)}`
    const result = await handler(endpoint, payload, new AbortController().signal, { principal })
    const body = JSON.stringify({ type: 'server-response', rpcId, result })
    return { status: 200, body, rpcId }
  }

  /** Call one endpoint and return its unwrapped Connection result. */
  async function call(endpoint, payload) {
    const response = await post(endpoint, payload)
    assert.equal(response.status, 200, response.body)
    const envelope = JSON.parse(response.body)
    assert.equal(envelope.type, 'server-response')
    assert.equal(envelope.rpcId, response.rpcId)
    return envelope.result
  }

  return {
    call,
    post,
    fireTimeouts() { for (const callback of timeoutCallbacks.splice(0)) callback() },
    async dispose() {
      for (const clear of cleanups.splice(0).reverse()) await clear()
      for (const handle of timers) clearTimeout(handle)
      timers.clear()
    },
  }
}

/** Fake editor that replaces the draft with fixed text, or leaves it alone. */
function fakeEditor(id, written) {
  return {
    id,
    label: id,
    command: 'sh',
    args: ['-c', written === null ? 'true' : `printf '%s' ${JSON.stringify(written)} > "$1"`, 'sh'],
    terminal: true,
  }
}

/** Poll the host the way the browser half does, with a bounded wait. */
async function pollUntilSettled(harness, jobId) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const response = await harness.call('status', { jobId })
    assert.equal(response.ok, true, response.error?.message)
    if (response.value.state !== 'running') return response.value
    await new Promise((resolve) => { setTimeout(resolve, 25) })
  }
  throw new Error('editor job did not settle')
}

test('catalog reports editors and the configured terminal', async () => {
  const harness = makeHarness({ editors: [fakeEditor('fake', 'x')], terminal: ['sh'] })
  try {
    const response = await harness.call('catalog', null)
    assert.equal(response.ok, true)
    assert.equal(response.value.defaultEditor, 'fake')
    assert.equal(response.value.terminal.available, true)
    assert.equal(response.value.editors[0].available, true)
  } finally {
    await harness.dispose()
  }
})

test('open writes the draft, runs the editor, and returns the edited text', async () => {
  const harness = makeHarness({ editors: [fakeEditor('fake', 'hello from editor')], terminal: ['sh'] })
  try {
    const opened = await harness.call('open', { text: 'original draft', editor: 'fake' })
    assert.equal(opened.ok, true, opened.error?.message)
    assert.equal(typeof opened.value.jobId, 'string')
    assert.equal(opened.value.editor.label, 'fake')
    assert.equal(opened.value.terminal.label, 'sh')
    const settled = await pollUntilSettled(harness, opened.value.jobId)
    assert.equal(settled.state, 'done')
    assert.equal(settled.changed, true)
    assert.equal(settled.text, 'hello from editor')
    assert.equal(settled.exitCode, 0)
  } finally {
    await harness.dispose()
  }
})

test('open without an editor id uses the configured default', async () => {
  const harness = makeHarness({
    editors: [fakeEditor('first', 'first text'), fakeEditor('chosen', 'chosen text')],
    defaultEditor: 'chosen',
    terminal: ['sh'],
  })
  try {
    const opened = await harness.call('open', { text: 'draft' })
    assert.equal(opened.ok, true, opened.error?.message)
    assert.equal(opened.value.editor.id, 'chosen')
    const settled = await pollUntilSettled(harness, opened.value.jobId)
    assert.equal(settled.text, 'chosen text')
  } finally {
    await harness.dispose()
  }
})

test('an editor that changes nothing reports changed:false', async () => {
  const harness = makeHarness({ editors: [fakeEditor('noop', null)], terminal: ['sh'] })
  try {
    const opened = await harness.call('open', { text: 'keep me', editor: 'noop' })
    assert.equal(opened.ok, true, opened.error?.message)
    const settled = await pollUntilSettled(harness, opened.value.jobId)
    assert.equal(settled.state, 'done')
    assert.equal(settled.changed, false)
    assert.equal(settled.text, 'keep me')
  } finally {
    await harness.dispose()
  }
})

test('a failed editor leaves the draft untouched and reports the status', async () => {
  const harness = makeHarness({
    editors: [{ id: 'fail', label: 'fail', command: 'sh', args: ['-c', 'exit 3', 'sh'], terminal: true }],
    terminal: ['sh'],
  })
  try {
    const opened = await harness.call('open', { text: 'draft', editor: 'fail' })
    assert.equal(opened.ok, true, opened.error?.message)
    const settled = await pollUntilSettled(harness, opened.value.jobId)
    assert.equal(settled.state, 'error')
    assert.equal(settled.code, 'editor-exit')
    assert.equal(settled.exitCode, 3)
    assert.match(settled.message, /status 3/u)
  } finally {
    await harness.dispose()
  }
})

test('non-owner peers are refused with a forbidden wire failure', async () => {
  const harness = makeHarness({ editors: [fakeEditor('fake', 'x')], terminal: ['sh'] }, { principal: { kind: 'guest' } })
  try {
    const result = await harness.call('catalog', null)
    assert.equal(result.ok, false)
    assert.equal(result.error.code, 'gateway/forbidden')
  } finally {
    await harness.dispose()
  }
})

test('unknown editors and expired jobs fail with wire codes', async () => {
  const harness = makeHarness({ editors: [fakeEditor('fake', 'x')], terminal: ['sh'] })
  try {
    const unknown = await harness.call('open', { text: 'x', editor: 'nope' })
    assert.equal(unknown.ok, false)
    assert.equal(unknown.error.code, 'external-editor/unknown-editor')
    const expired = await harness.call('status', { jobId: 'missing' })
    assert.equal(expired.ok, false)
    assert.equal(expired.error.code, 'external-editor/expired')
  } finally {
    await harness.dispose()
  }
})

test('cancel closes a waiting session', async () => {
  const harness = makeHarness({
    editors: [{ id: 'slow', label: 'slow', command: 'sh', args: ['-c', 'sleep 5', 'sh'], terminal: true }],
    terminal: ['sh'],
  })
  try {
    const opened = await harness.call('open', { text: 'draft', editor: 'slow' })
    assert.equal(opened.ok, true, opened.error?.message)
    const cancelled = await harness.call('cancel', { jobId: opened.value.jobId })
    assert.equal(cancelled.ok, true)
    const after = await harness.call('status', { jobId: opened.value.jobId })
    assert.equal(after.ok, false)
    assert.equal(after.error.code, 'external-editor/expired')
  } finally {
    await harness.dispose()
  }
})

test('the configured timeout closes a stuck editor', async () => {
  const harness = makeHarness(
    { editors: [fakeEditor('fake', 'x')], terminal: ['sh'] },
    { manualTimers: true },
  )
  try {
    const opened = await harness.call('open', { text: 'draft', editor: 'fake' })
    assert.equal(opened.ok, true, opened.error?.message)
    harness.fireTimeouts()
    const settled = await harness.call('status', { jobId: opened.value.jobId })
    assert.equal(settled.ok, true)
    assert.equal(settled.value.state, 'error')
    assert.equal(settled.value.code, 'timeout')
  } finally {
    await harness.dispose()
  }
})

test('saving the default editor goes through the profile config editor', async () => {
  const changes = []
  const configEditor = {
    async edit(entry, change) {
      assert.equal(entry.id, 'external-editor')
      changes.push(change({ editors: [fakeEditor('fake', 'x')], defaultEditor: 'fake' }, {}))
    },
  }
  const harness = makeHarness({
    editors: [fakeEditor('fake', 'x'), fakeEditor('second', 'y')],
    terminal: ['sh'],
  }, { configEditor })
  try {
    const response = await harness.call('save', { defaultEditor: 'second', terminal: ['ghostty', '-e'] })
    assert.equal(response.ok, true, response.error?.message)
    assert.equal(response.value.defaultEditor, 'second')
    assert.deepEqual(response.value.terminal, ['ghostty', '-e'])
    assert.equal(changes.length, 1)
    assert.equal(changes[0].defaultEditor, 'second')
    assert.deepEqual(changes[0].terminal, ['ghostty', '-e'])
    assert.equal(Array.isArray(changes[0].editors), true)
  } finally {
    await harness.dispose()
  }
})

test('saving an unknown editor and saving without a config editor fail loudly', async () => {
  const withEditor = makeHarness({ editors: [fakeEditor('fake', 'x')], terminal: ['sh'] }, {
    configEditor: { async edit() {} },
  })
  try {
    const unknown = await withEditor.call('save', { defaultEditor: 'nope' })
    assert.equal(unknown.ok, false)
    assert.equal(unknown.error.code, 'external-editor/unknown-editor')
  } finally {
    await withEditor.dispose()
  }
  const without = makeHarness({ editors: [fakeEditor('fake', 'x')], terminal: ['sh'] })
  try {
    const response = await without.call('save', { defaultEditor: 'fake' })
    assert.equal(response.ok, false)
    assert.equal(response.error.code, 'external-editor/no-config')
  } finally {
    await without.dispose()
  }
})

test('the catalog lists common terminals and reports a saved preset', async () => {
  const harness = makeHarness({
    editors: [{ id: 'fake', label: 'Fake', command: 'sh', args: ['-c', 'true', 'sh'], terminal: true }],
    terminal: ['ghostty', '-e'],
  })
  try {
    const response = await harness.call('catalog', null)
    assert.equal(response.ok, true)
    assert.deepEqual(response.value.terminalChoice, { kind: 'custom', argv: ['ghostty', '-e'] })
    assert.equal(response.value.terminal.id, 'ghostty')
    assert.equal(response.value.terminal.label, 'Ghostty')
    const ghostty = response.value.terminals.find((term) => term.id === 'ghostty')
    assert.equal(ghostty.available, true)
    assert.deepEqual(ghostty.prefix, ['ghostty', '-e'])
    assert.equal(response.value.terminals.some((term) => term.id === 'xterm'), true)
  } finally {
    await harness.dispose()
  }
})

test('an invalid terminal payload is refused', async () => {
  const harness = makeHarness({ editors: [fakeEditor('fake', 'x')], terminal: ['sh'] }, {
    configEditor: { async edit() {} },
  })
  try {
    const response = await harness.call('save', { terminal: [] })
    assert.equal(response.ok, false)
    assert.equal(response.error.code, 'external-editor/bad-terminal')
  } finally {
    await harness.dispose()
  }
})

test('a direct GUI editor runs without a terminal and returns the text', async () => {
  const harness = makeHarness({
    editors: [{
      id: 'gui',
      label: 'GUI editor',
      command: 'sh',
      args: ['-c', 'printf "gui text" > "$1"', 'sh'],
      terminal: false,
    }],
    terminal: ['sh'],
  })
  try {
    const opened = await harness.call('open', { text: 'draft' })
    assert.equal(opened.ok, true, opened.error?.message)
    assert.equal(opened.value.terminal, null)
    const settled = await pollUntilSettled(harness, opened.value.jobId)
    assert.equal(settled.state, 'done')
    assert.equal(settled.text, 'gui text')
  } finally {
    await harness.dispose()
  }
})

test('the default editor list includes terminal and GUI Emacs presets', async () => {
  const harness = makeHarness({})
  try {
    const catalog = await harness.call('catalog', null)
    assert.equal(catalog.ok, true)
    const emacs = catalog.value.editors.find((editor) => editor.id === 'emacs')
    const gui = catalog.value.editors.find((editor) => editor.id === 'emacs-gui')
    assert.equal(emacs.terminal, true)
    assert.equal(gui.terminal, false)
    assert.equal(gui.label, 'Emacs (GUI)')
  } finally {
    await harness.dispose()
  }
})

test('a terminal window closed without saving settles as cancelled', async () => {
  const harness = makeHarness({
    editors: [{ id: 'slow', label: 'slow', command: 'sh', args: ['-c', 'sleep 30', 'sh'], terminal: true }],
    terminal: ['sh'],
  }, {
    spawnOverride(spec) {
      const script = spec.argv[spec.argv.length - 1]
      writeFileSync(join(dirname(script), 'exit'), 'terminated')
      return { done: new Promise(() => {}), terminate() {} }
    },
  })
  try {
    const opened = await harness.call('open', { text: 'draft' })
    assert.equal(opened.ok, true, opened.error?.message)
    const response = await harness.call('status', { jobId: opened.value.jobId })
    assert.equal(response.ok, true)
    assert.equal(response.value.state, 'cancelled')
  } finally {
    await harness.dispose()
  }
})

test('a window closed after saving returns the saved text', async () => {
  const harness = makeHarness({
    editors: [{ id: 'slow', label: 'slow', command: 'sh', args: ['-c', 'sleep 30', 'sh'], terminal: true }],
    terminal: ['sh'],
  }, {
    spawnOverride(spec) {
      const script = spec.argv[spec.argv.length - 1]
      const dir = dirname(script)
      writeFileSync(join(dir, 'draft.md'), 'saved before closing')
      writeFileSync(join(dir, 'exit'), 'terminated')
      return { done: new Promise(() => {}), terminate() {} }
    },
  })
  try {
    const opened = await harness.call('open', { text: 'draft' })
    assert.equal(opened.ok, true, opened.error?.message)
    const response = await harness.call('status', { jobId: opened.value.jobId })
    assert.equal(response.ok, true)
    assert.equal(response.value.state, 'done')
    assert.equal(response.value.changed, true)
    assert.equal(response.value.text, 'saved before closing')
  } finally {
    await harness.dispose()
  }
})

test('a disappeared launcher process settles as cancelled', async () => {
  const dead = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' })
  assert.equal(typeof dead.pid, 'number')
  const deadPid = dead.pid
  await new Promise((resolve) => { dead.once('exit', resolve) })
  const harness = makeHarness({
    editors: [{ id: 'slow', label: 'slow', command: 'sh', args: ['-c', 'sleep 30', 'sh'], terminal: true }],
    terminal: ['sh'],
  }, {
    spawnOverride(spec) {
      const script = spec.argv[spec.argv.length - 1]
      writeFileSync(join(dirname(script), 'pid'), String(deadPid))
      return { done: new Promise(() => {}), terminate() {} }
    },
  })
  try {
    const opened = await harness.call('open', { text: 'draft' })
    assert.equal(opened.ok, true, opened.error?.message)
    const response = await harness.call('status', { jobId: opened.value.jobId })
    assert.equal(response.ok, true)
    assert.equal(response.value.state, 'cancelled')
  } finally {
    await harness.dispose()
  }
})

test('unknown endpoints return a not-found wire failure', async () => {
  const harness = makeHarness({ editors: [fakeEditor('fake', 'x')], terminal: ['sh'] })
  try {
    const response = await harness.post('bogus', null)
    assert.equal(response.status, 200)
    const envelope = JSON.parse(response.body)
    assert.equal(envelope.result.ok, false)
    assert.equal(envelope.result.error.code, 'gateway/not-found')
  } finally {
    await harness.dispose()
  }
})
