# node-x

Deno-style `npm:` imports for plain Node scripts. No manual installs, shebang ready, types in VS Code.

![running a script](docs/run.gif)

```ts
#!/usr/bin/env -S node-x
import pc from "npm:picocolors@1.1.1"

console.log(pc.green("hello!"))
```

`chmod +x` it and run it. The first run installs the pins into node-x's cache, every run after that goes straight into Node.

## Install

```sh
curl -fsSL https://github.com/glebbash/node-x/releases/latest/download/install.sh | bash
```

This drops `node-x` into `~/.local/bin` (checked against the release's `SHA256SUMS`) and runs `node-x setup vscode` so editors know about your scripts. Linux, macOS and Windows builds are on the releases page.

Options: `NODE_X_VERSION=v0.1.0` pins a version, `NODE_X_BIN_DIR=...` picks the folder, `NODE_X_NO_VSCODE=1` skips the editor setup.

From source: `cargo install --git https://github.com/glebbash/node-x`

## Usage

```sh
./script.ts                  # or: node-x ./script.ts
node-x cache ./script.ts     # install deps and editor types ahead of time
node-x node list             # which Node builds node-x can see
node-x setup vscode          # hook up TypeScript in your editors (install.sh does this)
node-x clean                 # wipe installed deps
```

The [examples](examples) folder has a [hello](examples/hello.ts), a [kitchen sink](examples/kitchen-sink.mjs) of every import style, and a tiny [Hono server](examples/server.ts).

## Types in VS Code

![types in VS Code](docs/vscode.gif)

`npm:` imports resolve to the exact versions you pinned, with hovers, completions and go to definition. Packages that don't ship their own types get `@types/*`, and loose scripts get `@types/node` for the Node they'll run on.

Run `node-x cache ./script.ts` once (or just run the script) and an open file picks the types up a couple of seconds later, no reload.

## Picking a Node version

![picking a Node version](docs/node-versions.gif)

Put `--node=<range>` in the shebang: `24`, `>=22.6`, `20 || 22`. A bare `24` means any 24.x. node-x looks in this order:

1. `node` on your PATH, if it fits.
2. Builds already on disk from nvm, fnm, Volta, mise, asdf or n. Highest match wins, and nothing gets changed in those folders.
3. Nothing fits: node-x tells you what to install. `node-x node install 24` grabs an official build into its own cache, and `NODE_X_DOWNLOAD_NODE=1` makes that automatic.

Any other shebang flag starting with `-` goes to node as is, like `--max-old-space-size=4096`. Flags you pass on the command line before the script win over the shebang.

## Import rules

- `npm:<name>@<version>`, with an optional subpath: `npm:lodash@4.17.21/chunk.js`, `npm:@sindresorhus/slugify@2.2.1`. Works with `import`, `import type`, `import()` and `require()`.
- The version is required. Exact versions are the point, but ranges and tags work and get resolved once at install (`node-x cache --force` resolves them again).
- One version per package per script.
- Pins are found by scanning for `'npm:...'` string literals, so computed ones like `` `npm:${x}` `` don't get installed.
- TypeScript runs on Node's built-in type stripping, so it needs Node 22.6 or newer.
- Installs use the npm that ships with the chosen Node, so your `~/.npmrc` and registry auth work as usual.

## How the editor part works

`node-x setup vscode` writes a small tsserver wrapper into node-x's data folder and points the user-level `typescript.tsdk` setting at it, in VS Code, Insiders, Cursor, VSCodium and Windsurf, whichever you have. In WSL or on an SSH box it sets it in the editor's remote server settings (`~/.vscode-server/data/Machine/settings.json` and friends), so run the installer inside WSL after VS Code has connected to it once. It backs up `settings.json` first and keeps your comments. `--dry-run` shows what it would touch, `--remove` undoes it.

The wrapper starts the editor's own bundled TypeScript with a plugin that only touches files whose first line is a node-x shebang. Everything else behaves exactly as before.

A few things to know:

- A repo that sets `typescript.tsdk` in its own `.vscode/settings.json`, or "Use Workspace Version", wins in that workspace, so node-x scripts there don't get the plugin.
- To prefer a project's own TypeScript, set `"workspaceTypescript": true` in `<data>/tsdk/config.json`, one level up from the `lib` folder that `node-x tsdk` prints. You can pin a tsserver with `"tsserver"` there or with `NODE_X_TSSERVER`.
- Other editors can use it too: point anything that takes a tsdk path at what `node-x tsdk` prints.

## Where things go

| | Linux | macOS | Windows |
|-|-|-|-|
| cache (deps, Node builds) | `~/.cache/node-x` | `~/Library/Caches/node-x` | `%LOCALAPPDATA%\node-x\cache` |
| data (tsserver wrapper) | `~/.local/share/node-x` | `~/Library/Application Support/node-x` | `%LOCALAPPDATA%\node-x\data` |

Override them with `NODE_X_CACHE_DIR` and `NODE_X_DATA_DIR`.

## Development

```sh
cargo test
tests/e2e.sh   # real npm installs and a real tsserver; NODE_X_DOWNLOAD_NODE=1 if you don't have Node 24
```

To release, bump `version` in `Cargo.toml` and push to main. When that version has no tag yet, the release workflow runs the tests, builds Linux (static musl, x64/arm64), macOS (x64/arm64) and Windows (x64) and creates the `vX.Y.Z` tag and release with the binaries, `install.sh` and `SHA256SUMS`.
