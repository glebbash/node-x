// node-x runtime hook. Loaded with `node --import`, it maps
// "npm:name@version/sub/path" to "name/sub/path" resolved from the hidden
// project node-x installed the script's pins into (NODE_X_DEPS).
import module from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const deps = process.env.NODE_X_DEPS
const depsPkg = path.join(deps, 'package.json')
const parentURL = pathToFileURL(depsPkg).href
const depsRequire = createRequire(depsPkg)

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

if (typeof module.registerHooks === 'function') {
  // Node 22.15+ / 23.5+: one sync hook covers import and require.
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (!isNpm(specifier)) return nextResolve(specifier, context)
      const bare = strip(specifier)
      if (context.conditions?.includes('require')) {
        // require(): CJS resolution ignores parentURL, so resolve it ourselves.
        return { url: pathToFileURL(depsRequire.resolve(bare)).href, shortCircuit: true }
      }
      return nextResolve(bare, { ...context, parentURL })
    },
  })
} else {
  // Older Node: async loader hook for import, patched resolver for require.
  const code = `
    ${strip.toString()}
    export async function resolve(specifier, context, nextResolve) {
      if (specifier.startsWith('npm:')) return nextResolve(strip(specifier), { ...context, parentURL: ${JSON.stringify(parentURL)} })
      return nextResolve(specifier, context)
    }`
  module.register('data:text/javascript,' + encodeURIComponent(code))
  const Module = module.Module ?? module
  const original = Module._resolveFilename
  const fakeParent = { id: depsPkg, filename: depsPkg, paths: Module._nodeModulePaths(deps) }
  Module._resolveFilename = function (request, parent, isMain, options) {
    if (isNpm(request)) return original.call(this, strip(request), fakeParent, isMain, options)
    return original.call(this, request, parent, isMain, options)
  }
}
