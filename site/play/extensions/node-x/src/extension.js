// The node-x playground extension: the scratch file system, the shell, script runs and installs for the editor.
import * as vscode from 'vscode'
import { ScratchFS, registerSearch, ROOT, DEPS_ROOT, uri, zip, toBase64, idbSet } from './fs.js'
import { load } from '../core/script.js'
import { initEsbuild } from './bundle.js'
import { setRuntime } from './run.js'
import { openShell, Shell } from './shell.js'
import { ensureDeps, ensureNodeTypes } from './install.js'

export async function activate(ctx) {
  const base = ctx.extensionUri.toString(true)
  const at = (p) => `${base}/${p}`
  const fs = new ScratchFS()
  const fresh = await fs.load()
  ctx.subscriptions.push(vscode.workspace.registerFileSystemProvider('scratch', fs, { isCaseSensitive: true }))
  ctx.subscriptions.push(...registerSearch(fs))

  const [core, runtime] = await Promise.all([load(at('core/script.wasm')), fetch(at('runtime.js')).then((r) => r.text())])
  setRuntime(runtime)
  initEsbuild(at('vendor/esbuild/esbuild.wasm')).catch((e) => console.error('node-x: esbuild', e))

  const shells = new Set()
  const newShell = (show = true) => {
    const t = openShell(ctx, fs, core, show)
    shells.add(t)
    return t
  }
  ctx.subscriptions.push(
    vscode.window.onDidCloseTerminal((t) => shells.delete(t)),
    vscode.window.registerTerminalProfileProvider('node-x.shell', {
      provideTerminalProfile: () => new vscode.TerminalProfile({ name: 'node-x', pty: new Shell({ fs, core, ctx }).pty }),
    }),
    vscode.commands.registerCommand('node-x.newShell', () => newShell()),
    vscode.commands.registerCommand('node-x.ensureShell', () => {
      if (vscode.window.terminals.length === 0) newShell()
    }),
    vscode.commands.registerCommand('node-x.focus', () => {
      const t = [...shells].pop() ?? vscode.window.terminals[0]
      t ? t.show() : newShell()
    }),
    vscode.commands.registerCommand('node-x.download', async () => {
      const files = []
      for (const [k, e] of [...fs.entries].sort(([a], [b]) => (a < b ? -1 : 1))) {
        if (!k.startsWith(ROOT + '/') || k === DEPS_ROOT || k.startsWith(DEPS_ROOT + '/')) continue
        const name = k.slice(ROOT.length + 1)
        files.push(e.type === vscode.FileType.Directory ? [name + '/', new Uint8Array()] : [name, e.data])
      }
      await vscode.commands.executeCommand('playground.download', 'node-x-playground.zip', 'application/zip', toBase64(zip(files)))
    }),
    vscode.commands.registerCommand('node-x.reset', async () => {
      await idbSet([])
      await vscode.commands.executeCommand('workbench.action.reloadWindow')
    }),
    vscode.commands.registerCommand('node-x.about', () => {
      vscode.window
        .showInformationMessage(
          'node-x playground: VS Code in your browser running single-file Node scripts with npm: imports. Nothing is uploaded and nothing needs an account. Files stay in this browser.',
          { modal: true },
          'node-x.dev',
          'Source on GitHub',
        )
        .then((pick) => {
          if (pick === 'node-x.dev') vscode.env.openExternal(vscode.Uri.parse('https://node-x.dev'))
          if (pick === 'Source on GitHub') vscode.env.openExternal(vscode.Uri.parse('https://github.com/glebbash/node-x'))
        })
    }),
  )

  // Install a script's pins as soon as it's open, so the editor has their types before the first run.
  const timers = new Map()
  const prefetch = (doc) => {
    if (doc.uri.scheme !== 'scratch' || !/\.[cm]?[jt]sx?$/.test(doc.uri.path)) return
    clearTimeout(timers.get(doc.uri.path))
    timers.set(
      doc.uri.path,
      setTimeout(() => {
        const info = core.analyze(doc.getText())
        if (info.nodeX) ensureNodeTypes(fs).catch(() => {})
        if (!info.error && info.pins.length) ensureDeps(fs, info.pins, info.hash).catch(() => {})
      }, 800),
    )
  }
  ctx.subscriptions.push(vscode.workspace.onDidOpenTextDocument(prefetch), vscode.workspace.onDidChangeTextDocument((e) => prefetch(e.document)))
  for (const doc of vscode.workspace.textDocuments) prefetch(doc)

  if (fresh) {
    await vscode.commands.executeCommand('vscode.open', uri(`${ROOT}/hello.ts`))
    newShell()
  }
  return { fs }
}

