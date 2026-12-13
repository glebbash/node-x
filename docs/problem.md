# Single-file TypeScript scripts with npm packages

You write a small script in one TypeScript file. It needs one npm package, and now it's a project: `package.json`, `node_modules`, `tsconfig.json`, an install step.

This page lists what it would take to keep it one file, why today's options fall short, and node-x, a stopgap until Node and TypeScript do this themselves. If something else ticks every box, I'd like to see it.

## Requirements

1. **The script is one file.** Copy it to another machine and it works. Nothing sits next to it.
   - Today, the first npm package brings a `package.json`, a lockfile and `node_modules`.
   - Vendoring is the usual way to keep things simple, but a script carrying its packages isn't one file either.
   - An AI can write those extra files in a second. Each one is still something to read, update and carry around.
2. **It's TypeScript, run as is.** No build step, no generated JavaScript.
   - Solved: Node strips types on its own since 23.6 and 22.18.
3. **It uses npm packages, named inside the file at exact versions.**
   - Today, only a `package.json` can list dependencies.
   - Exact, not ranges. A range like `^6` lets a breaking change or a compromised release in on the next install. Pinned packages can still have vulnerabilities, but nothing changes unless you change the file.
   - Browsers can import straight from a URL. Node had that behind a flag from 17.6 and removed it in 2024: nobody was driving it and it had no clear security model.
   - URL imports wouldn't be enough anyway. A URL can change or vanish, and nothing records what you got. npm has its problems, but versions can't be overwritten, installs are checked against hashes, and private registries work. It's the best registry we have.
4. **The editor understands it, with no setup per script.** Types for Node and the packages, errors and completion as soon as you open the file.
   - Today, open a lone `.ts` file in VS Code: `process` is unknown, `node:fs` can't be found, and importing `./helper.ts` is an error because of the `.ts` ending that Node needs.
   - The only fix on offer is a `tsconfig.json` and `@types/node` in every folder of scripts. Why does it have to be this way?
5. **It can be typechecked from the command line,** for CI or a quick check.
   - Today, `tsc` wants a `tsconfig.json` or a pile of flags, plus installed types.
6. **It says which Node it needs, and runs on a matching one.**
   - Today, the version lives in `.nvmrc`, `engines` or a version manager's own file, each read by some tools and not others. The script runs on whatever `node` is first on your `PATH`.
7. **It doesn't care how Node is installed.** System package, nvm, fnm, Volta, mise, asdf, n, or no Node at all.
   - Today, each version manager keeps its own Nodes and global packages. Switch versions and what you installed is gone.
8. **It runs like any other program.** `./script.ts` on Linux and macOS, one short command on Windows.
   - Today, `#!/usr/bin/env node` runs on any Node and can't install anything. Windows has no such line.
9. **It runs on plain Node.** Node's own APIs, npm packages as they are, your npm settings (registries, auth). Not a different runtime.
10. **Nothing else changes.** Only these scripts are affected. Other files, projects and editors behave as before.
11. **Setup is one small step per machine, and easy to undo.**
    - Ideally zero, because Node and TypeScript would do this. Until they do, whatever fills the gap should be easy to drop.
12. **It works offline** once its packages have been downloaded.

**Not goals:** apps with many files, published libraries, browser bundles, large production services. Those want a real project.

## Approaches that fall short

What people usually suggest, plus a few things tried while building node-x. The number is the requirement it breaks.

- **A project per script.** Works, but it's a folder and an install step (1), and `engines` only warns about the Node version (6).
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
- **A VS Code extension that only adds a TypeScript plugin.** Splits the fix in two: one thing to run the script, and a separate extension for every editor and marketplace (11). Nobody wants to install a runtime fix and an editor fix separately.
- **Version ranges or tags** (`^6`, `latest`). The same file gets different packages on different machines, and a bad release gets in without anyone choosing it (3).

## A stopgap: node-x

[node-x](../README.md) is a patch over Node and TypeScript. It's built to feel like what they should have given you long ago, and it should become unnecessary once they do. Until then, it's a small program that reads the script's first line and its imports, picks or downloads a matching Node, installs the packages, and runs the script on plain Node. Here's how it covers each requirement.

| | How |
|---|---|
| 1. One file | Packages are installed into a shared folder in your user cache, never next to the script. Scripts that use the same packages share one install. |
| 2. TypeScript | Node's own type stripping. |
| 3. npm packages | `npm:name@exact` imports, installed with that Node's own npm. Ranges and tags are refused. |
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
- **Only the packages the script names are pinned.** Their own dependencies are resolved by npm on the first install on each machine and then kept as they are, so two machines can end up with different versions of those (3).
- **The first run needs the network** to fetch packages and, if nothing fits, Node itself (12).
- **It downloads Node into its own cache** when nothing installed fits, rather than through your version manager (7).
