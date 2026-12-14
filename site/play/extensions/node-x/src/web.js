// `web <file>`: browser code in a preview tab. A .ts/.js file is bundled for the browser (npm: imports work, node:
// modules don't); an .html file is shown as it is. The tab reruns when a file is saved, and console output goes to
// the terminal that opened it.
import * as vscode from 'vscode'
import { prepare, rel } from './run.js'

const panels = new Map() // file -> { panel, term }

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
`

const CSP =
  "default-src 'none'; img-src * data: blob:; media-src * data: blob:; font-src * data:; style-src * 'unsafe-inline'; " +
  "script-src 'unsafe-inline' 'unsafe-eval' blob: data: *; connect-src *; worker-src blob: data:; frame-src *"

const esc = (s) => s.replace(/<\/script/gi, '<\\/script')

function page(body, script) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CSP}">
<meta name="viewport" content="width=device-width, initial-scale=1"><style>html,body{background:#fff;color:#111}body{padding:0}</style>
<script>${PRELUDE}</script></head><body>${body}${script ? `<script type="module">${esc(script)}</script>` : ''}</body></html>`
}

async function render(fs, core, file, term) {
  if (/\.html?$/.test(file)) {
    const html = new TextDecoder().decode(fs.read(file))
    // The page's own markup, with the console hook and the CSP put in front.
    return html.includes('<head>')
      ? html.replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="${CSP}"><script>${PRELUDE}</script>`)
      : page(html, '')
  }
  const out = await prepare({ fs, core, file, mode: 'node-x', platform: 'browser', term })
  if (!out) return page(`<pre style="color:#b00;font:13px monospace;padding:12px">Couldn't build ${rel(file)}, see the terminal.</pre>`, '')
  return page('', out.code)
}

export async function openPreview(ctx, fs, core, file, term) {
  let entry = panels.get(file)
  if (!entry) {
    const panel = vscode.window.createWebviewPanel('nodeXWeb', `web: ${rel(file)}`, { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true }, {
      enableScripts: true,
      retainContextWhenHidden: true,
    })
    entry = { panel, term }
    panels.set(file, entry)
    panel.webview.onDidReceiveMessage((m) => {
      const t = entry.term
      if (!t) return
      const text = String(m.text).replace(/\n/g, '\n  ')
      const line = m.level === 'error' || m.level === 'warn' ? `\x1b[31m${text}\x1b[39m` : text
      if (t.busy) return t.write(`\x1b[2m[web ${rel(file)}]\x1b[22m ${line}\n`)
      t.write(`\r\x1b[2K\x1b[2m[web ${rel(file)}]\x1b[22m ${line}\n`)
      t.redraw()
    })
    const sub = vscode.workspace.onDidSaveTextDocument(async (doc) => {
      if (doc.uri.scheme !== 'scratch') return
      entry.panel.webview.html = await render(fs, core, file, quiet(entry.term))
    })
    panel.onDidDispose(() => {
      sub.dispose()
      panels.delete(file)
    })
  } else {
    entry.term = term
    entry.panel.reveal(vscode.ViewColumn.Beside, true)
  }
  entry.panel.webview.html = await render(fs, core, file, term)
  term.out(`\x1b[2mshowing ${rel(file)} in a preview tab, it reruns when you save\x1b[22m\n`)
}

/** Build errors from a rerun on save go to the terminal without breaking its prompt. */
function quiet(term) {
  return {
    cwd: term.cwd,
    out: (s) => (term.busy ? term.write(s) : (term.write('\r\x1b[2K' + s), term.redraw())),
    err: (s) => (term.busy ? term.write(s) : (term.write('\r\x1b[2K' + s), term.redraw())),
  }
}
