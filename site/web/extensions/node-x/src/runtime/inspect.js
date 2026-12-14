// util.inspect and util.format, close enough to Node's output for scripts that print data.
const C = {
  bold: [1, 22], dim: [2, 22], italic: [3, 23], underline: [4, 24], inverse: [7, 27], hidden: [8, 28],
  strikethrough: [9, 29], black: [30, 39], red: [31, 39], green: [32, 39], yellow: [33, 39], blue: [34, 39],
  magenta: [35, 39], cyan: [36, 39], white: [37, 39], gray: [90, 39], grey: [90, 39], blackBright: [90, 39],
  redBright: [91, 39], greenBright: [92, 39], yellowBright: [93, 39], blueBright: [94, 39],
  magentaBright: [95, 39], cyanBright: [96, 39], whiteBright: [97, 39], bgBlack: [40, 49], bgRed: [41, 49],
  bgGreen: [42, 49], bgYellow: [43, 49], bgBlue: [44, 49], bgMagenta: [45, 49], bgCyan: [46, 49], bgWhite: [47, 49],
  bgGray: [100, 49], reset: [0, 0],
}
export const colors = C
const STYLES = {
  special: 'cyan', number: 'yellow', bigint: 'yellow', boolean: 'yellow', undefined: 'grey', null: 'bold',
  string: 'green', symbol: 'green', date: 'magenta', regexp: 'red', module: 'underline',
}
export const styles = STYLES

export function styleText(format, text) {
  for (const f of Array.isArray(format) ? format : [format]) {
    const c = C[f]
    if (!c) throw new TypeError(`util.styleText: unknown format ${f}`)
    text = `\x1b[${c[0]}m${text}\x1b[${c[1]}m`
  }
  return text
}

const custom = Symbol.for('nodejs.util.inspect.custom')
inspect.custom = custom
inspect.colors = C
inspect.styles = STYLES
inspect.defaultOptions = { depth: 2, colors: false, breakLength: 80, maxArrayLength: 100, maxStringLength: 10000, compact: 3, sorted: false, showHidden: false }

const IDENT = /^[A-Za-z_$][\w$]*$/

function quote(s) {
  const q = !s.includes("'") ? "'" : !s.includes('"') ? '"' : !s.includes('`') ? '`' : "'"
  const esc = s.replace(/[\\\n\r\t\b\f\v\0]/g, (c) => ({ '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f', '\v': '\\v', '\0': '\\0' })[c])
  return q + (q === "'" ? esc.replace(/'/g, "\\'") : esc) + q
}

function ctorName(v) {
  let p = Object.getPrototypeOf(v)
  if (p === null) return null
  while (p) {
    const d = Object.getOwnPropertyDescriptor(p, 'constructor')
    if (d && typeof d.value === 'function' && d.value.name) return d.value.name
    p = Object.getPrototypeOf(p)
  }
  return ''
}

const visibleLength = (s) => s.replace(/\x1b\[\d+m/g, '').length

export function inspect(value, opts) {
  if (typeof opts !== 'object' || opts === null) opts = {}
  const o = { ...inspect.defaultOptions, ...opts }
  if (o.depth === null) o.depth = Infinity
  const seen = []
  const st = (s, kind) => {
    if (!o.colors) return s
    const c = C[STYLES[kind]]
    return c ? `\x1b[${c[0]}m${s}\x1b[${c[1]}m` : s
  }

  function fmt(v, depth, top) {
    switch (typeof v) {
      case 'string': {
        if (top) return v
        const s = v.length > o.maxStringLength ? v.slice(0, o.maxStringLength) : v
        return st(quote(s), 'string') + (v.length > s.length ? `... ${v.length - s.length} more characters` : '')
      }
      case 'number':
        return st(Object.is(v, -0) ? '-0' : String(v), 'number')
      case 'bigint':
        return st(`${v}n`, 'bigint')
      case 'boolean':
        return st(String(v), 'boolean')
      case 'undefined':
        return st('undefined', 'undefined')
      case 'symbol':
        return st(v.toString(), 'symbol')
    }
    if (v === null) return st('null', 'null')
    if (typeof v[custom] === 'function' && v[custom] !== inspect) {
      const r = v[custom](o.depth - depth, { ...o, stylize: st }, inspect)
      if (r !== v) return typeof r === 'string' ? r : fmt(r, depth, false)
    }
    if (seen.includes(v)) return st('[Circular *1]', 'special')

    if (typeof v === 'function') {
      const isClass = /^class\b/.test(Function.prototype.toString.call(v))
      const base = isClass ? `[class ${v.name || '(anonymous)'}]` : `[${ctorName(v) === 'AsyncFunction' ? 'AsyncFunction' : 'Function'}: ${v.name || '(anonymous)'}]`
      const keys = Object.keys(v)
      if (!keys.length) return st(base, 'special')
      return objectLike(v, depth, keys, st(base, 'special') + ' ', '{', '}')
    }
    if (v instanceof Error) {
      let s = v.stack && v.stack.includes(v.message) ? v.stack : `${v.name}: ${v.message}`
      if (v.cause !== undefined && depth < o.depth) s += `\n  [cause]: ${fmt(v.cause, depth + 1, false)}`
      const keys = Object.keys(v).filter((k) => k !== 'cause')
      if (keys.length && depth <= o.depth) return objectLike(v, depth, keys, s + ' ', '{', '}')
      return depth > 0 ? s.split('\n').join('\n' + '  '.repeat(depth)) : s
    }
    if (v instanceof Date) return st(isNaN(v) ? 'Invalid Date' : v.toISOString(), 'date')
    if (v instanceof RegExp) return st(String(v), 'regexp')
    if (v instanceof Promise) return objectLike(v, depth, [], 'Promise ', '{', '}', [st('<pending>', 'special')])
    if (v instanceof WeakMap || v instanceof WeakSet) return `${ctorName(v)} { ${st('<items unknown>', 'special')} }`

    const name = ctorName(v)
    if (depth > o.depth) {
      return st(Array.isArray(v) ? '[Array]' : `[${name === null ? '[Object: null prototype]' : name || 'Object'}]`, 'special')
    }
    seen.push(v)
    try {
      if (Array.isArray(v)) {
        const items = []
        const n = Math.min(v.length, o.maxArrayLength)
        let holes = 0
        for (let i = 0; i < n; i++) {
          if (!(i in v)) {
            holes++
            continue
          }
          if (holes) items.push(st(`<${holes} empty item${holes > 1 ? 's' : ''}>`, 'undefined')), (holes = 0)
          items.push(fmt(v[i], depth + 1, false))
        }
        if (holes) items.push(st(`<${holes} empty item${holes > 1 ? 's' : ''}>`, 'undefined'))
        if (v.length > n) items.push(`... ${v.length - n} more item${v.length - n > 1 ? 's' : ''}`)
        const extra = Object.keys(v).filter((k) => !/^\d+$/.test(k))
        for (const k of extra) items.push(`${key(k)}: ${fmt(v[k], depth + 1, false)}`)
        const prefix = name !== 'Array' ? `${name}(${v.length}) ` : ''
        return wrap(items, prefix, '[', ']', depth, true)
      }
      if (ArrayBuffer.isView(v) && !(v instanceof DataView)) {
        const n = Math.min(v.length, o.maxArrayLength)
        const items = []
        for (let i = 0; i < n; i++) items.push(fmt(v[i], depth + 1, false))
        if (v.length > n) items.push(`... ${v.length - n} more item${v.length - n > 1 ? 's' : ''}`)
        if (name === 'Buffer') {
          const hex = [...v.subarray(0, 50)].map((b) => b.toString(16).padStart(2, '0')).join(' ')
          return `<Buffer${hex ? ' ' + hex : ''}${v.length > 50 ? ` ... ${v.length - 50} more bytes` : ''}>`
        }
        return wrap(items, `${name}(${v.length}) `, '[', ']', depth, true)
      }
      if (v instanceof ArrayBuffer) {
        const b = new Uint8Array(v)
        const hex = [...b.subarray(0, 50)].map((x) => x.toString(16).padStart(2, '0')).join(' ')
        return `ArrayBuffer { [Uint8Contents]: <${hex}${b.length > 50 ? ` ... ${b.length - 50} more bytes` : ''}>, byteLength: ${fmt(b.length, depth + 1)} }`
      }
      if (v instanceof Map) {
        const items = []
        for (const [k, val] of v) items.push(`${fmt(k, depth + 1, false)} => ${fmt(val, depth + 1, false)}`)
        return wrap(items, `${name}(${v.size}) `, '{', '}', depth)
      }
      if (v instanceof Set) {
        const items = []
        for (const val of v) items.push(fmt(val, depth + 1, false))
        return wrap(items, `${name}(${v.size}) `, '{', '}', depth, true)
      }
      const keys = Object.keys(v)
      for (const s of Object.getOwnPropertySymbols(v)) if (Object.getOwnPropertyDescriptor(v, s).enumerable) keys.push(s)
      if (o.sorted) keys.sort()
      let prefix = ''
      if (name === null) prefix = '[Object: null prototype] '
      else if (name && name !== 'Object') prefix = `${name} `
      const tag = v[Symbol.toStringTag]
      if (typeof tag === 'string' && tag !== name && name !== null) prefix = `${name || 'Object'} [${tag}] `
      if (!keys.length) return prefix + '{}'
      return objectLike(v, depth, keys, prefix, '{', '}')
    } finally {
      seen.pop()
    }
  }

  function key(k) {
    if (typeof k === 'symbol') return `[${st(k.toString(), 'symbol')}]`
    return IDENT.test(k) ? k : st(quote(k), 'string')
  }

  function objectLike(v, depth, keys, prefix, open, close, pre = []) {
    const items = [...pre]
    for (const k of keys) {
      const d = Object.getOwnPropertyDescriptor(v, k)
      let val
      if (d && (d.get || d.set)) val = st(d.get && d.set ? '[Getter/Setter]' : d.get ? '[Getter]' : '[Setter]', 'special')
      else val = fmt(v[k], depth + 1, false)
      items.push(`${key(k)}: ${val}`)
    }
    return wrap(items, prefix, open, close, depth)
  }

  function wrap(items, prefix, open, close, depth, grouping) {
    if (!items.length) return `${prefix}${open}${close}`
    const indent = '  '.repeat(depth)
    const total = items.reduce((a, s) => a + visibleLength(s) + 2, 0) + prefix.length
    const multiline = items.some((s) => s.includes('\n'))
    if (!multiline && total + indent.length + 4 <= o.breakLength && items.length <= 6 * Math.max(1, o.compact)) {
      return `${prefix}${open} ${items.join(', ')} ${close}`
    }
    // Node groups short array items into columns.
    if (grouping && items.length > 6 && !multiline) {
      const maxLen = Math.max(...items.map(visibleLength)) + 2
      const cols = Math.max(1, Math.min(16, Math.floor((o.breakLength - indent.length - 2) / maxLen), Math.round(Math.sqrt(2.5 * maxLen * items.length) / maxLen)))
      if (cols > 1) {
        const rows = []
        const numeric = items.every((s) => /^(\x1b\[\d+m)?-?[\d.]+n?(\x1b\[\d+m)?$/.test(s))
        for (let i = 0; i < items.length; i += cols) {
          const row = items.slice(i, i + cols).map((s, j, a) => {
            const pad = maxLen - 2 - visibleLength(s)
            const cell = numeric ? ' '.repeat(pad) + s : s + ' '.repeat(j === a.length - 1 ? 0 : pad)
            return cell
          })
          rows.push(row.join(', '))
        }
        return `${prefix}${open}\n${indent}  ${rows.join(',\n' + indent + '  ')}\n${indent}${close}`
      }
    }
    return `${prefix}${open}\n${indent}  ${items.join(',\n' + indent + '  ')}\n${indent}${close}`
  }

  return fmt(value, 0, false)
}

export function formatWithOptions(opts, ...args) {
  if (!args.length) return ''
  const first = args[0]
  let out = ''
  let i = 1
  if (typeof first === 'string') {
    out = first.replace(/%([sdifjoOc%])/g, (m, c) => {
      if (c === '%') return '%'
      if (i >= args.length) return m
      const a = args[i++]
      switch (c) {
        case 's':
          return typeof a === 'string' ? a : typeof a === 'bigint' ? `${a}n` : typeof a === 'object' && a !== null ? inspect(a, { ...opts, depth: 0 }) : String(a)
        case 'd':
          return typeof a === 'bigint' ? `${a}n` : typeof a === 'object' ? 'NaN' : String(Number(a))
        case 'i':
          return typeof a === 'bigint' ? `${a}n` : String(parseInt(a))
        case 'f':
          return String(parseFloat(a))
        case 'j':
          try {
            return JSON.stringify(a)
          } catch {
            return '[Circular]'
          }
        case 'o':
          return inspect(a, { ...opts, showHidden: true, depth: 4 })
        case 'O':
          return inspect(a, opts)
        case 'c':
          return ''
      }
      return m
    })
  } else {
    out = inspect(first, opts)
  }
  for (; i < args.length; i++) out += ' ' + (typeof args[i] === 'string' ? args[i] : inspect(args[i], opts))
  return out
}

export const format = (...args) => formatWithOptions({}, ...args)
