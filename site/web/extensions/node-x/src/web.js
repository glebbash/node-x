// Browser code in a preview tab, run like a process: the terminal that started it shows its console output and
// stays busy until it ends. Ctrl+C in the terminal closes the tab, closing the tab ends the process. A .ts/.js file
// is bundled for the browser (npm: imports work, node: modules don't), an .html file is shown as it is. The tab
// reruns when a file is saved. Like the LO extension, the tab opens in a group to the left of the editor.
import * as vscode from 'vscode'
import { prepare, rel } from './run.js'

const running = new Map() // file -> { panel, term, reload }
const adopted = new Map() // file -> a panel from before a page reload, waiting for its run to start again

const PRELUDE = `
const vscode = acquireVsCodeApi()
const show = (v) => {
  if (typeof v === 'string') return v
  if (v instanceof Error) return v.stack || String(v)
  try { return JSON.stringify(v, (k, x) => (typeof x === 'bigint' ? x + 'n' : x)) ?? String(v) } catch { return String(v) }
}
for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
  const orig = console[level].bind(console)
  console[level] = (...a) => { orig(...a); vscode.postMessage({ level, text: a.map(show).join(' ') }) }
}
addEventListener('error', (e) => vscode.postMessage({ level: 'error', text: 'Uncaught ' + (e.error?.stack || e.message) }))
addEventListener('unhandledrejection', (e) => vscode.postMessage({ level: 'error', text: 'Uncaught (in promise) ' + show(e.reason) }))
// Some browsers resize the page's frame without a resize event when only the editor group changes size, so send
// one whenever the viewport changed size and no event came.
{
  let w = innerWidth, h = innerHeight
  addEventListener('resize', () => { w = innerWidth; h = innerHeight }, true)
  const check = () => {
    if (innerWidth !== w || innerHeight !== h) dispatchEvent(new Event('resize'))
  }
  // After the frame, so a real resize event (which comes first when there is one) isn't doubled.
  new ResizeObserver(() => requestAnimationFrame(() => setTimeout(check))).observe(document.documentElement)
}
`

const CSP =
  "default-src 'none'; img-src * data: blob:; media-src * data: blob:; font-src * data:; style-src * 'unsafe-inline'; " +
  "script-src 'unsafe-inline' 'unsafe-eval' blob: data: *; connect-src *; worker-src blob: data:; frame-src *"

const esc = (s) => s.replace(/<\/script/gi, '<\\/script')
// The page remembers which file it shows, so after a reload the extension can run that file again in it.
const prelude = (file) => `${PRELUDE}vscode.setState(${JSON.stringify({ file }).replace(/</g, '\\u003c')})\n`

function page(file, body, script) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1"><style>html,body{background:#fff;color:#111}body{padding:0}</style>
<script>${prelude(file)}</script></head><body>${body}${script ? `<script type="module">${esc(script)}</script>` : ''}</body></html>`
}

async function render(fs, core, file, term) {
  if (/\.html?$/.test(file)) {
    const html = new TextDecoder().decode(fs.read(file))
    // The page's own markup, with the console hook and the CSP put in front.
    return html.includes('<head>')
      ? html.replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="${CSP}"><script>${prelude(file)}</script>`)
      : page(file, html, '')
  }
  const out = await prepare({ fs, core, file, mode: 'node-x', platform: 'browser', term })
  if (!out) return page(file, `<pre style="color:#b00;font:13px monospace;padding:12px">Couldn't build ${rel(file)}, see the terminal.</pre>`, '')
  return page(file, '', out.code)
}

/** Creates the panel in the group left of the active editor, making that group if there's none (like LO's WASM-4). */
async function createPanel(title) {
  const column = vscode.window.activeTextEditor?.viewColumn
  const hasGroupToTheLeft = column !== undefined && column > 1
  let viewColumn = vscode.ViewColumn.Beside
  if (hasGroupToTheLeft) viewColumn = column - 1
  else if (column) {
    await vscode.commands.executeCommand('workbench.action.newGroupLeft')
    viewColumn = vscode.ViewColumn.Active
  }
  const panel = vscode.window.createWebviewPanel('nodeXWeb', title, { viewColumn, preserveFocus: !column }, {
    enableScripts: true,
    retainContextWhenHidden: true,
  })
  // The new group took the focus, give it back to the editor.
  if (column) await vscode.commands.executeCommand(hasGroupToTheLeft ? 'workbench.action.focusNextGroup' : 'workbench.action.focusRightGroup')
  return panel
}

/** A preview tab VS Code brought back after a page reload: the next run of its file shows in it. */
export function adoptPanel(file, panel) {
  adopted.get(file)?.dispose()
  panel.webview.options = { enableScripts: true }
  adopted.set(file, panel)
  // Closed if nothing runs the file in it.
  setTimeout(() => {
    if (adopted.get(file) === panel) {
      adopted.delete(file)
      panel.dispose()
    }
  }, 15000)
}

/** Is this file shown in a preview right now? Then a Run reloads it instead of starting another one. */
export function reloadIfRunning(file) {
  const r = running.get(file)
  if (!r) return false
  r.panel.reveal(undefined, true)
  r.reload()
  return true
}

/** Shows the file in a preview tab and resolves with an exit code once the tab is closed or the run is stopped. */
export async function runPreview(fs, core, file, term) {
  // One preview per file: a second run takes over from the first.
  running.get(file)?.panel.dispose()
  const old = adopted.get(file)
  adopted.delete(file)
  const panel = old ?? (await createPanel(`web: ${rel(file)}`))
  return new Promise((resolve) => {
    let interrupted = false
    const reload = async () => {
      const html = await render(fs, core, file, term)
      if (running.get(file)?.panel === panel) panel.webview.html = html
    }
    running.set(file, { panel, term, reload })
    term.attach({
      // A page doesn't read stdin.
      input: null,
      end: () => {},
      interrupt: () => {
        interrupted = true
        panel.dispose()
      },
      resize: () => {},
    })
    const subs = [
      panel.webview.onDidReceiveMessage((m) => {
        const text = String(m.text)
        if (m.level === 'error' || m.level === 'warn') term.err(`\x1b[31m${text}\x1b[39m\n`)
        else term.out(text + '\n')
      }),
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc.uri.scheme === 'scratch') reload()
      }),
    ]
    panel.onDidDispose(() => {
      for (const s of subs) s.dispose()
      if (running.get(file)?.panel === panel) running.delete(file)
      term.detach()
      resolve(interrupted ? 130 : 0)
    })
    term.out(`\x1b[2mrunning ${rel(file)} in preview (reruns on save, Ctrl+C to stop)\x1b[22m\n`)
    reload()
  })
}
