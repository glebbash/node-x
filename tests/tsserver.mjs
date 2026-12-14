// Drives a real tsserver through the node-x wrapper and checks that npm:
// imports in node-x scripts get types, and that other files are left alone.
//
//   NODE_X_TSSERVER=path/to/typescript/lib/tsserver.js \
//   node tests/tsserver.mjs <tsdk lib dir> <script>...
//
// Run `node-x cache <script>` first.
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const [tsdkLib, ...scripts] = process.argv.slice(2)
if (!tsdkLib || !scripts.length) {
  console.error('usage: node tests/tsserver.mjs <tsdk lib dir> <script>...')
  process.exit(2)
}

const server = spawn(process.execPath, [path.join(tsdkLib, 'tsserver.js'), '--disableAutomaticTypingAcquisition'], {
  stdio: ['pipe', 'pipe', 'inherit'],
})
let buf = ''
const waiters = new Map()
server.stdout.setEncoding('utf8')
server.stdout.on('data', (chunk) => {
  buf += chunk
  for (;;) {
    const m = buf.match(/^Content-Length: (\d+)\r\n\r\n/)
    if (!m) break
    const start = m[0].length
    const len = Number(m[1])
    if (Buffer.byteLength(buf.slice(start)) < len) break
    // Content-Length counts bytes; slice by bytes.
    const bytes = Buffer.from(buf.slice(start))
    const body = bytes.subarray(0, len).toString()
    buf = bytes.subarray(len).toString()
    const msg = JSON.parse(body)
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

// Older tsservers don't answer "open", so don't wait for it. Requests are
// handled in order, so the next one sees the file open.
function notify(command, args) {
  server.stdin.write(JSON.stringify({ seq: ++seq, type: 'request', command, arguments: args }) + '\n')
}

let failed = 0
const check = (ok, what) => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`)
  if (!ok) failed++
}

function posOf(text, needle) {
  const i = text.indexOf(needle)
  if (i < 0) throw new Error(`no ${needle}`)
  const before = text.slice(0, i).split('\n')
  return { line: before.length, offset: before[before.length - 1].length + 1 }
}

const plain = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nx-ts-')), 'plain.ts')
fs.writeFileSync(plain, 'import chalk from "npm:chalk@5.4.1"\nconsole.log(chalk)\n')

for (const s of [...scripts, plain]) {
  const file = path.resolve(s)
  const text = fs.readFileSync(file, 'utf8')
  notify('open', { file })
  const diag = await request('semanticDiagnosticsSync', { file })
  const msgs = diag.body.map((d) => `${d.code}: ${d.text}`)
  if (file === plain) {
    check(msgs.some((m) => m.startsWith('2307')), `${path.basename(file)}: not a node-x script, npm: import left unresolved`)
    continue
  }
  check(msgs.length === 0, `${path.basename(file)}: no type errors${msgs.length ? '\n    ' + msgs.join('\n    ') : ''}`)
  const imports = [...text.matchAll(/from ["'](npm:[^"']+)["']/g)].map((m) => m[1])
  for (const spec of imports) {
    const def = await request('definition', { file, ...posOf(text, spec) })
    const target = def.body && def.body[0] && def.body[0].file
    check(!!target && target.includes(`${path.sep}deps${path.sep}`), `${path.basename(file)}: ${spec} -> ${target}`)
  }
}

// Types really come from the pinned packages: a wrong use is an error.
const typed = scripts.map((s) => path.resolve(s)).find((f) => fs.readFileSync(f, 'utf8').includes('npm:zod@'))
if (typed) {
  const bad = path.join(path.dirname(plain), 'bad.ts')
  fs.writeFileSync(bad, fs.readFileSync(typed, 'utf8') + '\nconst wrong: number = Query.parse({}).name\n')
  notify('open', { file: bad })
  const diag = await request('semanticDiagnosticsSync', { file: bad })
  check(diag.body.some((d) => d.code === 2322), 'zod types are real: string into number is an error')
}

async function waitForDiags(file, ok, ms = 60000) {
  const until = Date.now() + ms
  let diag
  for (;;) {
    diag = await request('semanticDiagnosticsSync', { file })
    if (ok(diag.body) || Date.now() > until) return diag.body
    await new Promise((r) => setTimeout(r, 500))
  }
}
const describe = (diags) => diags.map((d) => `\n    ${d.code}: ${d.text}`).join('')

// Writing a script: the plugin fetches the shebang's Node types and the pins
// in the background, then again after a version changes. No run, no reload.
if (process.env.NODE_X_BIN) {
  const { createRequire } = await import('node:module')
  const plugin = createRequire(import.meta.url)(path.resolve(tsdkLib, '..', 'node_modules', 'node-x-ts-plugin'))._internal
  const cacheRoot = plugin.cacheRoot(JSON.parse(fs.readFileSync(path.resolve(tsdkLib, '..', 'config.json'), 'utf8')))
  const major = process.versions.node.split('.')[0]
  const file = path.join(path.dirname(plain), 'editor.ts')
  const src = `#!/usr/bin/env -S node-x --node=${major}\nimport ms from "npm:ms@2.1.1"\nconst n: number = ms("1h")\nconsole.log(n, process.argv.length)\n`
  fs.writeFileSync(file, src)
  const depsOf = (text) => path.join(cacheRoot, 'deps', plugin.pinsHash(plugin.scanPins(text)))
  fs.rmSync(depsOf(src), { recursive: true, force: true })
  fs.rmSync(path.join(cacheRoot, 'types', 'for-' + plugin.nodeKey(major)), { force: true })
  notify('open', { file })
  let diags = (await request('semanticDiagnosticsSync', { file })).body
  check(diags.some((d) => d.code === 2307), 'editor.ts: npm: import unresolved right after opening')
  diags = await waitForDiags(file, (b) => b.length === 0)
  check(diags.length === 0, 'editor.ts: import and process typed once the background fetch is done' + describe(diags))

  const next = src.replace('ms@2.1.1', 'ms@2.1.2')
  fs.rmSync(depsOf(next), { recursive: true, force: true })
  const at = posOf(src, '2.1.1')
  notify('change', { file, line: at.line, offset: at.offset, endLine: at.line, endOffset: at.offset + 5, insertString: '2.1.2' })
  diags = await waitForDiags(file, (b) => b.length === 0)
  check(fs.existsSync(path.join(depsOf(next), '.node-x-ok')), 'editor.ts: the new version got cached in the background')
  check(diags.length === 0, 'editor.ts: still no errors after changing the version' + describe(diags))
}

// Deps that show up after the file is open get picked up without a reload.
if (process.env.NODE_X_BIN) {
  const late = path.join(path.dirname(plain), 'late.ts')
  const src = '#!/usr/bin/env -S node-x\nimport ms from "npm:ms@2.1.1"\nconst n: number = ms("1h")\nconsole.log(n)\n'
  fs.writeFileSync(late, src)
  // Start from nothing for this pin set.
  const { createRequire } = await import('node:module')
  const plugin = createRequire(import.meta.url)(path.resolve(tsdkLib, '..', 'node_modules', 'node-x-ts-plugin'))._internal
  const cacheRoot = plugin.cacheRoot(JSON.parse(fs.readFileSync(path.resolve(tsdkLib, '..', 'config.json'), 'utf8')))
  fs.rmSync(path.join(cacheRoot, 'deps', plugin.pinsHash(plugin.scanPins(src))), { recursive: true, force: true })
  notify('open', { file: late })
  let diag = await request('semanticDiagnosticsSync', { file: late })
  check(diag.body.some((d) => d.code === 2307), 'late.ts: unresolved before node-x cache')
  const { execFileSync } = await import('node:child_process')
  execFileSync(process.env.NODE_X_BIN, ['cache', late], { stdio: 'ignore' })
  await new Promise((r) => setTimeout(r, 4500))
  diag = await request('semanticDiagnosticsSync', { file: late })
  check(diag.body.length === 0, 'late.ts: resolved after node-x cache' + diag.body.map((d) => '\n    ' + d.text).join(''))
}

// A plain run installs the deps but not the editor types. The import still
// resolves without a reload.
if (process.env.NODE_X_BIN) {
  const run = path.join(path.dirname(plain), 'late-run.ts')
  const src = '#!/usr/bin/env -S node-x\nimport slugify from "npm:slugify@1.6.5"\nconst s: string = slugify("a b")\nconsole.log(s)\n'
  fs.writeFileSync(run, src)
  const { createRequire } = await import('node:module')
  const plugin = createRequire(import.meta.url)(path.resolve(tsdkLib, '..', 'node_modules', 'node-x-ts-plugin'))._internal
  const cacheRoot = plugin.cacheRoot(JSON.parse(fs.readFileSync(path.resolve(tsdkLib, '..', 'config.json'), 'utf8')))
  fs.rmSync(path.join(cacheRoot, 'deps', plugin.pinsHash(plugin.scanPins(src))), { recursive: true, force: true })
  notify('open', { file: run })
  let diag = await request('semanticDiagnosticsSync', { file: run })
  check(diag.body.some((d) => d.code === 2307), 'late-run.ts: unresolved before the first run')
  const { execFileSync } = await import('node:child_process')
  execFileSync(process.env.NODE_X_BIN, [run], { stdio: 'ignore' })
  await new Promise((r) => setTimeout(r, 4500))
  diag = await request('semanticDiagnosticsSync', { file: run })
  check(!diag.body.some((d) => d.code === 2307), 'late-run.ts: resolved after a plain run' + diag.body.map((d) => '\n    ' + d.text).join(''))
}

// Expanding the hover on some module names crashes TypeScript 5.9 and 6
// (chalk's is one). The plugin falls back to a smaller hover instead.
if (process.env.NODE_X_BIN) {
  const file = path.join(path.dirname(plain), 'hover.ts')
  const src = '#!/usr/bin/env -S node-x\nimport chalk from "npm:chalk@6.0.1"\nconsole.log(chalk.green("hi"))\n'
  fs.writeFileSync(file, src)
  const { execFileSync } = await import('node:child_process')
  execFileSync(process.env.NODE_X_BIN, ['cache', file], { stdio: 'ignore' })
  notify('open', { file })
  await request('semanticDiagnosticsSync', { file })
  const at = posOf(src, 'npm:chalk')
  for (const verbosityLevel of [0, 1, 2]) {
    const quick = await request('quickinfo', { file, ...at, verbosityLevel })
    check(quick.success && !!quick.body, `hover.ts: hover on the chalk import at level ${verbosityLevel}` + (quick.success ? '' : ': ' + String(quick.message).split('\n')[0]))
  }
}

// A plain helper (no node-x shebang) that a node-x script imports can't have npm: imports of its own.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-helper-'))
  const entry = path.join(dir, 'main.ts')
  const helper = path.join(dir, 'helper.ts')
  fs.writeFileSync(entry, '#!/usr/bin/env -S node-x\nimport { hi } from "./helper.ts"\nconsole.log(hi)\n')
  fs.writeFileSync(helper, 'import ms from "npm:ms@2.1.1"\nexport const hi: number = ms("1h")\n')
  notify('open', { file: entry })
  notify('open', { file: helper })
  const diag = await request('semanticDiagnosticsSync', { file: helper })
  const ours = diag.body.filter((d) => d.code === 9100)
  check(ours.length === 1 && /only work in node-x scripts.*move the import into main\.ts/.test(ours[0].text), 'helper.ts: npm: import flagged by node-x')
  check(!diag.body.some((d) => d.code === 2307), 'helper.ts: no "Cannot find module" on top of it')
}

// A node-x script imported by path has its own pins (same ones as hello.ts,
// which is cached), resolved from its own deps.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-multi-'))
  const entry = path.join(dir, 'main.ts')
  const step = path.join(dir, 'step', 'build.ts')
  fs.mkdirSync(path.dirname(step))
  fs.writeFileSync(entry, '#!/usr/bin/env -S node-x\nconst { paint } = await import("./step/build.ts")\nconst s: string = paint("x")\nconsole.log(s)\n')
  fs.writeFileSync(step, '#!/usr/bin/env -S node-x\nimport pc from "npm:picocolors@1.1.1"\nexport const paint = (s: string): string => pc.green(s)\nconst n: number = pc.green("x")\n')
  notify('open', { file: entry })
  notify('open', { file: step })
  const main = (await request('semanticDiagnosticsSync', { file: entry })).body
  check(!main.length, 'main.ts: imports a node-x script without errors')
  const codes = (await request('semanticDiagnosticsSync', { file: step })).body.map((d) => d.code)
  check(!codes.includes(2307) && !codes.includes(9100), 'step/build.ts: its own npm: import resolves')
  check(codes.includes(2322), 'step/build.ts: and has types (a string into a number is flagged)')
}

// What Node's type stripping can't run is an error in the editor too.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-strip-'))
  const file = path.join(dir, 'strip.ts')
  fs.writeFileSync(path.join(dir, 'shape.ts'), 'export interface Shape { a: number }\n')
  fs.writeFileSync(
    file,
    '#!/usr/bin/env -S node-x\nenum Color { Red }\nimport { Shape } from "./shape.ts"\nconst s: Shape = { a: Color.Red }\nconsole.log(s)\n'
  )
  notify('open', { file })
  const codes = (await request('semanticDiagnosticsSync', { file })).body.map((d) => d.code)
  // erasableSyntaxOnly is TypeScript 5.8+.
  const [maj, min] = (await request('status', {})).body.version.split('.').map(Number)
  if (maj > 5 || (maj === 5 && min >= 8)) check(codes.includes(1294), 'strip.ts: enum is flagged (erasableSyntaxOnly)')
  check(codes.includes(1484), 'strip.ts: a type imported without `type` is flagged (verbatimModuleSyntax)')
}

// node-x scripts don't load packages from a node_modules folder nearby, and
// Node wants a helper's exact file name. Both are errors in the editor.
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nx-near-'))
  fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"near"}\n')
  fs.mkdirSync(path.join(dir, 'node_modules', 'chalk'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'node_modules', 'chalk', 'package.json'), '{"name":"chalk","types":"index.d.ts"}\n')
  fs.writeFileSync(path.join(dir, 'node_modules', 'chalk', 'index.d.ts'), 'export default function blue(s: string): string\n')
  const major = process.versions.node.split('.')[0]
  const entry = path.join(dir, 'hello.ts')
  const helper = path.join(dir, 'some-dep.ts')
  const loose = path.join(dir, 'loose.ts')
  fs.writeFileSync(
    entry,
    `#!/usr/bin/env -S node-x --node=${major}\nimport chalk from 'chalk'\nimport { ayo } from './some-dep'\nimport { join } from 'node:path'\nconsole.log(chalk(ayo()), join('a'))\n`
  )
  fs.writeFileSync(helper, "import chalk from 'chalk'\nexport const ayo = (): string => chalk('hi')\n")
  fs.writeFileSync(loose, "import chalk from 'chalk'\nexport const x: string = chalk('hi')\n")
  for (const f of [entry, helper, loose]) notify('open', { file: f })
  let diags = await waitForDiags(entry, (b) => !b.some((d) => d.code === 2307), process.env.NODE_X_BIN ? 60000 : 0)
  const bare = diags.filter((d) => d.code === 9102)
  check(bare.length === 1 && bare[0].text.includes('"npm:chalk@<version>"'), 'hello.ts: chalk from node_modules nearby is flagged' + describe(diags))
  const ext = diags.filter((d) => d.code === 9103)
  check(ext.length === 1 && ext[0].text.includes('"./some-dep.ts"'), 'hello.ts: "./some-dep" asks for "./some-dep.ts"' + describe(diags))
  if (process.env.NODE_X_BIN) check(!diags.some((d) => d.code === 2307), 'hello.ts: node:path still typed, no "Cannot find module"' + describe(diags))
  diags = (await request('semanticDiagnosticsSync', { file: helper })).body
  check(diags.some((d) => d.code === 9102), 'some-dep.ts: a helper gets the same check' + describe(diags))
  diags = (await request('semanticDiagnosticsSync', { file: loose })).body
  check(diags.length === 0, 'loose.ts: a file node-x never runs keeps its node_modules' + describe(diags))
}

// --web scripts get no Node types, the same rule as src/script.rs.
{
  const { createRequire } = await import('node:module')
  const plugin = createRequire(import.meta.url)(path.resolve(tsdkLib, '..', 'node_modules', 'node-x-ts-plugin'))._internal
  check(plugin.isWebScript('#!/usr/bin/env -S node-x --node 24 --web\n'), 'isWebScript: --web after --node <range>')
  check(!plugin.isWebScript('#!/usr/bin/env -S node-x --node=24\n'), 'isWebScript: a Node script')
  check(!plugin.isWebScript('#!/usr/bin/env node --web\n'), 'isWebScript: not a node-x shebang')
}

// The editor runs whatever TypeScript it already has.
if (process.env.NODE_X_EXPECT_TS) {
  const running = (await request('status', {})).body.version
  check(running === process.env.NODE_X_EXPECT_TS, `the server runs TypeScript ${process.env.NODE_X_EXPECT_TS} (got ${running})`)
}

server.kill()
process.exit(failed ? 1 : 0)
