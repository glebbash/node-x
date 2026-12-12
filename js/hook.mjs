// node-x runtime hook. Loaded with `node --import`, it maps
// "npm:name@version/sub/path" to "name/sub/path" resolved from the hidden
// project node-x installed the script's pins into (NODE_X_DEPS).
//
// npm: imports only work in the script you run (the entry). Helpers it
// imports can't have their own, because their pins would never be installed.
import module from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

// Only watch mode and error reports need these. Loading them up front cost
// about 10ms on every run.
const builtin = createRequire(import.meta.url)

const env = process.env
const entryArg = process.argv[1]
const real = (p) => {
  try {
    return fs.realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}
const entry = entryArg ? real(entryArg) : null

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

// See NODE_X_COMPILE_CACHE in src/main.rs. Node 22.1+ has the API.
if (env.NODE_X_COMPILE_CACHE && !env.NODE_COMPILE_CACHE && !env.NODE_DISABLE_COMPILE_CACHE) {
  try {
    module.enableCompileCache?.(env.NODE_X_COMPILE_CACHE)
  } catch {}
}

let deps = env.NODE_X_DEPS || null
let installFailed = false

// Watch mode: Node restarts the script with the same environment, so after
// a pin edit NODE_X_DEPS points at the old install. Rescan and install here.
if (env.NODE_X_WATCH && entry && env.NODE_X_DEPS_ROOT) {
  let text = null
  try {
    text = fs.readFileSync(entry, 'utf8')
  } catch {}
  const pins = text == null ? null : scanPins(text)
  if (pins && pins.size) {
    const base = path.join(env.NODE_X_DEPS_ROOT, pinsHash(pins))
    let dir = dirForThisNode(base)
    if (dir !== deps) {
      // Not installed yet, or installed by the editor with install scripts
      // still to run.
      if (!fs.existsSync(path.join(dir, '.node-x-ok')) || fs.existsSync(path.join(dir, '.node-x-scripts'))) {
        // The binary prints what it installs, and npm's error if that fails.
        // Don't stop here on failure: the script has to load so Node keeps
        // watching it, and its npm: imports report the failure instead.
        try {
          builtin('node:child_process').execFileSync(env.NODE_X_BIN || 'node-x', ['cache', '--no-types', '--quiet', '--scripts', entry], {
            stdio: ['ignore', 'inherit', 'inherit'],
          })
        } catch {
          installFailed = true
        }
        dir = dirForThisNode(base)
      }
      deps = dir
    }
  } else if (pins && !pins.size) {
    deps = null
  }
  // A bad pin (pins === null): keep going, the import itself will fail.
}

const depsPkg = deps ? path.join(deps, 'package.json') : null
const depsURL = depsPkg ? pathToFileURL(depsPkg).href : null
const depsRequire = depsPkg ? createRequire(depsPkg) : null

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

/** Throws unless `parent` (a file URL or path) is the entry script. */
function checkParent(specifier, parent) {
  if (!entry || !parent) return
  let file = parent
  if (parent.startsWith('file:')) file = fileURLToPath(parent)
  else if (/^[a-z]+:/i.test(parent)) return
  if (real(file) === entry) return
  const err = new Error(
    `${path.relative(process.cwd(), file) || file} imports "${specifier}", but npm: imports only work in the script you run (${path.basename(entry)}).\n` +
      `Move the import into ${path.basename(entry)}, or if this has grown into several files with their own packages, give it a package.json.`
  )
  err.code = 'NODE_X_NPM_OUTSIDE_ENTRY'
  throw err
}

function notPinned(specifier) {
  const err = new Error(
    `${specifier} isn't installed. Write it as a plain string literal in ${entry ? path.basename(entry) : 'the script'} so node-x can find it.`
  )
  err.code = 'NODE_X_NOT_PINNED'
  return err
}

/**
 * These are usage errors, not crashes, so print them like the binary does,
 * without a stack. Throwing (not exiting) lets watch mode keep watching.
 */
const OUR_CODES = new Set(['NODE_X_NPM_OUTSIDE_ENTRY', 'NODE_X_NOT_PINNED', 'NODE_X_INSTALL_FAILED', 'NODE_X_BARE_IMPORT'])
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
  listen()
  throw err
}

function installError() {
  const err = new Error("the script's packages didn't install (npm's error is above). Fix the import and save again.")
  err.code = 'NODE_X_INSTALL_FAILED'
  return err
}

if (typeof module.registerHooks === 'function') {
  // Node 22.15+ / 23.5+: one sync hook covers import and require.
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (!isNpm(specifier)) {
        const parent = localFile(context.parentURL)
        if (parent && isBare(specifier)) fail(bareImport(specifier, parent))
        const r = nextResolve(specifier, context)
        const format = formatOf(r.url)
        return format ? { ...r, format } : r
      }
      try {
        checkParent(specifier, context.parentURL)
      } catch (e) {
        fail(e)
      }
      if (installFailed) fail(installError())
      if (!deps) fail(notPinned(specifier))
      const bare = strip(specifier)
      if (context.conditions?.includes('require')) {
        // require(): CJS resolution ignores parentURL, so resolve it ourselves.
        return { url: pathToFileURL(depsRequire.resolve(bare)).href, shortCircuit: true }
      }
      return nextResolve(bare, { ...context, parentURL: depsURL })
    },
  })
} else {
  // Older Node: async loader hook for import, patched resolver for require.
  const code = `
    import path from 'node:path'
    import fs from 'node:fs'
    import { fileURLToPath } from 'node:url'
    const entry = ${JSON.stringify(entry)}
    const depsURL = ${JSON.stringify(installFailed ? null : depsURL)}
    const real = ${real.toString()}
    ${strip.toString()}
    ${notPinned.toString()}
    ${checkParent.toString()}
    import module from 'node:module'
    const SCRIPT_EXT = ${SCRIPT_EXT.toString()}
    const ESM_SYNTAX = ${ESM_SYNTAX.toString()}
    ${localFile.toString()}
    const formats = new Map()
    ${formatOf.toString()}
    ${detectFormat.toString()}
    ${isBare.toString()}
    ${parseName.toString()}
    ${bareImport.toString()}
    export async function resolve(specifier, context, nextResolve) {
      if (!specifier.startsWith('npm:')) {
        const parent = localFile(context.parentURL)
        if (parent && isBare(specifier)) throw bareImport(specifier, parent)
        const r = await nextResolve(specifier, context)
        const format = formatOf(r.url)
        return format ? { ...r, format } : r
      }
      checkParent(specifier, context.parentURL)
      if (!depsURL) throw notPinned(specifier)
      return nextResolve(strip(specifier), { ...context, parentURL: depsURL })
    }`
  module.register('data:text/javascript,' + encodeURIComponent(code))
  // Errors from the loader thread come back here by code, so listen up front.
  listen()
  const Module = module.Module ?? module
  const original = Module._resolveFilename
  const fakeParent = deps ? { id: depsPkg, filename: depsPkg, paths: Module._nodeModulePaths(deps) } : null
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (isNpm(request)) {
      try {
        checkParent(request, parent?.filename)
      } catch (e) {
        fail(e)
      }
      if (!deps) fail(notPinned(request))
      return original.call(this, strip(request), fakeParent, isMain, options)
    }
    const from = parent?.filename && localFile(pathToFileURL(parent.filename).href)
    if (from && isBare(request)) fail(bareImport(request, from))
    return original.call(this, request, parent, isMain, options)
  }
}
