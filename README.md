# node-x

Run single-file Node.js scripts with pinned npm imports. No package.json, no node_modules next to the script.

```ts
#!/usr/bin/env -S node-x --node=24
import express from "npm:express@5.1.0"
import { z } from "npm:zod@3.25.76"

const app = express()
// ...
```

```sh
./server.ts            # or: node-x ./server.ts
node-x cache ./server.ts   # install its pins (and editor types) ahead of time
```

The first run installs the pins into a hidden project in node-x's cache, keyed by the set of pins. After that it's a straight `exec` into Node, so startup is just Node's.

## Install

```sh
curl -fsSL https://github.com/glebbash/node-x/releases/latest/download/install.sh | bash
```

That puts `node-x` in `~/.local/bin` (checked against the release's SHA256SUMS) and runs `node-x setup vscode` (see below). Knobs: `NODE_X_VERSION=v0.1.0`, `NODE_X_BIN_DIR=...`, `NODE_X_NO_VSCODE=1`.

While the repo is private, the release URLs need a token. With `gh` logged in:

```sh
curl -fsSL -H "Authorization: Bearer $(gh auth token)" \
  https://raw.githubusercontent.com/glebbash/node-x/main/install.sh | bash
```

The script picks up the token from `gh` (or `GITHUB_TOKEN`/`GH_TOKEN`) for the binary too.

Or from source: `cargo install --git https://github.com/glebbash/node-x`.

## Scripts

- Imports look like `npm:<name>@<version>` with an optional subpath: `npm:lodash@4.17.21/chunk.js`, `npm:@sindresorhus/slugify@2.2.1`. They work with `import`, `import type`, `import()` and `require()`.
- A version is required. Exact versions are the point, but ranges and tags work too and get resolved once, at install (`node-x cache --force` re-resolves).
- One version per package per script. Two different versions of the same package is an error.
- node-x finds pins by scanning the file for `'npm:...'` string literals, so computed specifiers (`` `npm:${x}` ``) aren't installed.
- `.ts`, `.mts` and `.cts` run with Node's own type stripping (22.6+, no flag needed from 22.18 / 23.6).

Shebang flags (CLI flags before the script win over the shebang):

- `--node=<range>`: which Node, e.g. `24`, `>=22.6`, `20 || 22`. A bare `24` means any 24.x.
- anything else starting with `-` goes to node as is, e.g. `--max-old-space-size=4096`.

## Which Node

1. `node` on PATH, if it fits `--node`.
2. Installs already on disk, read only: nvm, fnm, Volta, mise, asdf, n, and builds node-x downloaded earlier. Highest match wins.
3. Nothing fits: node-x says which version to install. `node-x node install 24` grabs an official build into node-x's own cache (checksum verified), and `NODE_X_DOWNLOAD_NODE=1` makes that automatic.

Installs always use the npm that ships with the chosen Node, so your `~/.npmrc`, registry auth and lockfile behavior are npm's usual. A project `.npmrc` next to the script is not read.

`node-x node list` shows what it can see.

## TypeScript in VS Code

`node-x setup vscode` writes a small tsserver wrapper into node-x's data folder and sets the user-level `typescript.tsdk` setting to it in VS Code, VS Code Insiders, Cursor, VSCodium and Windsurf, whichever you have. It backs up `settings.json` first and edits it in place, comments and all. `node-x setup vscode --remove` undoes it, `--dry-run` shows what it would touch.

The wrapper loads the editor's own bundled TypeScript in the same process and adds a plugin. The plugin only acts on files whose first line is a node-x shebang. In those it:

- resolves `npm:` imports to the script's cached deps, and to `@types/*` for packages that don't ship types,
- gives loose scripts ESM settings with top-level await, and `@types/node` for the chosen Node major.

Run `node-x cache ./script.ts` once to install the deps and types. An open file picks them up a couple of seconds later, no reload needed.

Things to know:

- A repo that commits `typescript.tsdk` in its own `.vscode/settings.json` wins there, and so does picking "Use Workspace Version". In those workspaces node-x scripts don't get the plugin. A tiny VS Code extension would cover that, maybe later.
- To use a project's own TypeScript when there is one, set `"workspaceTypescript": true` in `<data>/tsdk/config.json` (`node-x tsdk` prints the folder). It's off by default. You can also pin a tsserver with `"tsserver": "/path/to/tsserver.js"` there or `NODE_X_TSSERVER`.
- Other editors: point anything that takes a tsdk/tsserver path at `node-x tsdk`.

## Where things go

| | Linux | macOS | Windows |
|-|-|-|-|
| cache (deps, Node builds) | `~/.cache/node-x` | `~/Library/Caches/node-x` | `%LOCALAPPDATA%\node-x\cache` |
| data (tsserver wrapper) | `~/.local/share/node-x` | `~/Library/Application Support/node-x` | `%LOCALAPPDATA%\node-x\data` |

Override with `NODE_X_CACHE_DIR` / `NODE_X_DATA_DIR`. `node-x clean` deletes the installed deps.

## Development

```sh
cargo test
tests/e2e.sh   # real npm installs and a real tsserver; NODE_X_DOWNLOAD_NODE=1 if you don't have Node 24
```

Releases: bump `version` in Cargo.toml, push a matching `v*` tag. The release workflow builds Linux (static musl, x64/arm64), macOS (x64/arm64) and Windows (x64), and attaches the binaries, `install.sh` and `SHA256SUMS`.
