# Why node-x

The goal is simple to say: write a small tool as one TypeScript file that uses npm packages, get full types in the editor, and have it run the same way on any machine, now or in a year.

This page lists what that takes, the usual ways of getting there and where each falls short, and then how node-x does it. The requirements don't mention node-x on purpose. If you know something that ticks every box, I'd like to see it.

## Requirements

1. **One file.** The whole tool is a single file. Nothing has to sit next to it: no manifest, no lockfile, no config, no installed packages, no build output.
2. **TypeScript, run directly.** No build step and no generated JavaScript.
3. **npm packages, declared in the file.** Any package from the npm registry. The file names the exact version of each, so the same file gets the same packages on any machine, today or later.
4. **Full editor support with no per-script setup.** In VS Code, the file gets types for the runtime and for its packages, errors and completion, as soon as it's opened. Nothing to set up per file or per folder. Completing package versions while typing is a bonus.
5. **Typechecking from the command line,** for CI or a quick check without an editor.
6. **The Node version is declared in the file,** and the file runs on a Node that matches, whatever version is active in the shell.
7. **It doesn't matter how Node is installed.** System package, nvm, fnm, Volta, mise, asdf, n, or no Node at all.
8. **It runs like any other program.** `./tool.ts` on Linux and macOS, and one short command on Windows.
9. **It's plain Node.** The real Node runtime with its own APIs, the npm ecosystem as it is, and the user's npm config (registries, auth). Not a different runtime with its own behavior.
10. **Nothing else changes.** Whatever makes this work applies only to these files. Other files, projects, editors and tools behave exactly as before.
11. **Minimal global setup.** One short step per machine, easy to undo. Ideally none, because Node and TypeScript would do this themselves. Until they do, the next best thing, and easy to drop if they ever do.
12. **Works offline** once a file's packages have been fetched.

### Not goals

Apps that span many files, libraries you publish, code bundled for the browser, and production services. Those are better off as a proper project with a `package.json`.

## Approaches that fall short

The number after each one is the requirement it breaks.

- **A project per script** (`package.json`, `node_modules`, `tsconfig.json`). Works, but it's a folder and an install step, not a file (1). `engines` doesn't make anything run on the right Node (6).
- **`npx` or `npm exec` on every run.** No editor types for the packages (4), and it runs on whatever Node is active (6).
- **tsx or ts-node.** Solves running TypeScript, which Node now does on its own, and nothing else on the list (3, 4, 6).
- **URL imports from a CDN like esm.sh.** Node doesn't load `https:` imports, so a loader is needed anyway, and the editor doesn't type them without setup (4). npm config and auth don't apply, and it depends on the CDN being up (9).
- **A custom loader in the shebang** (`node --import /path/to/loader`). There's no path that's the same on every machine (7), and it runs on whatever Node is active (6).
- **A loader in `NODE_OPTIONS`.** Applies to every Node process on the machine (10).
- **A global npm package** (`npm i -g`). It lives inside one Node install, so it's gone when nvm or fnm switches versions and the shebang stops working (7). It also needs a Node before it can pick one (6).
- **A shell script, the way nvm is.** No Windows (8), and shell portability makes it hard to keep right.
- **Deno or Bun.** Different runtimes with their own APIs and quirks (9). Deno comes closest on the rest.
- **Pointing the editor's TypeScript at a custom build** for a whole window or workspace. Breaks projects that rely on their own TypeScript (10).
- **A VS Code extension with its own language server.** A second TypeScript service running next to the editor's own, a lot of moving parts, and an install in every editor (11).
- **A VS Code extension that only adds a TypeScript plugin.** Considered and not done yet. It would scope better than what node-x does now, since it works next to a project's own TypeScript (10), at the cost of an extension install in every editor and publishing to more than one marketplace (11). Worth another look.
- **Version ranges or tags in imports** (`npm:chalk@^6`, `npm:chalk@latest`). Whatever the first run gets is what stays, so the same file means different things on different machines (3).

## How node-x does it

| | How |
|---|---|
| 1. One file | Packages go into a shared cache, keyed by the set of pins, never next to the script. |
| 2. TypeScript | Node's own type stripping. |
| 3. npm packages | `npm:name@exact` imports, installed with that Node's own npm. |
| 4. Editor | A user-level `typescript.tsdk` pointing at a small wrapper that loads the editor's own TypeScript with one plugin. The plugin only acts on files with a node-x shebang, and fetches types in the background. |
| 5. Typechecking | `node-x check`, with the newest TypeScript and a config kept in the cache. |
| 6. Node version | `--node=24` in the shebang. |
| 7. Any Node install | It looks on `PATH`, then in nvm, fnm, Volta, mise, asdf and n, then in its own downloads, and downloads an official build if nothing fits. |
| 8. Runs like a program | `#!/usr/bin/env -S node-x`. |
| 9. Plain Node | Stock `node` with one `--import` resolver hook. |
| 10. Nothing else changes | The hook only exists for runs started by node-x. The editor plugin skips files without the shebang. |
| 11. Minimal setup | One binary on `PATH`, installed with one line. Editor setup is a question during install and one command to undo. |
| 12. Offline | Installs are cached, so later runs don't touch the network. |

### Where it bends

- **The editor wrapper sits in the path of every file,** not just node-x scripts. The plugin does nothing for other files, but the editor still starts through the wrapper. It's the least intrusive way found so far (10).
- **A project with its own TypeScript skips the wrapper,** so node-x scripts inside that project don't get `npm:` types there (4).
- **TypeScript 7 can't load plugins yet,** so a window running 7 gives node-x scripts no types (4).
- **Windows has no shebang,** so it's `node-x tool.ts` there (8).
- **Helper files a script imports can't use `npm:`.** Only the file you run can (1 is about one file, so this is mostly fine).
- **The first run needs the network** to fetch packages and, if nothing fits, Node itself (12).
- **It downloads Node into its own cache** when nothing installed fits, rather than through your version manager (7).
