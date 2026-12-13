# Single-file TypeScript scripts with npm packages

A script should be one file you write and run. In Node, one npm package turns it into a project, and without a `tsconfig.json` the editor paints the whole file red.

Below: what fixing that takes, what doesn't work, and node-x, a stopgap unless Node and TypeScript ever do this themselves. If something else ticks every box, show me.

## Requirements

1. **One file.** Nothing next to it. Copy it anywhere and it runs.
2. **TypeScript, no build step.**
3. **npm packages named in the file, at exact versions.**
4. **Editor types with zero setup.** Open the file, get types for Node and the packages.
5. **Typechecks from the command line too.**
6. **The file picks its Node version,** no matter which one your shell has active.
7. **Works with any Node install** (system, nvm, fnm, Volta and so on), or with no Node installed.
8. **Runs like a program.** `./script.ts`, or one short command on Windows.
9. **Plain Node.** Not a different runtime.
10. **Touches nothing else.** Other files, projects and editors behave as before.
11. **One setup step per machine,** easy to undo.
12. **Works offline** after the first run.

Not goals: apps with many files, published libraries, browser bundles, big production services. Those want a real project.

## What doesn't work

The number is the requirement it breaks.

### What you get today

- **One shared scripts folder** with a single `package.json` and `tsconfig.json`. Fine until you copy a script out of it, or two scripts need different versions of a package (1, 3).
- **A project per script.** `package.json`, `node_modules`, `tsconfig.json` and an install step. The one file is now a folder (1).
- **A lone `.ts` file in VS Code.** Node runs it fine. The editor paints it red: `process` is unknown, `node:fs` can't be found, and `./helper.ts` is an error over the very `.ts` ending Node needs. The fix is a `tsconfig.json` and `@types/node` in every folder of scripts. Why does it have to be this way? (4)
- **`#!/usr/bin/env node`.** Runs on whatever `node` is first on your `PATH`, can't install anything, and Windows doesn't have it (6, 8).
- **Vendoring.** Fine for a project. A script that carries its dependencies isn't one file (1).
- **"Let the AI write the `package.json`."** It will, in a second. It's still a file to read, update and carry around. Scripts are supposed to be painless (1, 11).

### Getting packages in

- **URL imports.** Browsers have them. Node tried, behind a flag from 17.6, and dropped them in 2024: nobody was driving it and there was no clear security model. Good call, honestly: a URL can change or vanish, and nothing records what you got. npm isn't perfect, but versions can't be overwritten and installs are checked against hashes. It's the best we have (3, 9).
- **Version ranges or tags** (`^6`, `latest`). A ticking bomb: the next install pulls in a breaking change or a compromised release that nobody chose. Pinned packages can still have vulnerabilities, but nothing changes unless you change the file (3).
- **`npx` on every run.** No editor types, and it runs on whatever Node is active (4, 6).
- **tsx or ts-node.** Nicer TypeScript running, but no packages in the file, no editor types, and whatever Node is active (3, 4, 6).

### Runners and runtimes

- **A loader in the script's first line** (`node --import /path/to/loader.mjs`). That path isn't the same on every machine, and it runs on whatever Node is active (6, 7).
- **A loader in `NODE_OPTIONS`.** Hits every Node process on the machine (10).
- **A runner installed with `npm i -g`.** It lives inside one Node install, so it's gone when nvm switches versions (7).
- **A runner written in shell, like nvm.** No Windows (8).
- **`nix-shell` in the first line.** Pins Node and packages, but needs Nix, no Windows, and no editor types (4, 8, 11).
- **Deno or Bun.** Different runtimes. Deno comes closest on everything else (9).

### The editor side

- **VS Code's settings for loose files.** They tweak a few compiler options, but can't add Node's types or any packages (4).
- **A custom TypeScript for the whole window.** Breaks projects that ship their own (10).
- **An extension with its own language server.** A second TypeScript service, lots of moving parts, and an install in every editor (11).
- **An extension that only adds a TypeScript plugin.** Splits the fix in two: one install to run the script, another in every editor and marketplace. I don't think anyone wants two fixes for one problem (11).

## A stopgap: node-x

[node-x](../README.md) is a patch over Node and TypeScript, built to feel like what they should have shipped long ago. If they ever do, it should be easy to drop. It's a small program that reads the script's first line and its imports, picks or downloads a matching Node, installs the packages, and runs the script on plain Node. A script looks like this:

```ts
#!/usr/bin/env -S node-x --node=24
import chalk from 'npm:chalk@6.0.1';

console.log(chalk.green('hello world'));
```

Here's how it covers each requirement.

| | How |
|---|---|
| 1. One file | Packages are installed into a shared folder in your user cache, never next to the script. Scripts that use the same packages share one install. |
| 2. TypeScript | Node's own type stripping. |
| 3. npm packages | `npm:name@exact` imports, installed with that Node's own npm. Ranges and tags are refused. |
| 4. Editor | One user setting points the editor at a small wrapper around its own TypeScript that adds a plugin. The plugin only acts on node-x scripts. |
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
