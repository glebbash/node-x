// Runs a script: checks it with node-x's own rules (the wasm core), installs its pins, bundles it and starts it
// in a fresh worker with node-x web's Node runtime.
import { ROOT, DEPS_ROOT } from './fs.js'
import { ensureDeps, ensureNodeTypes, versions, pick } from './install.js'
import { bundle } from './bundle.js'

const dim = (s) => `\x1b[2m${s}\x1b[22m`
let runtimeURL = null
export function setRuntime(code) {
  runtimeURL = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }))
}

/** The binary's hint for a pin that isn't exact: the version that range or tag means today. */
async function exactHint(name, spec) {
  try {
    const all = await versions(name)
    const v = pick({ 'dist-tags': all.tags, versions: Object.fromEntries(all.versions.map((x) => [x, 1])) }, spec)
    return v ? `, like "npm:${name}@${v}"` : ` (see \`node-x versions ${name}\`)`
  } catch {
    return ` (see \`node-x versions ${name}\`)`
  }
}

/**
 * Prepares a script the way `node-x <script>` does. `mode` is "node-x" (npm: imports installed) or "node" (plain
 * Node: npm: imports fail like they would). Returns { code, map } or null after printing what went wrong.
 */
export async function prepare({ fs, core, file, mode, platform = 'node', term }) {
  const bytes = fs.read(file)
  if (!bytes) {
    term.err(`${mode}: can't read ${rel(file)}: no such file\n`)
    return null
  }
  const source = new TextDecoder().decode(bytes)
  const info = core.analyze(source)
  let depsDir = null
  if (mode === 'node-x') {
    if (info.error) {
      const m = /^"npm:(.+)@([^"@]+)" isn't an exact version/.exec(info.error)
      term.err(`node-x: ${rel(file)}: ${info.error}${m ? await exactHint(m[1], m[2]) : ''}\n`)
      return null
    }
    if (info.pins.length) {
      try {
        depsDir = await ensureDeps(fs, info.pins, info.hash, (msg) => term.err(dim(`node-x: ${msg}`) + '\n'))
      } catch (e) {
        term.err(`node-x: ${e.message}\n`)
        return null
      }
    }
    // The editor's Node types, in the background.
    ensureNodeTypes(fs).catch(() => {})
  } else if (info.pins.length) {
    const [p] = info.pins
    term.err(
      `Error [ERR_UNSUPPORTED_ESM_URL_SCHEME]: Only URLs with a scheme in: file, data, and node are supported by the default ESM loader. Received protocol 'npm:'\n` +
        dim(`(plain node doesn't know npm:${p.name}@${p.spec}. Add -x to the shebang: #!/usr/bin/env -S node-x)`) +
        '\n',
    )
    return null
  }
  // node-x scripts the entry imports by path get their own pins, installed when the bundler gets to them.
  // undefined: not a node-x script.
  const scripts = new Map()
  const depsFor = (path) => {
    if (!scripts.has(path)) scripts.set(path, scriptDeps(path))
    return scripts.get(path)
  }
  const scriptDeps = async (path) => {
    if (mode !== 'node-x') return undefined
    const bytes = fs.read(path)
    const sub = bytes ? core.analyze(new TextDecoder().decode(bytes)) : null
    if (!sub?.nodeX) return undefined
    if (sub.error) return { error: `${rel(path)}: ${sub.error}` }
    if (!sub.pins.length) return { dir: null }
    try {
      return { dir: await ensureDeps(fs, sub.pins, sub.hash, (msg) => term.err(dim(`node-x: ${msg}`) + '\n')) }
    } catch (e) {
      return { error: e.message }
    }
  }
  const out = await bundle({ fs, entry: file, depsDir, depsFor, platform, cwd: platform === 'node' ? term.cwd : ROOT })
  if (out.errors) {
    for (const e of out.errors) term.err((mode === 'node-x' && !/^\S+:\d+:\d+: /.test(e) ? 'node-x: ' : '') + e + '\n')
    return null
  }
  return { ...out, info }
}

/** Starts the bundle in a worker. Resolves with the exit code. */
export function start({ fs, code, map, file, args, term }) {
  return new Promise((resolve) => {
    // A classic worker: the web extension host wraps nested workers with importScripts.
    const worker = new Worker(runtimeURL, { name: 'node-x script' })
    const files = [], dirs = []
    for (const [p, e] of fs.entries) {
      if (p === DEPS_ROOT || p.startsWith(DEPS_ROOT + '/')) continue
      if (e.type === 2) dirs.push(p)
      else files.push([p, e.data])
    }
    let done = false
    const finish = (codeOut) => {
      if (done) return
      done = true
      worker.terminate()
      term.detach()
      resolve(codeOut)
    }
    term.attach({
      input: (data) => worker.postMessage({ t: 'stdin', data }),
      end: () => worker.postMessage({ t: 'stdin-end' }),
      interrupt: () => {
        worker.postMessage({ t: 'signal', name: 'SIGINT' })
        // Gone if it doesn't handle it within a moment.
        setTimeout(() => {
          if (!done) {
            term.out('^C\n')
            finish(130)
          }
        }, 300)
      },
      resize: (columns, rows) => worker.postMessage({ t: 'resize', columns, rows }),
    })
    worker.onmessage = (ev) => {
      const m = ev.data
      switch (m.t) {
        case 'ready':
          worker.postMessage({
            t: 'run',
            code,
            map,
            files,
            dirs,
            entry: rel(file),
            argv: [file, ...args],
            cwd: term.cwd,
            env: { HOME: ROOT, USER: 'world', TERM: 'xterm-256color', COLORTERM: 'truecolor', FORCE_COLOR: '3', PWD: term.cwd, NODE_X: '1' },
            columns: term.columns,
            rows: term.rows,
          })
          break
        case 'out':
          term[m.fd === 2 ? 'err' : 'out'](m.data)
          break
        case 'stdin':
          if ('want' in m) term.wantInput(m.want)
          if ('raw' in m) term.rawInput(m.raw)
          break
        case 'fs':
          if (m.op === 'write') fs.write(m.path, m.data)
          else if (m.op === 'rm') fs.remove(m.path)
          else if (m.op === 'mkdir') fs.mkdir(m.path)
          else if (m.op === 'mv') fs.move(m.path, m.to)
          break
        case 'exit':
          finish(m.code)
          break
      }
    }
    worker.onerror = (e) => {
      e.preventDefault?.()
      term.err(`node-x web's runtime failed: ${e.message ?? e}\n`)
      finish(1)
    }
  })
}

export const rel = (p) => (p === ROOT ? '~' : p.startsWith(ROOT + '/') ? p.slice(ROOT.length + 1) : p)
