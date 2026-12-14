// node-x runtime hook. Loaded with `node --import`, it maps
// "npm:name@version/sub/path" to "name/sub/path" resolved from the hidden
// project node-x installed the script's pins into (NODE_X_DEPS).
//
// npm: imports work in node-x scripts: the one you run (the entry) and any
// file with a node-x shebang that it imports by path, like build steps in
// subfolders that a main script loads with import(). Those get their own
// pins installed (with NODE_X_BIN) the first time one of their npm: imports
// resolves. Plain helper files and npm packages can't have npm: imports,
// because nothing would install their pins.
//
// Older Node has no sync hooks, so this file also runs as its own loader
// (registered with "?loader"), sharing everything below.
import module from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

// Only watch mode and error reports need these. Loading them up front cost
// about 10ms on every run.
const builtin = createRequire(import.meta.url)

const LOADER = new URL(import.meta.url).search === '?loader'
const env = process.env
const real = (p) => {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}
// The loader thread gets these from the main thread, in initialize().
let entry = !LOADER && process.argv[1] ? real(process.argv[1]) : null

const VALID = /^[A-Za-z0-9._~-]+$/

/** "name@spec/sub" -> { name, spec, sub } or null. Same rules as the binary. */
function parseSpecifier(rest) {
  let nameEnd
  if (rest.startsWith('@')) {
    const slash = rest.indexOf('/')
    if (slash < 0) return null
    const t = rest.slice(slash + 1).search(/[@/]/)
    nameEnd = t < 0 ? rest.length : slash + 1 + t
  } else {
    const t = rest.search(/[@/]/)
    nameEnd = t < 0 ? rest.length : t
  }
  const name = rest.slice(0, nameEnd)
  const parts = name.startsWith('@') ? name.slice(1).split('/') : [name]
  if (!parts.every((p) => VALID.test(p)) || (name.startsWith('@') && parts.length !== 2)) return null
  let tail = rest.slice(nameEnd)
  if (!tail.startsWith('@')) return null
  tail = tail.slice(1)
  const i = tail.indexOf('/')
  const spec = i < 0 ? tail : tail.slice(0, i)
  if (!spec) return null
  return { name, spec, sub: i < 0 ? '' : tail.slice(i + 1) }
}

/** Every 'npm:...' string literal, like the binary's scan. null on a bad or conflicting pin. */
function scanPins(text) {
  const pins = new Map()
  let from = 0
  for (;;) {
    const at = text.indexOf('npm:', from)
    if (at < 0) break
    from = at + 4
    if (at === 0) continue
    const quote = text[at - 1]
    if (quote !== "'" && quote !== '"' && quote !== '`') continue
    const end = text.indexOf(quote, at)
    if (end < 0) continue
    const lit = text.slice(at + 4, end)
    if (!lit || /[\s$\\]/.test(lit)) continue
    const p = parseSpecifier(lit)
    if (!p) return null
    const prev = pins.get(p.name)
    if (prev !== undefined && prev !== p.spec) return null
    pins.set(p.name, p.spec)
  }
  return pins
}

function pinsHash(pins) {
  const lines = [...pins].map(([n, s]) => `${n}@${s}`).sort()
  const h = builtin('node:crypto').createHash('sha256')
  h.update('node-x-deps-v1\n')
  for (const l of lines) h.update(l + '\n')
  return h.digest('hex').slice(0, 16)
}

// Same rule as the binary: once a deps dir's install scripts ran under one
// Node major, other majors get their own `<hash>-node<major>` dir, because
// native addons only load on the major they were built for.
function dirForThisNode(base) {
  const major = process.versions.node.split('.')[0]
  let builtFor
  try {
    builtFor = fs.readFileSync(path.join(base, '.node-x-abi'), 'utf8').trim()
  } catch {
    return base
  }
  if (builtFor === major || fs.existsSync(path.join(base, '.node-x-scripts'))) return base
  return `${base}-node${major}`
}

let deps = env.NODE_X_DEPS || null
let installFailed = false
let depsRoot = env.NODE_X_DEPS_ROOT || null
let bin = env.NODE_X_BIN || 'node-x'

const isInstalled = (dir) => fs.existsSync(path.join(dir, '.node-x-ok')) && !fs.existsSync(path.join(dir, '.node-x-scripts'))

/**
 * Installs a script's pins with the binary, the way a run would. It prints
 * what it installs, and npm's or its own error if that fails. Asks for this
 * Node's major so native addons are built for the Node that loads them.
 */
function install(file) {
  try {
    const major = process.versions.node.split('.')[0]
    builtin('node:child_process').execFileSync(
      bin,
      ['cache', '--no-types', '--quiet', '--scripts', `--node=${major}`, file],
      { stdio: ['ignore', 'inherit', 'inherit'] }
    )
    return true
  } catch {
    return false
  }
}

/** Same check as the binary's is_node_x_line: a shebang that runs node-x. */
function isNodeXLine(line) {
  if (!line.startsWith('#!')) return false
  return line
    .slice(2)
    .split(/\s+/)
    .some((t) => {
      const base = t.split(/[\\/]/).pop()
      return base === 'node-x' || base === 'node-x.exe'
    })
}

// Watch mode: Node restarts the script with the same environment, so after
// a pin edit NODE_X_DEPS points at the old install. Rescan and install here.
if (!LOADER && env.NODE_X_WATCH && entry && depsRoot) {
  let text = null
  try {
    text = fs.readFileSync(entry, 'utf8')
  } catch {}
  const pins = text == null ? null : scanPins(text)
  if (pins && pins.size) {
    const base = path.join(depsRoot, pinsHash(pins))
    // Not installed yet, or installed by the editor with install scripts
    // still to run. Don't stop here on failure: the script has to load so
    // Node keeps watching it, and its npm: imports report the failure.
    if (!isInstalled(dirForThisNode(base))) installFailed = !install(entry)
    deps = dirForThisNode(base)
  } else if (pins && !pins.size) {
    deps = null
  }
  // A bad pin (pins === null): keep going, the import itself will fail.
}

/**
 * The deps of a node-x script the entry imports by path: { dir, failed },
 * or null for a file that isn't a node-x script. Installs them the first
 * time, before the file's npm: imports resolve.
 */
const scripts = new Map()
function scriptDeps(file) {
  if (scripts.has(file)) return scripts.get(file)
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {}
  let info = null
  if (isNodeXLine(text.slice(0, text.indexOf('\n') >>> 0))) {
    const pins = scanPins(text)
    if (pins && !pins.size) info = { dir: null, failed: false }
    else if (!pins || !depsRoot) {
      // A bad pin: the binary says what's wrong with it.
      install(file)
      info = { dir: null, failed: true }
    } else {
      const base = path.join(depsRoot, pinsHash(pins))
      if (!isInstalled(dirForThisNode(base))) install(file)
      const dir = dirForThisNode(base)
      info = { dir, failed: !isInstalled(dir) }
    }
  }
  scripts.set(file, info)
  return info
}

const depsPkg = (dir) => path.join(dir, 'package.json')
const requires = new Map()
function depsRequire(dir) {
  if (!requires.has(dir)) requires.set(dir, createRequire(depsPkg(dir)))
  return requires.get(dir)
}

/** "npm:@scope/pkg@1.2.3/sub" -> "@scope/pkg/sub" */
function strip(specifier) {
  const rest = specifier.slice(4)
  let nameEnd
  if (rest.startsWith('@')) {
    const slash = rest.indexOf('/')
    const t = slash < 0 ? -1 : rest.slice(slash + 1).search(/[@/]/)
    nameEnd = slash < 0 ? rest.length : t < 0 ? rest.length : slash + 1 + t
  } else {
    const t = rest.search(/[@/]/)
    nameEnd = t < 0 ? rest.length : t
  }
  let tail = rest.slice(nameEnd)
  if (tail.startsWith('@')) {
    const i = tail.indexOf('/')
    tail = i < 0 ? '' : tail.slice(i)
  }
  return rest.slice(0, nameEnd) + tail
}

const isNpm = (s) => typeof s === 'string' && s.startsWith('npm:')

// A node-x script stands on its own: it doesn't read a package.json or a
// node_modules folder it happens to sit next to. "Local" is the script and
// the files it imports by path, anywhere outside node_modules.
const SCRIPT_EXT = /\.(c|m)?(t|j)s$/
function localFile(url) {
  if (typeof url !== 'string' || !url.startsWith('file:')) return null
  let file
  try {
    file = fileURLToPath(url)
  } catch {
    return null
  }
  if (!SCRIPT_EXT.test(file) || file.split(/[\\/]/).includes('node_modules')) return null
  return file
}

// Node picks .ts and .js as ESM or CommonJS from the nearest package.json,
// which can be anyone's: a "type": "commonjs" one breaks the script and one
// without "type" prints MODULE_TYPELESS_PACKAGE_JSON on every run. A file
// with import/export is ESM whatever that package.json says. (A CommonJS
// file is left to Node: under "type": "module", Node 24 loads it as ESM
// even when told otherwise.)
const ESM_SYNTAX = /^[ \t]*(import\s*[\w{*'"]|export\s*[\w{*])|\bimport\.meta\b/m
const formats = new Map()
function formatOf(url) {
  if (formats.has(url)) return formats.get(url)
  const format = detectFormat(url)
  formats.set(url, format)
  return format
}
function detectFormat(url) {
  const file = localFile(url)
  if (!file || !/\.(t|j)s$/.test(file)) return null
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return null
  }
  if (!ESM_SYNTAX.test(text)) return null
  return file.endsWith('.ts') ? 'module-typescript' : 'module'
}

// "chalk" (not "npm:chalk@5.4.1") would come from whatever node_modules is
// nearby, so it works on one machine and not the next. Builtins and paths
// are fine.
function isBare(specifier) {
  if (/^(\.{1,2}(\/|\\|$)|\/|\\)/.test(specifier) || /^[a-z][a-z0-9+.-]*:/i.test(specifier)) return false
  return !module.isBuiltin(specifier)
}
function bareImport(specifier, parent) {
  const where = path.relative(process.cwd(), parent) || parent
  const name = specifier.startsWith('#') ? null : parseName(specifier)
  const err = new Error(
    name
      ? `${where} imports "${specifier}" from a node_modules folder, and node-x scripts don't use those. Import it as "npm:${name}@<version>" so it's pinned and installed for this script.`
      : `${where} imports "${specifier}", which needs a package.json, and node-x scripts don't use one. Import the file by its path instead.`
  )
  err.code = 'NODE_X_BARE_IMPORT'
  return err
}
function parseName(specifier) {
  const parts = specifier.split('/')
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

const relative = (file) => path.relative(process.cwd(), file) || file

/**
 * The deps an npm: import in `parent` (a file URL or path) resolves from:
 * { dir, failed, file }. Throws if `parent` can't have npm: imports.
 */
function depsFor(specifier, parent) {
  const own = { dir: deps, failed: installFailed, file: entry }
  if (!entry || !parent) return own
  let file = parent
  if (parent.startsWith('file:')) file = fileURLToPath(parent)
  else if (/^[a-z]+:/i.test(parent)) return own
  file = real(file)
  if (file === entry) return own
  if (file.split(/[\\/]/).includes('node_modules')) {
    const err = new Error(
      `${relative(file)} imports "${specifier}", but it's part of an npm package. npm: imports only work in node-x scripts, not in the packages they use.`
    )
    err.code = 'NODE_X_NPM_IN_PACKAGE'
    throw err
  }
  const info = scriptDeps(file)
  if (info) return { ...info, file }
  const err = new Error(
    `${relative(file)} imports "${specifier}", but it isn't a node-x script, so nothing installs its packages.\n` +
      `Start it with a node-x shebang (#!/usr/bin/env -S node-x) to give it its own, or move the import into ${path.basename(entry)}.`
  )
  err.code = 'NODE_X_NPM_OUTSIDE_SCRIPT'
  throw err
}

function notPinned(specifier, file) {
  const err = new Error(
    `${specifier} isn't installed. Write it as a plain string literal in ${file ? path.basename(file) : 'the script'} so node-x can find it.`
  )
  err.code = 'NODE_X_NOT_PINNED'
  return err
}

/**
 * These are usage errors, not crashes, so print them like the binary does,
 * without a stack. Throwing (not exiting) lets watch mode keep watching.
 */
const OUR_CODES = new Set([
  'NODE_X_NPM_OUTSIDE_SCRIPT',
  'NODE_X_NPM_IN_PACKAGE',
  'NODE_X_NOT_PINNED',
  'NODE_X_INSTALL_FAILED',
  'NODE_X_BARE_IMPORT',
])
let listening = false
function listen() {
  if (listening) return
  listening = true
  const onError = (e) => {
    if (e && OUR_CODES.has(e.code)) {
      process.stderr.write(`node-x: ${e.message}\n`)
      process.exitCode = 1
      return
    }
    // Not ours. If nobody else handles it, crash the way Node would.
    if (process.listenerCount('uncaughtException') > 1) return
    process.stderr.write(`${builtin('node:util').inspect(e)}\n\nNode.js ${process.version}\n`)
    process.exit(1)
  }
  process.on('uncaughtException', onError)
}
function fail(err) {
  // The loader thread's errors reach the main thread, which listens.
  if (!LOADER) listen()
  throw err
}

function installError(file) {
  const whose = file && file !== entry ? `${relative(file)}'s` : "the script's"
  const err = new Error(`${whose} packages didn't install (the error is above). Fix the import and save again.`)
  err.code = 'NODE_X_INSTALL_FAILED'
  return err
}

/** "npm:..." -> the file URL it resolves to, or nextResolve's answer. */
function npmDeps(specifier, parentURL) {
  let info
  try {
    info = depsFor(specifier, parentURL)
  } catch (e) {
    fail(e)
  }
  if (info.failed) fail(installError(info.file))
  if (!info.dir) fail(notPinned(specifier, info.file))
  return info.dir
}

function resolveLocal(specifier, context, nextResolve) {
  const parent = localFile(context.parentURL)
  if (parent && isBare(specifier)) fail(bareImport(specifier, parent))
  const r = nextResolve(specifier, context)
  const withFormat = (r) => {
    const format = formatOf(r.url)
    return format ? { ...r, format } : r
  }
  return typeof r?.then === 'function' ? r.then(withFormat) : withFormat(r)
}

// Loader thread (older Node): import() and import go through here.
export function initialize(data) {
  entry = data.entry
  deps = data.deps
  installFailed = data.installFailed
  depsRoot = data.depsRoot
  bin = data.bin
}
export async function resolve(specifier, context, nextResolve) {
  if (!isNpm(specifier)) return resolveLocal(specifier, context, nextResolve)
  const dir = npmDeps(specifier, context.parentURL)
  return nextResolve(strip(specifier), { ...context, parentURL: pathToFileURL(depsPkg(dir)).href })
}

if (LOADER) {
  // Registered below, nothing to set up.
} else if (typeof module.registerHooks === 'function') {
  // Node 22.15+ / 23.5+: one sync hook covers import and require.
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (!isNpm(specifier)) return resolveLocal(specifier, context, nextResolve)
      const dir = npmDeps(specifier, context.parentURL)
      const bare = strip(specifier)
      if (context.conditions?.includes('require')) {
        // require(): CJS resolution ignores parentURL, so resolve it ourselves.
        return { url: pathToFileURL(depsRequire(dir).resolve(bare)).href, shortCircuit: true }
      }
      return nextResolve(bare, { ...context, parentURL: pathToFileURL(depsPkg(dir)).href })
    },
  })
} else {
  // Older Node: this file again as an async loader for import, and a patched
  // resolver for require.
  module.register(`${import.meta.url}?loader`, { data: { entry, deps, installFailed, depsRoot, bin } })
  // Errors from the loader thread come back here by code, so listen up front.
  listen()
  const Module = module.Module ?? module
  const original = Module._resolveFilename
  const parents = new Map()
  const fakeParent = (dir) => {
    if (!parents.has(dir)) parents.set(dir, { id: depsPkg(dir), filename: depsPkg(dir), paths: Module._nodeModulePaths(dir) })
    return parents.get(dir)
  }
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (isNpm(request)) {
      const dir = npmDeps(request, parent?.filename)
      return original.call(this, strip(request), fakeParent(dir), isMain, options)
    }
    const from = parent?.filename && localFile(pathToFileURL(parent.filename).href)
    if (from && isBare(request)) fail(bareImport(request, from))
    return original.call(this, request, parent, isMain, options)
  }
}
