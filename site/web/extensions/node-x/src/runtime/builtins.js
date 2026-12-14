// The `node:` modules the playground has. Anything not here throws when it's used.
import * as bufferModule from 'buffer'
import EventEmitter from 'events'
import pathModule from 'path-browserify'

export function makeBuiltins(rt) {
  const { process, inspect, format, formatWithOptions, styleText, fsModule, fsPromisesModule, setTimeout_, setInterval_, clear, setImmediate_, stdin, stdout } = rt
  const { Buffer } = bufferModule

  // util
  const promisify = (fn) => {
    if (typeof fn !== 'function') throw new TypeError('The "original" argument must be of type function')
    if (fn[promisify.custom]) return fn[promisify.custom]
    return function (...args) {
      return new Promise((res, rej) => fn.call(this, ...args, (err, ...vals) => (err ? rej(err) : res(vals.length > 1 ? vals : vals[0]))))
    }
  }
  promisify.custom = Symbol.for('nodejs.util.promisify.custom')
  const isDeepStrictEqual = (a, b) => deepEqual(a, b, true)
  const types = {
    isDate: (v) => v instanceof Date,
    isRegExp: (v) => v instanceof RegExp,
    isPromise: (v) => v instanceof Promise,
    isMap: (v) => v instanceof Map,
    isSet: (v) => v instanceof Set,
    isTypedArray: (v) => ArrayBuffer.isView(v) && !(v instanceof DataView),
    isUint8Array: (v) => v instanceof Uint8Array,
    isArrayBuffer: (v) => v instanceof ArrayBuffer,
    isAnyArrayBuffer: (v) => v instanceof ArrayBuffer || (typeof SharedArrayBuffer !== 'undefined' && v instanceof SharedArrayBuffer),
    isAsyncFunction: (v) => typeof v === 'function' && v.constructor?.name === 'AsyncFunction',
    isGeneratorFunction: (v) => typeof v === 'function' && /GeneratorFunction/.test(v.constructor?.name),
    isNativeError: (v) => v instanceof Error,
    isProxy: () => false,
    isBoxedPrimitive: (v) => v instanceof Number || v instanceof String || v instanceof Boolean,
  }
  const util = {
    inspect, format, formatWithOptions, promisify, isDeepStrictEqual, types, styleText,
    inherits(ctor, superCtor) {
      Object.setPrototypeOf(ctor.prototype, superCtor.prototype)
      Object.setPrototypeOf(ctor, superCtor)
      ctor.super_ = superCtor
    },
    deprecate: (fn, msg) => {
      let warned = false
      return function (...a) {
        if (!warned) {
          warned = true
          process.emitWarning(msg, 'DeprecationWarning')
        }
        return fn.apply(this, a)
      }
    },
    callbackify: (fn) => (...a) => {
      const cb = a.pop()
      fn(...a).then((v) => cb(null, v), (e) => cb(e))
    },
    debuglog: () => Object.assign(() => {}, { enabled: false }),
    debug: () => Object.assign(() => {}, { enabled: false }),
    stripVTControlCharacters: (s) => s.replace(/\x1b\[[\d;]*[A-Za-z]/g, ''),
    toUSVString: (s) => s.toWellFormed?.() ?? s,
    parseArgs,
    isArray: Array.isArray,
    TextEncoder,
    TextDecoder,
    aborted: (signal) => new Promise((r) => signal.addEventListener('abort', r, { once: true })),
  }

  // os
  const os = {
    EOL: '\n',
    platform: () => 'linux',
    type: () => 'Linux',
    arch: () => 'wasm32',
    release: () => 'browser',
    hostname: () => 'playground',
    homedir: () => '/playground',
    tmpdir: () => '/tmp',
    userInfo: () => ({ username: 'world', uid: 1000, gid: 1000, shell: null, homedir: '/playground' }),
    cpus: () => Array.from({ length: navigator.hardwareConcurrency || 1 }, () => ({ model: 'browser', speed: 0, times: {} })),
    availableParallelism: () => navigator.hardwareConcurrency || 1,
    totalmem: () => 0,
    freemem: () => 0,
    uptime: () => process.uptime(),
    loadavg: () => [0, 0, 0],
    networkInterfaces: () => ({}),
    endianness: () => 'LE',
    devNull: '/dev/null',
    constants: { signals: { SIGINT: 2, SIGTERM: 15 }, errno: {} },
  }

  const tty = {
    isatty: (fd) => fd === 0 || fd === 1 || fd === 2,
    WriteStream: stdout.constructor,
    ReadStream: stdin.constructor,
  }

  // url
  const fileURLToPath = (u) => {
    const url = typeof u === 'string' ? new URL(u) : u
    if (url.protocol !== 'file:') throw new TypeError('The URL must be of scheme file')
    return decodeURIComponent(url.pathname)
  }
  const pathToFileURL = (p) => new URL('file://' + encodeURI(pathModule.resolve(p)).replace(/[?#]/g, encodeURIComponent))
  const url = {
    URL, URLSearchParams, fileURLToPath, pathToFileURL,
    format: (u) => (typeof u === 'string' ? u : u.href ?? String(u)),
    parse: (s) => {
      try {
        const u = new URL(s)
        return { href: u.href, protocol: u.protocol, host: u.host, hostname: u.hostname, port: u.port, pathname: u.pathname, search: u.search, query: u.search.slice(1), hash: u.hash, path: u.pathname + u.search, auth: u.username ? `${u.username}:${u.password}` : null }
      } catch {
        return { href: s, pathname: s, path: s }
      }
    },
  }

  // timers
  const timersPromises = {
    setTimeout: (ms, value, o) =>
      new Promise((res, rej) => {
        const t = setTimeout_(() => res(value), ms)
        o?.signal?.addEventListener('abort', () => {
          clear(t)
          rej(o.signal.reason ?? new DOMException('The operation was aborted', 'AbortError'))
        })
      }),
    setImmediate: (value) => new Promise((res) => setImmediate_(() => res(value))),
    setInterval: async function* (ms, value) {
      let resolve = null, pending = 0
      const t = setInterval_(() => { pending++; resolve?.() }, ms)
      try {
        for (;;) {
          if (!pending) await new Promise((r) => (resolve = r))
          pending--
          yield value
        }
      } finally {
        clear(t)
      }
    },
    scheduler: { wait: (ms) => new Promise((r) => setTimeout_(r, ms)), yield: () => new Promise((r) => setImmediate_(r)) },
  }
  const timers = { setTimeout: setTimeout_, setInterval: setInterval_, setImmediate: setImmediate_, clearTimeout: clear, clearInterval: clear, clearImmediate: clear, promises: timersPromises }

  // assert
  class AssertionError extends Error {
    constructor(o) {
      super(o.message)
      this.name = 'AssertionError'
      this.code = 'ERR_ASSERTION'
      Object.assign(this, { actual: o.actual, expected: o.expected, operator: o.operator, generatedMessage: !o.userMessage })
    }
  }
  const failWith = (actual, expected, message, operator, dflt) => {
    if (message instanceof Error) throw message
    throw new AssertionError({ message: message ?? dflt, actual, expected, operator, userMessage: message != null })
  }
  const show = (v) => inspect(v, { depth: 4 })
  function makeAssert(strict) {
    const eq = (a, b) => (strict ? Object.is(a, b) : a == b)
    const assert = (v, m) => assert.ok(v, m)
    Object.assign(assert, {
      AssertionError,
      ok: (v, m) => { if (!v) failWith(v, true, m, '==', `The expression evaluated to a falsy value:\n\n  assert.ok(${show(v)})\n`) },
      equal: (a, b, m) => { if (!eq(a, b)) failWith(a, b, m, strict ? 'strictEqual' : '==', `Expected values to be ${strict ? 'strictly' : 'loosely'} equal:\n\n${show(a)} !== ${show(b)}\n`) },
      notEqual: (a, b, m) => { if (eq(a, b)) failWith(a, b, m, '!=', `Expected "actual" to be loosely unequal to: ${show(b)}`) },
      strictEqual: (a, b, m) => { if (!Object.is(a, b)) failWith(a, b, m, 'strictEqual', `Expected values to be strictly equal:\n\n${show(a)} !== ${show(b)}\n`) },
      notStrictEqual: (a, b, m) => { if (Object.is(a, b)) failWith(a, b, m, 'notStrictEqual', `Expected "actual" to be strictly unequal to: ${show(b)}`) },
      deepEqual: (a, b, m) => { if (!deepEqual(a, b, strict)) failWith(a, b, m, 'deepEqual', `Expected values to be ${strict ? 'strictly' : 'loosely'} deep-equal:\n\n${show(a)}\n\nshould equal\n\n${show(b)}`) },
      deepStrictEqual: (a, b, m) => { if (!deepEqual(a, b, true)) failWith(a, b, m, 'deepStrictEqual', `Expected values to be strictly deep-equal:\n\n${show(a)}\n\nshould equal\n\n${show(b)}`) },
      notDeepEqual: (a, b, m) => { if (deepEqual(a, b, strict)) failWith(a, b, m, 'notDeepEqual', `Expected "actual" not to be deep-equal to: ${show(b)}`) },
      notDeepStrictEqual: (a, b, m) => { if (deepEqual(a, b, true)) failWith(a, b, m, 'notDeepStrictEqual', `Expected "actual" not to be strictly deep-equal to: ${show(b)}`) },
      fail: (m = 'Failed') => failWith(undefined, undefined, m, 'fail', m),
      match: (s, re, m) => { if (!re.test(s)) failWith(s, re, m, 'match', `The input did not match the regular expression ${re}. Input:\n\n${show(s)}\n`) },
      doesNotMatch: (s, re, m) => { if (re.test(s)) failWith(s, re, m, 'doesNotMatch', `The input was expected to not match the regular expression ${re}. Input:\n\n${show(s)}\n`) },
      throws: (fn, expected, m) => {
        try { fn() } catch (e) { return checkThrown(e, expected, m) }
        failWith(undefined, expected, typeof expected === 'string' ? expected : m, 'throws', 'Missing expected exception.')
      },
      doesNotThrow: (fn, m) => { try { fn() } catch (e) { failWith(e, undefined, m, 'doesNotThrow', `Got unwanted exception.\nActual message: "${e?.message}"`) } },
      rejects: async (p, expected, m) => {
        try { await (typeof p === 'function' ? p() : p) } catch (e) { return checkThrown(e, expected, m) }
        failWith(undefined, expected, m, 'rejects', 'Missing expected rejection.')
      },
      doesNotReject: async (p, m) => { try { await (typeof p === 'function' ? p() : p) } catch (e) { failWith(e, undefined, m, 'doesNotReject', `Got unwanted rejection.\nActual message: "${e?.message}"`) } },
      ifError: (v) => { if (v != null) throw v },
    })
    function checkThrown(e, expected, m) {
      if (expected === undefined || typeof expected === 'string') return
      if (typeof expected === 'function') {
        if (expected.prototype !== undefined && e instanceof expected) return
        if (Error.isPrototypeOf(expected)) throw e
        if (expected.call({}, e) === true) return
        failWith(e, expected, m, 'throws', 'The validation function is expected to return "true".')
      }
      if (expected instanceof RegExp) {
        if (expected.test(String(e?.message ?? e))) return
        failWith(e, expected, m, 'throws', `The input did not match the regular expression ${expected}.`)
      }
      for (const [k, v] of Object.entries(expected)) {
        const ok = v instanceof RegExp ? v.test(e?.[k]) : deepEqual(e?.[k], v, true)
        if (!ok) failWith(e, expected, m, 'throws', `Expected values to be strictly deep-equal on "${k}"`)
      }
    }
    assert.strict = strict ? assert : makeAssert(true)
    return assert
  }
  const assert = makeAssert(false)

  // string_decoder
  class StringDecoder {
    constructor(encoding = 'utf8') {
      this.encoding = encoding
      this._d = new TextDecoder(encoding === 'utf8' ? 'utf-8' : encoding)
    }
    write(b) { return this._d.decode(b, { stream: true }) }
    end(b) { return (b ? this._d.decode(b, { stream: true }) : '') + this._d.decode() }
  }

  // crypto: what the browser has
  const crypto = {
    webcrypto: self.crypto,
    subtle: self.crypto.subtle,
    getRandomValues: (a) => self.crypto.getRandomValues(a),
    randomUUID: () => self.crypto.randomUUID(),
    randomBytes: (n, cb) => {
      const b = Buffer.alloc(n)
      for (let i = 0; i < n; i += 65536) self.crypto.getRandomValues(b.subarray(i, Math.min(n, i + 65536)))
      if (cb) queueMicrotask(() => cb(null, b))
      return b
    },
    randomInt: (min, max) => {
      if (max === undefined) [min, max] = [0, min]
      return min + Math.floor((self.crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32) * (max - min))
    },
    createHash: (alg) => {
      throw new Error(`crypto.createHash('${alg}') isn't available in the playground (browsers only hash asynchronously). crypto.subtle.digest works.`)
    },
  }

  // readline: line input from the terminal
  class Interface extends EventEmitter {
    constructor(input, output, completer, terminal) {
      super()
      const o = input && typeof input === 'object' && 'input' in input ? input : { input, output }
      this.input = o.input ?? stdin
      this.output = o.output
      this.terminal = false
      this.line = ''
      this._prompt = o.prompt ?? '> '
      this._closed = false
      this._pending = ''
      this._lines = []
      this._waiters = []
      this._onData = (chunk) => {
        this._pending += String(chunk)
        let i
        while ((i = this._pending.indexOf('\n')) >= 0) {
          const line = this._pending.slice(0, i).replace(/\r$/, '')
          this._pending = this._pending.slice(i + 1)
          this._line(line)
        }
      }
      this._onEnd = () => this.close()
      this.input.on('data', this._onData)
      this.input.on('end', this._onEnd)
    }
    _line(line) {
      if (this._question) {
        const q = this._question
        this._question = null
        q(line)
        return
      }
      if (this._waiters.length) this._waiters.shift()(line)
      else if (this.listenerCount('line')) this.emit('line', line)
      else this._lines.push(line)
    }
    setPrompt(p) { this._prompt = p }
    getPrompt() { return this._prompt }
    prompt() { (this.output ?? stdout).write(this._prompt) }
    write(s) { if (s != null) this._onData(s) }
    question(q, o, cb) {
      if (typeof o === 'function') cb = o
      ;(this.output ?? stdout).write(q)
      this._question = cb
    }
    pause() { this.input.pause(); return this }
    resume() { this.input.resume(); return this }
    close() {
      if (this._closed) return
      this._closed = true
      this.input.off('data', this._onData)
      this.input.off('end', this._onEnd)
      this.input.pause()
      for (const w of this._waiters) w(null)
      this.emit('close')
    }
    async *[Symbol.asyncIterator]() {
      for (;;) {
        if (this._lines.length) {
          yield this._lines.shift()
          continue
        }
        if (this._closed) return
        const line = await new Promise((r) => this._waiters.push(r))
        if (line === null) return
        yield line
      }
    }
  }
  const readline = {
    Interface,
    createInterface: (...a) => new Interface(...a),
    clearLine: (s, d, cb) => s.clearLine?.(d, cb) ?? true,
    clearScreenDown: (s, cb) => s.clearScreenDown?.(cb) ?? true,
    cursorTo: (s, x, y, cb) => s.cursorTo?.(x, y, cb) ?? true,
    moveCursor: (s, dx, dy, cb) => s.moveCursor?.(dx, dy, cb) ?? true,
    emitKeypressEvents: () => {},
  }
  class PromisesInterface extends Interface {
    question(q) {
      return new Promise((r) => super.question(q, r))
    }
  }
  const readlinePromises = { Interface: PromisesInterface, createInterface: (...a) => new PromisesInterface(...a) }

  // querystring
  const querystring = {
    parse: (s, sep = '&', eq = '=') => {
      const o = {}
      for (const part of String(s).split(sep)) {
        if (!part) continue
        const i = part.indexOf(eq)
        const k = decodeURIComponent((i < 0 ? part : part.slice(0, i)).replace(/\+/g, ' '))
        const v = i < 0 ? '' : decodeURIComponent(part.slice(i + 1).replace(/\+/g, ' '))
        o[k] = k in o ? [].concat(o[k], v) : v
      }
      return o
    },
    stringify: (o, sep = '&', eq = '=') =>
      Object.entries(o ?? {})
        .flatMap(([k, v]) => [].concat(v).map((x) => `${encodeURIComponent(k)}${eq}${encodeURIComponent(x ?? '')}`))
        .join(sep),
  }
  querystring.decode = querystring.parse
  querystring.encode = querystring.stringify
  querystring.escape = encodeURIComponent
  querystring.unescape = decodeURIComponent

  const module_ = {
    builtinModules: ['assert', 'buffer', 'console', 'crypto', 'events', 'fs', 'os', 'path', 'process', 'querystring', 'readline', 'string_decoder', 'timers', 'tty', 'url', 'util'],
    isBuiltin: (s) => module_.builtinModules.includes(String(s).replace(/^node:/, '')),
    createRequire: () => (id) => {
      const b = self.__nodeX.builtin(id)
      if (b) return b
      throw new Error(`require('${id}') isn't available in the playground, use import with npm:name@version`)
    },
  }

  const diagnostics_channel = {
    channel: (name) => ({ name, hasSubscribers: false, publish() {}, subscribe() {}, unsubscribe() {} }),
    hasSubscribers: () => false,
    subscribe() {},
    unsubscribe() {},
    tracingChannel: () => ({ hasSubscribers: false, start: {}, end: {}, traceSync: (f, c, t, ...a) => f.apply(t, a), tracePromise: (f, c, t, ...a) => f.apply(t, a) }),
  }

  class AsyncLocalStorage {
    run(store, fn, ...a) {
      const prev = this._store
      this._store = store
      try { return fn(...a) } finally { this._store = prev }
    }
    getStore() { return this._store }
    enterWith(s) { this._store = s }
    disable() { this._store = undefined }
  }

  const events = EventEmitter
  if (!events.on) {
    events.on = async function* (emitter, name) {
      const queue = []
      let wake = null
      emitter.on(name, (...a) => { queue.push(a); wake?.() })
      for (;;) {
        if (!queue.length) await new Promise((r) => (wake = r))
        yield queue.shift()
      }
    }
  }

  const all = {
    assert,
    'assert/strict': assert.strict,
    async_hooks: { AsyncLocalStorage, AsyncResource: class { runInAsyncScope(fn, t, ...a) { return fn.apply(t, a) } } },
    buffer: { ...bufferModule, default: undefined },
    console: self.console,
    crypto,
    diagnostics_channel,
    events,
    fs: fsModule,
    'fs/promises': fsPromisesModule,
    module: module_,
    os,
    path: pathModule,
    'path/posix': pathModule,
    perf_hooks: { performance, PerformanceObserver: self.PerformanceObserver },
    process,
    querystring,
    readline,
    'readline/promises': readlinePromises,
    string_decoder: { StringDecoder },
    timers,
    'timers/promises': timersPromises,
    tty,
    url,
    util,
    'util/types': types,
  }
  delete all.buffer.default
  return all
}

function deepEqual(a, b, strict, seen = new Map()) {
  if (strict ? Object.is(a, b) : a == b || (a !== a && b !== b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (strict && Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
  if (seen.get(a) === b) return true
  seen.set(a, b)
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime()
  if (a instanceof RegExp && b instanceof RegExp) return String(a) === String(b)
  if (ArrayBuffer.isView(a) && ArrayBuffer.isView(b)) {
    if (a.byteLength !== b.byteLength) return false
    const x = new Uint8Array(a.buffer, a.byteOffset, a.byteLength), y = new Uint8Array(b.buffer, b.byteOffset, b.byteLength)
    return x.every((v, i) => v === y[i])
  }
  if (a instanceof Map && b instanceof Map) {
    if (a.size !== b.size) return false
    for (const [k, v] of a) if (!b.has(k) || !deepEqual(v, b.get(k), strict, seen)) return false
    return true
  }
  if (a instanceof Set && b instanceof Set) {
    if (a.size !== b.size) return false
    for (const v of a) if (!b.has(v) && ![...b].some((w) => deepEqual(v, w, strict, seen))) return false
    return true
  }
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a), kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  for (const k of ka) if (!Object.prototype.hasOwnProperty.call(b, k) || !deepEqual(a[k], b[k], strict, seen)) return false
  return true
}

// util.parseArgs, the common part of it.
function parseArgs({ args = process.argv.slice(2), options = {}, strict = true, allowPositionals = !strict } = {}) {
  const values = {}, positionals = []
  const short = Object.fromEntries(Object.entries(options).filter(([, o]) => o.short).map(([k, o]) => [o.short, k]))
  const set = (name, val) => {
    const o = options[name]
    if (!o) {
      if (strict) throw Object.assign(new TypeError(`Unknown option '--${name}'`), { code: 'ERR_PARSE_ARGS_UNKNOWN_OPTION' })
      values[name] = val ?? true
      return
    }
    if (o.multiple) (values[name] ??= []).push(val)
    else values[name] = val
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') {
      positionals.push(...args.slice(i + 1))
      break
    }
    if (a.startsWith('--')) {
      const [name, inline] = a.slice(2).split(/=(.*)/s)
      const o = options[name]
      if (o?.type === 'string') set(name, inline ?? args[++i])
      else set(name, inline ?? true)
    } else if (a.startsWith('-') && a.length > 1) {
      for (let j = 1; j < a.length; j++) {
        const name = short[a[j]] ?? a[j]
        if (options[name]?.type === 'string') {
          set(name, a.slice(j + 1) || args[++i])
          break
        }
        set(name, true)
      }
    } else {
      if (!allowPositionals) throw Object.assign(new TypeError(`Unexpected argument '${a}'`), { code: 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL' })
      positionals.push(a)
    }
  }
  for (const [k, o] of Object.entries(options)) if (values[k] === undefined && o.default !== undefined) values[k] = o.default
  return { values, positionals }
}
