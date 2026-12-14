// A small shell in the terminal panel: line editing, history, tab completion, a few coreutils, and running
// scripts with node-x or as ./file.
import * as vscode from 'vscode'
import { ROOT, parent, uri } from './fs.js'
import { prepare, start, rel } from './run.js'
import { versions } from './install.js'
import { runPreview } from './web.js'
import { gitApi } from './git.js'

const VERSION = '0.5.1'
const enc = new TextEncoder()
const dec = new TextDecoder()
const C = { dim: (s) => `\x1b[2m${s}\x1b[22m`, bold: (s) => `\x1b[1m${s}\x1b[22m`, green: (s) => `\x1b[32m${s}\x1b[39m`, blue: (s) => `\x1b[34m${s}\x1b[39m`, red: (s) => `\x1b[31m${s}\x1b[39m`, yellow: (s) => `\x1b[33m${s}\x1b[39m` }
const history = []

// What outlives a page reload: the command history, and for each open terminal its folder and what it showed.
const SAVED_HISTORY = 'node-x.shell.history'
const SAVED_SESSIONS = 'node-x.shell.sessions'
const MAX_SCREEN = 200_000
let memento = null
let restorable = []
const live = [] // open shells, oldest first
let saveTimer = null
export function initShellState(ctx) {
  memento = ctx.workspaceState
  history.push(...(memento.get(SAVED_HISTORY) ?? []))
  restorable = memento.get(SAVED_SESSIONS) ?? []
}
function save() {
  // At most once a second, so a script printing every frame doesn't keep rewriting it.
  if (!memento || saveTimer) return
  saveTimer = setTimeout(() => {
    saveTimer = null
    memento.update(SAVED_HISTORY, history.slice(-500))
    memento.update(SAVED_SESSIONS, live.map((sh) => ({ cwd: sh.cwd, screen: sh.screen, atPrompt: !sh.busy && !sh.proc })))
  }, 1000)
}

const HELP = `${C.bold('node-x web shell')}

  ${C.green('./hello.ts')} [args]          run a script by its shebang (node-x or node)
  ${C.green('node-x')} <script> [args]     run with npm: imports installed
  ${C.green('node-x versions')} <package>  a package's versions, latest first
  ${C.green('web')} <file>                 run browser code (or an .html file) in a preview tab
  ls  cat  cd  pwd  mkdir  touch  rm  mv  cp  echo  clear
  ${C.green('git')} <command>              status, add, restore, reset, commit, log
  download                    save the workspace as a zip
  reset                       put the sample files back (deletes your changes)

  Ctrl+C stops a script. Output can go to a file: ./analyze.ts > out.txt
`

const NODE_X_HELP = `node-x: run single-file Node scripts with pinned npm imports
(node-x web: runs in your browser, see https://node-x.dev for the real one)

usage:
  node-x [--node=<range>] <script.js|ts> [args...]
  node-x versions [--all] <package>     list a package's versions, latest first
  node-x --version

in a script:
  #!/usr/bin/env -S node-x --node=24
  import chalk from "npm:chalk@6.0.1"
`

/** Splits a command line: quotes, backslashes, and > / >> redirection. */
function parse(line) {
  const words = []
  let cur = null, q = null
  let redirect = null
  const push = () => {
    if (cur !== null) words.push(cur)
    cur = null
  }
  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (q) {
      if (c === q) q = null
      else if (c === '\\' && q === '"' && i + 1 < line.length) cur += line[++i]
      else cur += c
    } else if (c === '"' || c === "'") {
      q = c
      cur ??= ''
    } else if (c === '\\' && i + 1 < line.length) {
      cur = (cur ?? '') + line[++i]
    } else if (/\s/.test(c)) push()
    else if (c === '>') {
      push()
      const append = line[i + 1] === '>'
      if (append) i++
      const rest = parse(line.slice(i + 1))
      redirect = { append, file: rest.words[0] }
      break
    } else cur = (cur ?? '') + c
  }
  push()
  return { words, redirect }
}

export class Shell {
  constructor({ fs, core, ctx }) {
    this.fs = fs
    this.core = core
    this.ctx = ctx
    this.cwd = ROOT
    // A terminal open before the reload comes back where it was, with what it showed.
    this.saved = restorable.shift()
    if (this.saved?.cwd && fs.isDir(this.saved.cwd)) this.cwd = this.saved.cwd
    this.screen = ''
    live.push(this)
    this.columns = 80
    this.rows = 24
    this.line = ''
    this.pos = 0
    this.hist = history.length
    this.busy = false
    this.proc = null
    this.inputLine = ''
    this.capture = null
    this._write = new vscode.EventEmitter()
    this._close = new vscode.EventEmitter()
    this.ready = new Promise((r) => (this._opened = r))
    this.pty = {
      onDidWrite: this._write.event,
      onDidClose: this._close.event,
      open: (dim) => {
        if (dim) this.setSize(dim)
        if (this.saved?.screen) {
          this.write(this.saved.screen)
          if (this.saved.atPrompt) {
            // The prompt it was at gets drawn fresh below.
            this.write('\r\x1b[2K')
            this.lastChar = '\n'
          }
        }
        this.saved = null
        this.prompt()
        this._opened()
      },
      close: () => {
        this.proc?.interrupt()
        live.splice(live.indexOf(this), 1)
        save()
      },
      handleInput: (data) => this.input(data),
      setDimensions: (dim) => this.setSize(dim),
    }
  }
  setSize(d) {
    this.columns = d.columns
    this.rows = d.rows
    this.proc?.resize(d.columns, d.rows)
  }
  write(s) {
    if (!s) return
    // The last printed character, ignoring colour codes.
    const plain = s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    if (plain) this.lastChar = plain[plain.length - 1]
    s = s.replace(/\r?\n/g, '\r\n')
    // Kept to show again after a reload, from the last clear on.
    const clear = s.lastIndexOf('\x1b[2J')
    this.screen = clear >= 0 ? s.slice(clear) : this.screen + s
    if (this.screen.length > MAX_SCREEN) this.screen = this.screen.slice(this.screen.indexOf('\n', this.screen.length - MAX_SCREEN) + 1)
    save()
    this._write.fire(s)
  }
  out(s) {
    if (this.capture) this.capture.push(s)
    else this.write(s)
  }
  err(s) {
    this.write(s)
  }
  promptText() {
    return `${C.blue(rel(this.cwd))} ${C.green('$')} `
  }
  prompt() {
    // Output that didn't end its line gets one, so the prompt starts on its own.
    if (this.lastChar && this.lastChar !== '\n' && this.lastChar !== ' ') this.write(C.dim('⏎') + '\n')
    this.line = ''
    this.pos = 0
    this.hist = history.length
    this.write(this.promptText())
  }
  /** Runs a line as if it was typed. Returns false while something is running. */
  async type(line) {
    await this.ready
    if (this.busy || this.proc) return false
    this.line = line
    this.pos = line.length
    this.redraw()
    this.write('\r\n')
    if (history[history.length - 1] !== line) history.push(line)
    save()
    this.exec(line)
    return true
  }
  redraw() {
    this.write('\r\x1b[2K' + this.promptText() + this.line + (this.pos < this.line.length ? `\x1b[${this.line.length - this.pos}D` : ''))
  }

  // a running script
  attach(proc) {
    this.proc = proc
    this.wantsInput = false
    this.raw = false
  }
  detach() {
    this.proc = null
  }
  wantInput(on) {
    this.wantsInput = on
  }
  rawInput(on) {
    this.raw = on
  }

  input(data) {
    if (this.proc) {
      if (data === '\x03') {
        this.write('^C\n')
        return this.proc.interrupt()
      }
      if (!this.proc.input) return
      if (this.raw) return this.proc.input(data)
      // Cooked mode: echo, edit, send whole lines.
      for (const ch of data) {
        if (ch === '\r' || ch === '\n') {
          this.write('\r\n')
          this.proc.input(this.inputLine + '\n')
          this.inputLine = ''
        } else if (ch === '\x7f') {
          if (this.inputLine) {
            this.inputLine = this.inputLine.slice(0, -1)
            this.write('\b \b')
          }
        } else if (ch === '\x04') {
          this.proc.end()
        } else if (ch >= ' ') {
          this.inputLine += ch
          this.write(ch)
        }
      }
      return
    }
    if (this.busy) {
      if (data === '\x03') {
        this.write('^C\n')
        this.cancel?.()
      }
      return
    }
    for (let i = 0; i < data.length; i++) {
      const rest = data.slice(i)
      const esc = /^\x1b\[(\d*)(?:;\d+)?([A-Za-z~])/.exec(rest) || /^\x1bO([A-Z])/.exec(rest)
      if (esc) {
        i += esc[0].length - 1
        const key = esc[2] ?? esc[1]
        const n = esc[1]
        if (key === 'A') this.histMove(-1)
        else if (key === 'B') this.histMove(1)
        else if (key === 'C') this.pos < this.line.length && (this.pos++, this.write('\x1b[C'))
        else if (key === 'D') this.pos > 0 && (this.pos--, this.write('\x1b[D'))
        else if (key === 'H' || (key === '~' && (n === '1' || n === '7'))) (this.pos = 0), this.redraw()
        else if (key === 'F' || (key === '~' && (n === '4' || n === '8'))) (this.pos = this.line.length), this.redraw()
        else if (key === '~' && n === '3') {
          this.line = this.line.slice(0, this.pos) + this.line.slice(this.pos + 1)
          this.redraw()
        }
        continue
      }
      const ch = data[i]
      if (ch === '\r') {
        this.write('\r\n')
        const line = this.line
        if (line.trim() && history[history.length - 1] !== line) history.push(line)
        save()
        this.exec(line)
        return
      }
      if (ch === '\x7f' || ch === '\b') {
        if (this.pos > 0) {
          this.line = this.line.slice(0, this.pos - 1) + this.line.slice(this.pos)
          this.pos--
          this.redraw()
        }
      } else if (ch === '\x03') {
        this.write('^C\r\n')
        this.prompt()
      } else if (ch === '\x0c') {
        this.write('\x1b[2J\x1b[H')
        this.redraw()
      } else if (ch === '\x15') {
        this.line = this.line.slice(this.pos)
        this.pos = 0
        this.redraw()
      } else if (ch === '\x01') {
        this.pos = 0
        this.redraw()
      } else if (ch === '\x05') {
        this.pos = this.line.length
        this.redraw()
      } else if (ch === '\t') {
        this.complete()
      } else if (ch >= ' ' && ch !== '\x1b') {
        this.line = this.line.slice(0, this.pos) + ch + this.line.slice(this.pos)
        this.pos++
        if (this.pos === this.line.length) this.write(ch)
        else this.redraw()
      }
    }
  }
  histMove(d) {
    const h = this.hist + d
    if (h < 0 || h > history.length) return
    this.hist = h
    this.line = history[h] ?? ''
    this.pos = this.line.length
    this.redraw()
  }
  complete() {
    const before = this.line.slice(0, this.pos)
    const m = /(\S*)$/.exec(before)
    const word = m[1]
    const first = !before.slice(0, before.length - word.length).trim()
    let candidates
    const slash = word.lastIndexOf('/')
    const dirPart = slash >= 0 ? word.slice(0, slash + 1) : ''
    const base = word.slice(slash + 1)
    if (first && !word.includes('/')) {
      candidates = ['node-x', 'web', 'git', 'ls', 'cat', 'cd', 'pwd', 'mkdir', 'touch', 'rm', 'mv', 'cp', 'echo', 'clear', 'help', 'download', 'reset']
        .filter((c) => c.startsWith(base))
        .map((c) => [c, false])
    } else {
      const dir = this.resolve(dirPart || '.')
      candidates = this.fs.isDir(dir)
        ? this.fs.list(dir).filter(([n]) => n.startsWith(base) && (base.startsWith('.') || !n.startsWith('.'))).map(([n, t]) => [n, t === 2])
        : []
    }
    if (!candidates.length) return
    let common = candidates[0][0]
    for (const [c] of candidates) while (!c.startsWith(common)) common = common.slice(0, -1)
    let add = common.slice(base.length)
    if (candidates.length === 1) add += candidates[0][1] ? '/' : ' '
    if (add) {
      this.line = this.line.slice(0, this.pos) + add + this.line.slice(this.pos)
      this.pos += add.length
      this.redraw()
    } else if (candidates.length > 1) {
      this.write('\r\n' + candidates.map(([c, d]) => (d ? C.blue(c + '/') : c)).join('  ') + '\r\n')
      this.redraw()
    }
  }

  /** git status, add, restore, reset, commit and log, on the repository behind the Source Control view (git.js). */
  async git([sub, ...args]) {
    const fatal = (message) => {
      this.err(`fatal: ${message}\n`)
      return 128
    }
    const subs = ['status', 'add', 'restore', 'reset', 'commit', 'log']
    if (!sub) {
      this.err(`usage: git <${subs.join('|')}> ...\n`)
      return 1
    }
    if (!subs.includes(sub)) {
      this.err(`git: '${sub}' is not a git command here (${subs.join(', ')})\n`)
      return 1
    }
    // The repository is the workspace, paths become relative to it.
    const specs = (paths) =>
      paths.map((p) => {
        const abs = this.resolve(p)
        if (abs !== ROOT && !abs.startsWith(ROOT + '/')) throw new Error(`${p}: outside the repository`)
        return abs.slice(ROOT.length + 1)
      })
    try {
      const git = await gitApi()
      switch (sub) {
        case 'status': {
          const { staged, unstaged } = await git.status()
          const label = { added: 'new file:   ', modified: 'modified:   ', deleted: 'deleted:    ' }
          const section = (title, color, lines) => (lines.length ? `${title}\n${lines.map((l) => `        ${color(l)}`).join('\n')}\n\n` : '')
          const text =
            section('Changes to be committed:', C.green, staged.map((c) => label[c.status] + c.rel)) +
            section('Changes not staged for commit:', C.red, unstaged.filter((c) => c.status !== 'untracked').map((c) => label[c.status] + c.rel)) +
            section('Untracked files:', C.red, unstaged.filter((c) => c.status === 'untracked').map((c) => c.rel))
          this.out('On branch main\n' + (text || 'nothing to commit, working tree clean\n'))
          return 0
        }
        case 'add':
          if (!args.length) {
            this.out('Nothing specified, nothing added.\n')
            return 0
          }
          await git.add(specs(args))
          return 0
        case 'restore': {
          const staged = args.includes('--staged')
          const paths = args.filter((a) => a !== '--staged')
          if (!paths.length) return fatal('you must specify path(s) to restore')
          await (staged ? git.unstage : git.restore)(specs(paths))
          return 0
        }
        case 'reset': {
          const paths = args.filter((a) => a !== '--')
          if (!paths.length) return fatal('specify the path(s) to unstage')
          await git.unstage(specs(paths))
          return 0
        }
        case 'commit': {
          let all = false,
            message
          for (let i = 0; i < args.length; i++) {
            if (args[i] === '-a') all = true
            else if (args[i] === '-m') message = args[++i]
            else if (args[i] === '-am') {
              all = true
              message = args[++i]
            } else return fatal(`unsupported argument '${args[i]}'`)
          }
          if (!message) {
            this.err('Aborting commit due to empty commit message.\n')
            return 1
          }
          const { oid } = await git.commit(message, all)
          this.out(`[main ${oid.slice(0, 7)}] ${message}\n`)
          return 0
        }
        case 'log':
          for (const e of await git.log()) {
            const { name, email, timestamp } = e.commit.author
            this.out(
              `${C.yellow(`commit ${e.oid}`)}\nAuthor: ${name} <${email}>\nDate:   ${new Date(timestamp * 1000).toLocaleString()}\n\n    ${e.commit.message.trim().split('\n').join('\n    ')}\n\n`,
            )
          }
          return 0
      }
    } catch (e) {
      if (e?.message === 'nothing to commit') {
        this.out('nothing to commit, working tree clean\n')
        return 1
      }
      return fatal(e?.message ?? String(e))
    }
  }

  resolve(p) {
    if (!p || p === '~') return ROOT
    if (p.startsWith('~/')) p = ROOT + p.slice(1)
    const parts = (p.startsWith('/') ? p : `${this.cwd}/${p}`).split('/')
    const out = []
    for (const s of parts) {
      if (!s || s === '.') continue
      if (s === '..') out.pop()
      else out.push(s)
    }
    return '/' + out.join('/')
  }

  async exec(line) {
    const { words, redirect } = parse(line)
    if (!words.length) return this.prompt()
    this.busy = true
    if (redirect) {
      if (!redirect.file) {
        this.err('syntax error: no file after >\n')
        this.busy = false
        return this.prompt()
      }
      this.capture = []
    }
    let code = 0
    try {
      code = await this.run(words[0], words.slice(1))
    } catch (e) {
      this.err(`${words[0]}: ${e?.message ?? e}\n`)
      code = 1
    }
    if (redirect) {
      const text = this.capture.join('').replace(/\x1b\[[\d;]*m/g, '')
      this.capture = null
      const p = this.resolve(redirect.file)
      const old = redirect.append && this.fs.read(p) ? dec.decode(this.fs.read(p)) : ''
      if (this.fs.isDir(parent(p))) this.fs.write(p, enc.encode(old + text))
      else this.err(`${redirect.file}: no such directory\n`)
    }
    this.lastCode = code
    this.busy = false
    this.prompt()
    save()
  }

  async run(cmd, args) {
    const fs = this.fs
    const need = (n, usage) => {
      if (args.length < n) throw new Error(`usage: ${cmd} ${usage}`)
    }
    switch (cmd) {
      case 'help':
        this.out(HELP)
        return 0
      case 'clear':
        this.write('\x1b[2J\x1b[3J\x1b[H')
        return 0
      case 'pwd':
        this.out(this.cwd + '\n')
        return 0
      case 'cd': {
        const p = this.resolve(args[0] ?? '~')
        if (!fs.isDir(p)) throw new Error(`${args[0]}: no such directory`)
        this.cwd = p
        return 0
      }
      case 'ls': {
        const all = args.includes('-a') || args.includes('-la') || args.includes('-al')
        const paths = args.filter((a) => !a.startsWith('-'))
        for (const a of paths.length ? paths : ['.']) {
          const p = this.resolve(a)
          if (!fs.has(p)) {
            this.err(`ls: ${a}: no such file or directory\n`)
            continue
          }
          if (!fs.isDir(p)) {
            this.out(a + '\n')
            continue
          }
          if (paths.length > 1) this.out(`${a}:\n`)
          const items = fs.list(p).filter(([n]) => all || !n.startsWith('.'))
          this.out(items.map(([n, t]) => (t === 2 ? C.blue(n + '/') : /\.(ts|js|mjs|mts)$/.test(n) && this.isScript(`${p}/${n}`) ? C.green(n) : n)).join('  ') + (items.length ? '\n' : ''))
        }
        return 0
      }
      case 'cat':
        need(1, '<file>...')
        for (const a of args) {
          const p = this.resolve(a)
          const b = fs.read(p)
          if (!b) this.err(`cat: ${a}: ${fs.isDir(p) ? 'is a directory' : 'no such file'}\n`)
          else {
            const t = dec.decode(b)
            this.out(t.endsWith('\n') || !t ? t : t + '\n')
          }
        }
        return 0
      case 'echo':
        this.out(args.join(' ') + '\n')
        return 0
      case 'mkdir':
        need(1, '[-p] <dir>...')
        for (const a of args.filter((x) => !x.startsWith('-'))) {
          const p = this.resolve(a)
          if (fs.has(p) && !args.includes('-p')) throw new Error(`${a}: already exists`)
          if (!fs.isDir(parent(p)) && !args.includes('-p')) throw new Error(`${a}: no such directory (use -p)`)
          fs.mkdir(p)
        }
        return 0
      case 'touch':
        need(1, '<file>...')
        for (const a of args) {
          const p = this.resolve(a)
          if (!fs.isDir(parent(p))) throw new Error(`${a}: no such directory`)
          fs.write(p, fs.read(p) ?? new Uint8Array())
        }
        return 0
      case 'rm': {
        need(1, '[-r] <path>...')
        const recursive = args.some((a) => /^-[a-z]*r/i.test(a))
        for (const a of args.filter((x) => !x.startsWith('-'))) {
          const p = this.resolve(a)
          if (p === ROOT || !p.startsWith(ROOT + '/')) throw new Error(`${a}: not removing that`)
          if (!fs.has(p)) throw new Error(`${a}: no such file`)
          if (fs.isDir(p) && !recursive) throw new Error(`${a}: is a directory (use -r)`)
          fs.remove(p)
        }
        return 0
      }
      case 'mv':
      case 'cp': {
        need(2, '<from> <to>')
        const from = this.resolve(args[0])
        let to = this.resolve(args[1])
        if (!fs.has(from)) throw new Error(`${args[0]}: no such file`)
        if (fs.isDir(to)) to = `${to}/${from.split('/').pop()}`
        if (!fs.isDir(parent(to))) throw new Error(`${args[1]}: no such directory`)
        if (cmd === 'mv') fs.move(from, to)
        else {
          if (fs.isDir(from)) throw new Error(`${args[0]} is a directory`)
          fs.write(to, fs.read(from).slice())
        }
        return 0
      }
      case 'download':
        await vscode.commands.executeCommand('node-x.download')
        return 0
      case 'reset': {
        const ok = await vscode.window.showWarningMessage('Put the sample files back? Your changes get deleted.', { modal: true }, 'Reset')
        if (ok === 'Reset') await vscode.commands.executeCommand('node-x.reset')
        return 0
      }
      case 'git':
        return this.git(args)
      case 'web': {
        need(1, '<file>')
        const p = this.resolve(args[0])
        if (!fs.read(p)) throw new Error(`${args[0]}: no such file`)
        return runPreview(this.fs, this.core, p, this)
      }
      case 'node-x': {
        const flags = this.core.parseFlags(args)
        const rest = args.slice(flags.used)
        const sub = rest[0]
        if (!rest.length && !flags.flags.length) {
          this.out(NODE_X_HELP)
          return 0
        }
        if (flags.flags.includes('--version') || flags.flags.includes('-V') || sub === 'version') {
          this.out(`node-x ${VERSION} (node-x web)\n`)
          return 0
        }
        if (flags.flags.includes('--help') || flags.flags.includes('-h') || sub === 'help') {
          this.out(NODE_X_HELP)
          return 0
        }
        if (sub === 'versions') return this.versions(rest.slice(1))
        if (['check', 'cache', 'node', 'setup', 'tsdk', 'clean', 'prefetch'].includes(sub)) {
          this.err(`node-x: ${sub}: not available in node-x web (the editor checks types as you type)\n`)
          return 1
        }
        const unknown = flags.flags.filter((f) => f !== '--watch')
        if (unknown.length) this.err(C.dim(`node-x: ignoring ${unknown.join(' ')} in node-x web\n`))
        return this.script(this.resolve(sub === 'run' ? rest[1] : rest[0]), rest.slice(sub === 'run' ? 2 : 1), 'node-x', flags.web)
      }
    }
    if (cmd.includes('/')) {
      const p = this.resolve(cmd)
      const b = this.fs.read(p)
      if (!b) throw new Error(this.fs.isDir(p) ? 'is a directory' : 'no such file')
      const first = dec.decode(b.subarray(0, 200)).split('\n')[0]
      if (!first.startsWith('#!')) throw new Error(`no shebang (run it with node-x ${rel(p)})`)
      if (/\bnode-x\b/.test(first)) return this.script(p, args, 'node-x')
      if (/\bnode\b/.test(first)) return this.script(p, args, 'node')
      throw new Error(`can't run ${first.slice(2).trim()} scripts, only node and node-x`)
    }
    this.err(`${cmd}: command not found (try help)\n`)
    return 127
  }

  isScript(p) {
    const b = this.fs.read(p)
    return !!b && b[0] === 35 && b[1] === 33
  }

  async versions(args) {
    const all = args.includes('--all')
    const name = args.find((a) => !a.startsWith('-'))
    if (!name) throw new Error('usage: node-x versions [--all] <package>')
    const v = await versions(name)
    const latest = v.tags.latest
    const tagged = (x) => Object.values(v.tags).includes(x)
    const rel = v.versions.filter((x) => !x.includes('-')).reverse()
    const pre = v.versions.filter((x) => x.includes('-') && (all || tagged(x))).reverse()
    const list = [latest, ...rel.filter((x) => x !== latest), ...pre.filter((x) => x !== latest)].filter(Boolean)
    const tagsOf = (x) => Object.entries(v.tags).filter(([, t]) => t === x).map(([k]) => k)
    const shown = all ? list : list.slice(0, 20)
    for (const x of shown) {
      const t = tagsOf(x)
      this.out(x + (t.length ? C.dim(`  ${t.join(', ')}`) : '') + '\n')
    }
    if (shown.length < list.length) this.out(C.dim(`… ${list.length - shown.length} more (--all)\n`))
    return 0
  }

  async script(file, args, mode, web = false) {
    if (!file || !this.fs.read(file)) {
      this.err(`${mode}: ${file ? rel(file) : 'which script?'}${file ? ': no such file' : ''}\n`)
      return 1
    }
    // Browser code: `--web` in the shebang (or on the command line) shows it in a preview tab.
    if (mode === 'node-x' && (web || isWeb(this.core, this.fs.read(file)))) {
      return runPreview(this.fs, this.core, file, this)
    }
    let cancelled = false
    this.cancel = () => {
      cancelled = true
      this.write('^C\r\n')
    }
    const prepared = await prepare({ fs: this.fs, core: this.core, file, mode, term: this })
    this.cancel = null
    if (!prepared || cancelled) return prepared ? 130 : 1
    return start({ fs: this.fs, code: prepared.code, map: prepared.map, file, args, term: this })
  }
}

/** Is this a browser script: a node-x shebang with `--web`? */
export function isWeb(core, bytes) {
  if (!bytes || bytes[0] !== 35 || bytes[1] !== 33) return false
  const first = dec.decode(bytes.subarray(0, 300)).split('\n')[0]
  const info = core.analyze(first)
  return info.nodeX && info.web
}

export function openShell(ctx, fs, core, show = true) {
  const shell = new Shell({ fs, core, ctx })
  const t = vscode.window.createTerminal({ name: 'node-x', pty: shell.pty, iconPath: new vscode.ThemeIcon('terminal') })
  if (show) t.show()
  return [t, shell]
}
