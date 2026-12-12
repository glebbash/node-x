// node-x tsserver wrapper.
//
// The editor's `typescript.tsdk` setting points at this folder. We load the
// TypeScript node-x installed (the newest one that runs plugins, see
// src/typescript.rs), add the node-x plugin to its arguments and run it in
// this same process, so everything else is the stock tsserver. Until node-x
// has one, or with "editorTypescript": true in config.json, it's the
// editor's own TypeScript.
'use strict'

const fs = require('fs')
const path = require('path')

const root = path.join(__dirname, '..')
const configPath = path.join(root, 'config.json')
let config = {}
try {
  config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
} catch {}

const DAY = 24 * 60 * 60 * 1000

function nodeXTsserver() {
  const cacheDir = process.env.NODE_X_CACHE_DIR || config.cacheDir
  if (!cacheDir) return null
  let picked = null
  try {
    picked = JSON.parse(fs.readFileSync(path.join(cacheDir, 'typescript', 'editor.json'), 'utf8'))
  } catch {}
  const fresh = picked && Date.now() - (picked.checked || 0) < DAY
  const bin = process.env.NODE_X_BIN || config.nodeXBin
  if (!fresh && bin) {
    try {
      require('child_process')
        .spawn(bin, ['ts'], { detached: true, stdio: 'ignore', windowsHide: true })
        .on('error', () => {})
        .unref()
    } catch {}
  }
  return picked && picked.tsserver
}

const REL = path.join('extensions', 'node_modules', 'typescript', 'lib', 'tsserver.js')

function findRealTsserver() {
  const tried = []
  const ok = (p) => {
    if (!p) return false
    tried.push(p)
    try {
      return fs.statSync(p).isFile() && path.resolve(p) !== path.resolve(__filename)
    } catch {
      return false
    }
  }

  if (ok(process.env.NODE_X_TSSERVER)) return process.env.NODE_X_TSSERVER
  if (ok(config.tsserver)) return config.tsserver

  // Opt-in: a TypeScript installed in the project we were started in.
  if (config.workspaceTypescript) {
    let dir = process.cwd()
    for (;;) {
      const p = path.join(dir, 'node_modules', 'typescript', 'lib', 'tsserver.js')
      if (ok(p)) return p
      const up = path.dirname(dir)
      if (up === dir) break
      dir = up
    }
  }

  // The TypeScript node-x picked. Looked up again once a day in the
  // background; a new one is used from the next server start.
  if (!config.editorTypescript) {
    const p = nodeXTsserver()
    if (ok(p)) return p
  }

  // The editor that started us: walk up from its executable.
  let dir = path.dirname(process.execPath)
  for (let depth = 0; depth < 6; depth++) {
    // '' is the remote server layout (WSL / SSH): <server>/node next to <server>/extensions
    for (const base of ['resources/app', 'Resources/app', 'app', '']) {
      const p = path.join(dir, base, REL)
      if (ok(p)) return p
    }
    if (depth < 2) {
      // Windows keeps versions in hashed subfolders next to Code.exe.
      let entries = []
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true })
      } catch {}
      for (const e of entries) {
        if (!e.isDirectory()) continue
        const p = path.join(dir, e.name, 'resources', 'app', REL)
        if (ok(p)) return p
      }
    }
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }

  for (const p of config.tsserverCandidates || []) if (ok(p)) return p

  throw new Error(
    'node-x: could not find the editor\'s TypeScript server. Looked at:\n  ' +
      tried.join('\n  ') +
      '\nSet "tsserver" in ' + configPath + ' or the NODE_X_TSSERVER env var to a tsserver.js.'
  )
}

const real = findRealTsserver()
const PLUGIN = 'node-x-ts-plugin'
const argv = process.argv

function appendArg(flag, value, front) {
  const i = argv.indexOf(flag)
  if (i >= 0 && i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
    const parts = argv[i + 1].split(',').filter(Boolean)
    if (!parts.includes(value)) front ? parts.unshift(value) : parts.push(value)
    argv[i + 1] = parts.join(',')
  } else {
    argv.push(flag, value)
  }
}

appendArg('--globalPlugins', PLUGIN, false)
appendArg('--pluginProbeLocations', root, true)
process.env.NODE_X_TSSERVER_REAL = real

require(real)
