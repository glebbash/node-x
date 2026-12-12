// node-x check: typechecks node-x scripts the way the editor plugin sees
// them. Run by the binary as `node check.cjs <typescript dir> <plugin.js>`
// with a JSON list of scripts on stdin:
//   [{ file, depsDir, typesDir, nodeTypes }]
// The settings and node-x diagnostics mirror
// tsdk/node_modules/node-x-ts-plugin/index.js, keep both in sync.
'use strict'

const fs = require('fs')
const path = require('path')

const READY = '.node-x-ok'
const [tsDir, pluginPath] = process.argv.slice(2)
const ts = require(path.join(tsDir, 'lib', 'typescript.js'))
const P = require(pluginPath)._internal
const color = process.env.NODE_X_COLOR === '1'

const scripts = JSON.parse(fs.readFileSync(0, 'utf8'))
const isRelative = (spec) => /^\.{1,2}\//.test(spec)
const canonical = (f) => (ts.sys.useCaseSensitiveFileNames ? path.resolve(f) : path.resolve(f).toLowerCase())

function options(nodeTypes) {
  const typeRoots = nodeTypes ? [nodeTypes] : []
  return {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    target: ts.ScriptTarget.ESNext,
    moduleDetection: ts.ModuleDetectionKind.Force,
    allowImportingTsExtensions: true,
    allowJs: true,
    checkJs: false,
    noEmit: true,
    // What VS Code gives a loose file by default (implicitProjectConfig).
    strictNullChecks: true,
    strictFunctionTypes: true,
    skipLibCheck: true,
    erasableSyntaxOnly: true,
    verbatimModuleSyntax: true,
    typeRoots,
    types: typeRoots.length ? ['node'] : [],
  }
}

// Every module specifier in a file: import/export from, import types,
// import x = require(), import() and require().
function specifiers(sf) {
  const found = []
  const visit = (node) => {
    if (ts.isStringLiteralLike(node)) {
      const p = node.parent
      const isSpecifier =
        (p && (ts.isImportDeclaration(p) || ts.isExportDeclaration(p)) && p.moduleSpecifier === node) ||
        (p && ts.isLiteralTypeNode(p) && p.parent && ts.isImportTypeNode(p.parent)) ||
        (p && ts.isExternalModuleReference(p)) ||
        (p &&
          ts.isCallExpression(p) &&
          p.arguments[0] === node &&
          (p.expression.kind === ts.SyntaxKind.ImportKeyword ||
            (ts.isIdentifier(p.expression) && p.expression.text === 'require')))
      if (isSpecifier) found.push(node)
    }
    ts.forEachChild(node, visit)
  }
  visit(sf)
  return found
}

function check(group) {
  const opts = options(group[0].nodeTypes)
  const host = ts.createCompilerHost(opts)
  const entries = new Map(group.map((s) => [canonical(s.file), s]))
  const helpers = new Map() // canonical helper -> entry file
  const isJs = (r) => r && /\.(c|m)?jsx?$/.test(r.extension || r.resolvedFileName)

  function resolveNpm(text, data, mode) {
    const p = P.parseSpecifier(text.slice(4))
    if (!p || !data.depsDir || !fs.existsSync(path.join(data.depsDir, READY))) return undefined
    const bare = p.sub ? `${p.name}/${p.sub}` : p.name
    const at = (dir) =>
      ts.resolveModuleName(bare, path.join(dir, '__node_x__.ts'), opts, host, undefined, undefined, mode).resolvedModule
    let r = at(data.depsDir)
    if ((!r || isJs(r)) && data.typesDir && fs.existsSync(path.join(data.typesDir, READY))) r = at(data.typesDir) || r
    return r
  }

  host.resolveModuleNameLiterals = (literals, containingFile, redirected, options, containingSourceFile) => {
    const key = canonical(containingFile)
    const entry = entries.get(key)
    const owner = entry || entries.get(helpers.get(key))
    return literals.map((lit) => {
      const text = lit.text
      let mode
      try {
        mode = ts.getModeForUsageLocation(containingSourceFile, lit, options)
      } catch {}
      if (owner && P.isBare(text)) return { resolvedModule: undefined, failedLookupLocations: [] }
      if (text.startsWith('npm:')) {
        const r = entry && resolveNpm(text, entry, mode)
        return { resolvedModule: r, failedLookupLocations: [] }
      }
      const res = ts.resolveModuleName(text, containingFile, options, host, undefined, redirected, mode)
      const found = res.resolvedModule
      if (owner && isRelative(text) && found && !found.isExternalLibraryImport)
        helpers.set(canonical(found.resolvedFileName), canonical(owner.file))
      return res
    })
  }

  const program = ts.createProgram({ rootNames: group.map((s) => s.file), options: opts, host })
  const ours = (sf) => {
    const k = canonical(sf.fileName)
    return entries.has(k) || helpers.has(k)
  }
  const out = [...program.getOptionsDiagnostics(), ...program.getGlobalDiagnostics()]
  for (const sf of program.getSourceFiles()) {
    if (!ours(sf)) continue
    let diags = [...program.getSyntacticDiagnostics(sf), ...program.getSemanticDiagnostics(sf)]
    const entry = entries.get(canonical(sf.fileName))
    const add = []
    const replaced = new Set()
    for (const n of specifiers(sf)) {
      const spec = n.text
      const start = n.getStart(sf)
      const span = { file: sf, start, length: n.getWidth(sf), category: ts.DiagnosticCategory.Error, source: 'node-x' }
      if (spec.startsWith('npm:') && !entry) {
        replaced.add(start)
        const name = path.basename(helpers.get(canonical(sf.fileName)) || '')
        add.push({
          ...span,
          code: 9100,
          messageText: `npm: imports only work in the script you run (${name}). Move it there, or give the project a package.json.`,
        })
      } else if (P.isBare(spec)) {
        replaced.add(start)
        add.push({
          ...span,
          code: 9102,
          messageText: spec.startsWith('#')
            ? `"${spec}" needs a package.json, and node-x scripts don't use one. Import the file by its path.`
            : `node-x scripts don't load packages from a node_modules folder. Import it as "npm:${spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]}@<version>" so it's pinned for this script.`,
        })
      } else if (isRelative(spec)) {
        const exact = P.exactName(spec, sf.fileName, (f) => ts.sys.fileExists(f))
        if (exact)
          add.push({
            ...span,
            code: 9103,
            messageText: `Node loads exactly the file you name, and there's no "${spec}". Write "${exact}".`,
          })
      }
    }
    diags = diags.filter((d) => !(d.code === 2307 && replaced.has(d.start)))
    out.push(...diags, ...add)
  }
  return out
}

// Scripts share a program when they share Node's types.
const groups = new Map()
for (const s of scripts) {
  const k = s.nodeTypes || ''
  if (!groups.has(k)) groups.set(k, [])
  groups.get(k).push(s)
}
let all = []
for (const g of groups.values()) all = all.concat(check(g))
all = ts.sortAndDeduplicateDiagnostics(all).slice()

const errors = all.filter((d) => d.category === ts.DiagnosticCategory.Error)
const formatHost = {
  getCanonicalFileName: (f) => f,
  getCurrentDirectory: () => process.cwd(),
  getNewLine: () => '\n',
}
if (all.length) {
  const text = color
    ? ts.formatDiagnosticsWithColorAndContext(all, formatHost)
    : ts.formatDiagnostics(all, formatHost)
  process.stdout.write(text.endsWith('\n') ? text : text + '\n')
}
const files = new Set(errors.filter((d) => d.file).map((d) => d.file.fileName))
const n = scripts.length
if (errors.length) {
  console.error(
    `node-x: ${errors.length} error${errors.length === 1 ? '' : 's'} in ${files.size} file${files.size === 1 ? '' : 's'} (TypeScript ${ts.version}, ${n} script${n === 1 ? '' : 's'})`
  )
  process.exit(1)
}
console.error(`node-x: ${n} script${n === 1 ? '' : 's'} checked, no errors (TypeScript ${ts.version})`)
