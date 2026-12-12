# node-x

Deno-style `npm:` imports for plain Node scripts. No manual installs, shebang ready, types in VS Code.

<img src="docs/compare-node-x.gif" width="380" alt="node-x: write the script, pick a chalk version in the editor, run it"> <img src="docs/compare-usual.gif" width="380" alt="the usual way: npm init, installs, tsconfig, npm i chalk, then run">

## Why

You want a quick script that uses one package. With plain Node that means a folder, `npm init`, `npm install`, a tsconfig and something to run TypeScript, all for one file.

With node-x the script is the whole thing:

```ts
#!/usr/bin/env -S node-x --node=24
import chalk from 'npm:chalk@6.0.1';

console.log('Hello', chalk.green(process.argv[2] ?? 'World'));
```

`chmod +x` it and run it. The first run installs the package into a shared cache, and every run after that starts right away. No `node_modules` next to your script, and VS Code still gives you full types.

## What it's for

Good fit:

- One-off scripts and small tools you keep in `~/bin` or a scripts folder
- Trying out a package without setting up a project
- Small servers, bots and cron jobs that fit in a file or two

Not a good fit:

- Projects with several files that each need their own packages. Give it a `package.json`.
- Libraries you publish, or anything you bundle for the browser

## Install

```sh
curl -fsSL https://github.com/glebbash/node-x/releases/latest/download/install.sh | bash
```

Works on Linux, macOS and WSL. It also sets up VS Code (and Cursor, VSCodium, Windsurf) so your scripts get types. Windows builds are on the releases page, or build it yourself with `cargo install --git https://github.com/glebbash/node-x`.

## Usage

```sh
./script.ts                    # or: node-x ./script.ts
node-x --watch ./script.ts     # rerun on save, new imports get installed
node-x cache ./script.ts       # install ahead of time
node-x versions chalk          # list a package's versions, latest first
node-x clean                   # delete installed packages
```

The [examples](examples) folder has a [hello](examples/hello.ts), a [kitchen sink](examples/kitchen-sink.mjs) of every import style, and a tiny [Hono server](examples/server.ts).

## Types in VS Code

![types in VS Code](docs/vscode.gif)

Imports resolve to the exact versions you pinned, with hovers, completions and go to definition.

You don't have to run anything first. When you open a node-x script, the editor fetches what it needs in the background: the Node from your shebang (downloaded if nothing you have fits), Node's types, and every pinned package. The red squiggles clear by themselves a few seconds later, and the first run starts right away because it's all cached. Packages' install scripts are skipped while caching and run once, on that first run.

Type `"npm:chalk@` and VS Code lists that package's versions, latest first. node-x starts fetching the list as soon as the name is in the file, so it's there right away or within about half a second. Pick one and it gets cached the same way.

In WSL or over SSH, run the installer there after VS Code has connected once.

## Picking a Node version

Put `--node=<version>` in the shebang, like `--node=24`. node-x uses your `node` if it fits, then looks at builds from nvm, fnm, Volta, mise, asdf or n. If nothing fits it tells you what to install, and `node-x node install 24` gets one for you. In VS Code that happens on its own as soon as the shebang is there.

Other flags in the shebang go to Node as is, like `--max-old-space-size=4096`.

## Limitations

- **`npm:` imports only work in the script you run.** Helper files it imports can use relative imports and Node built-ins, but not `npm:`. If you need that, it's a project now, so give it a `package.json`.
- **A script stands on its own.** It doesn't use a `package.json` or `node_modules` it happens to sit next to, so `import chalk from 'chalk'` is an error even if a chalk is installed nearby: write `npm:chalk@<version>`. Node built-ins (`node:fs`) are fine, and the script is ESM if it has `import` or `export`, whatever that `package.json` says.
- **Relative imports need the real file name,** like `./helper.ts`, because that's what Node loads. VS Code flags `./helper`.
- **An exact version is required:** `npm:ms@2.1.3`, not `npm:ms`, `npm:ms@latest` or `npm:ms@^2`. One version per package per script.
- **The import has to be a plain string.** `` `npm:${name}` `` won't get installed.
- **TypeScript needs Node 22.6 or newer** and runs on Node's own type stripping, so no `enum` or `namespace` (VS Code flags them, and type imports need `import type`).
- **A repo that picks its own TypeScript version in VS Code** ("Use Workspace Version") wins there, so scripts in that repo don't get types.

## Development

```sh
cargo test
tests/e2e.sh   # real npm installs and a real tsserver
```

Bumping `version` in `Cargo.toml` on main makes a release.
