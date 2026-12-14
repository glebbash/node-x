// Installs a script's `npm:` pins from the npm registry, in the browser: the same layout the binary makes
// (a folder per pin set with a node_modules inside and a .node-x-ok marker when it's complete, types next to
// it), written into the scratch file system so the bundler and the TypeScript server read it like a disk.
import semver from 'semver'
import { DEPS_ROOT } from './fs.js'

const REGISTRY = 'https://registry.npmjs.org/'
export const READY = '.node-x-ok'
// The Node that node-x web pretends to be, for its types.
export const NODE_TYPES = '24'
export const nodeTypesDir = `${DEPS_ROOT}/types/node${NODE_TYPES}`
export const depsDir = (hash) => `${DEPS_ROOT}/deps/${hash}`

const packuments = new Map()
const enc = new TextEncoder()

async function packument(name) {
  if (!packuments.has(name)) {
    const p = (async () => {
      const res = await fetch(REGISTRY + name.replace('/', '%2f'), {
        headers: { accept: 'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8' },
      })
      if (res.status === 404) throw new Error(`there's no package called ${name} on npm`)
      if (!res.ok) throw new Error(`npm registry: ${name}: ${res.status}`)
      return res.json()
    })()
    packuments.set(name, p)
    p.catch(() => packuments.delete(name))
  }
  return packuments.get(name)
}

/** Every version and dist-tag of a package, for the version completions and the "not exact" hint. */
export async function versions(name) {
  const doc = await packument(name)
  return { versions: Object.keys(doc.versions ?? {}), tags: doc['dist-tags'] ?? {} }
}

/** The version npm would pick for a range or tag, or null. */
export function pick(doc, spec) {
  const tags = doc['dist-tags'] ?? {}
  if (tags[spec]) return tags[spec]
  const all = Object.keys(doc.versions ?? {})
  if (!spec || spec === '*' || spec === '') {
    if (tags.latest && doc.versions[tags.latest]) return tags.latest
  }
  // Like npm: the latest tag wins when it fits the range.
  if (tags.latest && semver.satisfies(tags.latest, spec || '*')) return tags.latest
  return semver.maxSatisfying(all, spec || '*')
}

async function tarball(url) {
  let cache = null
  try {
    cache = await caches.open('node-x-npm')
    const hit = await cache.match(url)
    if (hit) return new Uint8Array(await hit.arrayBuffer())
  } catch {
    cache = null
  }
  const res = await fetch(url)
  if (!res.ok) throw new Error(`download ${url}: ${res.status}`)
  const bytes = new Uint8Array(await res.arrayBuffer())
  // Tarballs never change, so they're kept for the next visit.
  if (cache) cache.put(url, new Response(bytes)).catch(() => {})
  return bytes
}

// What each finished install unpacked (folder and tarball for every package), so the next visit puts the same
// tree back from the cached tarballs without asking the registry again. A pin set's folder name is a hash of its
// exact pins, so it always means the same install.
const INSTALLS = 'node-x-installs'
const installKey = (dir) => `https://node-x.invalid/installs${dir}`
async function savedInstall(dir) {
  try {
    const hit = await (await caches.open(INSTALLS)).match(installKey(dir))
    return hit ? await hit.json() : null
  } catch {
    return null
  }
}
async function saveInstall(dir, record) {
  try {
    await (await caches.open(INSTALLS)).put(installKey(dir), new Response(JSON.stringify(record)))
  } catch {
    // no Cache Storage, the next visit installs again
  }
}
/** Was this folder installed on an earlier visit, so it comes back without downloads? */
export async function installedBefore(dir) {
  return !!(await savedInstall(dir))
}
/** Puts an earlier install back from the cache. False if anything it needs isn't there anymore. */
async function restoreInstall(fs, dir) {
  const record = await savedInstall(dir)
  if (!record) return false
  let cache
  try {
    cache = await caches.open('node-x-npm')
  } catch {
    return false
  }
  const hits = await Promise.all(record.unpacked.map(([, url]) => cache.match(url)))
  if (hits.some((h) => !h)) return false
  await Promise.all(
    hits.map(async (h, i) => {
      for (const [rel, data] of untar(await gunzip(new Uint8Array(await h.arrayBuffer())))) fs.put(`${record.unpacked[i][0]}/${rel}`, data)
    }),
  )
  if (record.lock) fs.put(`${dir}/node_modules/.package-lock-node-x`, enc.encode(record.lock))
  return true
}

async function gunzip(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'))
  return new Uint8Array(await new Response(stream).arrayBuffer())
}

/** Files of a .tar, with the leading folder (`package/`) cut. */
function untar(buf) {
  const files = []
  const dec = new TextDecoder()
  const str = (o, n) => {
    const s = dec.decode(buf.subarray(o, o + n))
    const z = s.indexOf('\0')
    return z < 0 ? s : s.slice(0, z)
  }
  let off = 0
  let longName = null, paxPath = null
  while (off + 512 <= buf.length) {
    if (buf[off] === 0) break
    let name = str(off, 100)
    const size = parseInt(str(off + 124, 12).trim() || '0', 8)
    const type = String.fromCharCode(buf[off + 156] || 48)
    const prefix = str(off + 345, 155)
    const body = buf.subarray(off + 512, off + 512 + size)
    off += 512 + Math.ceil(size / 512) * 512
    if (type === 'L') {
      longName = str(off - Math.ceil(size / 512) * 512, size)
      continue
    }
    if (type === 'x') {
      for (const line of dec.decode(body).split('\n')) {
        const m = /^\d+ path=(.*)$/.exec(line)
        if (m) paxPath = m[1]
      }
      continue
    }
    if (type === 'g') continue
    if (prefix) name = prefix + '/' + name
    if (longName) name = longName
    if (paxPath) name = paxPath
    longName = paxPath = null
    if (type !== '0' && type !== '\0' && type !== '7') continue
    const slash = name.indexOf('/')
    const rel = slash < 0 ? name : name.slice(slash + 1)
    if (!rel || rel.split('/').includes('..')) continue
    files.push([rel, body.slice()])
  }
  return files
}

/** "npm:real@range" alias in a dependency list. */
function aliasOf(spec) {
  if (!spec.startsWith('npm:')) return null
  const rest = spec.slice(4)
  const at = rest.indexOf('@', 1)
  return at < 0 ? { name: rest, range: '*' } : { name: rest.slice(0, at), range: rest.slice(at + 1) }
}

/**
 * npm-like install into `<dir>/node_modules`: each package goes to the top level unless another version of it is
 * there already, then it nests under the package that needs it. Install scripts don't run (there's nowhere to
 * run them), the way a browser bundle would use the package anyway.
 */
async function installTree(fs, dir, roots, log) {
  const nm = `${dir}/node_modules`
  /** location ("" for the top, or a package's folder) -> name -> version */
  const placed = new Map([['', new Map()]])
  const queue = []
  const downloads = []
  const unpacked = [] // [folder, tarball URL]
  let count = 0

  const findUp = (from, name) => {
    // from: "" or "node_modules/a/node_modules/b" style location of the requiring package
    let loc = from
    for (;;) {
      const here = placed.get(loc)
      if (here && here.has(name)) return { loc, version: here.get(name) }
      if (loc === '') return null
      const i = loc.lastIndexOf('/node_modules/')
      loc = i < 0 ? '' : loc.slice(0, i)
    }
  }

  async function place(from, alias, real, range, optional) {
    const found = findUp(from, alias)
    if (found && (semver.satisfies(found.version, range, { includePrerelease: true }) || range === found.version)) return
    let doc
    try {
      doc = await packument(real)
    } catch (e) {
      if (optional) return
      throw e
    }
    const version = pick(doc, range)
    if (!version) {
      if (optional) return
      throw new Error(`no version of ${real} matches ${range}`)
    }
    const meta = doc.versions[version]
    // Top level if that's free, else next to the package that needs it.
    const top = placed.get('')
    const loc = !top.has(alias) ? '' : from
    if (!placed.has(loc)) placed.set(loc, new Map())
    placed.get(loc).set(alias, version)
    const path = (loc ? `${dir}/${loc}` : dir) + `/node_modules/${alias}`
    const own = `${loc ? loc + '/' : ''}node_modules/${alias}`
    placed.set(own, new Map())
    count++
    unpacked.push([path, meta.dist.tarball])
    downloads.push(
      tarball(meta.dist.tarball).then(async (tgz) => {
        for (const [rel, data] of untar(await gunzip(tgz))) fs.put(`${path}/${rel}`, data)
      }),
    )
    queue.push({ own, meta })
  }

  for (const [name, version] of roots) await place('', name, name, version, false)
  while (queue.length) {
    const { own, meta } = queue.shift()
    const deps = { ...(meta.peerDependencies ?? {}), ...(meta.dependencies ?? {}) }
    const optional = new Set([
      ...Object.keys(meta.optionalDependencies ?? {}),
      ...Object.entries(meta.peerDependenciesMeta ?? {})
        .filter(([, v]) => v?.optional)
        .map(([k]) => k),
    ])
    for (const [k, v] of Object.entries(meta.optionalDependencies ?? {})) deps[k] = v
    const wanted = []
    for (const [name, spec] of Object.entries(deps)) {
      // git, file: and url dependencies aren't something a browser can fetch.
      if (/^(git|github:|file:|link:|https?:)/.test(spec)) continue
      const al = aliasOf(spec)
      wanted.push([name, al ? al.name : name, al ? al.range : spec, optional.has(name)])
    }
    // Fetch the package lists together, then place one at a time so two of them can't take the same spot.
    await Promise.all(wanted.map(([, real]) => packument(real).catch(() => {})))
    for (const [alias, real, range, opt] of wanted) await place(own, alias, real, range, opt)
  }
  await Promise.all(downloads)
  const lock = JSON.stringify(Object.fromEntries(placed.get('')))
  fs.put(`${nm}/.package-lock-node-x`, enc.encode(lock))
  return { unpacked, lock }
}

/** Installs into `dir` unless an earlier visit's install of it can be put back from the cache. */
async function installOnce(fs, dir, roots, log) {
  if (await restoreInstall(fs, dir)) return
  log?.()
  await saveInstall(dir, await installTree(fs, dir, await roots()))
}

const typesName = (pkg) => (pkg.startsWith('@') ? `@types/${pkg.slice(1).replace('/', '__')}` : `@types/${pkg}`)

function hasTypes(fs, pkgDir) {
  const raw = fs.read(`${pkgDir}/package.json`)
  if (!raw) return false
  const m = JSON.parse(new TextDecoder().decode(raw))
  if (m.types || m.typings) return true
  const exp = JSON.stringify(m.exports ?? '')
  if (/"types"\s*:|\.d\.[cm]?ts"/.test(exp)) return true
  return fs.has(`${pkgDir}/index.d.ts`)
}

const inflight = new Map()
const once = (key, fn) => {
  if (!inflight.has(key)) {
    const p = fn()
    inflight.set(key, p)
    p.catch(() => {}).finally(() => inflight.delete(key))
  }
  return inflight.get(key)
}

// deps folder -> the @types install that follows it, while it runs.
export const typesPending = new Map()

/** Installs the pins (`[{name, spec}]`) once per pin set. Resolves to the deps folder. */
export function ensureDeps(fs, pins, hash, log) {
  const dir = depsDir(hash)
  if (fs.has(`${dir}/${READY}`)) return Promise.resolve(dir)
  return once(dir, async () => {
    await installOnce(
      fs,
      dir,
      async () => pins.map((p) => [p.name, p.spec]),
      () => log?.(`installing ${pins.map((p) => `${p.name}@${p.spec}`).join(', ')}`),
    )
    fs.put(`${dir}/${READY}`, new Uint8Array())
    // Types for packages that don't ship their own, best effort and in the background.
    typesPending.set(
      dir,
      ensureTypes(fs, dir, pins)
        .catch((e) => console.warn('node-x: types', e))
        .finally(() => typesPending.delete(dir)),
    )
    return dir
  })
}

async function ensureTypes(fs, dir, pins) {
  const tdir = `${dir}/types`
  // Which @types packages, decided once and then restored with the rest.
  await installOnce(fs, tdir, () => typesWanted(fs, dir, pins))
  fs.put(`${tdir}/${READY}`, new Uint8Array())
}

async function typesWanted(fs, dir, pins) {
  const want = []
  for (const p of pins) {
    if (p.name.startsWith('@types/') || hasTypes(fs, `${dir}/node_modules/${p.name}`)) continue
    const raw = fs.read(`${dir}/node_modules/${p.name}/package.json`)
    const major = raw ? semver.major(JSON.parse(new TextDecoder().decode(raw)).version) : null
    try {
      const doc = await packument(typesName(p.name))
      const v = (major != null && semver.maxSatisfying(Object.keys(doc.versions), `${major}`)) || doc['dist-tags']?.latest
      if (v) want.push([typesName(p.name), v])
    } catch {
      // no @types package
    }
  }
  return want
}

/** @types/node for node-x web's Node, for the editor. */
export function ensureNodeTypes(fs) {
  if (fs.has(`${nodeTypesDir}/${READY}`)) return Promise.resolve(nodeTypesDir)
  return once(nodeTypesDir, async () => {
    await installOnce(fs, nodeTypesDir, async () => [['@types/node', NODE_TYPES]])
    fs.put(`${nodeTypesDir}/${READY}`, new Uint8Array())
    return nodeTypesDir
  })
}
