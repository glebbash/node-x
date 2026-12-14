# node-x guide

The [README](../README.md) has the pitch. This page has the details.

## Commands

```sh
./script.ts                    # or: node-x ./script.ts
node-x --watch ./script.ts     # rerun on save, new imports get installed
node-x cache ./script.ts       # install ahead of time
node-x check .                 # typecheck every node-x script in a folder
node-x versions chalk          # list a package's versions, latest first
node-x node install 24         # download a Node 24 ahead of time
node-x node list               # the Node installs node-x can see
node-x setup vscode            # turn on the editor setup (--remove turns it off)
node-x clean                   # delete installed packages
```

The first run of a script installs its packages, and every run after that starts right away. A package's install scripts run once, on that first run.

## Imports

```ts
import chalk from 'npm:chalk@6.0.1';          // a package
import chunk from 'npm:lodash@4.17.21/chunk.js'; // a file inside one
import fs from 'node:fs';                      // Node built-ins as usual
import { helper } from './helper.ts';          // your own files
```

The [kitchen sink](../examples/kitchen-sink.mjs) has every style, including `require` and dynamic `import()`.

### Several scripts

A script can import another node-x script by path, like a main build script that runs steps kept in subfolders:

```ts
#!/usr/bin/env -S node-x
for (const step of ['css', 'icons', 'pages']) {
  const { default: run } = await import(`./${step}/build.ts`);
  await run();
}
```

Each of those has its own shebang and its own `npm:` imports, and node-x installs them the first time one is imported. They run in the main script's Node, whatever their own shebang asks for. A plain helper file (no node-x shebang) can't have `npm:` imports, and neither can the npm packages your scripts use.

## In the editor

![types in VS Code](vscode.gif)

If you said yes during install (or ran `node-x setup vscode` later), your editor's user-level `typescript.tsdk` setting points at a small wrapper, see [Editor setup](../README.md#editor-setup). The wrapper loads the editor's own TypeScript and adds one plugin, so everything else stays stock. The plugin only touches files with a node-x shebang, so the rest of a project keeps its own settings. It needs TypeScript 5.0 or newer, and flagging `enum` needs 5.8. Imports resolve to the exact versions you pinned, with hovers, completions and go to definition.

You don't have to run anything first. When you open a node-x script, the editor fetches what it needs in the background: the Node from your shebang (downloaded if nothing you have fits), Node's types, and every pinned package. The red squiggles clear by themselves a few seconds later, and the first run starts right away because it's all cached.

Type `"npm:chalk@` and the editor lists that package's versions, latest first. node-x starts fetching the list as soon as the name is in the file, so it's there right away or within about half a second.

The editor also flags what Node won't run: an `npm:` import in a helper file without a node-x shebang, a bare `import 'chalk'`, `./helper` without its extension, and TypeScript that Node can't strip, like `enum`.

In WSL or over SSH, run the installer there after the editor has connected once.

## Picking a Node version

Put `--node=<version>` in the shebang, like `--node=24`. node-x uses your `node` if it fits, then looks at builds from nvm, fnm, Volta, mise, asdf or n. If nothing fits, it downloads the newest official Node 24 into its cache and says so, and later runs reuse it. The editor does the same in the background as soon as the shebang is there. Without `--node`, any Node works, and if there's none at all it downloads the latest LTS.

A Node you installed some other way counts if it's on your `PATH`. node-x only touches its own cache, never your version managers.

Other flags in the shebang go to Node as is, like `--max-old-space-size=4096`.

## Checking scripts

`node-x check` typechecks scripts from the command line, so a CI job can catch what the editor would show:

```sh
node-x check .                 # every file with a node-x shebang under here
node-x check scripts/*.ts      # just these files
```

A folder gets scanned for files with a node-x shebang, skipping `node_modules` and hidden folders. Files without one are skipped. It installs whatever the scripts need first, runs `tsc`, and exits with 1 if there are errors.

It always uses the newest TypeScript release, 7.x today, which node-x installs into its cache and looks up again at most once a day. Each script gets a `tsconfig.json` in the cache with the editor's settings and a `paths` entry for every `npm:` import (its own and those of node-x scripts it imports by path), so you can open it to see exactly what was checked. The editor plugin adds a few checks of its own that `tsc` doesn't know about, like a missing `.ts` extension or an `npm:` import in a helper file.

## Limitations

- **`npm:` imports only work in node-x scripts.** A helper file without a node-x shebang can use relative imports and Node built-ins, but not `npm:`. Give it the shebang, and it gets its own pins (see [Several scripts](#several-scripts)). npm packages can't use `npm:` imports at all.
- **A script stands on its own.** It doesn't use a `package.json` or `node_modules` it happens to sit next to, so `import chalk from 'chalk'` is an error even if a chalk is installed nearby: write `npm:chalk@<version>`. The script is ESM if it has `import` or `export`, whatever that `package.json` says.
- **Relative imports need the real file name,** like `./helper.ts`, because that's what Node loads.
- **An exact version is required:** `npm:ms@2.1.3`, not `npm:ms`, `npm:ms@latest` or `npm:ms@^2`. One version per package per script.
- **The import has to be a plain string.** `` `npm:${name}` `` won't get installed.
- **TypeScript needs Node 22.6 or newer** and runs on Node's own type stripping, so no `enum` or `namespace`, and type imports need `import type`.
- **A project that picks its own TypeScript in the editor** (its own `typescript.tsdk`, or "Use Workspace Version") skips the wrapper, so node-x scripts inside that project don't get `npm:` types there. Everything else in the project keeps working as usual, and `node-x check` still works.
- **The editor needs TypeScript 5.0 or newer.** On an older one, node-x scripts get a warning and `npm:` imports stay unresolved. TypeScript 7 can't load plugins yet, so in a window running 7 node-x scripts don't get their types.

## How a run works

1. The binary reads the shebang and the `npm:` imports.
2. It picks a Node that fits `--node`, from your `PATH`, a version manager, or its own downloads, and downloads one if nothing fits.
3. It installs the pins with that Node's own npm into a hidden project in the cache, so `~/.npmrc`, registries and auth work the way they always do. Scripts with the same set of pins share it.
4. It starts `node --import <hook> script.ts`. The hook maps `npm:name@version/sub/path` to that hidden project and leaves everything else to Node.

The cache is in `~/.cache/node-x` on Linux, `~/Library/Caches/node-x` on macOS and `%LOCALAPPDATA%\node-x\cache` on Windows. It holds the packages, Node builds, Node's types and what `node-x check` uses. `NODE_X_CACHE_DIR` moves it, and `node-x clean` deletes the installed packages and TypeScript.

Packages with native addons, like `better-sqlite3`, only load on the Node major they were built for. Once one is built, a run on another major installs the same pins into a dir of its own, so a script works on Node 22 and 24 side by side. Pins without native parts keep sharing one install.

## Development

```sh
cargo test
tests/e2e.sh   # real npm installs and a real tsserver
```

Bumping `version` in `Cargo.toml` on main makes a release.
