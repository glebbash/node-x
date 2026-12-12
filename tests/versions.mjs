// Version suggestions after "npm:name@", against a fake registry:
// prefetch while you type, a short wait on a cold miss, and the disk cache.
//
//   NODE_X_BIN=path/to/node-x NODE_X_TSSERVER=path/to/typescript/lib/tsserver.js \
//   node tests/versions.mjs <tsdk lib dir>
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const tsdkLib = process.argv[2]
if (!tsdkLib || !process.env.NODE_X_BIN) {
  console.error('usage: NODE_X_BIN=... node tests/versions.mjs <tsdk lib dir>')
  process.exit(2)
}

// A registry with a few packages. "slowpkg" takes 2.5s to answer.
const docs = {
  ms: { latest: '2.1.3', versions: ['2.0.0', '2.1.1', '2.1.2', '2.1.3', '2.1.4-beta.0', '3.0.0-canary.1'], tags: { canary: '3.0.0-canary.1' } },
  fastpkg: { latest: '1.0.1', versions: ['1.0.0', '1.0.1'] },
  slowpkg: { latest: '0.2.0', versions: ['0.1.0', '0.2.0'], delay: 2500 },
  '@scope/thing': { latest: '4.5.6', versions: ['4.5.6'] },
}
const hits = {}
const registry = http.createServer((req, res) => {
  const name = decodeURIComponent(req.url.slice(1)).replace('%2f', '/')
  hits[name] = (hits[name] || 0) + 1
  // "brokenpkg": the connection drops, like being offline.
  if (name === 'brokenpkg') return req.socket.destroy()
  const doc = docs[name]
  if (!doc) {
    res.writeHead(404).end('{}')
    return
  }
  const body = JSON.stringify({
    name,
    'dist-tags': { latest: doc.latest, ...(doc.tags || {}) },
    versions: Object.fromEntries(doc.versions.map((v) => [v, { name, version: v }])),
  })
  setTimeout(() => res.writeHead(200, { 'content-type': 'application/json' }).end(body), doc.delay || 0)
})
await new Promise((r) => registry.listen(0, '127.0.0.1', r))

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-versions-'))
const cacheDir = path.join(dir, 'cache')
const env = { ...process.env, NODE_X_CACHE_DIR: cacheDir, npm_config_registry: `http://127.0.0.1:${registry.address().port}/` }
for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy', 'ALL_PROXY', 'all_proxy']) delete env[k]

const server = spawn(process.execPath, [path.join(tsdkLib, 'tsserver.js'), '--disableAutomaticTypingAcquisition'], {
  stdio: ['pipe', 'pipe', 'inherit'],
  env,
})
let buf = Buffer.alloc(0)
const waiters = new Map()
server.stdout.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk])
  for (;;) {
    const head = buf.indexOf('\r\n\r\n')
    if (head < 0) break
    const len = Number(/Content-Length: (\d+)/.exec(buf.subarray(0, head).toString())[1])
    if (buf.length < head + 4 + len) break
    const msg = JSON.parse(buf.subarray(head + 4, head + 4 + len).toString())
    buf = buf.subarray(head + 4 + len)
    if (msg.type === 'response' && waiters.has(msg.request_seq)) {
      waiters.get(msg.request_seq)(msg)
      waiters.delete(msg.request_seq)
    }
  }
})
let seq = 0
function request(command, args) {
  const s = ++seq
  server.stdin.write(JSON.stringify({ seq: s, type: 'request', command, arguments: args }) + '\n')
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout on ${command}`)), 60000)
    waiters.set(s, (m) => {
      clearTimeout(t)
      resolve(m)
    })
  })
}

let failed = 0
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failed++
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Writes and opens a script, returns the position right after the marker. */
async function script(name, body, marker, shebang = true) {
  const file = path.join(dir, name)
  const text = (shebang ? '#!/usr/bin/env -S node-x\n' : '') + body
  fs.writeFileSync(file, text)
  await request('open', { file })
  const i = text.indexOf(marker) + marker.length
  const lines = text.slice(0, i).split('\n')
  return { file, line: lines.length, offset: lines[lines.length - 1].length + 1 }
}
async function complete(at) {
  const t = Date.now()
  const r = await request('completionInfo', { ...at, triggerCharacter: '@' })
  return { ms: Date.now() - t, entries: (r.body && r.body.entries) || [], body: r.body }
}
const names = (entries) => entries.map((e) => e.name)
const versionsFile = (name) => path.join(cacheDir, 'versions', name.replace('/', '+') + '.json')

// 1. The name shows up, the diagnostics pass starts a fetch, and by the time
//    "@" is typed the list is already there.
{
  const at = await script('a.ts', 'import ms from "npm:ms@"\nconsole.log(ms)\n', 'npm:ms@')
  await request('semanticDiagnosticsSync', { file: at.file })
  for (let i = 0; i < 100 && !fs.existsSync(versionsFile('ms')); i++) await sleep(50)
  check(fs.existsSync(versionsFile('ms')), 'prefetch: fetched while the file was checked')
  const { entries, ms } = await complete(at)
  check(names(entries).join(' ') === '2.1.3 2.1.2 2.1.1 2.0.0 3.0.0-canary.1', `prefetch: latest first, then newest (${names(entries).join(' ')})`)
  check(entries[0] && entries[0].labelDetails && entries[0].labelDetails.description === 'latest', 'prefetch: latest is marked')
  check(ms < 300, `prefetch: answered from the cache in ${ms}ms`)
  check(hits.ms === 1, `prefetch: one registry request (${hits.ms})`)
  const span = entries[0] && entries[0].replacementSpan
  check(!!span && span.end && span.start.line === at.line && span.start.offset === at.offset, 'prefetch: replaces just the version')
}

// 2. Untagged prereleases show up once you type a "-".
{
  const at = await script('b.ts', 'import ms from "npm:ms@2.1.4-"\n', 'npm:ms@2.1.4-')
  const { entries } = await complete(at)
  check(names(entries).includes('2.1.4-beta.0'), 'prereleases: shown after "-"')
  check(hits.ms === 1, 'prereleases: no new request')
}

// 3. A cold miss on a quick registry still answers on the first try.
{
  const at = await script('c.ts', 'import f from "npm:fastpkg@"\n', 'npm:fastpkg@')
  const { entries } = await complete(at)
  check(names(entries).join(' ') === '1.0.1 1.0.0', `cold miss, quick registry: listed right away (${names(entries).join(' ')})`)
}

// 4. A cold miss on a slow registry gives up quickly, and the list is there
//    on the next try without a second request.
{
  const at = await script('d.ts', 'import s from "npm:slowpkg@"\n', 'npm:slowpkg@')
  const first = await complete(at)
  check(first.ms < 1500, `cold miss, slow registry: gave up after ${first.ms}ms`)
  check(!names(first.entries).includes('0.2.0'), 'cold miss, slow registry: nothing listed yet')
  await sleep(2500)
  const second = await complete(at)
  check(names(second.entries).join(' ') === '0.2.0 0.1.0', 'cold miss, slow registry: listed on the next try')
  check(hits.slowpkg === 1, `cold miss, slow registry: one registry request (${hits.slowpkg})`)
}

// 5. Version lists come from the disk cache: this package isn't on the
//    registry at all, only in the cache.
{
  fs.writeFileSync(
    versionsFile('diskonly'),
    JSON.stringify({ name: 'diskonly', fetched: Date.now(), missing: false, versions: ['9.9.9', '9.0.0'], tags: { latest: '9.9.9' } })
  )
  const at = await script('e.ts', 'import d from "npm:diskonly@"\n', 'npm:diskonly@')
  const { entries } = await complete(at)
  check(names(entries).join(' ') === '9.9.9 9.0.0', 'disk cache: read without asking the registry')
  check(!hits.diskonly, 'disk cache: registry not asked')
}

// 6. Scoped names, and nothing at all outside node-x scripts.
{
  const at = await script('f.ts', 'import t from "npm:@scope/thing@"\n', 'npm:@scope/thing@')
  const { entries } = await complete(at)
  check(names(entries).join(' ') === '4.5.6', 'scoped package listed')
  const plain = await script('plain.ts', 'import p from "npm:fastpkg@"\n', 'npm:fastpkg@', false)
  const r = await complete(plain)
  check(!names(r.entries).includes('1.0.1'), 'not a node-x script: no versions')
}

// 7. Pinned imports don't trigger fetches when a script is opened.
{
  const at = await script('g.ts', 'import f from "npm:pinned-only@1.0.0"\n', 'npm:')
  await request('semanticDiagnosticsSync', { file: at.file })
  await sleep(500)
  check(!hits['pinned-only'], 'pinned imports: no fetch on open')
}

// 8. An old list is shown straight away and refreshed in the background.
{
  fs.writeFileSync(
    versionsFile('ms'),
    JSON.stringify({ name: 'ms', fetched: 0, missing: false, versions: ['1.0.0'], tags: { latest: '1.0.0' } })
  )
  const at = await script('h.ts', 'import ms from "npm:ms@"\n', 'npm:ms@')
  const first = await complete(at)
  check(names(first.entries).join(' ') === '1.0.0' && first.ms < 300, 'expired list: shown right away')
  for (let i = 0; i < 100 && hits.ms < 2; i++) await sleep(50)
  await sleep(200)
  const second = await complete(at)
  check(hits.ms === 2 && names(second.entries)[0] === '2.1.3', 'expired list: refreshed in the background')
}

// 9. Offline (connection drops): the first completion waits its moment,
//    later ones don't wait again and don't ask again for a while.
{
  const at = await script('i.ts', 'import b from "npm:brokenpkg@"\n', 'npm:brokenpkg@')
  const first = await complete(at)
  check(first.ms < 1500, `offline: first try gave up after ${first.ms}ms`)
  for (let i = 0; i < 100 && (hits.brokenpkg || 0) < 2; i++) await sleep(50)
  await sleep(500)
  const asked = hits.brokenpkg
  const second = await complete(at)
  check(second.ms < 300, `offline: next try didn't wait (${second.ms}ms)`)
  await sleep(300)
  check(hits.brokenpkg === asked, `offline: not asked again right away (${asked} then ${hits.brokenpkg})`)
}

server.kill()
registry.close()
fs.rmSync(dir, { recursive: true, force: true })
process.exit(failed ? 1 : 0)
