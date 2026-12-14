// Bundles a script with esbuild (wasm, in the browser): its own files from the scratch file system, its npm:
// packages from the folder the installer made, and `node:` modules from node-x web's runtime. Resolution
// follows the same rules as node-x's runtime hook (js/hook.mjs), with the same error messages.
import * as esbuild from 'esbuild-wasm/lib/browser.js'
import { parent } from './fs.js'

let ready = null
export function initEsbuild(wasmURL) {
  ready ??= esbuild.initialize({ wasmURL, worker: false })
  return ready
}

const dec = new TextDecoder()
const BUILTINS = new Set(['assert', 'assert/strict', 'async_hooks', 'buffer', 'child_process', 'cluster', 'console', 'constants', 'crypto', 'dgram', 'diagnostics_channel', 'dns', 'dns/promises', 'domain', 'events', 'fs', 'fs/promises', 'http', 'http2', 'https', 'inspector', 'module', 'net', 'os', 'path', 'path/posix', 'path/win32', 'perf_hooks', 'process', 'punycode', 'querystring', 'readline', 'readline/promises', 'repl', 'sea', 'sqlite', 'stream', 'stream/consumers', 'stream/promises', 'stream/web', 'string_decoder', 'sys', 'test', 'timers', 'timers/promises', 'tls', 'trace_events', 'tty', 'url', 'util', 'util/types', 'v8', 'vm', 'wasi', 'worker_threads', 'zlib'])
export const isBuiltin = (s) => s.startsWith('node:') || BUILTINS.has(s)
const EXTS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.mjs', '.cjs', '.jsx', '.json']

function loaderFor(p) {
  const m = /\.([a-z]+)$/.exec(p)
  switch (m?.[1]) {
    case 'ts': case 'mts': case 'cts': return 'ts'
    case 'tsx': return 'tsx'
    case 'jsx': return 'jsx'
    case 'json': return 'json'
    case 'css': return 'css'
    case 'txt': case 'md': return 'text'
    case 'js': case 'mjs': case 'cjs': return 'js'
    default: return 'js'
  }
}

/** "name@spec/sub" (after npm:) -> { name, sub } */
function npmParts(rest) {
  let nameEnd
  if (rest.startsWith('@')) {
    const slash = rest.indexOf('/')
    const t = slash < 0 ? -1 : rest.slice(slash + 1).search(/[@/]/)
    nameEnd = slash < 0 ? rest.length : t < 0 ? rest.length : slash + 1 + t
  } else {
    const t = rest.search(/[@/]/)
    nameEnd = t < 0 ? rest.length : t
  }
  const name = rest.slice(0, nameEnd)
  const tail = rest.slice(nameEnd)
  const i = tail.indexOf('/')
  return { name, sub: i < 0 ? '' : tail.slice(i + 1) }
}
const nameOf = (bare) => (bare.startsWith('@') ? bare.split('/').slice(0, 2).join('/') : bare.split('/')[0])

/** package.json "exports"/"imports" target for a subpath and conditions, or undefined. */
function matchMap(map, key, conditions) {
  if (map == null) return undefined
  if (typeof map === 'string' || Array.isArray(map)) return key === '.' ? target(map, '', conditions) : undefined
  const keys = Object.keys(map)
  if (keys.length && !keys.some((k) => k.startsWith('.') || k.startsWith('#'))) {
    // conditions at the top: { import, require, ... }
    return key === '.' ? target(map, '', conditions) : undefined
  }
  if (key in map && !key.includes('*')) return target(map[key], '', conditions)
  let best = null
  for (const k of keys) {
    const star = k.indexOf('*')
    if (star < 0) continue
    const pre = k.slice(0, star), post = k.slice(star + 1)
    if (key.startsWith(pre) && key.endsWith(post) && key.length >= k.length - 1) {
      if (!best || pre.length > best[1].length) best = [k, pre, post]
    }
  }
  if (best) return target(map[best[0]], key.slice(best[1].length, key.length - best[2].length), conditions)
  return undefined
}
function target(t, star, conditions) {
  if (t == null) return null
  if (typeof t === 'string') return t.replaceAll('*', star)
  if (Array.isArray(t)) {
    for (const x of t) {
      const r = target(x, star, conditions)
      if (r) return r
    }
    return null
  }
  for (const [c, v] of Object.entries(t)) {
    if (c === 'default' || conditions.includes(c)) {
      const r = target(v, star, conditions)
      if (r !== undefined && r !== null) return r
    }
  }
  return undefined
}

export async function bundle({ fs, entry, depsDir, depsFor = async () => undefined, platform, cwd }) {
  await ready
  const read = (p) => fs.read(p)
  const isFile = (p) => fs.has(p) && !fs.isDir(p)
  const json = (p) => {
    const b = read(p)
    return b ? JSON.parse(dec.decode(b)) : null
  }
  const conditionsFor = (kind) =>
    platform === 'browser' ? ['browser', kind === 'require-call' ? 'require' : 'import', 'module'] : ['node', kind === 'require-call' ? 'require' : 'import', 'module']
  const rel = (p) => (p.startsWith(cwd + '/') ? p.slice(cwd.length + 1) : p)
  const inDeps = (p) => p.includes('/node_modules/')

  function asFile(p) {
    if (isFile(p)) return p
    for (const e of EXTS) if (isFile(p + e)) return p + e
    // TypeScript style: "./util.js" for util.ts
    const m = /\.(m|c)?js$/.exec(p)
    if (m) for (const e of ['.ts', '.tsx', '.mts', '.cts']) if (isFile(p.slice(0, -m[0].length) + e)) return p.slice(0, -m[0].length) + e
    return null
  }
  function asDir(p, conditions) {
    const pkg = json(p + '/package.json')
    if (pkg) {
      const browserMain = platform === 'browser' && typeof pkg.browser === 'string' ? pkg.browser : null
      for (const m of [browserMain, platform === 'browser' ? pkg.module : null, pkg.main]) {
        if (!m) continue
        const r = asFile(join(p, m)) ?? asIndex(join(p, m))
        if (r) return r
      }
    }
    return asIndex(p)
  }
  const asIndex = (p) => {
    for (const e of EXTS) if (isFile(`${p}/index${e}`)) return `${p}/index${e}`
    return null
  }

  /** a package in node_modules folders above `from` */
  function fromNodeModules(bare, from, kind) {
    const name = nameOf(bare)
    const sub = bare.slice(name.length)
    let dir = from
    for (;;) {
      const pkgDir = `${dir === '/' ? '' : dir}/node_modules/${name}`
      if (fs.isDir(pkgDir)) return inPackage(pkgDir, '.' + sub, conditionsFor(kind))
      if (dir === '/' || !dir) return null
      dir = parent(dir)
    }
  }
  function inPackage(pkgDir, subpath, conditions) {
    const pkg = json(pkgDir + '/package.json') ?? {}
    if (pkg.exports != null) {
      const t = matchMap(pkg.exports, subpath, conditions)
      if (t) return asFile(join(pkgDir, t)) ?? join(pkgDir, t)
      if (t === null || subpath === '.') return null
    }
    if (subpath === '.') return asDir(pkgDir, conditions)
    const p = join(pkgDir, subpath)
    if (platform === 'browser' && pkg.browser && typeof pkg.browser === 'object') {
      const b = pkg.browser[subpath] ?? pkg.browser[subpath + '.js']
      if (b === false) return 'empty'
      if (typeof b === 'string') return asFile(join(pkgDir, b))
    }
    return asFile(p) ?? asDir(p, conditions)
  }
  function packageImports(from, spec, kind) {
    let dir = from
    for (;;) {
      const pkg = json(`${dir === '/' ? '' : dir}/package.json`)
      if (pkg) {
        const t = matchMap(pkg.imports, spec, conditionsFor(kind))
        if (!t) return null
        if (t.startsWith('./')) return asFile(join(dir, t)) ?? join(dir, t)
        return { bare: t }
      }
      if (dir === '/' || !dir) return null
      dir = parent(dir)
    }
  }

  const fail = (text) => ({ errors: [{ text }] })
  const plugin = {
    name: 'node-x',
    setup(build) {
      build.onResolve({ filter: /.*/ }, async (a) => {
        const spec = a.path
        if (a.kind === 'entry-point') return { path: entry, namespace: 'scratch' }
        const from = a.importer ? parent(a.importer) : cwd
        if (spec.startsWith('npm:')) {
          if (inDeps(a.importer)) {
            return fail(
              `${rel(a.importer)} imports "${spec}", but it's part of an npm package. npm: imports only work in node-x scripts, not in the packages they use.`,
            )
          }
          let dir = depsDir
          if (a.importer !== entry) {
            const d = await depsFor(a.importer)
            if (!d) {
              return fail(
                `${rel(a.importer)} imports "${spec}", but it isn't a node-x script, so nothing installs its packages. ` +
                  `Start it with a node-x shebang (#!/usr/bin/env -S node-x) to give it its own, or move the import into ${rel(entry).split('/').pop()}.`,
              )
            }
            if (d.error) return fail(d.error)
            dir = d.dir
          }
          if (!dir) return fail(`${spec} isn't installed. Write it as a plain string literal in ${rel(a.importer)} so node-x can find it.`)
          const { name, sub } = npmParts(spec.slice(4))
          const r = inPackage(`${dir}/node_modules/${name}`, sub ? './' + sub : '.', conditionsFor(a.kind))
          if (!r) return fail(`can't find "${sub ? name + '/' + sub : name}" in the installed ${name}`)
          return r === 'empty' ? { path: spec, namespace: 'empty' } : { path: r, namespace: 'scratch' }
        }
        if (isBuiltin(spec)) {
          if (platform === 'browser') return { path: spec, namespace: 'empty' }
          return { path: spec.replace(/^node:/, ''), namespace: 'node-builtin' }
        }
        if (/^(https?|data):/.test(spec)) return { path: spec, external: true }
        if (spec.startsWith('#')) {
          const r = inDeps(a.importer) ? packageImports(from, spec, a.kind) : null
          if (!r) {
            return fail(`${rel(a.importer)} imports "${spec}", which needs a package.json, and node-x scripts don't use one. Import the file by its path instead.`)
          }
          if (typeof r === 'object') {
            if (isBuiltin(r.bare)) return platform === 'browser' ? { path: r.bare, namespace: 'empty' } : { path: r.bare.replace(/^node:/, ''), namespace: 'node-builtin' }
            const p = fromNodeModules(r.bare, from, a.kind)
            return p ? { path: p, namespace: 'scratch' } : fail(`can't find "${r.bare}" from ${rel(a.importer)}`)
          }
          return { path: r, namespace: 'scratch' }
        }
        if (/^(\.{1,2}(\/|$)|\/)/.test(spec)) {
          const p = spec.startsWith('/') ? spec : join(from, spec)
          const r = asFile(p) ?? asDir(p, conditionsFor(a.kind))
          if (!r) return fail(`can't find "${spec}" from ${rel(a.importer)}`)
          return { path: r, namespace: 'scratch' }
        }
        // A bare name: fine inside a package, not in the script's own files.
        if (!inDeps(a.importer)) {
          return fail(
            `${rel(a.importer)} imports "${spec}" from a node_modules folder, and node-x scripts don't use those. Import it as "npm:${nameOf(spec)}@<version>" so it's pinned and installed for this script.`,
          )
        }
        const r = fromNodeModules(spec, from, a.kind)
        if (r === 'empty') return { path: spec, namespace: 'empty' }
        if (!r) return fail(`can't find "${spec}" from ${rel(a.importer)} (is it a dependency of the package?)`)
        return { path: r, namespace: 'scratch' }
      })
      build.onLoad({ filter: /.*/, namespace: 'scratch' }, (a) => {
        const bytes = read(a.path)
        if (!bytes) return fail(`can't read ${rel(a.path)}`)
        const loader = loaderFor(a.path)
        if (loader === 'json' || loader === 'text' || loader === 'css') return { contents: bytes, loader }
        let text = dec.decode(bytes)
        if (text.startsWith('#!')) text = '//' + text.slice(2)
        const fileURL = 'file://' + encodeURI(a.path)
        if (text.includes('import.meta')) {
          text = text
            .replace(/\bimport\.meta\.url\b/g, JSON.stringify(fileURL))
            .replace(/\bimport\.meta\.filename\b/g, JSON.stringify(a.path))
            .replace(/\bimport\.meta\.dirname\b/g, JSON.stringify(parent(a.path)))
            .replace(/\bimport\.meta\.main\b/g, a.path === entry ? 'true' : 'false')
            .replace(/\bimport\.meta\.resolve\b/g, '((s) => s)')
        }
        if (platform === 'node' && /\b__(dirname|filename)\b/.test(text)) {
          text = `var __filename = ${JSON.stringify(a.path)}, __dirname = ${JSON.stringify(parent(a.path))};` + text
        }
        return { contents: text, loader, resolveDir: parent(a.path) }
      })
      build.onLoad({ filter: /.*/, namespace: 'node-builtin' }, (a) => ({
        contents: `module.exports = __nodeX.builtin(${JSON.stringify(a.path)})`,
        loader: 'js',
      }))
      build.onLoad({ filter: /.*/, namespace: 'empty' }, () => ({ contents: 'module.exports = {}', loader: 'js' }))
    },
  }

  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    outfile: '/out.js',
    format: 'esm',
    // Node strips types without dropping imports, so an unused import still loads (and still fails).
    tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
    platform: 'neutral',
    target: 'es2023',
    sourcemap: 'external',
    sourcesContent: false,
    keepNames: true,
    logLevel: 'silent',
    jsx: 'automatic',
    jsxImportSource: 'react',
    supported: { 'top-level-await': true },
    define: platform === 'browser' ? { 'process.env.NODE_ENV': '"development"' } : {},
    plugins: [plugin],
  }).catch((e) => e)
  if (result.errors?.length) {
    return {
      errors: result.errors.map((e) =>
        e.location ? `${rel(e.location.file.replace(/^scratch:/, ''))}:${e.location.line}:${e.location.column + 1}: ${e.text}` : e.text,
      ),
    }
  }
  let code = '', map = ''
  for (const f of result.outputFiles) {
    if (f.path.endsWith('.map')) map = f.text
    else code = f.text
  }
  if (map) {
    const m = JSON.parse(map)
    m.sources = m.sources.map((s) => {
      const p = s.replace(/^.*?scratch:/, '')
      const nm = p.lastIndexOf('/node_modules/')
      return nm >= 0 ? p.slice(nm + 1) : rel(p)
    })
    map = JSON.stringify(m)
  }
  return { code: code.replace(/\n\/\/# sourceMappingURL=.*\n?$/, '\n'), map }
}

function join(a, b) {
  const parts = (b.startsWith('/') ? b : `${a}/${b}`).split('/')
  const out = []
  for (const p of parts) {
    if (!p || p === '.') continue
    if (p === '..') out.pop()
    else out.push(p)
  }
  return '/' + out.join('/')
}
