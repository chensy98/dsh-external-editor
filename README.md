# External editor

Write long prompts in a real editor — terminal or GUI — instead of the small composer box.

The plugin adds a pencil button to the composer tool row. Clicking it opens the current draft in the configured default editor — a terminal window or a GUI app — and waits; one click, no menu. When you save and quit, the edited text replaces the draft in the composer.

Choose the default editor in the **Settings** section of the **External editor** page under **Plugins** — it sits directly below this description, above the component list. Vim, Neovim, Emacs (`emacs -nw`), and Emacs GUI (`emacs`) are configured out of the box; any other terminal or GUI editor can be added through configuration.

## 中文简介

使用外部编辑器打开 DSH 输入框草稿，并将保存后的文本写回输入框。

在输入框工具栏点击铅笔按钮，用配置好的编辑器（Vim、Neovim、Emacs 终端或 GUI 版，或其他编辑器）打开当前草稿，保存退出后文本会写回输入框。默认编辑器与终端命令可在 **Plugins → External editor** 页面设置；需要 Host 能打开终端窗口或 GUI 应用。草稿上限 2 MiB，`@` 引用等标记会以纯文本返回。

## Install

Published on npm as `dsh-external-editor`. Install it into a DSH profile:

```sh
dsh plugin --profile web add dsh-external-editor
```

Or use **Plugins → Add plugin** in the Web UI with `dsh-external-editor`. Requires DSH `0.4.x` (see [Requirements](#requirements)).

pnpm skips versions published in the last 24 hours, so to try a fresh release immediately, name the version: `dsh plugin --profile web add dsh-external-editor@2.0.0`.

## How it works

- The Host writes the draft to a private temporary file (`0700` directory, `0600` file). Terminal editors run through a terminal emulator and a small launcher script; GUI editors start directly.
- The launcher publishes its PID and records how the editor ended. The browser polls the Host through its own Connection RPC channel and shows "Waiting for …" while the editor is open; it stops waiting when the editor exits or its window closes.
- A successful save reads the file back, deletes the temporary directory, and returns the text. The composer draft is replaced only when the text changed.
- Nothing is sent to a model or to the network. The text travels only between the local browser and the local Host.

The browser and Host halves speak DSH's Connection RPC (`@deepseek-ai/dsh-client-connection`), so request framing, body limits, source and credential admission, and error envelopes all belong to DSH. The plugin registers its channel with `ctx.connection.rpc.handle` and refuses every non-owner Peer inside that handler.

## Requirements

This bundle declares `engines.dsh: "^0.4.0-rc.1"`. DSH checks that range at installation and activation, so the row loads only on the 0.4.x line: an older DSH, or a future 0.5.x, is refused with `incompatible-version` instead of failing later at runtime.

## Configuration

Pick the default editor in the **Settings** section on the **External editor** page under **Plugins**. Saving writes the choice to this profile's `cordis.patch.yml` and restarts the plugin row; the composer button opens the new editor on the next click. The save writes the effective config as a profile override, so later edits to the bundle patch's `config` are shadowed; edit the profile's row from then on.

The editor list, terminal command, and limits stay in the plugin row's `config`. Edit the profile's row in `cordis.patch.yml` (the bundle patch's config is shadowed once you save here) and let the Loader reload it:

```yaml
- insert:
    - id: external-editor
      name: 'dsh-external-editor'
      config:
        defaultEditor: nvim
        editors:
          - id: nvim
            label: Neovim
            command: nvim
          - id: vim
            label: Vim
            command: vim
          - id: emacs
            label: Emacs
            command: emacs
            args: ['-nw']
          - id: emacs-gui
            label: Emacs (GUI)
            command: emacs
            terminal: false
          - id: code
            label: VS Code
            command: code
            args: ['--wait']
            terminal: false
          - id: helix
            label: Helix
            command: hx
        terminal: ['kgx', '-e']
        timeoutMs: 3600000
```

| Key | Meaning | Default |
| --- | --- | --- |
| `editors` | Editor presets. Each entry needs `command`; `id`, `label`, `args`, and `terminal` are optional. A bare string is shorthand for a command | `nvim`, `vim`, `emacs -nw`, `emacs` GUI |
| `defaultEditor` | `id` the composer button opens; also written by the plugin page | first editor |
| `terminal` | Terminal argv prefix. The plugin page offers **Automatic** and every common emulator (Ghostty, GNOME Console, GNOME Terminal, Konsole, Xfce Terminal, kitty, Alacritty, WezTerm, foot, xterm, urxvt, st, Tilix, MATE Terminal, LXTerminal, QTerminal, Terminator, Sakura, x-terminal-emulator). Automatic prefers `$TERMINAL`, then the first available. A custom argv prefix such as `['kgx', '-e']` is still accepted and appears as **Custom** on the page | `auto` |
| `timeoutMs` | How long to wait before closing an editor that is still open (1 minute – 6 hours) | `3600000` (1 hour) |
| `fileExtension` | Extension of the temporary draft file, which drives editor syntax highlighting | `md` |

`defaultEditor` must name one of the configured `editors`, and `terminal` must be `auto` or an argv array; any other value fails plugin activation with a configuration error.

Set `terminal: false` on an editor to run it directly without a terminal window. That form suits a GUI editor that stays in the foreground until its window closes, such as `emacs`. For other GUI apps, add the flag that makes them wait: `code --wait`, `subl --wait`, `kate --block`. A client that returns immediately after asking a running server to open the file, such as `emacsclient -c` without a wait flag, would return before you edit.

If no known terminal emulator is installed, set `terminal` explicitly. The plugin page marks editors and terminals that are not installed, disables terminal editors while no usable terminal is selected, and shows the terminal in use. The terminal menu lists the common emulators; **Automatic** picks the first available one, and a custom command can still be set with the `terminal` array in this profile's `cordis.patch.yml`.

## Limitations

- The Host must be able to open a graphical window. A headless server, a container without a display, or a browser on a different machine than the Host cannot show a terminal or GUI editor; the plugin page reports that no terminal emulator is available and disables the terminal editors. GUI editors need a graphical session too.
- Inline reference chips (`@file`, `@session`) are plain text in the edited draft; returning replaces the draft with that text.
- The editor content replaces the composer draft when you save and quit. Text typed into the composer while the editor is open is replaced as well.
- **Close editor** in the waiting card terminates the editor and discards unsaved changes. Closing the editor window by hand also stops the wait: if the file was saved before closing, the saved text replaces the draft; if it was not, the draft stays unchanged and a short notice says so. Leaving an editor open past `timeoutMs` (default one hour) closes it the same way.
- Drafts larger than 2 MiB are refused.
- One editor window per session at a time; a second request is refused while an editor is waiting.

## Development

Run the Host pipeline tests (they use a real child process and a stub Cordis context):

```sh
node --test test/host-pipeline.test.mjs
```

To install a local checkout while developing, point the profile at this directory:

```sh
dsh plugin --profile web add /path/to/dsh-external-editor
```

## License

[MIT](./LICENSE) © chensy98
