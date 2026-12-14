# node-x.dev

The static site behind node-x.dev: the landing page, `/install.sh` (copied from the repo root at build time) and the
browser version, node-x web, at `/web/`.

```sh
cd site
./build.ts             # builds into site/dist
./build.ts serve       # builds, then serves dist on http://localhost:8080 with the _headers applied, rebuilds on changes
node-x check build.ts  # typechecks the build scripts
```

The build is a node-x script, so there's no `package.json` here: node-x picks the Node from its shebang. It needs
network access to registry.npmjs.org and open-vsx.org (it downloads the VS Code web client, esbuild-wasm, a few small
packages and the GitHub theme into `site/.cache`), and `unzip` on `PATH`.

## Deploying on Cloudflare Pages

1. In the Cloudflare dashboard, go to Workers & Pages, then Create, then Pages, and connect the GitHub repo.
2. Build settings:
   - Production branch: `main`
   - Root directory: `site`
   - Build command (installs a pinned node-x with the install.sh on main, so a broken site can still rebuild itself):

     ```sh
     curl -fsSL https://raw.githubusercontent.com/glebbash/node-x/main/install.sh | NODE_X_VERSION=v0.5.1 NODE_X_NO_VSCODE=1 bash && ~/.local/bin/node-x ./build.ts
     ```

   - Build output directory: `dist`
   - No `NODE_VERSION` variable needed: node-x downloads the Node from the shebang.
3. After the first deploy, open the project's Custom domains tab and add `node-x.dev` (and `www.node-x.dev` if you
   want it). With the domain's DNS on Cloudflare, it adds the records itself.
4. Check that `curl -fsSL https://node-x.dev/install.sh | head` prints the script, and that `/web/` loads.

`public/_headers` serves `install.sh` as plain text and sends the cross-origin isolation headers node-x web needs
(the TypeScript server in the browser uses SharedArrayBuffer). The biggest file is about 18 MB, under the 25 MiB
per-file limit.

## node-x web

VS Code in the browser (the github1s build of Code - OSS) with one extension of ours, in `web/extensions/node-x`:

- a file system saved in IndexedDB, with a few sample scripts;
- a small shell in the terminal panel (`ls`, `cat`, `cd`, `node-x`, `./script.ts`, `web file.ts`, ...), and a Run button on top of any file with a node-x shebang;
- `npm:` imports installed from the npm registry and cached in the browser, then bundled with esbuild-wasm;
- scripts run in a worker with a subset of Node's APIs: `process`, `console`, `fs` (sync and promises, on the
  files saved in the browser), `path`, `util`, `events`, `buffer`, `url`, `os`, `readline`, `assert`, timers, `fetch`;
- browser code (a `#!/usr/bin/env -S node-x --web` shebang, or `web file.ts`) runs in a preview tab left of the editor,
  like a process in the terminal that started it: its console goes there, Ctrl+C closes the tab, closing the tab ends it;
- a TypeScript server plugin that gives `npm:` imports and Node their types.
- local git from the LO playground on isomorphic-git: the Source Control view (stage, diff, commit, history) and a
  `git` shell command (`status`, `add`, `restore`, `reset`, `commit`, `log`), on a repository kept with the files.

What doesn't work: servers (`http`, `net`), child processes, native addons, `fs` streams and watchers, `crypto` hashes.

The shebang and flag parsing, the pin scan, the pin errors and the deps hash come from the CLI's own Rust code
(`src/script.rs`), built to a small wasm module from `web/core`. `build.ts` rebuilds it when the
`wasm32-unknown-unknown` Rust target is installed (`rustup target add wasm32-unknown-unknown`) and otherwise uses the
committed `web/extensions/node-x/core/script.wasm`, which is what happens on Cloudflare. Rebuild and commit it after
changing `src/script.rs`.

Versions of the downloaded parts are in `web/config.json`. `openVsx` pins extensions from Open VSX (the GitHub theme,
like the LO playground), and `defaultTheme` has to be one of their themes or a built-in one.

### Default profile

`web/src/web.code-profile` is what a new visitor starts with: settings and UI state (hidden buttons and views,
panel layout), taken from the LO playground's profile. To change it, set node-x web up the way you want, run
**Preferences: Export Profile...** with Settings and UI State, save it into the workspace, download it and replace the
file. Drop `recently.opened` and the command palette history from `globalState`. A profile only applies to a browser
without saved state, so test it in a private window; renaming it (in `web/src/main.js` and in the file) gives everybody a
fresh one.
