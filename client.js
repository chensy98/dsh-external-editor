// External editor — browser half.
//
// Registers one compact button in the composer tool row. Clicking it asks the
// Host to open the current draft in the configured default editor, polls until
// the editor closes, and writes the returned text back into the composer
// through the slot's stable InputActions.
//
// The editor list and the default editor are plugin settings: the default is
// chosen on this bundle's row page in Plugins (`plugins.row.config`), and the
// per-editor commands live in the plugin configuration. The button itself has
// no menu, so returning to a long draft takes one click.
//
// Everything the browser must not do itself (spawning processes, touching
// files) stays behind the /external-editor Connection RPC channel, reached here
// through connection.rpc.call so DSH owns framing, admission, and error mapping.
// No Harness Client package is imported: React and ReactDOM come from the
// page's module seed, and styling uses only --dsw-alias-* tokens.
window.__ModuleLoader__.load({
  id: 'dsh-external-editor',
  factory: (require) => {
    'use strict'

    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement

    const NAMESPACE = 'externalEditor'
    const CHANNEL = '/external-editor'
    const POLL_MS = 600
    const CARD_WIDTH = 300
    const BUNDLE_CONFIG_KEY = 'dsh-external-editor'

    /** Host error codes with a localized sentence. */
    const FAILURE_KEYS = {
      'external-editor/no-terminal': 'error.noTerminal',
      'external-editor/busy': 'error.busy',
      'external-editor/unknown-editor': 'error.unknownEditor',
      'external-editor/too-large': 'error.tooLarge',
      'external-editor/expired': 'error.expired',
      'external-editor/no-config': 'error.noConfig',
      'gateway/forbidden': 'error.forbidden',
    }

    /** Save failures that deserve their own sentence; anything else is generic. */
    const SAVE_FAILURE_KEYS = {
      'external-editor/no-config': 'error.noConfig',
      'external-editor/unknown-editor': 'error.unknownEditor',
      'gateway/forbidden': 'error.forbidden',
    }

    const EN = {
      'button.label': 'Open in external editor',
      'status.opening': 'Opening editor…',
      'status.waiting': 'Waiting for',
      'status.waitingHint': 'Save and quit to return the text.',
      'status.cancel': 'Close editor',
      'status.cancelHint': 'Closing discards unsaved changes.',
      'status.updated': 'Draft updated from the editor.',
      'status.unchanged': 'The editor closed without changes.',
      'status.closed': 'The editor window closed without saving. The draft is unchanged.',
      'status.close': 'Close',
      'error.start': 'Could not open the editor.',
      'error.bridge': 'The external editor bridge is unavailable in this page.',
      'error.noTerminal': 'No terminal emulator is available on the Host. Set the terminal option in the plugin configuration.',
      'error.busy': 'Close an open editor before starting another.',
      'error.unknownEditor': 'That editor is not configured.',
      'error.tooLarge': 'The draft is larger than 2 MiB.',
      'error.expired': 'The editor session expired. Open the editor again.',
      'error.forbidden': 'The external editor is available to the owner only.',
      'error.noConfig': 'This profile cannot save plugin configuration.',
      'error.editorExit': 'The editor exited with status',
      'error.timeout': 'The editor was still open after the time limit and was closed.',
      'error.apply': 'The edited text could not be written into the composer.',
      'settings.title': 'Settings',
      'settings.heading': 'Default editor',
      'settings.hint': "The composer button opens the saved default editor. The editor list lives in this profile's cordis.patch.yml.",
      'settings.terminalHeading': 'Terminal',
      'settings.terminalAuto': 'Automatic',
      'settings.terminalCustom': 'Custom',
      'settings.terminalHint': "Choose Automatic to use the first available terminal. A custom command can be set in this profile's cordis.patch.yml.",
      'settings.save': 'Save',
      'settings.saving': 'Saving…',
      'settings.saved': 'Saved',
      'settings.saveFailed': 'Could not save the plugin setting.',
      'settings.uncertain': 'The setting was written, but the plugin has not reported it yet. Reopen this page to check.',
      'settings.command': 'Command',
      'settings.missing': 'Not installed',
      'settings.needsTerminal': 'Needs a terminal',
      'settings.noTerminal': 'No terminal emulator is available on the Host.',
      'settings.noTerminalHint': 'Set the terminal option in the plugin configuration, then reopen this page.',
      'settings.loading': 'Reading plugin settings…',
      'settings.loadFailed': 'Could not read the plugin settings.',
      'settings.retry': 'Retry',
      'settings.defaultUnavailable': 'The saved default editor is unavailable. Choose another editor and save.',
    }

    const ZH = {
      'button.label': '在外部编辑器中编写',
      'status.opening': '正在打开编辑器…',
      'status.waiting': '正在等待',
      'status.waitingHint': '保存并退出即可把文本送回输入框。',
      'status.cancel': '关闭编辑器',
      'status.cancelHint': '关闭会丢弃未保存的内容。',
      'status.updated': '已从编辑器更新草稿。',
      'status.unchanged': '编辑器已关闭，草稿没有变化。',
      'status.closed': '编辑器窗口已关闭且未保存，草稿保持不变。',
      'status.close': '关闭',
      'error.start': '无法启动编辑器。',
      'error.bridge': '当前页面无法连接到外部编辑器服务。',
      'error.noTerminal': 'Host 上没有可用的终端模拟器，请在插件配置中设置 terminal 选项。',
      'error.busy': '请先关闭已打开的编辑器，再启动新的编辑器。',
      'error.unknownEditor': '该编辑器未配置。',
      'error.tooLarge': '草稿超过 2 MiB 上限。',
      'error.expired': '编辑器会话已失效，请重新打开。',
      'error.forbidden': '只有本机所有者可以使用外部编辑器。',
      'error.noConfig': '当前配置无法保存插件设置。',
      'error.editorExit': '编辑器退出，状态码为',
      'error.timeout': '编辑器超过时限仍未关闭，已自动关闭。',
      'error.apply': '编辑后的文本无法写回输入框。',
      'settings.title': '设置',
      'settings.heading': '默认编辑器',
      'settings.hint': '输入框按钮会打开已保存的默认编辑器。编辑器列表保存在此配置档的 cordis.patch.yml 中。',
      'settings.terminalHeading': '终端',
      'settings.terminalAuto': '自动',
      'settings.terminalCustom': '自定义',
      'settings.terminalHint': '选择“自动”以使用第一个可用的终端。可在此配置档的 cordis.patch.yml 中设置自定义终端命令。',
      'settings.save': '保存',
      'settings.saving': '保存中…',
      'settings.saved': '已保存',
      'settings.saveFailed': '无法保存插件设置。',
      'settings.uncertain': '设置已写入，但插件尚未返回新值。请重新打开此页面确认。',
      'settings.command': '命令',
      'settings.missing': '未安装',
      'settings.needsTerminal': '需要终端',
      'settings.noTerminal': 'Host 上没有可用的终端模拟器。',
      'settings.noTerminalHint': '请在插件配置中设置 terminal 选项，然后重新打开此页面。',
      'settings.loading': '正在读取插件设置…',
      'settings.loadFailed': '无法读取插件设置。',
      'settings.retry': '重试',
      'settings.defaultUnavailable': '已保存的默认编辑器当前不可用。请选择其他编辑器并保存。',
    }

    const CSS = `
.ee-trigger {
  display: grid;
  place-items: center;
  flex: none;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 999px;
  corner-shape: round;
  background: var(--dsw-specific-selector);
  color: var(--dsw-alias-label-primary);
  cursor: pointer;
}
.ee-trigger:disabled { opacity: 0.5; cursor: default; }
.ee-trigger:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 2px; }
.ee-trigger[data-busy='true'] { opacity: 1; cursor: progress; }
@media (hover: hover) {
  .ee-trigger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover-solid); }
}
.ee-layer {
  position: fixed;
  z-index: 1090;
  box-sizing: border-box;
  background: var(--dsw-alias-bg-overlay);
  color: var(--dsw-alias-label-primary);
  border: 1px solid var(--dsw-alias-border-l1);
  box-shadow: var(--dsw-elevation-panel);
  border-radius: var(--dsw-radius-md);
  font: var(--dsw-font-xs-13);
  padding: 6px;
}
.ee-card {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  width: ${CARD_WIDTH}px;
  max-width: calc(100vw - 16px);
  padding: 10px 12px;
  box-sizing: border-box;
}
.ee-copy { flex: 1; min-width: 0; line-height: 1.45; }
.ee-message { color: var(--dsw-alias-label-primary); overflow-wrap: anywhere; }
.ee-detail { margin-top: 2px; color: var(--dsw-alias-label-tertiary); font-size: 12px; }
.ee-actions { display: flex; gap: 8px; margin-top: 8px; }
.ee-action {
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-sm);
  background: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  font-size: 12px;
  padding: 3px 9px;
  cursor: pointer;
}
@media (hover: hover) {
  .ee-action:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); }
}
.ee-action:disabled { opacity: 0.5; cursor: default; }
.ee-action:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.ee-spinner {
  flex: none;
  width: 14px;
  height: 14px;
  margin-top: 1px;
  border: 2px solid var(--dsw-alias-border-l2);
  border-top-color: var(--dsw-alias-brand-primary);
  border-radius: 50%;
  animation: ee-spin 0.8s linear infinite;
}
@keyframes ee-spin { to { transform: rotate(360deg); } }
.ee-dot {
  flex: none;
  width: 8px;
  height: 8px;
  margin-top: 5px;
  border-radius: 50%;
  background: var(--dsw-alias-state-success-primary);
}
.ee-dot-error { background: var(--dsw-alias-state-error-primary); }
.ee-dot-closed { background: var(--dsw-alias-label-tertiary); }
.ee-settings {
  display: flex;
  flex-direction: column;
  gap: 12px;
  max-width: 560px;
  padding: 2px 0 10px;
  color: var(--dsw-alias-label-primary);
  font: var(--dsw-font-xs-13);
}
.ee-settings-title { color: var(--dsw-alias-label-primary); font-weight: 600; font-size: 13px; }
.ee-settings-heading { color: var(--dsw-alias-label-secondary); font-weight: 500; }
.ee-select {
  width: 100%;
  max-width: 360px;
  height: 30px;
  padding: 0 26px 0 9px;
  border: 1px solid var(--dsw-alias-border-l1);
  border-radius: var(--dsw-radius-sm);
  background-color: transparent;
  color: var(--dsw-alias-label-primary);
  font: inherit;
  cursor: pointer;
}
.ee-select:disabled { opacity: 0.5; cursor: default; }
.ee-select:focus-visible { outline: 2px solid var(--dsw-alias-brand-primary); outline-offset: 1px; }
.ee-settings-note,
.ee-settings-hint { color: var(--dsw-alias-label-tertiary); font-size: 12px; line-height: 1.45; }
.ee-settings-foot { display: flex; align-items: center; gap: 10px; }
.ee-save {
  border-color: transparent;
  background: var(--dsw-alias-brand-primary);
  color: var(--dsw-alias-label-on-color);
  padding: 5px 12px;
}
.ee-save:disabled { opacity: 0.5; cursor: default; }
.ee-settings-warning { color: var(--dsw-alias-state-warn-primary); font-size: 12px; line-height: 1.45; }
.ee-settings-ok { color: var(--dsw-alias-state-success-primary); font-size: 12px; }
.ee-settings-error { color: var(--dsw-alias-state-error-primary); font-size: 12px; }
`

    /** Per-session job store; a slot remount resumes the same editor session. */
    const jobs = new Map()
    const listeners = new Set()
    const polling = new Map()
    const IDLE = Object.freeze({ state: 'idle' })
    let live = false

    /** @returns {() => void} unsubscribe. */
    function subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }

    /** Stable snapshot for one session. */
    function jobOf(sessionId) {
      return jobs.get(sessionId) ?? IDLE
    }

    /** Replace or clear one session's job and notify every subscriber. */
    function update(sessionId, next) {
      if (next === null) jobs.delete(sessionId)
      else jobs.set(sessionId, next)
      for (const listener of listeners) listener()
    }

    /** Clear one finished or closed job after it has been visible briefly. */
    function hideAfter(api, sessionId, jobId, state) {
      void api.sleep(2800).then(() => {
        const job = jobs.get(sessionId)
        if (live && job !== undefined && job.jobId === jobId && job.state === state) update(sessionId, null)
      })
    }

    /** Error text for a thrown value. */
    function messageOf(error) {
      return error instanceof Error ? error.message : String(error)
    }

    /** Keep a floating layer inside the viewport. */
    function clamp(value, min, max) {
      return Math.min(Math.max(value, min), Math.max(min, max))
    }

    /** Pencil mark used by the tool-row button. */
    function PencilIcon() {
      return h('svg', { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': true },
        h('path', {
          d: 'M9.9 3.05a1.4 1.4 0 0 1 1.98 0l1.07 1.07a1.4 1.4 0 0 1 0 1.98l-7.2 7.2-2.9.73a.5.5 0 0 1-.6-.6l.73-2.9 6.92-6.9Z',
          stroke: 'currentColor',
          strokeWidth: 1.3,
          strokeLinejoin: 'round',
        }),
        h('path', { d: 'M8.6 4.35l3.05 3.05', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' }),
      )
    }

    /** Fixed overlay placement above the trigger, flipping below when space is short. */
    function layerStyle(rect, width) {
      if (rect === null) return { left: 8, bottom: 8, width }
      const left = clamp(rect.left, 8, window.innerWidth - width - 8)
      if (rect.top >= 200) return { left, bottom: window.innerHeight - rect.top + 8, width }
      return { left, top: rect.bottom + 8, width }
    }

    /** Compare two argv arrays element by element. */
    function sameArgv(left, right) {
      return Array.isArray(left) && Array.isArray(right)
        && left.length === right.length && left.every((value, index) => value === right[index])
    }

    /** Map the Host's saved terminal choice to the selector value. */
    function terminalValueOf(choice, terminals) {
      if (choice === undefined || choice.kind === 'auto') return 'auto'
      const preset = terminals.find((term) => sameArgv(term.prefix, choice.argv))
      return preset?.id ?? 'custom'
    }

    /** Whether one candidate terminal equals the Host's saved choice. */
    function terminalMatches(choice, wanted) {
      if (wanted === 'auto') return choice?.kind === 'auto'
      return choice?.kind === 'custom' && sameArgv(choice.argv, wanted)
    }

    /** Resolve the selector value to the terminal payload saved in the profile. */
    function terminalPayloadOf(value, catalog, customArgv) {
      if (value === 'auto') return 'auto'
      if (value === 'custom') return customArgv ?? undefined
      const terminals = Array.isArray(catalog.terminals) ? catalog.terminals : []
      return terminals.find((term) => term.id === value)?.prefix
    }

    /** Terminal payload and dirty flag for the current selector state. */
    function pendingSettings(catalog, choice, terminalChoice, customArgv) {
      const terminal = terminalPayloadOf(terminalChoice, catalog, customArgv)
      const dirty = choice !== catalog.defaultEditor
        || (terminal !== undefined && !terminalMatches(catalog.terminalChoice, terminal))
      return { terminal, dirty }
    }

    /** Map one Host failure to a localized sentence, keeping unexplained detail visible. */
    function failureText(error, t) {
      const known = FAILURE_KEYS[typeof error?.code === 'string' ? error.code : '']
      return known === undefined ? `${t('error.start')} ${messageOf(error)}` : t(known)
    }

    /** Map one settled error status to a localized sentence. */
    function statusErrorText(status, t) {
      if (status.code === 'timeout') return t('error.timeout')
      if (status.code === 'editor-exit' && Number.isSafeInteger(status.exitCode)) {
        return `${t('error.editorExit')} ${status.exitCode}.`
      }
      if (typeof status.message === 'string' && status.message !== '') return status.message
      return t('error.start')
    }

    /** Locale-tick hook shared by both surfaces. */
    function useLocaleTick(subscribeLocale, locale) {
      React.useSyncExternalStore(
        subscribeLocale,
        () => locale.getSnapshot(),
        () => locale.getSnapshot(),
      )
    }

    /**
     * Render the composer button and its progress card.
     * @param {object} props - slot props plus the Host bridge, translator, and locale service.
     */
    function EditorButton(props) {
      const { useInput, inputActions, sessionId, api, t, locale, resume, subscribeLocale } = props
      useLocaleTick(subscribeLocale, locale)
      const draft = useInput((state) => state.draft)
      const phase = useInput((state) => state.phase)
      const job = React.useSyncExternalStore(
        subscribe,
        () => jobOf(sessionId),
        () => jobOf(sessionId),
      )
      const waiting = job.state === 'waiting'
      const [defaultLabel, setDefaultLabel] = React.useState(null)
      const startingRef = React.useRef(false)
      const triggerRef = React.useRef(null)
      const draftRef = React.useRef(draft)
      draftRef.current = draft

      React.useEffect(() => {
        resume(sessionId, inputActions)
      }, [sessionId, inputActions, resume])

      React.useEffect(() => {
        let alive = true
        api.catalog()
          .then((value) => {
            if (!alive) return
            const editor = Array.isArray(value?.editors)
              ? value.editors.find((item) => item.id === value.defaultEditor)
              : undefined
            setDefaultLabel(editor?.label ?? value?.defaultEditor ?? null)
          })
          .catch(() => {})
        return () => { alive = false }
      }, [api])

      if (sessionId === undefined || sessionId === null) return null

      /** Start the configured default editor with the current draft. */
      const start = () => {
        if (startingRef.current || waiting || phase !== 'plain') return
        startingRef.current = true
        void startJob({ sessionId, text: draftRef.current, inputActions, api, t })
          .finally(() => { startingRef.current = false })
      }

      /** Stop the waiting editor; unsaved text is discarded. */
      const cancelJob = () => {
        const jobId = jobs.get(sessionId)?.jobId
        update(sessionId, null)
        if (typeof jobId === 'string' && jobId !== '') void api.cancel({ jobId }).catch(() => {})
      }

      const dismiss = () => update(sessionId, null)
      const triggerRect = triggerRef.current?.getBoundingClientRect() ?? null
      const waitingText = job.jobId === null
        ? t('status.opening')
        : `${t('status.waiting')} ${job.editorLabel ?? ''}`.trim()
      const currentLabel = defaultLabel === null
        ? t('button.label')
        : `${t('button.label')} · ${defaultLabel}`

      const cardNode = job.state === 'idle' ? null : ReactDOM.createPortal(
        h('div', {
          className: 'ee-layer ee-card',
          style: layerStyle(triggerRect, CARD_WIDTH),
          role: job.state === 'error' ? 'alert' : 'status',
          'aria-live': job.state === 'error' ? undefined : 'polite',
        },
        job.state === 'waiting' ? h('div', { className: 'ee-spinner', 'aria-hidden': true }) : null,
        job.state === 'done' ? h('div', { className: 'ee-dot', 'aria-hidden': true }) : null,
        job.state === 'closed' ? h('div', { className: 'ee-dot ee-dot-closed', 'aria-hidden': true }) : null,
        job.state === 'error' ? h('div', { className: 'ee-dot ee-dot-error', 'aria-hidden': true }) : null,
        h('div', { className: 'ee-copy' },
          job.state === 'waiting'
            ? h(React.Fragment, null,
              h('div', { className: 'ee-message' }, waitingText),
              h('div', { className: 'ee-detail' }, t('status.waitingHint')),
              h('div', { className: 'ee-actions' },
                h('button', { type: 'button', className: 'ee-action', onClick: cancelJob }, t('status.cancel'))),
              h('div', { className: 'ee-detail' }, t('status.cancelHint')))
            : h(React.Fragment, null,
              h('div', { className: 'ee-message' }, job.message ?? t('error.start')),
              job.state === 'error' || job.state === 'done' || job.state === 'closed'
                ? h('div', { className: 'ee-actions' },
                  h('button', { type: 'button', className: 'ee-action', onClick: dismiss }, t('status.close')))
                : null)),
      ), document.body)

      return h(React.Fragment, null,
        h('button', {
          ref: triggerRef,
          type: 'button',
          className: 'ee-trigger',
          title: waiting ? waitingText : currentLabel,
          'aria-label': currentLabel,
          disabled: waiting || phase !== 'plain',
          'data-busy': waiting ? 'true' : undefined,
          onClick: start,
        }, waiting
          ? h('span', { className: 'ee-spinner', style: { width: 12, height: 12, marginTop: 0 }, 'aria-hidden': true })
          : h(PencilIcon)),
        cardNode,
      )
    }

    /**
     * Render the bundle's configuration page in Plugins.
     * @param {object} props - owner view plus the Host bridge and translator.
     */
    function EditorSettings(props) {
      const { view, api, t, locale, subscribeLocale } = props
      useLocaleTick(subscribeLocale, locale)
      const [catalog, setCatalog] = React.useState(null)
      const [choice, setChoice] = React.useState(null)
      const [terminalChoice, setTerminalChoice] = React.useState('auto')
      const [customArgv, setCustomArgv] = React.useState(null)
      const [status, setStatus] = React.useState('loading')
      const [loadError, setLoadError] = React.useState(null)
      const [saving, setSaving] = React.useState(false)
      const [notice, setNotice] = React.useState(null)
      const alive = React.useRef(true)
      const savingRef = React.useRef(false)

      React.useEffect(() => {
        alive.current = true
        return () => { alive.current = false }
      }, [])

      /** Apply one catalog snapshot to every setting the page edits. */
      const adopt = (value) => {
        const terminals = Array.isArray(value.terminals) ? value.terminals : []
        setCatalog(value)
        setChoice(value.defaultEditor)
        setTerminalChoice(terminalValueOf(value.terminalChoice, terminals))
        const custom = value.terminalChoice?.kind === 'custom'
          && !terminals.some((term) => sameArgv(term.prefix, value.terminalChoice.argv))
        setCustomArgv(custom ? value.terminalChoice.argv : null)
      }

      const load = async () => {
        setStatus('loading')
        setLoadError(null)
        try {
          const value = await api.catalog()
          if (!alive.current) return
          adopt(value)
          setStatus('ready')
        } catch (error) {
          if (!alive.current) return
          setLoadError(messageOf(error))
          setStatus('error')
        }
      }

      React.useEffect(() => {
        if (view === 'page') void load()
      }, [view])

      if (view !== 'page') return null

      const save = async () => {
        if (savingRef.current || catalog === null || choice === null) return
        const { terminal: wantedTerminal, dirty } = pendingSettings(catalog, choice, terminalChoice, customArgv)
        if (!dirty) return
        savingRef.current = true
        setSaving(true)
        setNotice(null)
        let failure = null
        try {
          await api.saveSettings({ defaultEditor: choice, terminal: wantedTerminal })
        } catch (error) {
          failure = error
        }
        const failureCode = typeof failure?.code === 'string' ? failure.code : ''
        if (failure !== null && failureCode !== '') {
          savingRef.current = false
          if (!alive.current) return
          setSaving(false)
          const known = SAVE_FAILURE_KEYS[failureCode]
          setNotice({
            kind: 'error',
            text: known === undefined ? t('settings.saveFailed') : t(known),
            detail: known === undefined ? messageOf(failure) : undefined,
          })
          return
        }
        // Saving an ordinary Config field restarts the Host plugin; read the
        // catalog back until the restarted route reports both saved values.
        let next = null
        for (let attempt = 0; attempt < 30; attempt += 1) {
          if (!alive.current) return
          try {
            const value = await api.catalog()
            const terminalSaved = wantedTerminal === undefined || terminalMatches(value.terminalChoice, wantedTerminal)
            if (value.defaultEditor === choice && terminalSaved) {
              next = value
              break
            }
          } catch {
            /* the route is briefly absent while the entry restarts */
          }
          await api.sleep(150)
        }
        savingRef.current = false
        if (!alive.current) return
        setSaving(false)
        if (next !== null) {
          adopt(next)
          setNotice({ kind: 'ok', text: t('settings.saved') })
          return
        }
        setNotice({
          kind: 'error',
          text: t('settings.uncertain'),
          detail: failure === null ? undefined : messageOf(failure),
        })
      }

      if (status === 'loading') {
        return h('div', { className: 'ee-settings' },
          h('div', { className: 'ee-settings-hint' }, t('settings.loading')))
      }
      if (status === 'error') {
        return h('div', { className: 'ee-settings' },
          h('div', { className: 'ee-message', role: 'alert' }, `${t('settings.loadFailed')} ${loadError ?? ''}`.trim()),
          h('div', { className: 'ee-actions' },
            h('button', { type: 'button', className: 'ee-action', onClick: () => { void load() } }, t('settings.retry'))))
      }
      if (catalog === null) return null

      const terminals = Array.isArray(catalog.terminals) ? catalog.terminals : []
      const terminalPreset = terminalChoice !== 'auto' && terminalChoice !== 'custom'
        ? terminals.find((term) => term.id === terminalChoice)
        : undefined
      const selectedTerminal = terminalChoice === 'auto' || terminalChoice === 'custom'
        ? catalog.terminal
        : terminalPreset
      const terminalUsable = selectedTerminal !== undefined && selectedTerminal.available === true
      const { dirty } = pendingSettings(catalog, choice, terminalChoice, customArgv)
      const selected = catalog.editors.find((editor) => editor.id === choice)
      const selectedUnavailable = selected !== undefined
        && (!selected.available || (selected.terminal === true && !terminalUsable))
      const autoSuffix = terminalChoice === 'auto' && catalog.terminal?.available === true
        ? ` (${catalog.terminal.label})`
        : ''
      const editorNote = selected === undefined
        ? null
        : h('div', {
          className: 'ee-settings-note',
          title: !selected.available
            ? selected.reason
            : selected.terminal === true && !terminalUsable
              ? selectedTerminal?.reason
              : selected.command,
        },
        !selected.available
          ? `${t('settings.missing')}: ${selected.command}`
          : selected.terminal === true && !terminalUsable
            ? `${t('settings.needsTerminal')}: ${selected.command}`
            : `${t('settings.command')}: ${selected.command}`)
      const terminalNote = terminalUsable
        ? terminalChoice === 'auto'
          ? h('div', { className: 'ee-settings-note' }, `${t('settings.terminalAuto')}: ${catalog.terminal.label}`)
          : terminalChoice === 'custom'
            ? h('div', { className: 'ee-settings-note' }, `${t('settings.terminalCustom')}: ${(customArgv ?? []).join(' ')}`)
            : null
        : h('div', { className: 'ee-settings-note' },
          h('div', null, t('settings.noTerminal')),
          h('div', { className: 'ee-detail' }, t('settings.noTerminalHint')))

      return h('div', { className: 'ee-settings' },
        h('div', { className: 'ee-settings-title' }, t('settings.title')),
        h('div', { className: 'ee-settings-heading' }, t('settings.heading')),
        h('select', {
          className: 'ee-select',
          value: choice ?? '',
          disabled: saving,
          'aria-label': t('settings.heading'),
          onChange: (event) => {
            if (saving) return
            setChoice(event.target.value)
            setNotice(null)
          },
        },
        catalog.editors.map((editor) => {
          const needsTerminal = editor.terminal === true && !terminalUsable
          const disabled = !editor.available || needsTerminal
          const suffix = disabled
            ? ` — ${!editor.available ? t('settings.missing') : t('settings.needsTerminal')}`
            : ''
          return h('option', {
            key: editor.id,
            value: editor.id,
            disabled,
          }, `${editor.label}${suffix}`)
        })),
        editorNote,
        h('div', { className: 'ee-settings-heading' }, t('settings.terminalHeading')),
        h('select', {
          className: 'ee-select',
          value: terminalChoice,
          disabled: saving,
          'aria-label': t('settings.terminalHeading'),
          onChange: (event) => {
            if (saving) return
            setTerminalChoice(event.target.value)
            setNotice(null)
          },
        },
        h('option', { value: 'auto' }, `${t('settings.terminalAuto')}${autoSuffix}`),
        terminals.map((term) => h('option', {
          key: term.id,
          value: term.id,
          disabled: !term.available,
        }, `${term.label}${term.available ? '' : ` — ${t('settings.missing')}`}`)),
        customArgv !== null
          ? h('option', { value: 'custom' }, `${t('settings.terminalCustom')}: ${customArgv.join(' ')}`)
          : null),
        terminalNote,
        h('div', { className: 'ee-detail' }, t('settings.terminalHint')),
        choice === catalog.defaultEditor && selectedUnavailable
          ? h('div', { className: 'ee-settings-warning', role: 'status' }, t('settings.defaultUnavailable'))
          : null,
        h('div', { className: 'ee-settings-hint' }, t('settings.hint')),
        h('div', { className: 'ee-settings-foot' },
          h('button', {
            type: 'button',
            className: 'ee-action ee-save',
            disabled: saving || !dirty,
            onClick: () => { void save() },
          }, saving ? t('settings.saving') : t('settings.save')),
          notice === null
            ? null
            : h('span', {
              className: notice.kind === 'error' ? 'ee-settings-error' : 'ee-settings-ok',
              role: notice.kind === 'error' ? 'alert' : 'status',
              title: notice.detail,
            }, notice.text)))
    }

    /** Ask the Host to open the configured editor and keep the job store in sync. */
    async function startJob({ sessionId, text, inputActions, api, t }) {
      const token = Symbol('external-editor')
      update(sessionId, {
        token,
        jobId: null,
        editorLabel: null,
        state: 'waiting',
        message: null,
        startedAt: Date.now(),
      })
      let opened
      try {
        opened = await api.open({ text })
      } catch (error) {
        if (jobs.get(sessionId)?.token !== token) return
        update(sessionId, {
          token,
          jobId: null,
          editorLabel: null,
          state: 'error',
          message: failureText(error, t),
        })
        return
      }
      const current = jobs.get(sessionId)
      if (!live || current === undefined || current.token !== token) {
        void api.cancel({ jobId: opened.jobId }).catch(() => {})
        return
      }
      update(sessionId, {
        token,
        jobId: opened.jobId,
        editorLabel: opened.editor?.label ?? null,
        state: 'waiting',
        message: null,
        startedAt: Date.now(),
      })
      void pollJob(sessionId, opened.jobId, inputActions, api, t)
    }

    /** Resume polling for a job that outlived its slot component. */
    function resumeJob(sessionId, inputActions, api, t) {
      const job = jobs.get(sessionId)
      if (job === undefined || job.state !== 'waiting' || typeof job.jobId !== 'string') return
      void pollJob(sessionId, job.jobId, inputActions, api, t)
    }

    /** Poll one editor job until it settles. */
    async function pollJob(sessionId, jobId, inputActions, api, t) {
      if (polling.get(sessionId) === jobId) return
      polling.set(sessionId, jobId)
      try {
        while (live) {
          const current = jobs.get(sessionId)
          if (current === undefined || current.jobId !== jobId || current.state !== 'waiting') return
          await api.sleep(POLL_MS)
          if (!live) return
          const afterWait = jobs.get(sessionId)
          if (afterWait === undefined || afterWait.jobId !== jobId || afterWait.state !== 'waiting') return
          let status
          try {
            status = await api.status({ jobId })
          } catch (error) {
            update(sessionId, { ...afterWait, state: 'error', message: failureText(error, t) })
            return
          }
          if (status === null || typeof status !== 'object') {
            update(sessionId, { ...afterWait, state: 'error', message: t('error.start') })
            return
          }
          if (status.state === 'running') continue
          if (status.state === 'cancelled') {
            update(sessionId, { ...afterWait, state: 'closed', message: t('status.closed') })
            hideAfter(api, sessionId, jobId, 'closed')
            return
          }
          if (status.state === 'done') {
            if (status.changed === true && typeof status.text === 'string') {
              try {
                inputActions.setDraft(status.text)
              } catch {
                update(sessionId, { ...afterWait, state: 'error', message: t('error.apply') })
                return
              }
            }
            update(sessionId, {
              ...afterWait,
              state: 'done',
              message: status.changed === true ? t('status.updated') : t('status.unchanged'),
            })
            hideAfter(api, sessionId, jobId, 'done')
            return
          }
          update(sessionId, { ...afterWait, state: 'error', message: statusErrorText(status, t) })
          return
        }
      } finally {
        if (polling.get(sessionId) === jobId) polling.delete(sessionId)
      }
    }

    return {
      name: 'dsh-external-editor',
      inject: ['slots', 'connection', 'locale', 'std:timer'],
      apply(ctx) {
        live = true
        const locale = ctx.locale
        const t = locale.bind(NAMESPACE)
        const subscribeLocale = (listener) => locale.subscribe(listener)

        /** JSON call to the Host half through the authenticated Connection channel. */
        const call = async (endpoint, payload) => {
          const connection = ctx.get('connection')
          if (connection === undefined || typeof connection.rpc?.call !== 'function') {
            throw new Error(t('error.bridge'))
          }
          const result = await connection.rpc.call(CHANNEL, endpoint, payload ?? null)
          if (result === null || typeof result !== 'object' || result.ok !== true) {
            const message = result?.error?.message
            const failure = new Error(typeof message === 'string' && message !== '' ? message : t('error.bridge'))
            if (typeof result?.error?.code === 'string') failure.code = result.error.code
            throw failure
          }
          return result.value
        }

        const api = {
          catalog: () => call('catalog'),
          open: (payload) => call('open', payload),
          status: (payload) => call('status', payload),
          cancel: (payload) => call('cancel', payload),
          saveSettings: (payload) => call('save', payload),
          sleep: (ms) => ctx.std.timer.timeout(ms),
        }
        const resume = (sessionId, inputActions) => resumeJob(sessionId, inputActions, api, t)

        ctx.effect(() => {
          const disposers = [
            locale.register(NAMESPACE, 'en', EN),
            locale.register(NAMESPACE, 'zh', ZH),
          ]
          return () => { for (const dispose of disposers) dispose() }
        }, 'external-editor: locale')

        ctx.effect(() => {
          for (const tag of document.querySelectorAll('style[data-plugin-css="external-editor/client.css"]')) tag.remove()
          const style = document.createElement('style')
          style.dataset.plugin = 'dsh-external-editor'
          style.dataset.pluginCss = 'external-editor/client.css'
          style.textContent = CSS
          document.head.append(style)
          return () => style.remove()
        }, 'external-editor: styles')

        ctx.slots.inject('conversation.input.left', () => ctx.slots.register({
          name: 'conversation.input.left',
          id: 'external-editor',
          order: 0,
          label: () => t('button.label'),
        }, (props) => h(EditorButton, {
          ...props,
          api,
          t,
          locale,
          resume,
          subscribeLocale,
        })))

        ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
          name: 'plugins.bundle.config',
          key: BUNDLE_CONFIG_KEY,
        }, (props) => h(EditorSettings, {
          ...props,
          api,
          t,
          locale,
          subscribeLocale,
        })))

        ctx.effect(() => () => {
          live = false
          jobs.clear()
        }, 'external-editor: jobs')
      },
    }
  },
})
