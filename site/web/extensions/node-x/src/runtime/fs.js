// node:fs over a copy of the workspace. Changes go back to the editor as they happen.
import { Buffer } from 'buffer'
import path from 'path-browserify'

const enc = new TextEncoder()
/** path -> Uint8Array for files, null for folders */
export const files = new Map()
let post = () => {}
export function initFs(entries, dirs, send) {
  files.clear()
  for (const d of dirs) files.set(d, null)
  for (const [p, data] of entries) files.set(p, data)
  files.set('/', null)
  post = send
}

const ERR = { ENOENT: [-2, 'no such file or directory'], EEXIST: [-17, 'file already exists'], ENOTDIR: [-20, 'not a directory'], EISDIR: [-21, 'illegal operation on a directory'], ENOTEMPTY: [-39, 'directory not empty'] }
function fail(code, syscall, p, dest) {
  const [errno, text] = ERR[code]
  const e = new Error(`${code}: ${text}, ${syscall} '${p}'${dest ? ` -> '${dest}'` : ''}`)
  Object.assign(e, { errno, code, syscall, path: p }, dest ? { dest } : {})
  throw e
}

const abs = (p) => {
  if (p instanceof URL) p = decodeURIComponent(p.pathname)
  else if (typeof p !== 'string') p = Buffer.isBuffer(p) ? p.toString() : String(p)
  return path.resolve(p)
}
const encodingOf = (o) => (typeof o === 'string' ? o : o?.encoding)
const decode = (data, encoding) => {
  const b = Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  return encoding && encoding !== 'buffer' ? b.toString(encoding) : Buffer.from(b)
}
const toBytes = (data, encoding) => {
  if (typeof data === 'string') return encoding && encoding !== 'utf8' && encoding !== 'utf-8' ? new Uint8Array(Buffer.from(data, encoding)) : enc.encode(data)
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
  return enc.encode(String(data))
}

function parentOk(p, syscall) {
  const dir = path.dirname(p)
  if (!files.has(dir)) fail('ENOENT', syscall, p)
  if (files.get(dir) !== null) fail('ENOTDIR', syscall, p)
}

class Stats {
  constructor(p, data) {
    const now = new Date()
    this.dev = 1; this.mode = data === null ? 0o40755 : 0o100644; this.nlink = 1; this.uid = 1000; this.gid = 1000
    this.rdev = 0; this.blksize = 4096; this.ino = hash(p); this.size = data === null ? 4096 : data.byteLength
    this.blocks = Math.ceil(this.size / 512)
    this.atime = this.mtime = this.ctime = this.birthtime = now
    this.atimeMs = this.mtimeMs = this.ctimeMs = this.birthtimeMs = now.getTime()
    this._dir = data === null
  }
  isFile() { return !this._dir }
  isDirectory() { return this._dir }
  isSymbolicLink() { return false }
  isFIFO() { return false }
  isSocket() { return false }
  isBlockDevice() { return false }
  isCharacterDevice() { return false }
}
const hash = (s) => { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) | 0; return Math.abs(h) }

class Dirent {
  constructor(name, dir, parentPath) {
    this.name = name; this.parentPath = parentPath; this.path = parentPath; this._dir = dir
  }
  isFile() { return !this._dir }
  isDirectory() { return this._dir }
  isSymbolicLink() { return false }
}

export function existsSync(p) {
  try { return files.has(abs(p)) } catch { return false }
}
export function statSync(p, o) {
  const a = abs(p)
  if (!files.has(a)) {
    if (o?.throwIfNoEntry === false) return undefined
    fail('ENOENT', 'stat', a)
  }
  return new Stats(a, files.get(a))
}
export const lstatSync = statSync
export function accessSync(p) { const a = abs(p); if (!files.has(a)) fail('ENOENT', 'access', a) }
export function readFileSync(p, o) {
  if (p === 0 || p === '/dev/stdin') return decode(new Uint8Array(), encodingOf(o))
  const a = abs(p)
  const d = files.get(a)
  if (d === undefined) fail('ENOENT', 'open', a)
  if (d === null) fail('EISDIR', 'read', a)
  return decode(d, encodingOf(o))
}
export function writeFileSync(p, data, o) {
  if (p === 1 || p === 2 || p === '/dev/stdout' || p === '/dev/stderr') {
    globalThis.process[p === 2 || p === '/dev/stderr' ? 'stderr' : 'stdout'].write(typeof data === 'string' ? data : decode(toBytes(data)).toString())
    return
  }
  const a = abs(p)
  if (files.get(a) === null) fail('EISDIR', 'open', a)
  parentOk(a, 'open')
  const flag = typeof o === 'object' && o?.flag
  let bytes = toBytes(data, encodingOf(o))
  if (flag && flag.startsWith('a') && files.get(a)) {
    const old = files.get(a)
    const both = new Uint8Array(old.length + bytes.length)
    both.set(old)
    both.set(bytes, old.length)
    bytes = both
  } else if (flag === 'wx' && files.has(a)) fail('EEXIST', 'open', a)
  files.set(a, bytes)
  post({ t: 'fs', op: 'write', path: a, data: bytes })
}
export function appendFileSync(p, data, o) {
  writeFileSync(p, data, { ...(typeof o === 'string' ? { encoding: o } : o), flag: 'a' })
}
export function mkdirSync(p, o) {
  const a = abs(p)
  const recursive = typeof o === 'object' && o?.recursive
  if (files.has(a)) {
    if (recursive && files.get(a) === null) return undefined
    fail('EEXIST', 'mkdir', a)
  }
  if (!recursive) parentOk(a, 'mkdir')
  let first
  const parts = a.split('/').filter(Boolean)
  let cur = ''
  for (const part of parts) {
    cur += '/' + part
    if (!files.has(cur)) {
      files.set(cur, null)
      first ??= cur
    } else if (files.get(cur) !== null) fail('ENOTDIR', 'mkdir', a)
  }
  post({ t: 'fs', op: 'mkdir', path: a })
  return recursive ? first : undefined
}
export function readdirSync(p, o) {
  const a = abs(p)
  if (!files.has(a)) fail('ENOENT', 'scandir', a)
  if (files.get(a) !== null) fail('ENOTDIR', 'scandir', a)
  const prefix = a === '/' ? '/' : a + '/'
  const out = []
  for (const [k, v] of files) {
    if (k === a || !k.startsWith(prefix)) continue
    const rel = k.slice(prefix.length)
    if (!o?.recursive && rel.includes('/')) continue
    out.push(o?.withFileTypes ? new Dirent(rel.split('/').pop(), v === null, path.dirname(k)) : rel)
  }
  return o?.withFileTypes ? out.sort((x, y) => (x.name < y.name ? -1 : 1)) : out.sort()
}
export function rmSync(p, o) {
  const a = abs(p)
  if (!files.has(a)) {
    if (o?.force) return
    fail('ENOENT', 'rm', a)
  }
  if (files.get(a) === null && !o?.recursive) {
    const e = new Error(`Path is a directory: rm returned EISDIR (is a directory) ${a}`)
    e.code = 'ERR_FS_EISDIR'
    throw e
  }
  for (const k of [...files.keys()]) if (k === a || k.startsWith(a + '/')) files.delete(k)
  post({ t: 'fs', op: 'rm', path: a })
}
export function rmdirSync(p, o) {
  const a = abs(p)
  if (!files.has(a)) fail('ENOENT', 'rmdir', a)
  if (files.get(a) !== null) fail('ENOTDIR', 'rmdir', a)
  if (!o?.recursive && [...files.keys()].some((k) => k.startsWith(a + '/'))) fail('ENOTEMPTY', 'rmdir', a)
  rmSync(a, { recursive: true })
}
export function unlinkSync(p) {
  const a = abs(p)
  if (!files.has(a)) fail('ENOENT', 'unlink', a)
  if (files.get(a) === null) fail('EISDIR', 'unlink', a)
  rmSync(a)
}
export function renameSync(from, to) {
  const a = abs(from), b = abs(to)
  if (!files.has(a)) fail('ENOENT', 'rename', a, b)
  parentOk(b, 'rename')
  for (const k of [...files.keys()]) {
    if (k === a || k.startsWith(a + '/')) {
      files.set(b + k.slice(a.length), files.get(k))
      files.delete(k)
    }
  }
  post({ t: 'fs', op: 'mv', path: a, to: b })
}
export function copyFileSync(from, to) {
  writeFileSync(to, readFileSync(from))
}
export function cpSync(from, to, o) {
  const a = abs(from), b = abs(to)
  if (files.get(a) !== null) return copyFileSync(a, b)
  if (!o?.recursive) {
    const e = new Error(`Recursive option is required to copy a directory: ${a}`)
    e.code = 'ERR_FS_EISDIR'
    throw e
  }
  mkdirSync(b, { recursive: true })
  for (const [k, v] of [...files]) {
    if (!k.startsWith(a + '/')) continue
    const t = b + k.slice(a.length)
    if (v === null) mkdirSync(t, { recursive: true })
    else writeFileSync(t, v)
  }
}
export const realpathSync = (p) => {
  const a = abs(p)
  if (!files.has(a)) fail('ENOENT', 'realpath', a)
  return a
}
realpathSync.native = realpathSync
export function mkdtempSync(prefix) {
  const p = abs(prefix + Math.random().toString(36).slice(2, 8))
  mkdirSync(p, { recursive: true })
  return p
}

const unsupported = (name) => () => {
  throw new Error(`fs.${name} isn't available in the playground`)
}

const syncFns = { existsSync, statSync, lstatSync, accessSync, readFileSync, writeFileSync, appendFileSync, mkdirSync, readdirSync, rmSync, rmdirSync, unlinkSync, renameSync, copyFileSync, cpSync, realpathSync, mkdtempSync }

// fs/promises and the callback API, both on top of the sync one.
export const promises = {}
const callbacks = {}
for (const [name, fn] of Object.entries(syncFns)) {
  if (name === 'existsSync') continue
  const base = name.slice(0, -4)
  promises[base] = async (...a) => fn(...a)
  callbacks[base] = (...a) => {
    const cb = typeof a[a.length - 1] === 'function' ? a.pop() : null
    let res, err = null
    try {
      res = fn(...a)
    } catch (e) {
      err = e
    }
    if (cb) queueMicrotask(() => cb(err, res))
  }
}
promises.access = async (p) => accessSync(p)
promises.rm = async (p, o) => rmSync(p, o)
promises.open = unsupported('promises.open')
promises.watch = unsupported('promises.watch')
callbacks.exists = (p, cb) => queueMicrotask(() => cb(existsSync(p)))

export const constants = { F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1, O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2, COPYFILE_EXCL: 1 }

export const fsModule = {
  ...syncFns,
  ...callbacks,
  promises,
  constants,
  ...constants,
  Stats,
  Dirent,
  openSync: unsupported('openSync'),
  createReadStream: unsupported('createReadStream'),
  createWriteStream: unsupported('createWriteStream'),
  watch: unsupported('watch'),
  watchFile: unsupported('watchFile'),
  chmodSync() {},
  chmod: (p, m, cb) => cb && queueMicrotask(() => cb(null)),
  utimesSync() {},
}
export const fsPromisesModule = { ...promises, constants }
