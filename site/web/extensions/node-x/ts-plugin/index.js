// node-x TypeScript server plugin, browser build for node-x web. A port of tsdk/node_modules/node-x-ts-plugin:
// "npm:name@version/sub" imports resolve to the packages node-x web installed for that pin set, and scripts
// with a node-x shebang get Node's types and node-x's compiler settings. The pin scan and hash are node-x's own
// Rust code (src/script.rs) compiled to wasm, so they can't drift from the CLI.
import { loadSync } from '../../core/script.js'

const READY = '.node-x-ok'
const NODE_TYPES = '24' // keep in sync with src/install.js

let core = null
const getCore = () => (core ??= loadSync(new URL('../../core/script.wasm', import.meta.url).href))

const BUILTIN = /^(node:|(assert|async_hooks|buffer|child_process|cluster|console|crypto|dgram|dns|events|fs|http|http2|https|module|net|os|path|perf_hooks|process|querystring|readline|stream|string_decoder|timers|tls|tty|url|util|v8|vm|worker_threads|zlib)(\/|$))/
const isBare = (s) => !/^(\.{1,2}(\/|$)|\/)/.test(s) && !/^[a-z][a-z0-9+.-]*:/i.test(s) && !BUILTIN.test(s)
const packageName = (s) => (s.startsWith('@') ? s.split('/').slice(0, 2).join('/') : s.split('/')[0])

/** "name@spec/sub" after npm: -> { name, sub } */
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
  const tail = rest.slice(nameEnd)
  const i = tail.indexOf('/')
  return { name: rest.slice(0, nameEnd), sub: i < 0 ? '' : tail.slice(i + 1) }
}

// Versions from the npm registry for completions after "npm:name@".
const versionsCache = new Map()
function registryVersions(name) {
  if (versionsCache.has(name)) return versionsCache.get(name)
  let data = null
  try {
    const xhr = new XMLHttpRequest()
    xhr.open('GET', 'https://registry.npmjs.org/' + name.replace('/', '%2f'), false)
    xhr.setRequestHeader('accept', 'application/vnd.npm.install-v1+json')
    xhr.send()
    if (xhr.status === 200) {
      const doc = JSON.parse(xhr.responseText)
      data = { versions: Object.keys(doc.versions || {}).reverse(), tags: doc['dist-tags'] || {} }
    }
  } catch {}
  versionsCache.set(name, data)
  return data
}
function versionContext(text, pos) {
  let i = pos - 1
  while (i >= 0 && text[i] !== '"' && text[i] !== "'" && text[i] !== '`' && text[i] !== '\n') i--
  if (i < 0 || text[i] === '\n') return null
  const m = /^npm:((?:@[A-Za-z0-9._~-]+\/)?[A-Za-z0-9._~-]+)@([A-Za-z0-9.+-]*)$/.exec(text.slice(i + 1, pos))
  if (!m) return null
  let end = pos
  while (end < text.length && /[A-Za-z0-9.+-]/.test(text[end])) end++
  return { name: m[1], typed: m[2], start: pos - m[2].length, end }
}
function pickVersions(data, typed) {
  const tagsOf = new Map()
  for (const [tag, v] of Object.entries(data.tags)) {
    if (!tagsOf.has(v)) tagsOf.set(v, [])
    tagsOf.get(v).push(tag)
  }
  const latest = data.tags.latest
  const all = typed.includes('-')
  const stable = data.versions.filter((v) => !v.includes('-') && v !== latest)
  const pre = data.versions.filter((v) => v.includes('-') && v !== latest && (all || tagsOf.has(v)))
  return { list: [...(latest ? [latest] : []), ...stable, ...pre], tagsOf }
}

export default function init(modules) {
  const ts = modules.typescript

  function create(info) {
    const project = info.project
    const host = info.languageServiceHost
    const ls = info.languageService
    const log = (m) => {
      try {
        project.projectService.logger.info('[node-x] ' + m)
      } catch {}
    }
    const exists = (p) => {
      try {
        return ts.sys.fileExists(p)
      } catch {
        return false
      }
    }
    // tsserver paths look like /scratch/ts-nul-authority/node-x-web/hello.ts, and installs sit in the workspace
    // folder's .node-x (tsserver won't read outside the workspace folder).
    const fsRoot = (f) => (/^\/[^/]+\/[^/]+\/[^/]+/.exec(f) || [''])[0]
    const nodeTypes = (f) => `${fsRoot(f)}/.node-x/types/node${NODE_TYPES}`


    // The web host's realpath sends any node_modules path to its own package store (and drops the empty
    // authority from paths with a dot folder), so keep paths in .node-x as they are.
    const ours = (p) => typeof p === 'string' && p.includes('/.node-x/')
    const realpathOf = (orig) => (p) => (ours(p) || !orig ? p : orig(p))
    const sysHost = Object.create(ts.sys)
    sysHost.realpath = realpathOf(ts.sys.realpath?.bind(ts.sys))
    if (host.realpath) host.realpath = realpathOf(host.realpath.bind(host))

    const cache = new Map()
    function fileData(fileName) {
      if (fileName.includes('/node_modules/') || /\.d\.[cm]?ts$/.test(fileName) || !/\.[cm]?[jt]sx?$/.test(fileName)) return null
      let version
      try {
        version = host.getScriptVersion(fileName)
      } catch {}
      const hit = cache.get(fileName)
      if (hit && hit.version === version) return hit.data
      let data = null
      try {
        const snap = host.getScriptSnapshot(fileName)
        const text = snap ? snap.getText(0, snap.getLength()) : ''
        if (text.includes('npm:') || text.startsWith('#!')) {
          const a = getCore().analyze(text)
          if (a.nodeX || a.pins.length) {
            const depsDir = a.hash ? `${fsRoot(fileName)}/.node-x/deps/${a.hash}` : null
            data = { ...a, depsDir, typesDir: depsDir && depsDir + '/types' }
          }
        }
      } catch (e) {
        log('reading ' + fileName + ': ' + e)
      }
      cache.set(fileName, { version, data })
      return data
    }

    // The installs happen in the extension host. Check for them now and then, and refresh when they land.
    const invalidated = new Set()
    const waiting = new Map()
    let poll = null
    function refresh() {
      try {
        project.markAsDirty()
        const svc = project.projectService
        if (svc.delayEnsureProjectForOpenFiles) svc.delayEnsureProjectForOpenFiles()
      } catch {}
    }
    function waitFor(marker, fileName) {
      if (!waiting.has(marker)) waiting.set(marker, new Set())
      waiting.get(marker).add(fileName)
      if (poll) return
      poll = setInterval(() => {
        let changed = false
        for (const [m, files] of waiting) {
          if (!exists(m)) continue
          for (const f of files) invalidated.add(f)
          waiting.delete(m)
          changed = true
        }
        if (changed) {
          log('packages appeared, refreshing')
          refresh()
        }
        if (!waiting.size) {
          clearInterval(poll)
          poll = null
        }
      }, 1000)
    }

    const isJs = (r) => r && /\.(c|m)?jsx?$/.test(r.extension || r.resolvedFileName)
    function resolveNpm(text, data, options, mode, containingFile) {
      if (!data.depsDir || data.error) return undefined
      const ready = exists(`${data.depsDir}/${READY}`)
      const typesReady = exists(`${data.typesDir}/${READY}`)
      if (!ready) waitFor(`${data.depsDir}/${READY}`, containingFile)
      else if (!typesReady) waitFor(`${data.typesDir}/${READY}`, containingFile)
      if (!ready) return undefined
      const { name, sub } = npmParts(text.slice(4))
      const bare = sub ? `${name}/${sub}` : name
      const at = (dir) => ts.resolveModuleName(bare, `${dir}/__node_x__.ts`, options, sysHost, undefined, undefined, mode).resolvedModule
      let r = at(data.depsDir)
      if ((!r || isJs(r)) && typesReady) r = at(data.typesDir) || r
      return r
    }

    const origResolve = host.resolveModuleNameLiterals
    if (origResolve) {
      host.resolveModuleNameLiterals = (literals, containingFile, redirected, options, containingSourceFile, ...rest) => {
        const res = origResolve.call(host, literals, containingFile, redirected, options, containingSourceFile, ...rest)
        invalidated.delete(containingFile)
        const data = fileData(containingFile)
        if (!data) return res
        return literals.map((lit, i) => {
          if (data.nodeX && isBare(lit.text)) return { resolvedModule: undefined, failedLookupLocations: [] }
          if (!lit.text.startsWith('npm:')) return res[i]
          let mode
          try {
            mode = ts.getModeForUsageLocation(containingSourceFile, lit, options)
          } catch {}
          const r = resolveNpm(lit.text, data, options, mode, containingFile)
          return r ? { resolvedModule: r, failedLookupLocations: [] } : res[i]
        })
      }
    }
    let tsInvalidated = host.hasInvalidatedResolutions
    const hasInvalidated = (p) => invalidated.has(p) || (tsInvalidated ? tsInvalidated.call(host, p) : false)
    try {
      Object.defineProperty(host, 'hasInvalidatedResolutions', {
        configurable: true,
        enumerable: true,
        get: () => hasInvalidated,
        set: (fn) => {
          tsInvalidated = fn
        },
      })
    } catch {
      host.hasInvalidatedResolutions = hasInvalidated
    }

    // node-x's settings for loose scripts: ESM, top-level await, .ts imports, Node's types.
    const origSettings = host.getCompilationSettings
    // The same object while nothing changed: TypeScript keys its resolution caches by the options object.
    let last = null
    host.getCompilationSettings = () => {
      const o = origSettings.call(host)
      let roots
      try {
        roots = project.getRootFiles()
      } catch {}
      // A project that's closing has no root files anymore (TypeScript still asks for its settings then).
      const nx = (roots ?? []).filter((f) => fileData(f)?.nodeX)
      if (!nx.length) return o
      // --web scripts are browser code: Node's types only when a Node script is in the project too.
      const node = nx.find((f) => !fileData(f).web)
      const typesDir = node && nodeTypes(node)
      const ready = !!node && exists(`${typesDir}/${READY}`)
      if (node && !ready) waitFor(`${typesDir}/${READY}`, node)
      if (last && last.o === o && last.typesDir === typesDir && last.ready === ready) return last.settings
      const settings = {
        ...o,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        target: ts.ScriptTarget.ESNext,
        moduleDetection: ts.ModuleDetectionKind ? ts.ModuleDetectionKind.Force : o.moduleDetection,
        allowImportingTsExtensions: true,
        noEmit: true,
        erasableSyntaxOnly: true,
        verbatimModuleSyntax: true,
        strict: true,
        typeRoots: ready ? [`${typesDir}/node_modules/@types`] : [],
        types: ready ? ['node'] : [],
      }
      last = { o, typesDir, ready, settings }
      return settings
    }

    const proxy = Object.create(null)
    for (const k of Object.keys(ls)) {
      const v = ls[k]
      proxy[k] = typeof v === 'function' ? (...a) => v.apply(ls, a) : v
    }
    const textOf = (f) => {
      const snap = host.getScriptSnapshot(f)
      return snap ? snap.getText(0, snap.getLength()) : ''
    }

    proxy.getSemanticDiagnostics = (fileName) => {
      let diags = ls.getSemanticDiagnostics(fileName)
      try {
        const data = fileData(fileName)
        if (!data) return diags
        const sf = ls.getProgram()?.getSourceFile(fileName)
        if (!sf) return diags
        const text = sf.text
        const add = []
        // The CLI's own complaint about a pin, on the pin.
        if (data.error) {
          const m = /"npm:([^"]+)"/.exec(data.error)
          let start = m ? text.indexOf('npm:' + m[1]) : -1
          if (start < 0) start = Math.max(0, text.indexOf('npm:'))
          const notExact = /isn't an exact version/.test(data.error)
          let msg = data.error
          if (notExact) {
            const [, name, spec] = /^"npm:(.+)@([^"@]+)"/.exec(data.error) || []
            const v = name && registryVersions(name)
            const exact = v && v.tags[spec]
            msg += exact ? `, like "npm:${name}@${exact}".` : '.'
          }
          add.push({ file: sf, start, length: m ? m[1].length + 4 : 4, category: ts.DiagnosticCategory.Error, code: 9101, source: 'node-x', messageText: msg })
        }
        if (data.nodeX) {
          const bareAt = new Set()
          const re = /(?:from\s*|import\s*\(\s*|import\s+)(['"])([^'"\n]+)\1/g
          for (const m of text.matchAll(re)) {
            const spec = m[2]
            if (!isBare(spec)) continue
            const start = m.index + m[0].length - spec.length - 1
            bareAt.add(start)
            add.push({
              file: sf, start, length: spec.length + 2, category: ts.DiagnosticCategory.Error, code: 9102, source: 'node-x',
              messageText: spec.startsWith('#')
                ? `"${spec}" needs a package.json, and node-x scripts don't use one. Import the file by its path.`
                : `node-x scripts don't load packages from a node_modules folder. Import it as "npm:${packageName(spec)}@<version>" so it's pinned for this script.`,
            })
          }
          diags = diags.filter((d) => !(d.code === 2307 && bareAt.has(d.start)))
        }
        return add.length ? [...diags, ...add] : diags
      } catch (e) {
        log('diagnostics: ' + e)
        return diags
      }
    }

    // TypeScript 5.9 and 6 crash expanding some hovers (the + button), for example on the module
    // name in `import chalk from 'npm:chalk@6.0.1'`. Fall back to the last level that works.
    proxy.getQuickInfoAtPosition = (fileName, position, maximumLength, verbosityLevel, ...rest) => {
      for (let level = verbosityLevel; ; level--) {
        try {
          const info = ls.getQuickInfoAtPosition(fileName, position, maximumLength, level, ...rest)
          if (info && level !== verbosityLevel) info.canIncreaseVerbosityLevel = false
          return info
        } catch (e) {
          if (!(level > 0)) throw e
          log(`hover at level ${level} failed, trying ${level - 1}: ${e}`)
        }
      }
    }

    proxy.getCompletionsAtPosition = (fileName, position, ...rest) => {
      try {
        const at = versionContext(textOf(fileName), position)
        const data = at && registryVersions(at.name)
        if (data && data.versions.length) {
          const { list, tagsOf } = pickVersions(data, at.typed)
          const replacementSpan = { start: at.start, length: at.end - at.start }
          return {
            isGlobalCompletion: false,
            isMemberCompletion: false,
            isNewIdentifierLocation: false,
            optionalReplacementSpan: replacementSpan,
            entries: list.map((v, i) => {
              const tags = tagsOf.get(v)
              const description = tags ? (tags.includes('latest') ? 'latest' : tags.slice(0, 2).join(', ')) : undefined
              return { name: v, kind: ts.ScriptElementKind.string, kindModifiers: '', sortText: String(i).padStart(6, '0'), replacementSpan, ...(description ? { labelDetails: { description } } : {}) }
            }),
          }
        }
      } catch (e) {
        log('completions: ' + e)
      }
      return ls.getCompletionsAtPosition(fileName, position, ...rest)
    }

    log('loaded for project ' + project.getProjectName())
    return proxy
  }

  return { create }
}
