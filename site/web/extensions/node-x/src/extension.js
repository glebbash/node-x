// The node-x web extension: the scratch file system, the shell, script runs and installs for the editor.
import * as vscode from 'vscode'
import { ScratchFS, registerSearch, ROOT, DEPS_ROOT, uri, zip, toBase64, idbSet } from './fs.js'
import { load } from '../core/script.js'
import { initEsbuild } from './bundle.js'
import { setRuntime } from './run.js'
import { openShell, Shell, initShellState, isWeb } from './shell.js'
import { rel } from './run.js'
import { ensureDeps, ensureNodeTypes, typesPending, depsDir, nodeTypesDir, READY, installedBefore } from './install.js'
import { reloadIfRunning, adoptPanel } from './web.js'
import { activateGit } from './git.js'

export async function activate(ctx) {
  const base = ctx.extensionUri.toString(true)
  const at = (p) => `${base}/${p}`
  const fs = new ScratchFS()
  const fresh = await fs.load()
  ctx.subscriptions.push(vscode.workspace.registerFileSystemProvider('scratch', fs, { isCaseSensitive: true }))
  ctx.subscriptions.push(...registerSearch(fs))
  activateGit(ctx, fs)

  const [core, runtime] = await Promise.all([load(at('core/script.wasm')), fetch(at('runtime.js')).then((r) => r.text())])
  setRuntime(runtime)
  initEsbuild(at('vendor/esbuild/esbuild.wasm')).catch((e) => console.error('node-x: esbuild', e))

  initShellState(ctx)
  const shells = new Map() // terminal -> Shell
  const newShell = (show = true) => {
    const [t, shell] = openShell(ctx, fs, core, show)
    shells.set(t, shell)
    return t
  }

  // The Run button on top of the editor, for files with a node-x shebang (like LO's Run current file).
  // A `--web` shebang shows the file in a preview tab, anything else runs in the shell.
  const runnable = () => {
    const doc = vscode.window.activeTextEditor?.document
    const node = doc?.uri.scheme === 'scratch' && doc.lineCount > 0 && core.analyze(doc.lineAt(0).text)
    vscode.commands.executeCommand('setContext', 'node-x.runnable', !!node?.nodeX)
    vscode.commands.executeCommand('setContext', 'node-x.web', !!node?.nodeX && node.web)
  }
  runnable()
  const runFile = async (target) => {
    const doc = target instanceof vscode.Uri ? await vscode.workspace.openTextDocument(target) : vscode.window.activeTextEditor?.document
    if (!doc || doc.uri.scheme !== 'scratch') return
    if (doc.isDirty) await doc.save()
    // A preview that's already running reruns on save, a Run just brings it back up.
    if (reloadIfRunning(doc.uri.path)) return
    await typeInShell((path) => path, doc.uri.path)
  }
  /** Types a command for a file into a free shell, or a new one, the way you'd type it. */
  const typeInShell = async (command, file) => {
    let t = [...shells.keys()].reverse().find((t) => !shells.get(t).busy && !shells.get(t).proc)
    t ??= newShell(false)
    t.show(true)
    const shell = shells.get(t)
    const name = rel(file)
    const path = name.startsWith('/') ? name : `${shell.cwd === ROOT ? '.' : '~'}/${name}`
    return shell.type(command(/[\s'"]/.test(path) ? `'${path.replace(/'/g, `'\\''`)}'` : path))
  }
  ctx.subscriptions.push(
    vscode.window.onDidCloseTerminal((t) => shells.delete(t)),
    vscode.window.onDidChangeActiveTextEditor(runnable),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document === vscode.window.activeTextEditor?.document) runnable()
    }),
    vscode.commands.registerCommand('node-x.run', runFile),
    // A preview tab open before a page reload comes back empty: run its file in it again, from a shell like before.
    vscode.window.registerWebviewPanelSerializer('nodeXWeb', {
      async deserializeWebviewPanel(panel, state) {
        const file = state?.file
        const bytes = typeof file === 'string' && fs.read(file)
        if (!bytes) return panel.dispose()
        adoptPanel(file, panel)
        const command = (path) => (isWeb(core, bytes) ? path : `web ${path}`)
        // Two tabs can come back at once and pick the same free shell, the second one then gets a new shell.
        if (!(await typeInShell(command, file))) await typeInShell(command, file)
      },
    }),
    vscode.commands.registerCommand('node-x.runWeb', runFile),
    vscode.window.registerTerminalProfileProvider('node-x.shell', {
      provideTerminalProfile: () => new vscode.TerminalProfile({ name: 'node-x', pty: new Shell({ fs, core, ctx }).pty }),
    }),
    vscode.commands.registerCommand('node-x.newShell', () => newShell()),
    vscode.commands.registerCommand('node-x.ensureShell', () => {
      if (vscode.window.terminals.length === 0) newShell()
    }),
    vscode.commands.registerCommand('node-x.focus', () => {
      const t = [...shells.keys()].pop() ?? vscode.window.terminals[0]
      t ? t.show() : newShell()
    }),
    vscode.commands.registerCommand('node-x.download', async () => {
      const files = []
      for (const [k, e] of [...fs.entries].sort(([a], [b]) => (a < b ? -1 : 1))) {
        if (!k.startsWith(ROOT + '/') || k === DEPS_ROOT || k.startsWith(DEPS_ROOT + '/')) continue
        const name = k.slice(ROOT.length + 1)
        files.push(e.type === vscode.FileType.Directory ? [name + '/', new Uint8Array()] : [name, e.data])
      }
      await vscode.commands.executeCommand('node-x-web.download', 'node-x-web.zip', 'application/zip', toBase64(zip(files)))
    }),
    vscode.commands.registerCommand('node-x.reset', async () => {
      await idbSet([])
      await vscode.commands.executeCommand('workbench.action.reloadWindow')
    }),
    vscode.commands.registerCommand('node-x.about', () => {
      vscode.window
        .showInformationMessage(
          'node-x web: VS Code in your browser running single-file Node scripts with npm: imports. Nothing is uploaded and nothing needs an account. Files stay in this browser.',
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

  // One notification per download, gone once it's done.
  const shown = new Set()
  const downloading = (names, work) => {
    const key = names.join(' ')
    if (shown.has(key)) return
    shown.add(key)
    const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0]
    vscode.window
      .withProgress({ location: vscode.ProgressLocation.Notification, title: `Downloading ${list} from npm…` }, () => work)
      .then(
        () => shown.delete(key),
        (e) => {
          shown.delete(key)
          vscode.window.showWarningMessage(`Couldn't download ${list}: ${e?.message ?? e}`)
        },
      )
  }

  // The TypeScript server picks up new packages a moment after they land. Until the file's diagnostics stop saying an
  // npm: import or Node's types are missing, the download isn't done as far as the user can see. Gives up after 15s,
  // so a real error doesn't keep the notification open.
  const isMissingTypes = (d) => /'npm:|@types\/node/.test(typeof d.message === 'string' ? d.message : '')
  const typesSettled = (uri) =>
    new Promise((resolve) => {
      const missing = () => vscode.languages.getDiagnostics(uri).some(isMissingTypes)
      let sub, timer
      const done = () => {
        sub?.dispose()
        clearTimeout(timer)
        resolve()
      }
      if (!missing()) return done()
      sub = vscode.languages.onDidChangeDiagnostics((e) => {
        if (e.uris.some((u) => u.toString() === uri.toString()) && !missing()) done()
      })
      timer = setTimeout(done, 15000)
    })

  // Install a script's pins as soon as it's open, so the editor has their types before the first run.
  const timers = new Map()
  const prefetch = (doc) => {
    if (doc.uri.scheme !== 'scratch' || !/\.[cm]?[jt]sx?$/.test(doc.uri.path)) return
    clearTimeout(timers.get(doc.uri.path))
    timers.set(
      doc.uri.path,
      setTimeout(async () => {
        const info = core.analyze(doc.getText())
        const work = []
        const names = []
        // Only what has to come from npm: an install from an earlier visit comes back from the browser's cache.
        const downloads = async (dir) => !fs.has(`${dir}/${READY}`) && !(await installedBefore(dir))
        if (info.nodeX) {
          if (await downloads(nodeTypesDir)) names.push('Node types')
          work.push(ensureNodeTypes(fs))
        }
        if (!info.error && info.pins.length) {
          if (await downloads(depsDir(info.hash))) names.unshift(...info.pins.map((p) => `${p.name}@${p.spec}`))
          // Some packages have their types in a separate @types package, wait for those too.
          work.push(ensureDeps(fs, info.pins, info.hash).then((dir) => typesPending.get(dir)))
        }
        if (!names.length) return Promise.all(work).catch(() => {})
        // Red squiggles while packages download look like errors in the script, so say what's going on.
        downloading(names, Promise.all(work).then(() => typesSettled(doc.uri)))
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

