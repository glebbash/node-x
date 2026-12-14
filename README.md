# node-x

**npm packages and proper TypeScript in a single Node script.** No `package.json`, no `node_modules`, no `tsconfig.json`, no install step, and full types in your editor.

![The same hello script written and run twice, side by side. node-x: open the file, pick a chalk version from the editor's list, run it, and the folder holds only hello.ts. The usual way: npm init, install TypeScript, tsx and Node's types, tsc --init, set the module type, npm i chalk, then run, and the folder ends up with five entries.](docs/race.gif)

## No project, just a script

```ts
#!/usr/bin/env -S node-x --node=24
import chalk from 'npm:chalk@6.0.1';

const name = process.argv[2] ?? 'World';
console.log('Hello', chalk.green(name));
```

```console
$ chmod +x hello.ts
$ ./hello.ts world
Hello world
```

The package versions are in the imports and the Node version is in the shebang, so the file says everything it needs. Drop it in `~/bin`, send it to a friend, come back to it in a year.

- **Types before the first run.** Open the file and VS Code fetches Node's types and your packages in the background. The squiggles go away on their own.
- **Versions as you type.** Type `'npm:chalk@` and the editor lists chalk's versions, latest first.
- **Nothing lands next to your script.** Packages go into a shared cache, and scripts with the same imports share one install.
- **The Node you already have.** node-x uses your `node`, or one from nvm, fnm, Volta, mise, asdf or n, and downloads one only when nothing fits.

## Install

```sh
curl -fsSL https://node-x.dev/install.sh | bash
```

Linux, macOS and WSL. It puts one binary in `~/.local/bin`, then asks whether to set up your editor ([what that does](#editor-setup)). The site serves [`install.sh`](install.sh) from main, so `curl -fsSL https://raw.githubusercontent.com/glebbash/node-x/main/install.sh | bash` does the same thing. Windows builds are on the [releases page](https://github.com/glebbash/node-x/releases), or build it with `cargo install --git https://github.com/glebbash/node-x`.

Or try it first in the [playground](https://node-x.dev/play/), VS Code in your browser.

## Why not just _?

- **Deno or Bun?** They're different runtimes. node-x runs your script on plain `node`, with npm and your `~/.npmrc` as they are. If a script outgrows node-x, give it a `package.json` and keep running it with `node`.
- **A custom loader?** `node --import ./loader.mjs` needs a loader path that's the same on every machine, runs on whatever Node is active, and the editor still doesn't know the types.
- **A global npm package?** It lives inside one Node install, so it's gone when nvm or fnm switches versions and the shebang stops working.
- **A `package.json` per script?** Then it's a folder and an install step, not a file.

The whole story, wall by wall, is in [Why node-x exists](docs/problem.md).

## How node-x approaches the problem

Everything node-x does was already possible with plain Node and plain TypeScript. It does the setup for you, per file, so you never see it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/how-it-works-dark.png">
  <img src="docs/how-it-works-light.png" alt="Running hello.ts starts the node-x binary, which npm installs the pinned packages into a shared cache and starts node with a resolver hook that loads them from there. Opening hello.ts in your editor uses the editor's own TypeScript with one node-x plugin, which reads types and versions from the same cache.">
</picture>

- **A small binary**, about 2 MB, with nothing else to install. It reads the shebang and the imports, picks a Node, installs the pinned packages with that Node's own npm into the cache, then starts `node` with a resolver hook.
- **A resolver hook**, loaded with `node --import`. It points `npm:chalk@6.0.1` at the cached copy. The rest is stock Node, including its built-in TypeScript support.
- **A TypeScript server wrapper** for your editor. It loads the editor's own TypeScript with one plugin added, which points `npm:` imports at the same cache and gives the file Node's types. `node-x check` typechecks scripts from the command line with the newest TypeScript.

## Editor setup

The installer asks before touching your editor, and you can change your mind any time:

```sh
node-x setup vscode            # turn it on
node-x setup vscode --remove   # turn it off
node-x setup vscode --dry-run  # show what it would change
```

It sets one thing: `typescript.tsdk` in your user settings for VS Code, Cursor, VSCodium and Windsurf, whichever you have, after backing up `settings.json` next to it. That points the editor at a small wrapper in node-x's data folder. The wrapper starts the editor's own TypeScript with the node-x plugin added. The plugin only touches files with a node-x shebang, so other files and projects behave exactly as before. A project that picks its own TypeScript wins inside that project.

## Is it for you?

Yes, for scripts and small tools you keep in a folder, trying a package without making a project, and small servers, bots and cron jobs that fit in a file or two.

No, once you have several files that each need their own packages, a library you publish, or anything you bundle for the browser. Those want a `package.json`.

## More

- [Why node-x exists](docs/problem.md): sending one script with one npm package, every wall you hit on the way, and the usual ways out
- [Guide](docs/guide.md): commands, the editor side, picking a Node version, limitations and development
- [Examples](examples): [hello](examples/hello.ts), a [kitchen sink](examples/kitchen-sink.mjs) of every import style, and a tiny [Hono server](examples/server.ts)

## License

[MIT](LICENSE)
