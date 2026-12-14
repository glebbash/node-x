// Local git for the workspace, ported from the LO playground's scratch-git (github.com/glebbash/LO,
// extras/playground/extensions/scratch-git). isomorphic-git (MIT) runs on the scratch file system, the repository
// is the workspace's .git, saved with the rest of the files. The installed packages in .node-x stay out of it.
import * as vscode from 'vscode'
import { Buffer } from 'buffer'
import { ROOT, DEPS_ROOT, parent, uri as fileAt } from './fs.js'

const AUTHOR = { name: 'node-x web', email: 'node-x-web@localhost' }
const SCHEME = 'node-x-git'
const DIR = vscode.FileType.Directory

let gitPromise
function loadGit(ctx) {
  return (gitPromise ??= (async () => {
    // The UMD build has its dependencies inside. It expects a global Buffer, which a worker lacks, so it gets one as a
    // parameter instead and the other extensions in this host don't see a new global.
    const res = await fetch(vscode.Uri.joinPath(ctx.extensionUri, 'vendor', 'isomorphic-git', 'index.umd.min.js').toString())
    if (!res.ok) throw new Error(`isomorphic-git: ${res.status}`)
    const module = { exports: {} }
    new Function('module', 'exports', 'Buffer', await res.text())(module, module.exports, Buffer)
    return module.exports
  })())
}

const fsError = (code, path) => Object.assign(new Error(`${code}: ${path}`), { code })

/** The part of Node's fs.promises that isomorphic-git uses, on the scratch file system's entries. */
function createFs(store) {
  // isomorphic-git passes paths like "/node-x-web/.", so "." and ".." are resolved.
  const norm = (p) => {
    const out = []
    for (const part of p.split('/')) {
      if (part === '..') out.pop()
      else if (part && part !== '.') out.push(part)
    }
    return '/' + out.join('/')
  }
  const hidden = (p) => p === DEPS_ROOT || p.startsWith(DEPS_ROOT + '/')
  const entry = (p) => {
    const n = norm(p)
    const e = !hidden(n) && store.entries.get(n)
    if (!e) throw fsError('ENOENT', p)
    return e
  }
  const stat = async (p) => {
    const e = entry(p)
    const isDir = e.type === DIR
    return {
      type: isDir ? 'dir' : 'file',
      mode: isDir ? 0o40000 : 0o100644,
      size: e.data.byteLength,
      ino: 0,
      mtimeMs: e.mtime,
      ctimeMs: e.ctime,
      uid: 1,
      gid: 1,
      dev: 1,
      isFile: () => !isDir,
      isDirectory: () => isDir,
      isSymbolicLink: () => false,
    }
  }
  return {
    promises: {
      async readFile(p, options) {
        const e = entry(p)
        if (e.type === DIR) throw fsError('EISDIR', p)
        const encoding = typeof options === 'string' ? options : options?.encoding
        return encoding ? new TextDecoder().decode(e.data) : e.data
      },
      async writeFile(p, data) {
        p = norm(p)
        if (entry(parent(p)).type !== DIR) throw fsError('ENOTDIR', p)
        if (store.entries.get(p)?.type === DIR) throw fsError('EISDIR', p)
        store.put(p, typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data))
        store.persist()
      },
      async unlink(p) {
        if (entry(p).type === DIR) throw fsError('EISDIR', p)
        store.entries.delete(norm(p))
        store.persist()
      },
      async readdir(p) {
        p = norm(p)
        if (entry(p).type !== DIR) throw fsError('ENOTDIR', p)
        return store.list(p).map(([name]) => name).filter((name) => !hidden(`${p}/${name}`))
      },
      async mkdir(p) {
        p = norm(p)
        if (store.entries.has(p)) throw fsError('EEXIST', p)
        if (!store.entries.has(parent(p))) throw fsError('ENOENT', p)
        store.mkdirp(p)
        store.persist()
      },
      async rmdir(p) {
        p = norm(p)
        if (entry(p).type !== DIR) throw fsError('ENOTDIR', p)
        if ((await this.readdir(p)).length) throw fsError('ENOTEMPTY', p)
        store.entries.delete(p)
        store.persist()
      },
      stat,
      lstat: stat,
      async readlink(p) {
        throw fsError('ENOENT', p)
      },
      async symlink(_target, p) {
        throw fsError('EPERM', p)
      },
    },
  }
}

const STATUS = {
  // Working tree against the index
  modified: { badge: 'M', tooltip: 'Modified', color: 'gitDecoration.modifiedResourceForeground' },
  untracked: { badge: 'U', tooltip: 'Untracked', color: 'gitDecoration.untrackedResourceForeground' },
  deleted: { badge: 'D', tooltip: 'Deleted', color: 'gitDecoration.deletedResourceForeground' },
}
const STAGED = {
  // Index against HEAD
  modified: { badge: 'M', tooltip: 'Staged: modified', color: 'gitDecoration.stageModifiedResourceForeground' },
  added: { badge: 'A', tooltip: 'Staged: added', color: 'gitDecoration.addedResourceForeground' },
  deleted: { badge: 'D', tooltip: 'Staged: deleted', color: 'gitDecoration.stageDeletedResourceForeground' },
}
const isBinary = (data) => data.subarray(0, 8192).includes(0)
const sameBytes = (a, b) => a.byteLength === b.byteLength && a.every((v, i) => v === b[i])

let apiReady
/** The API the shell's `git` uses, once the repository is there. */
export const gitApi = () => apiReady ?? Promise.reject(new Error('git is not available'))

export function activateGit(ctx, store) {
  apiReady = setup(ctx, store)
  apiReady.catch((e) => {
    console.error('node-x: git', e)
    vscode.window.showErrorMessage(`Git: ${e?.message ?? e}`)
  })
}

async function setup(ctx, store) {
  const git = await loadGit(ctx)
  const base = { fs: createFs(store), dir: ROOT }
  const rootUri = fileAt(ROOT)
  const fileUri = (rel) => fileAt(`${ROOT}/${rel}`)
  const relPath = (u) => u.path.slice(ROOT.length + 1)
  const showUri = (rel, ref = 'HEAD') => vscode.Uri.from({ scheme: SCHEME, path: `${ROOT}/${rel}`, query: ref })

  // Operations that write to the repository run one at a time.
  let chain = Promise.resolve()
  const serial = (fn) => {
    const result = chain.then(fn)
    chain = result.catch(() => {})
    return result
  }
  const report = (e) => vscode.window.showErrorMessage(`Git: ${e?.message ?? e}`)

  const readAt = async (rel, ref = 'HEAD') => {
    const oid = await git.resolveRef({ ...base, ref })
    return (await git.readBlob({ ...base, oid, filepath: rel })).blob
  }
  const readWork = (rel) => store.readFile(fileUri(rel))
  const ensureDir = (u) => {
    const up = u.with({ path: parent(u.path) })
    if (up.path.length <= ROOT.length) return
    try {
      store.stat(up)
    } catch {
      ensureDir(up)
      store.createDirectory(up)
    }
  }
  const writeWork = (rel, data) => {
    const u = fileUri(rel)
    ensureDir(u)
    store.writeFile(u, data, { create: true, overwrite: true })
  }
  const removeWork = (rel) => {
    try {
      store.delete(fileUri(rel))
    } catch {
      // already gone
    }
  }

  // The Source Control view
  const scm = vscode.scm.createSourceControl('node-x-git', 'Git', rootUri)
  scm.inputBox.placeholder = 'Message (Ctrl+Enter to commit)'
  scm.acceptInputCommand = { command: 'node-x.git.commit', title: 'Commit' }
  const stagedGroup = scm.createResourceGroup('staged', 'Staged Changes')
  const group = scm.createResourceGroup('changes', 'Changes')
  stagedGroup.hideWhenEmpty = group.hideWhenEmpty = true
  ctx.subscriptions.push(scm)

  // The index entries (path -> blob id) as of the last refresh.
  let indexOids = new Map()
  const readIndex = async (rel) => {
    const oid = indexOids.get(rel)
    if (!oid) throw new Error(`${rel} is not in the index`)
    return (await git.readBlob({ ...base, oid })).blob
  }
  const readIndexOids = async () => {
    const out = new Map()
    await git.walk({
      ...base,
      trees: [git.STAGE()],
      map: async (rel, [entry]) => {
        if (rel !== '.' && entry && (await entry.type()) === 'blob') out.set(rel, await entry.oid())
      },
    })
    return out
  }

  // The original side of the gutter markers and the diffs. The query is HEAD, INDEX or a commit id.
  const originals = new vscode.EventEmitter()
  ctx.subscriptions.push(
    vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
      onDidChange: originals.event,
      async provideTextDocumentContent(u) {
        try {
          const rel = relPath(u)
          const blob = u.query === 'INDEX' ? await readIndex(rel) : await readAt(rel, u.query || 'HEAD')
          return isBinary(blob) ? `Binary file, ${blob.byteLength} bytes\n` : new TextDecoder().decode(blob)
        } catch {
          return ''
        }
      },
    }),
  )
  scm.quickDiffProvider = {
    provideOriginalResource: (u) => (u.scheme === 'scratch' && indexOids.has(relPath(u)) ? showUri(relPath(u), 'INDEX') : undefined),
  }

  const decorationsChanged = new vscode.EventEmitter()
  let decorations = new Map()
  ctx.subscriptions.push(
    vscode.window.registerFileDecorationProvider({
      onDidChangeFileDecorations: decorationsChanged.event,
      provideFileDecoration(u) {
        const s = decorations.get(u.toString())
        return s && new vscode.FileDecoration(s.badge, s.tooltip, new vscode.ThemeColor(s.color))
      },
    }),
  )

  /** @type {{rel: string, status: string}[]} */
  let staged = [],
    unstaged = []
  const refresh = () =>
    serial(async () => {
      const [rows, index] = await Promise.all([git.statusMatrix(base), readIndexOids()])
      indexOids = index
      staged = []
      unstaged = []
      // Rows are [path, HEAD, workdir, stage]. HEAD: 0 absent, 1 present. Workdir: 0 absent, 1 same as HEAD,
      // 2 different. Stage: 0 absent, 1 same as HEAD, 2 same as workdir, 3 differs from both.
      for (const [rel, head, work, stage] of rows) {
        if (stage === 0 ? head === 1 : stage !== 1) staged.push({ rel, status: stage === 0 ? 'deleted' : head === 0 ? 'added' : 'modified' })
        if (work === 0 ? stage !== 0 : stage === 0 || stage === 3 || (stage === 1 && work === 2)) {
          unstaged.push({ rel, status: work === 0 ? 'deleted' : stage === 0 ? 'untracked' : 'modified' })
        }
      }
      const byPath = (a, b) => (a.rel < b.rel ? -1 : 1)
      staged.sort(byPath)
      unstaged.sort(byPath)
      const previous = decorations
      decorations = new Map([
        ...staged.map((c) => [fileUri(c.rel).toString(), STAGED[c.status]]),
        ...unstaged.map((c) => [fileUri(c.rel).toString(), STATUS[c.status]]),
      ])
      stagedGroup.resourceStates = staged.map(({ rel, status }) => ({
        resourceUri: fileUri(rel),
        decorations: { strikeThrough: status === 'deleted', tooltip: STAGED[status].tooltip },
        command: { command: 'node-x.git.openChange', title: 'Open', arguments: [rel, true, status] },
      }))
      group.resourceStates = unstaged.map(({ rel, status }) => ({
        resourceUri: fileUri(rel),
        decorations: { strikeThrough: status === 'deleted', tooltip: STATUS[status].tooltip },
        command: { command: 'node-x.git.openChange', title: 'Open', arguments: [rel, false, status] },
      }))
      scm.count = staged.length + unstaged.length
      decorationsChanged.fire([...new Set([...previous.keys(), ...decorations.keys()])].map((u) => vscode.Uri.parse(u)))
      for (const doc of vscode.workspace.textDocuments) if (doc.uri.scheme === SCHEME) originals.fire(doc.uri)
    })

  const stage = (changes) =>
    serial(async () => {
      const add = changes.filter((c) => c.status !== 'deleted').map((c) => c.rel)
      if (add.length) await git.add({ ...base, filepath: add })
      for (const c of changes) if (c.status === 'deleted') await git.remove({ ...base, filepath: c.rel })
    })
  const unstage = (changes) =>
    serial(async () => {
      for (const c of changes) await git.resetIndex({ ...base, filepath: c.rel })
    })
  const commitStaged = (message) => serial(() => git.commit({ ...base, message, author: AUTHOR }))

  const createRepository = () =>
    vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: 'Creating the git repository' }, async () => {
      await git.init({ ...base, defaultBranch: 'main' })
      await git.add({ ...base, filepath: '.' })
      await git.commit({ ...base, message: 'initial commit', author: AUTHOR })
    })

  // Working tree operations
  const restoreFile = async (rel, status) => {
    if (status === 'untracked') removeWork(rel)
    else writeWork(rel, await readIndex(rel))
  }
  const confirm = async (message, action) => (await vscode.window.showWarningMessage(message, { modal: true }, action)) === action
  const statesOf = (args, list) => [
    ...new Set(
      args
        .flat()
        .filter((s) => s?.resourceUri)
        .map((s) => list.find((c) => fileUri(c.rel).toString() === s.resourceUri.toString()))
        .filter(Boolean),
    ),
  ]

  const restoreCommit = async (oid) => {
    for (const c of staged) await git.resetIndex({ ...base, filepath: c.rel })
    const files = await git.listFiles({ ...base, ref: oid })
    const wanted = new Set(files)
    for (const rel of files) {
      const blob = await readAt(rel, oid)
      let current
      try {
        current = readWork(rel)
      } catch {
        // missing
      }
      if (!current || !sameBytes(current, blob)) writeWork(rel, blob)
    }
    const rows = await git.statusMatrix(base)
    for (const [rel, , work] of rows) if (work !== 0 && !wanted.has(rel)) removeWork(rel)
  }

  const changedInCommit = async (oid) => {
    const { commit } = await git.readCommit({ ...base, oid })
    const before = commit.parent[0]
    const trees = before ? [git.TREE({ ref: oid }), git.TREE({ ref: before })] : [git.TREE({ ref: oid })]
    const out = []
    await git.walk({
      ...base,
      trees,
      map: async (rel, [now, then]) => {
        if (rel === '.') return
        if ((now && (await now.type()) === 'tree') || (then && (await then.type()) === 'tree')) return
        const a = now && (await now.oid()),
          b = then && (await then.oid())
        if (a !== b) out.push({ rel, status: !then ? 'added' : !now ? 'deleted' : 'modified', parent: before })
      },
    })
    return out.sort((x, y) => (x.rel < y.rel ? -1 : 1))
  }

  const showHistory = async () => {
    const log = await git.log({ ...base, depth: 200 })
    const picked = await vscode.window.showQuickPick(
      log.map((e) => ({
        label: e.commit.message.split('\n')[0],
        description: e.oid.slice(0, 7),
        detail: new Date(e.commit.committer.timestamp * 1000).toLocaleString(),
        oid: e.oid,
      })),
      { title: 'Git: history', placeHolder: 'Pick a commit' },
    )
    if (!picked) return
    const action = await vscode.window.showQuickPick(
      [
        { label: '$(diff) Show changed files', id: 'show' },
        { label: '$(history) Restore the files to this commit', description: 'history is kept, commit the result to make it permanent', id: 'restore' },
      ],
      { title: `${picked.description} ${picked.label}` },
    )
    if (action?.id === 'restore') {
      if (!(await confirm(`Restore all files to commit ${picked.description}? Uncommitted changes are lost.`, 'Restore'))) return
      await serial(() => restoreCommit(picked.oid))
      await refresh()
    } else if (action?.id === 'show') {
      const files = await changedInCommit(picked.oid)
      if (!files.length) return void vscode.window.showInformationMessage('No file changes in this commit.')
      const file = await vscode.window.showQuickPick(
        files.map((f) => ({ label: f.rel, description: f.status, file: f })),
        { title: `${picked.description} ${picked.label}` },
      )
      if (!file) return
      const { rel, status, parent: before } = file.file
      const title = `${rel} (${picked.description})`
      if (status === 'modified') await vscode.commands.executeCommand('vscode.diff', showUri(rel, before), showUri(rel, picked.oid), title)
      else await vscode.commands.executeCommand('vscode.open', showUri(rel, status === 'deleted' ? before : picked.oid), undefined, title)
    }
  }

  const guard =
    (fn) =>
    async (...args) => {
      try {
        return await fn(...args)
      } catch (e) {
        console.error(e)
        report(e)
      }
    }
  const register = (id, fn) => ctx.subscriptions.push(vscode.commands.registerCommand(id, guard(fn)))

  register('node-x.git.refresh', refresh)
  register('node-x.git.history', showHistory)
  register('node-x.git.commit', async () => {
    if (!staged.length) {
      if (!unstaged.length) return void vscode.window.showInformationMessage('Nothing to commit.')
      if (!(await confirm('There are no staged changes to commit. Stage all changes and commit them directly?', 'Commit All'))) return
      await stage(unstaged)
    }
    let message = scm.inputBox.value.trim()
    if (!message) message = (await vscode.window.showInputBox({ prompt: 'Commit message' }))?.trim()
    if (!message) return void (await refresh())
    await commitStaged(message)
    scm.inputBox.value = ''
    await refresh()
  })
  register('node-x.git.openChange', async (rel, isStaged, status) => {
    const open = (u, title) => vscode.commands.executeCommand('vscode.open', u, undefined, title)
    if (isStaged) {
      if (status === 'deleted') return open(showUri(rel), `${rel} (deleted)`)
      if (status === 'added') return open(showUri(rel, 'INDEX'), `${rel} (Index)`)
      if (isBinary(await readIndex(rel))) return open(fileUri(rel))
      return vscode.commands.executeCommand('vscode.diff', showUri(rel), showUri(rel, 'INDEX'), `${rel} (Index)`)
    }
    if (status === 'untracked') return open(fileUri(rel))
    if (status === 'deleted') return open(showUri(rel, 'INDEX'), `${rel} (deleted)`)
    if (isBinary(await readIndex(rel))) return open(fileUri(rel))
    return vscode.commands.executeCommand('vscode.diff', showUri(rel, 'INDEX'), fileUri(rel), `${rel} (Working Tree)`)
  })
  const stageCommand = (id, list, action, all) =>
    register(id, async (...args) => {
      const targets = all ? list() : statesOf(args, list())
      if (!targets.length) return
      await action(targets)
      await refresh()
    })
  stageCommand('node-x.git.stage', () => unstaged, stage)
  stageCommand('node-x.git.stageAll', () => unstaged, stage, true)
  stageCommand('node-x.git.unstage', () => staged, unstage)
  stageCommand('node-x.git.unstageAll', () => staged, unstage, true)
  const discard = async (targets, label) => {
    if (!targets.length) return
    const what = label ?? (targets.length === 1 ? `"${targets[0].rel}"` : `${targets.length} files`)
    if (!(await confirm(`Discard the changes in ${what}? This cannot be undone.`, 'Discard'))) return
    for (const t of targets) await restoreFile(t.rel, t.status)
    await refresh()
  }
  register('node-x.git.discard', (...args) => discard(statesOf(args, unstaged)))
  register('node-x.git.discardAll', () => discard(unstaged, `${unstaged.length} files`))

  // Refresh when files change. git's own files and the installed packages don't count.
  let timer
  ctx.subscriptions.push(
    store.onDidChangeFile((events) => {
      if (events.every((e) => e.uri.path.startsWith(`${ROOT}/.git/`) || e.uri.path.startsWith(`${DEPS_ROOT}/`))) return
      clearTimeout(timer)
      timer = setTimeout(() => refresh().catch(console.error), 400)
    }),
    { dispose: () => clearTimeout(timer) },
  )

  // A workspace without a repository (a new visitor, a reset, or one from before git) gets one with everything in it.
  if (!store.entries.has(`${ROOT}/.git`)) await serial(createRepository)
  await refresh()

  // For the shell's git. Paths are relative to the workspace, "" is everything.
  const select = (list, specs) => {
    const picked = new Set()
    for (const spec of specs) {
      const hits = list.filter((c) => spec === '' || c.rel === spec || c.rel.startsWith(`${spec}/`))
      if (!hits.length) throw new Error(`pathspec '${spec}' did not match any files`)
      hits.forEach((c) => picked.add(c))
    }
    return [...picked]
  }
  const api = async (fn) => {
    await refresh()
    try {
      return await fn()
    } finally {
      await refresh()
    }
  }
  return {
    status: () => api(() => ({ staged, unstaged })),
    add: (specs) => api(() => stage(select(unstaged, specs))),
    unstage: (specs) => api(() => unstage(select(staged, specs))),
    restore: (specs) =>
      api(async () => {
        for (const c of select(
          unstaged.filter((u) => u.status !== 'untracked'),
          specs,
        ))
          await restoreFile(c.rel, c.status)
      }),
    commit: (message, all) =>
      api(async () => {
        if (all) {
          await stage(unstaged.filter((c) => c.status !== 'untracked'))
          await refresh()
        }
        if (!staged.length) throw new Error('nothing to commit')
        return { oid: await commitStaged(message) }
      }),
    log: () => api(() => git.log({ ...base, depth: 200 })),
  }
}
