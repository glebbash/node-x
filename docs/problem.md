# Single-file TypeScript scripts with npm packages

Lots of small programs fit in one file: a command-line helper, a build or deploy script, a cron job, a bot, a small web server. Writing one in TypeScript and running it with Node is easy until it needs a package from npm. Then it needs a `package.json`, a `node_modules` folder, a `tsconfig.json` and an install step, and the one file has become a project.

The goal is to keep it one file: a TypeScript script that uses npm packages, gets full types in the editor, and runs the same way on any machine, now or in a year.

This page lists what that takes, the usual ways of getting there and where each falls short, and then one possible solution, node-x. The requirements don't assume any particular solution. If you know something that ticks every box, I'd like to see it.

## Requirements

1. **The script is one file.** Nothing has to sit next to it to make it work: no `package.json`, no lockfile, no config, no `node_modules`, no compiled output. You can copy that one file to another machine and it still works.
2. **It's written in TypeScript and runs as is.** No build step and no generated JavaScript.
3. **It can use any package from npm, and says which ones inside the file.** The file names the exact version of each package, so it gets the same packages on any machine, today or later.
4. **The editor understands it with no setup per script.** Open the file in VS Code and you get types for Node and for the packages it uses, errors and completion. Nothing to set up for each script or each folder. Completing package versions while typing is a bonus.
5. **It can be typechecked from the command line,** for CI or a quick check without an editor.
6. **The script says which Node version it needs,** and it runs on a Node that matches, whatever version happens to be active in your shell.
7. **It doesn't matter how Node is installed on the machine.** From the system package manager, through nvm, fnm, Volta, mise, asdf or n, or not installed at all.
8. **It runs like any other program.** `./script.ts` on Linux and macOS, and one short command on Windows.
9. **It runs on plain Node.** The real Node runtime with its own APIs, npm packages as they are, and your npm settings (registries, auth). Not a different runtime that behaves differently.
10. **Nothing else on the machine changes.** Whatever makes this work only affects these scripts. Other files, projects, editors and tools behave exactly as before.
11. **Setting it up is one small step per machine, and easy to undo.** Ideally there'd be no step at all, because Node and TypeScript would do all this themselves. Until they do, whatever fills the gap should be easy to remove once they do.
12. **It works offline** once the script's packages have been downloaded the first time.

### Not goals

Apps that span many files, libraries you publish, code bundled for the browser, and large production services. Those are better off as a proper project with a `package.json`.

## Approaches that fall short

Most of these are what people suggest first, plus a few tried while building node-x. The number after each one is the requirement it breaks.

- **A project per script** (`package.json`, `node_modules`, `tsconfig.json`). Works, but it's a folder and an install step, not a file (1). `engines` doesn't make anything run on the right Node (6).
- **`npx` or `npm exec` on every run.** No editor types for the packages (4), and it runs on whatever Node is active (6).
- **tsx or ts-node.** Solves running TypeScript, which Node now does on its own, and nothing else on the list (3, 4, 6).
- **URL imports from a CDN like esm.sh.** Node doesn't load `https:` imports, so a loader is needed anyway, and the editor doesn't type them without setup (4). npm config and auth don't apply, and it depends on the CDN being up (9).
- **A custom Node loader that fetches packages, named in the script's first line** (`#!/usr/bin/env -S node --import /path/to/loader.mjs`). There's no path that's the same on every machine (7), and it runs on whatever Node is active (6).
- **A loader in `NODE_OPTIONS`.** Applies to every Node process on the machine (10).
- **A runner installed as a global npm package** (`npm i -g`). It lives inside one Node install, so it's gone when nvm or fnm switches versions, and scripts whose first line calls it stop working (7). It also needs a Node before it can pick one (6).
- **A runner written as a shell script, the way nvm is.** No Windows (8), and shell portability makes it hard to keep right.
- **Deno or Bun.** Different runtimes with their own APIs and quirks (9). Deno comes closest on the rest.
- **Pointing the editor's TypeScript at a custom build** for a whole window or workspace. Breaks projects that rely on their own TypeScript (10).
- **A VS Code extension with its own language server.** A second TypeScript service running next to the editor's own, a lot of moving parts, and an install in every editor (11).
- **A VS Code extension that only adds a TypeScript plugin.** Considered and not done yet. It would scope better than what node-x does now, since it works next to a project's own TypeScript (10), at the cost of an extension install in every editor and publishing to more than one marketplace (11). Worth another look.
- **Version ranges or tags instead of exact versions** (`^6`, `latest`). Whatever the first run gets is what stays, so the same file means different things on different machines (3).

## One possible solution: node-x

[node-x](../README.md) is a small program that reads the script's first line and its imports, picks or downloads a matching Node, installs the packages, and runs the script on plain Node. Here's how it covers each requirement.

| | How |
|---|---|
| 1. One file | Packages are installed into a shared folder in your user cache, never next to the script. Scripts that use the same packages share one install. |
| 2. TypeScript | Node's own type stripping. |
| 3. npm packages | `npm:name@exact` imports, installed with that Node's own npm. |
| 4. Editor | A user-level `typescript.tsdk` pointing at a small wrapper that loads the editor's own TypeScript with one plugin. The plugin only acts on files with a node-x shebang, and fetches types in the background. |
| 5. Typechecking | `node-x check`, with the newest TypeScript. |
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
- **Windows has no shebang,** so it's `node-x script.ts` there (8).
- **Helper files a script imports can't use `npm:`.** Only the file you run can (1 is about one file, so this is mostly fine).
- **The first run needs the network** to fetch packages and, if nothing fits, Node itself (12).
- **It downloads Node into its own cache** when nothing installed fits, rather than through your version manager (7).
