// The playground's Node: runs in a worker of its own, one per script run. The script and its npm packages
// arrive bundled; their `node:` imports land here, in __nodeX.builtin().
import { Buffer } from 'buffer'
import EventEmitter from 'events'
import path from 'path-browserify'
import { inspect, format, formatWithOptions, styleText } from './inspect.js'
import { initFs, fsModule, fsPromisesModule } from './fs.js'
import { parseMap, lookup } from './sourcemap.js'

const send = (m, transfer) => self.postMessage(m, transfer ?? [])
const enc = new TextEncoder()
const dec = new TextDecoder()

// ---- handles that keep the process alive, like Node's event loop
let active = 0
let exiting = false
let mainDone = false
const realSetTimeout = self.setTimeout.bind(self)
const realClearTimeout = self.clearTimeout.bind(self)
const realSetInterval = self.setInterval.bind(self)
const realClearInterval = self.clearInterval.bind(self)
const realFetch = self.fetch.bind(self)
let checkQueued = false
function checkIdle() {
  if (checkQueued) return
  checkQueued = true
  realSetTimeout(() => {
    checkQueued = false
    if (mainDone && active <= 0 && !exiting) {
      process.emit('beforeExit', process.exitCode ?? 0)
      if (active <= 0) exit(process.exitCode ?? 0)
    }
  }, 0)
}

class Timeout {
  constructor(id, repeat) {
    this._id = id; this._repeat = repeat; this._ref = true; this._live = true
  }
  ref() { if (!this._ref && this._live) { this._ref = true; active++ } return this }
  unref() { if (this._ref && this._live) { this._ref = false; active--; checkIdle() } return this }
  hasRef() { return this._ref }
  refresh() { return this }
  close() { clearTimeout(this); return this }
  _done() { if (this._live) { this._live = false; if (this._ref) active--; checkIdle() } }
  [Symbol.toPrimitive]() { return this._id }
}
const timers = new Map()
function setTimeout_(fn, ms, ...args) {
  if (typeof fn !== 'function') throw new TypeError('The "callback" argument must be of type function')
  active++
  const t = new Timeout(0, false)
  t._id = realSetTimeout(() => {
    timers.delete(t._id)
    try { fn(...args) } finally { t._done() }
  }, ms)
  timers.set(t._id, t)
  return t
}
function setInterval_(fn, ms, ...args) {
  active++
  const t = new Timeout(0, true)
  t._id = realSetInterval(() => fn(...args), ms)
  timers.set(t._id, t)
  return t
}
function clear(t) {
  const id = t instanceof Timeout ? t._id : t
  const tm = timers.get(id)
  if (!tm) return
  timers.delete(id)
  if (tm._repeat) realClearInterval(id)
  else realClearTimeout(id)
  tm._done()
}
const setImmediate_ = (fn, ...args) => setTimeout_(fn, 0, ...args)
self.setTimeout = setTimeout_
self.setInterval = setInterval_
self.clearTimeout = clear
self.clearInterval = clear
self.setImmediate = setImmediate_
self.clearImmediate = clear
self.fetch = (...a) => {
  active++
  return realFetch(...a).finally(() => {
    active--
    checkIdle()
  })
}
// Anything else that waits (a WebSocket, an IndexedDB request) the script can hold open with process.ref().

// ---- stdout/stderr
class WriteStream extends EventEmitter {
  constructor(fd) {
    super()
    this.fd = fd
    this.isTTY = true
    this.writable = true
    this.columns = 80
    this.rows = 24
  }
  write(chunk, encoding, cb) {
    if (typeof encoding === 'function') cb = encoding
    const s = typeof chunk === 'string' ? chunk : dec.decode(chunk)
    send({ t: 'out', fd: this.fd, data: s })
    if (cb) queueMicrotask(cb)
    return true
  }
  end(chunk, encoding, cb) {
    if (chunk != null && typeof chunk !== 'function') this.write(chunk, encoding)
    const done = [chunk, encoding, cb].find((x) => typeof x === 'function')
    if (done) queueMicrotask(done)
  }
  hasColors(n = 16) { return n <= 2 ** 24 }
  getColorDepth() { return 24 }
  getWindowSize() { return [this.columns, this.rows] }
  cursorTo(x, y, cb) { this.write(y == null ? `\x1b[${x + 1}G` : `\x1b[${y + 1};${x + 1}H`); cb?.(); return true }
  moveCursor(dx, dy, cb) {
    let s = ''
    if (dx) s += dx > 0 ? `\x1b[${dx}C` : `\x1b[${-dx}D`
    if (dy) s += dy > 0 ? `\x1b[${dy}B` : `\x1b[${-dy}A`
    this.write(s); cb?.(); return true
  }
  clearLine(dir = 0, cb) { this.write(dir < 0 ? '\x1b[1K' : dir > 0 ? '\x1b[0K' : '\x1b[2K'); cb?.(); return true }
  clearScreenDown(cb) { this.write('\x1b[0J'); cb?.(); return true }
}

// ---- stdin, typed into the terminal while the script runs
class ReadStream extends EventEmitter {
  constructor() {
    super()
    this.fd = 0
    this.isTTY = true
    this.isRaw = false
    this.readable = true
    this._buf = []
    this._ended = false
    this._held = false
    this._encoding = null
    this.on('newListener', (ev) => {
      if (ev === 'data' || ev === 'readable' || ev === 'end') queueMicrotask(() => this.resume())
    })
  }
  setRawMode(on) { this.isRaw = !!on; send({ t: 'stdin', raw: this.isRaw }); return this }
  setEncoding(e) { this._encoding = e; return this }
  resume() {
    if (!this._held && !this._ended) {
      this._held = true
      active++
      send({ t: 'stdin', want: true })
    }
    this._flush()
    return this
  }
  pause() {
    if (this._held) {
      this._held = false
      active--
      send({ t: 'stdin', want: false })
      checkIdle()
    }
    return this
  }
  unref() { return this.pause() }
  ref() { return this.resume() }
  read() { return this._buf.length ? this._buf.shift() : null }
  _push(s) {
    this._buf.push(this._encoding ? s : Buffer.from(s))
    this._flush()
  }
  _flush() {
    if (!this._held) return
    while (this._buf.length && this.listenerCount('data')) this.emit('data', this._buf.shift())
    if (this._buf.length && this.listenerCount('readable')) this.emit('readable')
  }
  _end() {
    this._ended = true
    this.emit('end')
    this.pause()
  }
  async *[Symbol.asyncIterator]() {
    this.resume()
    for (;;) {
      if (this._buf.length) yield this._buf.shift()
      else if (this._ended) return
      else await new Promise((r) => this.once('_in', r))
    }
  }
}

// ---- process
const process = new EventEmitter()
const stdout = new WriteStream(1)
const stderr = new WriteStream(2)
const stdin = new ReadStream()
const startTime = performance.now()
Object.assign(process, {
  title: 'node',
  version: 'v24.0.0-playground',
  versions: { node: '24.0.0', v8: 'browser', modules: '137' },
  arch: 'wasm32',
  platform: 'linux',
  release: { name: 'node' },
  pid: 1,
  ppid: 0,
  execPath: '/usr/local/bin/node',
  execArgv: [],
  argv: ['node'],
  argv0: 'node',
  env: {},
  exitCode: undefined,
  stdout,
  stderr,
  stdin,
  features: { typescript: 'strip' },
  config: { variables: {} },
  cwd: () => cwd,
  chdir(d) {
    const a = path.resolve(d)
    if (!fsModule.existsSync(a)) fsModule.statSync(a)
    cwd = a
  },
  exit(code) {
    if (code !== undefined) process.exitCode = code
    exit(process.exitCode ?? 0)
  },
  abort() { exit(134) },
  kill() { return true },
  nextTick: (fn, ...args) => queueMicrotask(() => fn(...args)),
  hrtime: Object.assign(
    (prev) => {
      const t = performance.now() * 1e6
      const s = Math.floor(t / 1e9), n = Math.floor(t % 1e9)
      if (!prev) return [s, n]
      let ds = s - prev[0], dn = n - prev[1]
      if (dn < 0) { ds--; dn += 1e9 }
      return [ds, dn]
    },
    { bigint: () => BigInt(Math.floor(performance.now() * 1e6)) },
  ),
  uptime: () => (performance.now() - startTime) / 1000,
  memoryUsage: Object.assign(() => ({ rss: 0, heapTotal: 0, heapUsed: 0, external: 0, arrayBuffers: 0 }), { rss: () => 0 }),
  cpuUsage: () => ({ user: 0, system: 0 }),
  resourceUsage: () => ({}),
  umask: () => 0o22,
  getuid: () => 1000,
  getgid: () => 1000,
  geteuid: () => 1000,
  emitWarning(w, type) {
    const msg = typeof w === 'string' ? `${type ?? 'Warning'}: ${w}` : `${w.name}: ${w.message}`
    stderr.write(`(node:1) ${msg}\n`)
  },
  binding() { throw new Error('process.binding is not available in the playground') },
  // Not in Node: keeps the script running until process.unref(), for handles the playground doesn't track.
  ref() { active++ },
  unref() { active--; checkIdle() },
})
let cwd = '/'
self.process = process
self.global = self
self.Buffer = Buffer

// ---- console
const counts = new Map(), timesMap = new Map()
let groupIndent = ''
const out = (stream, args) => {
  const s = formatWithOptions({ colors: true }, ...args)
  stream.write((groupIndent ? s.replace(/^/gm, groupIndent) : s) + '\n')
}
function table(data, columns) {
  if (data === null || typeof data !== 'object') return out(stdout, [data])
  const rows = data instanceof Map ? [...data] : Object.entries(data)
  const isMap = data instanceof Map
  const keys = new Set()
  let hasValues = false
  for (const [, v] of rows) {
    if (v !== null && typeof v === 'object') for (const k of Object.keys(v)) keys.add(k)
    else hasValues = true
  }
  const cols = columns ?? [...keys]
  const head = [isMap ? '(iteration index)' : '(index)', ...(isMap ? ['Key', 'Values'] : [...cols, ...(hasValues ? ['Values'] : [])])]
  const cell = (v) => (v === undefined ? '' : inspect(v, { depth: 0, breakLength: Infinity, colors: false }).replace(/\n/g, ' '))
  const body = rows.map(([k, v], i) => {
    if (isMap) return [String(i), cell(k), cell(v)]
    const obj = v !== null && typeof v === 'object'
    return [k, ...cols.map((c) => (obj && c in v ? cell(v[c]) : '')), ...(hasValues ? [obj ? '' : cell(v)] : [])]
  })
  const width = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i].length)) + 2)
  const center = (s, w) => {
    const l = Math.floor((w - s.length) / 2)
    return ' '.repeat(l) + s + ' '.repeat(w - s.length - l)
  }
  const line = (l, m, r) => l + width.map((w) => '─'.repeat(w)).join(m) + r
  const lines = [line('┌', '┬', '┐'), '│' + head.map((h, i) => center(h, width[i])).join('│') + '│', line('├', '┼', '┤')]
  for (const r of body) lines.push('│' + r.map((c, i) => center(c, width[i])).join('│') + '│')
  lines.push(line('└', '┴', '┘'))
  stdout.write(lines.map((l) => groupIndent + l).join('\n') + '\n')
}
const console_ = {
  log: (...a) => out(stdout, a),
  info: (...a) => out(stdout, a),
  debug: (...a) => out(stdout, a),
  warn: (...a) => out(stderr, a),
  error: (...a) => out(stderr, a),
  trace: (...a) => out(stderr, ['Trace' + (a.length ? ': ' + format(...a) : '') + '\n' + (new Error().stack ?? '').split('\n').slice(2).join('\n')]),
  dir: (v, o) => stdout.write(inspect(v, { colors: true, ...o }) + '\n'),
  dirxml: (...a) => out(stdout, a),
  table,
  assert: (ok, ...a) => { if (!ok) out(stderr, ['Assertion failed' + (a.length ? ': ' + format(...a) : '')]) },
  count: (l = 'default') => { counts.set(l, (counts.get(l) ?? 0) + 1); out(stdout, [`${l}: ${counts.get(l)}`]) },
  countReset: (l = 'default') => counts.delete(l),
  time: (l = 'default') => timesMap.set(l, performance.now()),
  timeLog: (l = 'default', ...a) => out(stdout, [`${l}: ${ms(performance.now() - timesMap.get(l))}`, ...a]),
  timeEnd: (l = 'default') => { out(stdout, [`${l}: ${ms(performance.now() - timesMap.get(l))}`]); timesMap.delete(l) },
  group: (...a) => { if (a.length) out(stdout, a); groupIndent += '  ' },
  groupCollapsed: (...a) => { if (a.length) out(stdout, a); groupIndent += '  ' },
  groupEnd: () => { groupIndent = groupIndent.slice(2) },
  clear: () => stdout.write('\x1b[2J\x1b[H'),
}
const ms = (t) => (t >= 1000 ? `${(t / 1000).toFixed(3)}s` : `${t.toFixed(3)}ms`)
self.console = console_

// ---- built-in modules
import { makeBuiltins } from './builtins.js'
const builtins = makeBuiltins({ process, inspect, format, formatWithOptions, styleText, fsModule, fsPromisesModule, setTimeout_, setInterval_, clear, setImmediate_, stdin, stdout })
const unsupported = (name) =>
  new Proxy(function () {}, {
    get(_, k) {
      if (k === '__esModule') return false
      if (k === 'then' || typeof k === 'symbol') return undefined
      const f = function () {
        throw new Error(`${name}.${String(k)} isn't available in the playground. Install node-x to run this script: https://node-x.dev`)
      }
      return f
    },
    apply() {
      throw new Error(`${name} isn't available in the playground`)
    },
  })
self.__nodeX = {
  builtin(name) {
    const bare = name.replace(/^node:/, '')
    return builtins[bare] ?? unsupported(bare)
  },
}

// ---- running
let map = null
let entryName = ''
function cleanStack(err) {
  if (!err || typeof err !== 'object' || typeof err.stack !== 'string') return err
  const lines = err.stack.split('\n')
  const keep = []
  for (const l of lines) {
    const m = /\((blob:[^)]*?):(\d+):(\d+)\)$|at (blob:\S*?):(\d+):(\d+)$/.exec(l)
    if (!m) {
      if (/^\s+at /.test(l)) continue // the playground's own frames
      keep.push(l)
      continue
    }
    const pos = map && lookup(map, +(m[2] ?? m[5]), +(m[3] ?? m[6]))
    if (!pos) continue
    const where = `${pos.source}:${pos.line}:${pos.column}`
    keep.push(m[1] ? l.replace(/\(blob:[^)]*\)$/, `(${where})`) : l.replace(/blob:\S*$/, where))
  }
  try {
    err.stack = keep.join('\n')
  } catch {}
  return err
}
function report(err, prefix = '') {
  cleanStack(err)
  if (err && typeof err === 'object' && err.cause) cleanStack(err.cause)
  const s = err instanceof Error ? inspect(err, { colors: true }) : `Uncaught ${inspect(err, { colors: true })}`
  stderr.write(prefix + s + '\n')
}
function exit(code) {
  if (exiting) return
  exiting = true
  try {
    process.emit('exit', code)
  } catch (e) {
    report(e)
  }
  send({ t: 'exit', code: typeof code === 'number' ? code : Number(code) || 0 })
  // Nothing runs after exit.
  self.close()
}
function fatal(err) {
  if (exiting) return
  if (process.listenerCount('uncaughtException')) {
    process.emit('uncaughtException', err)
    return
  }
  report(err, '\n')
  stderr.write(`\nNode.js ${process.version}\n`)
  exit(1)
}
self.addEventListener('error', (e) => {
  e.preventDefault()
  fatal(e.error ?? new Error(e.message))
})
self.addEventListener('unhandledrejection', (e) => {
  e.preventDefault()
  if (process.listenerCount('unhandledRejection')) return process.emit('unhandledRejection', e.reason, e.promise)
  fatal(e.reason)
})

self.onmessage = async (ev) => {
  const m = ev.data
  if (m.t === 'stdin') {
    stdin._push(m.data)
    stdin.emit('_in')
    return
  }
  if (m.t === 'stdin-end') return stdin._end()
  if (m.t === 'resize') {
    for (const s of [stdout, stderr]) Object.assign(s, { columns: m.columns, rows: m.rows })
    stdout.emit('resize')
    return
  }
  if (m.t === 'signal') {
    if (process.listenerCount(m.name)) process.emit(m.name, m.name)
    else exit(130)
    return
  }
  if (m.t !== 'run') return
  initFs(m.files, m.dirs, send)
  cwd = m.cwd
  entryName = m.entry
  process.argv = ['/usr/local/bin/node', ...m.argv]
  process.env = { ...m.env }
  for (const s of [stdout, stderr]) Object.assign(s, { columns: m.columns, rows: m.rows })
  try {
    map = m.map ? parseMap(JSON.parse(m.map)) : null
  } catch {
    map = null
  }
  const url = URL.createObjectURL(new Blob([m.code], { type: 'text/javascript' }))
  try {
    await import(url)
  } catch (e) {
    fatal(e)
    return
  }
  mainDone = true
  checkIdle()
}
send({ t: 'ready' })
