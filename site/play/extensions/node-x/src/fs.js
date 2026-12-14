// In-memory file system for the `scratch:` scheme, persisted to IndexedDB (same idea as the LO playground's).
// The workspace folder is scratch:/playground. Installed packages go to scratch:/.node-x, outside the workspace
// folder, so the Explorer and the search don't see them, and they aren't saved: packages come back from the
// browser's cache on the next run.
import * as vscode from 'vscode'
import { SAMPLES } from './samples.js'

export const ROOT = '/playground'
// Installs live in the workspace folder (tsserver only reads files under it) but aren't saved or shown.
export const DEPS_ROOT = ROOT + '/.node-x'
const DB = 'node-x-playground', STORE = 'files', KEY = 'tree'

const idb = () =>
  new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1)
    r.onupgradeneeded = () => r.result.createObjectStore(STORE)
    r.onsuccess = () => res(r.result)
    r.onerror = () => rej(r.error)
  })
const idbGet = async () => {
  const db = await idb()
  return new Promise((res, rej) => {
    const q = db.transaction(STORE).objectStore(STORE).get(KEY)
    q.onsuccess = () => res(q.result)
    q.onerror = () => rej(q.error)
  })
}
export const idbSet = async (v) => {
  const db = await idb()
  return new Promise((res, rej) => {
    const t = db.transaction(STORE, 'readwrite')
    t.objectStore(STORE).put(v, KEY)
    t.oncomplete = () => res()
    t.onerror = () => rej(t.error)
  })
}

const enc = new TextEncoder()
const DIR = vscode.FileType.Directory, FILE = vscode.FileType.File
const kept = (p) => p !== DEPS_ROOT && !p.startsWith(DEPS_ROOT + '/')
export const uri = (path) => vscode.Uri.from({ scheme: 'scratch', path })

export class ScratchFS {
  constructor() {
    /** path -> { type, data, ctime, mtime }; "/" is always there */
    this.entries = new Map([['/', { type: DIR, data: new Uint8Array(), ctime: Date.now(), mtime: Date.now() }]])
    this._em = new vscode.EventEmitter()
    this.onDidChangeFile = this._em.event
    this._timer = undefined
  }
  async load() {
    const saved = await idbGet().catch(() => undefined)
    if (saved && saved.some(([k]) => k === ROOT)) {
      for (const [k, v] of saved) this.entries.set(k, v)
      return false
    }
    this.seed()
    return true
  }
  seed() {
    for (const k of [...this.entries.keys()]) if (k === ROOT || k.startsWith(ROOT + '/')) this.entries.delete(k)
    this.mkdirp(ROOT)
    for (const [name, text] of Object.entries(SAMPLES)) this.put(`${ROOT}/${name}`, enc.encode(text))
    this.persist()
  }
  persist() {
    clearTimeout(this._timer)
    this._timer = setTimeout(
      () => idbSet([...this.entries].filter(([k]) => kept(k))).catch((e) => console.error('scratch fs: saving failed', e)),
      300,
    )
  }

  // Plain helpers for the shell, the installer and the runner (paths, not URIs).
  has(p) {
    return this.entries.has(p)
  }
  isDir(p) {
    return this.entries.get(p)?.type === DIR
  }
  read(p) {
    const e = this.entries.get(p)
    return e && e.type === FILE ? e.data : undefined
  }
  list(p) {
    const prefix = p === '/' ? '/' : p + '/'
    const out = []
    for (const [k, e] of this.entries) {
      if (k !== p && k.startsWith(prefix) && !k.slice(prefix.length).includes('/')) out.push([k.slice(prefix.length), e.type])
    }
    return out.sort(([a], [b]) => (a < b ? -1 : 1))
  }
  mkdirp(p) {
    const parts = p.split('/').filter(Boolean)
    let cur = ''
    for (const part of parts) {
      cur += '/' + part
      if (!this.entries.has(cur)) this.entries.set(cur, { type: DIR, data: new Uint8Array(), ctime: Date.now(), mtime: Date.now() })
    }
  }
  /** A folder from the shell or a script. */
  mkdir(p) {
    const existed = this.entries.has(p)
    this.mkdirp(p)
    this.persist()
    if (!existed) this._em.fire([{ type: vscode.FileChangeType.Created, uri: uri(p) }])
  }
  /** Writes without events, for installs. */
  put(p, data) {
    this.mkdirp(parent(p))
    const now = Date.now()
    const old = this.entries.get(p)
    this.entries.set(p, { type: FILE, data, ctime: old?.ctime ?? now, mtime: now })
  }
  /** Writes and tells the editor, for the shell and scripts. */
  write(p, data) {
    const existed = this.entries.has(p)
    this.put(p, data)
    if (kept(p)) this.persist()
    this._em.fire([{ type: existed ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created, uri: uri(p) }])
  }
  remove(p) {
    let found = false
    for (const k of [...this.entries.keys()]) {
      if (k === p || k.startsWith(p + '/')) {
        this.entries.delete(k)
        found = true
      }
    }
    if (found) {
      if (kept(p)) this.persist()
      this._em.fire([{ type: vscode.FileChangeType.Deleted, uri: uri(p) }])
    }
    return found
  }
  move(a, b) {
    for (const k of [...this.entries.keys()]) {
      if (k === a || k.startsWith(a + '/')) {
        this.entries.set(b + k.slice(a.length), this.entries.get(k))
        this.entries.delete(k)
      }
    }
    this.mkdirp(parent(b))
    this.persist()
    this._em.fire([
      { type: vscode.FileChangeType.Deleted, uri: uri(a) },
      { type: vscode.FileChangeType.Created, uri: uri(b) },
    ])
  }

  // FileSystemProvider
  _p(u) {
    return u.path.replace(/\/+$/, '') || '/'
  }
  _get(u) {
    const e = this.entries.get(this._p(u))
    if (!e) throw vscode.FileSystemError.FileNotFound(u)
    return e
  }
  watch() {
    return new vscode.Disposable(() => {})
  }
  stat(u) {
    const e = this._get(u)
    return { type: e.type, ctime: e.ctime, mtime: e.mtime, size: e.data.byteLength }
  }
  readDirectory(u) {
    this._get(u)
    return this.list(this._p(u))
  }
  createDirectory(u) {
    const p = this._p(u)
    this._get(u.with({ path: parent(p) }))
    this.mkdirp(p)
    this.persist()
    this._em.fire([{ type: vscode.FileChangeType.Created, uri: u }])
  }
  readFile(u) {
    const e = this._get(u)
    if (e.type === DIR) throw vscode.FileSystemError.FileIsADirectory(u)
    return e.data
  }
  writeFile(u, content, { create, overwrite }) {
    const p = this._p(u)
    const exists = this.entries.has(p)
    if (!exists && !create) throw vscode.FileSystemError.FileNotFound(u)
    if (exists && create && !overwrite) throw vscode.FileSystemError.FileExists(u)
    this._get(u.with({ path: parent(p) }))
    this.write(p, content)
  }
  delete(u) {
    this._get(u)
    this.remove(this._p(u))
  }
  rename(from, to, { overwrite }) {
    const a = this._p(from), b = this._p(to)
    this._get(from)
    if (this.entries.has(b) && !overwrite) throw vscode.FileSystemError.FileExists(to)
    this.move(a, b)
  }
}

export const parent = (p) => p.slice(0, p.lastIndexOf('/')) || '/'

// Quick Open and the Search view (proposed APIs, enabled in src/main.js).
const isBinary = (data) => data.subarray(0, 4096).includes(0)
const subsequence = (needle, hay) => {
  let i = 0
  for (const ch of hay) if (ch === needle[i] && ++i === needle.length) return true
  return i === needle.length
}
const globToRegExp = (g) =>
  new RegExp(
    '^' +
      g
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*\*\/?/g, '\0')
        .replace(/\*/g, '[^/]*')
        .replace(/\?/g, '[^/]')
        .replace(/\0/g, '.*') +
      '$',
  )
function* filesUnder(fs, folder) {
  const base = folder.path.replace(/\/+$/, '')
  for (const [k, e] of fs.entries) if (e.type === FILE && k.startsWith(base + '/') && kept(k)) yield [k, e]
}

export function registerSearch(fs) {
  return [
    vscode.workspace.registerFileSearchProvider('scratch', {
      provideFileSearchResults(query, options, token) {
        const needle = query.pattern.toLowerCase().replace(/\s+/g, '')
        const out = []
        for (const [k] of filesUnder(fs, options.folder)) {
          if (token.isCancellationRequested || out.length >= (options.maxResults ?? 1000)) break
          if (subsequence(needle, k.slice(options.folder.path.length).toLowerCase())) out.push(uri(k))
        }
        return out
      },
    }),
    vscode.workspace.registerTextSearchProvider('scratch', {
      provideTextSearchResults(query, options, progress, token) {
        let re
        try {
          const src = query.isRegExp ? query.pattern : query.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
          re = new RegExp(query.isWordMatch ? `\\b(?:${src})\\b` : src, query.isCaseSensitive ? 'g' : 'gi')
        } catch (e) {
          return { message: { text: String(e.message), type: vscode.TextSearchCompleteMessageType.Warning } }
        }
        const includes = (options.includes ?? []).map(globToRegExp)
        const excludes = (options.excludes ?? []).map(globToRegExp)
        const dec = new TextDecoder()
        let count = 0
        for (const [k, e] of filesUnder(fs, options.folder)) {
          const rel = k.slice(options.folder.path.replace(/\/+$/, '').length + 1)
          if (includes.length && !includes.some((r) => r.test(rel))) continue
          if (excludes.some((r) => r.test(rel))) continue
          if (token.isCancellationRequested || isBinary(e.data)) continue
          const lines = dec.decode(e.data).split('\n')
          for (let i = 0; i < lines.length; i++) {
            const ranges = []
            for (const m of lines[i].matchAll(re)) {
              if (!m[0]) break
              ranges.push(new vscode.Range(i, m.index, i, m.index + m[0].length))
            }
            if (!ranges.length) continue
            progress.report({
              uri: uri(k),
              ranges,
              preview: { text: lines[i], matches: ranges.map((r) => new vscode.Range(0, r.start.character, 0, r.end.character)) },
            })
            if (++count >= options.maxResults) return { limitHit: true }
          }
        }
        return { limitHit: false }
      },
    }),
  ]
}

// Zip writer, entries stored uncompressed.
const CRC = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    t[n] = c >>> 0
  }
  return t
})()
const crc32 = (d) => {
  let c = 0xffffffff
  for (let i = 0; i < d.length; i++) c = CRC[(c ^ d[i]) & 255] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}
/** @param {[string, Uint8Array][]} files path (no leading slash, dirs end with "/") -> content */
export function zip(files) {
  const chunks = [], central = []
  let offset = 0
  const d = new Date()
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate()
  for (const [name, data] of files) {
    const n = enc.encode(name), crc = crc32(data)
    const h = new DataView(new ArrayBuffer(30))
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true)
    h.setUint16(10, time, true); h.setUint16(12, date, true); h.setUint32(14, crc, true)
    h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, n.length, true)
    chunks.push(new Uint8Array(h.buffer), n, data)
    const c = new DataView(new ArrayBuffer(46))
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true)
    c.setUint16(12, time, true); c.setUint16(14, date, true); c.setUint32(16, crc, true)
    c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, n.length, true)
    c.setUint32(38, name.endsWith('/') ? 0x10 : 0, true); c.setUint32(42, offset, true)
    central.push(new Uint8Array(c.buffer), n)
    offset += 30 + n.length + data.length
  }
  const size = central.reduce((a, b) => a + b.length, 0)
  const e = new DataView(new ArrayBuffer(22))
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true)
  e.setUint32(12, size, true); e.setUint32(16, offset, true)
  const out = new Uint8Array(offset + size + 22)
  let o = 0
  for (const a of [...chunks, ...central, new Uint8Array(e.buffer)]) {
    out.set(a, o)
    o += a.length
  }
  return out
}
export const toBase64 = (b) => {
  let s = ''
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000))
  return btoa(s)
}
