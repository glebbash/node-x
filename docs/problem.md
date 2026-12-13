# Single-file TypeScript scripts with npm packages

Lots of small programs fit in one file: a command-line helper, a build or deploy script, a cron job, a bot, a small web server. Writing one in TypeScript and running it with Node is easy until it needs a package from npm. Then it needs a `package.json`, a `node_modules` folder, a `tsconfig.json` and an install step, and the one file has become a project.

The goal is to keep it one file: a TypeScript script that uses npm packages, gets full types in the editor, and runs the same way on any machine, now or in a year.

This page describes where things stand today, lists what a good answer needs, goes through the usual workarounds and where each falls short, and ends with node-x, a stopgap until Node and TypeScript cover this themselves. The requirements don't assume any particular solution. If you know something that ticks every box, I'd like to see it.

## Where we are

**Node runs TypeScript now, but the editor doesn't get it.** Since Node 23.6 and 22.18, `node script.ts` just works: Node strips the types and runs the rest. Now open that same file in VS Code with no `tsconfig.json` next to it. `process` is an unknown name, `node:fs` can't be found, and an import of `./helper.ts` is an error because of the `.ts` ending, the very ending Node needs. The only fix on offer is a `tsconfig.json` and an installed `@types/node`, in every folder you keep scripts in. Why does it have to be this way?

**The first npm package turns a file into a project.** There's no standard way for a file to say which packages it needs. That lives in `package.json`, and the packages live in `node_modules` next to it. A script you wanted to drop in `~/bin` or paste to a friend is now a folder with an install step.

**Browsers are better at this than Node.** A web page can `import` a module straight from a URL. Node tried the same thing: it had experimental HTTP and HTTPS imports behind a flag from Node 17.6, and removed them in 2024 because nobody was driving the feature and it had no clear security model. So in a browser, a one-file page can use a library from a CDN. In Node, a one-file script can't use one from anywhere.

**URL imports aren't the answer either.** Whatever a URL serves today is what runs. It can change, disappear, or be swapped by whoever controls the server, and every script that imports it picks that up on the next run. Nothing records what you got unless you add hashes, and then you're back to setup. npm has its own problems, but published versions can't be overwritten, installs are checked against hashes, private registries and auth work, and nearly every package is there. For now it's the best registry we have.

**Vendoring doesn't fit scripts.** The usual way to keep things simple is to copy your dependencies in and stop worrying about them. That works for a project. A script that carries a copy of its dependencies isn't one file anymore.

**It still matters when code is generated.** An AI can write the `package.json` and the `tsconfig.json` in a second. Every one of those files is still something to read, update, keep in sync and carry around. Scripts are supposed to be the painless part: write one file, run it, move on.

Ideally Node and TypeScript would handle all of this themselves. They don't yet.

## Requirements

Each one says what a good answer does, then what gets in the way today.

1. **The script is one file.** Nothing has to sit next to it to make it work: no `package.json`, no lockfile, no config, no `node_modules`, no compiled output. You can copy that one file to another machine and it still works.

   *Today:* the first npm package adds a manifest, a lockfile and a `node_modules` folder.
2. **It's written in TypeScript and runs as is.** No build step and no generated JavaScript.

   *Today:* mostly solved. Node strips types on its own, as long as the code sticks to plain type annotations.
3. **It can use any package from npm, and says which ones inside the file.** The file names the exact version of each package, so it gets the same packages on any machine, today or later. Exact, not a range: a range like `^6` lets a breaking change or a compromised release slip in on the next install without anyone choosing it. Pinned packages can still have vulnerabilities, like anything from npm, but nothing changes under the script unless you change the file.

   *Today:* dependencies can only be declared in `package.json`, never in the script.
4. **The editor understands it with no setup per script.** Open the file in VS Code and you get types for Node and for the packages it uses, errors and completion. Nothing to set up for each script or each folder. Completing package versions while typing is a bonus.

   *Today:* a lone `.ts` file is full of errors until a `tsconfig.json` and `@types/node` are added next to it.
5. **It can be typechecked from the command line,** for CI or a quick check without an editor.

   *Today:* `tsc` wants a `tsconfig.json` or a long list of flags, plus the types installed somewhere it can find them.
6. **The script says which Node version it needs,** and it runs on a Node that matches, whatever version happens to be active in your shell.

   *Today:* the Node version lives in `.nvmrc`, `engines` or a version manager's own file, each read by some tools and not others. `engines` only warns. A script started from the command line runs on whichever `node` comes first on your `PATH`.
7. **It doesn't matter how Node is installed on the machine.** From the system package manager, through nvm, fnm, Volta, mise, asdf or n, or not installed at all.

   *Today:* each version manager keeps its own Node installs, with their own global packages, in its own place. Something installed for one Node is gone after switching to another.
8. **It runs like any other program.** `./script.ts` on Linux and macOS, and one short command on Windows.

   *Today:* a `#!/usr/bin/env node` first line works on Linux and macOS, but runs on any Node and can't install anything. Windows has no such line at all.
9. **It runs on plain Node.** The real Node runtime with its own APIs, npm packages as they are, and your npm settings (registries, auth). Not a different runtime that behaves differently.

   *Today:* Deno and Bun do much of this list, but switching runtimes to write a script is a big ask, and they aren't Node.
10. **Nothing else on the machine changes.** Whatever makes this work only affects these scripts. Other files, projects, editors and tools behave exactly as before.

    *Today:* the quick fixes are global ones, like a loader in `NODE_OPTIONS` or a different TypeScript for the whole editor, and they change things for everything else too.
11. **Setting it up is one small step per machine, and easy to undo.** Ideally there'd be no step at all, because Node and TypeScript would do all this themselves. Until they do, whatever fills the gap should be easy to remove once they do.

    *Today:* each script gets its own setup, every time.
12. **It works offline** once the script's packages have been downloaded the first time.

    *Today:* anything that fetches code when the script runs has to keep a copy somewhere, or the script stops working without a network.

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
- **A VS Code extension that only adds a TypeScript plugin.** It would keep working next to a project's own TypeScript, but it splits the fix in two: something to run the script and a separate editor extension, installed in every editor and published to every marketplace (11). Nobody wants to install a runtime fix and an editor fix separately. One setup should cover both.
- **Version ranges or tags instead of exact versions** (`^6`, `latest`). A range is a standing invitation for a breaking change or a compromised release to slip in on the next install, and the same file means different things on different machines (3).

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
