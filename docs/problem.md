# Why node-x exists

A script should be one file. You write it, you run it, you send it to someone and they run it too.

Node and TypeScript get you surprisingly close to that today. Then you add one npm package and it falls apart. This page walks through it wall by wall, and at every wall asks one question: **does it have to be this way?** ([Skip to node-x's answer.](#what-node-x-does))

Everything below was run in December 2026 on Node 26.15, npm 11.21 and TypeScript 6.0.3, the version VS Code ships. Errors are copied from real runs, trimmed to the line that matters.

## The task

Print a colored greeting with [chalk](https://www.npmjs.com/package/chalk) and send it to a coworker. They open it, change something, and run it.

```ts
// hello.ts
import chalk from 'chalk';

const name = process.argv[2] ?? 'world';
console.log('Hello', chalk.green(name));
```

Four lines, and Node runs `.ts` files directly now. How hard can it be?

## Part 1: getting it to run

### 1. Node doesn't know where chalk is

```console
$ node hello.ts
Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'chalk' imported from ./hello.ts
```

`'chalk'` names a package, but not which version or where it lives.

**Does it have to be?** No. Node can't guess, but the file could say. Deno takes `npm:chalk@6.0.1` and Bun takes `chalk@6.0.1`. Node only takes a bare name, so the answer has to live in some other file.

### 2. One package, three new things

```console
$ npm i chalk
$ ls
hello.ts  node_modules  package-lock.json  package.json
```

The script is now a project. `package.json` says `"chalk": "^6.0.1"`, a range, so a fresh install next month may get a different chalk. The lockfile holds it still, as long as it travels with the script and everyone runs `npm ci`.

Installing chalk anywhere else doesn't help. `npm i -g chalk`, `NODE_PATH` and `npx -p chalk node hello.ts` all end in the same `ERR_MODULE_NOT_FOUND`, because ES modules only look in `node_modules` folders above the file.

**Does it have to be?** Not really. npm already keeps every package it downloads in a shared cache in your home folder. The copy next to your script exists only because that's where Node looks, and the version sits in a second file only because the import can't hold it.

### 3. Then Node complains about the file npm made

```console
$ node hello.ts
Warning: Module type of file:///.../hello.ts is not specified and it doesn't parse as CommonJS.
Reparsing as ES module because module syntax was detected. This incurs a performance overhead.
To eliminate this warning, add "type": "module" to ./package.json.
Hello world
```

A lone `.ts` file with the same `import` runs with no warning. This one appears because npm wrote a `package.json` without a `"type"`, and now Node wants you to write down what it already worked out.

**Does it have to be?** No. It's two tools disagreeing about a file you never asked for. You run `npm pkg set type=module`, or rename the script to `hello.mts`. Either way it's step four of a four-line script.

### 4. Sending it

Send just `hello.ts` and your coworker hits wall 1. So you send the folder, minus `node_modules`, with a note: "run `npm ci` first". They do, on the Node 22 they've had for a while:

```console
$ node hello.ts
TypeError [ERR_UNKNOWN_FILE_EXTENSION]: Unknown file extension ".ts" for ./hello.ts
```

Node 22 runs TypeScript without a flag only from 22.18 on. Theirs is older.

**Does it have to be?** Partly. Node versions will always differ. What's missing is a place for the file to say which one it needs. `package.json` has `"engines"`, but npm only warns about it and Node never reads it.

## Part 2: they open the file

### 5. The editor and Node disagree

They update Node, run `npm ci`, and open `hello.ts` in VS Code to change the greeting. chalk resolves. `process` doesn't:

```
hello.ts:3  Cannot find name 'process'. Do you need to install type definitions for node?
            Try `npm i --save-dev @types/node` and then add 'node' to the types field in your tsconfig.
```

They run `npm i -D @types/node`. Still red. TypeScript 6 stopped loading `@types` packages on its own, and the fix it suggests needs a tsconfig that doesn't exist.

So they make one the official way, with `tsc --init`. `process` is *still* red, because the generated config sets `"types": []`. And the helper file they just split out is red now too:

```
hello.ts:2  An import path can only end with a '.ts' extension when 'allowImportingTsExtensions' is enabled.
```

That's `import { shout } from './helper.ts'`. Node insists on the `.ts` in that path. TypeScript's default config forbids it.

Here's the config that matches what Node actually does. Nobody types it from memory:

```json
{
  "compilerOptions": {
    "module": "nodenext",
    "types": ["node"],
    "noEmit": true,
    "allowImportingTsExtensions": true,
    "erasableSyntaxOnly": true
  }
}
```

Leave out that last line and the editor happily accepts an `enum`, which Node then refuses:

```console
$ node hello.ts
SyntaxError [ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX]: TypeScript enum is not supported in strip-only mode
```

**Does it have to be?** No. Node already decided how it runs TypeScript: strip the types, keep `.ts` in imports, tell ESM from CommonJS by the syntax. That's a handful of fixed rules, and TypeScript has an option for each. The file even hints that it's a Node script, with a `package.json` beside it or a `#!/usr/bin/env node` on top. Nothing connects the two, so everyone wires them up by hand.

## The tally

What you wanted to send:

```
hello.ts
```

What you sent:

```
hello.ts
package.json        one dependency as a range, plus "type": "module"
package-lock.json
tsconfig.json       five options that have to be exactly right
a note              "Node 22.18 or newer, run npm ci, then open it"
```

Nobody was careless here. Each file solves a real problem. They're a project's answers, and the question was a script. Even if an AI writes all five for you, your coworker still receives five files.

## The usual ways out

Each of these fixes something. Hold them up against both halves of the task: your coworker has to **run** the script, and then **edit** it.

- **One scripts folder with tsx.** One `package.json` and tsconfig shared by every script in `~/scripts`. Honestly great for your own scripts. It falls short when one script leaves the folder: it can't take its packages with it, and every script shares one version of each package.
- **Bundle it.** esbuild turns `hello.ts` into one `hello.mjs` that runs on any Node. It's also 565 lines of chalk with your four at the bottom. They can run it, but not really edit it.
- **Vendor chalk.** Copy it into the folder. A good habit for a project, but now the script is a folder.
- **URL imports.** Browsers do it, so why not Node? Node tried, behind a flag from 17.6, and [removed it](https://github.com/nodejs/node/pull/53822) in 2024. Code pulled from any host at run time was a security mess anyway. npm isn't perfect, but published versions can't be overwritten and installs are checked against hashes. It's where the packages are.
- **Deno.** The closest thing. `import chalk from 'npm:chalk@6.0.1'` in one file, and it runs. If you're happy on Deno, use Deno. But it's a different runtime, with its own permission prompts (chalk reads environment variables, so it asks for `-E`), and the editor needs the Deno extension switched on per folder.
- **Bun.** `import chalk from 'chalk@6.0.1'` installs and runs. The editor doesn't understand that import (`Cannot find module 'chalk@6.0.1'`), and it's also a different runtime.
- **A loader plus an editor extension.** That's what node-x is underneath. Installed separately, they're two things that have to agree on where packages live and which rules apply.

## What node-x does

```ts
#!/usr/bin/env -S node-x --node=24
import chalk from 'npm:chalk@6.0.1';

const name = process.argv[2] ?? 'world';
console.log('Hello', chalk.green(name));
```

Your coworker installs node-x once:

```sh
curl -fsSL https://github.com/glebbash/node-x/releases/latest/download/install.sh | bash
```

That puts one binary in `~/.local/bin` and asks whether to set up VS Code. Then `./hello.ts world` runs, and in the editor chalk and `process` have types and nothing is red.

| Wall | With node-x |
| --- | --- |
| Where's chalk? | The import says, down to the version. |
| `package.json`, lockfile, `node_modules` | Made for you in a shared cache, not next to the script. |
| The `"type"` warning | There's no `package.json` for Node to warn about. |
| Version ranges | Exact versions only. What you import can't drift, though its own dependencies still can. |
| Which Node? | The shebang says `--node=24`. node-x uses one you have, or downloads it. |
| The editor | It gives the file Node's types and Node's rules, so `enum` is flagged and `.ts` imports are fine. |

It's still Node: stock Node with a resolver hook, and your editor's own TypeScript with one plugin. One install sets up both, reading the same cache, so they can't disagree. The [README](../README.md#how-node-x-approaches-the-problem) has the picture.

## What node-x doesn't do

**It hides the setup, it doesn't remove it.** Behind every script there's still a `package.json`, a lockfile, an `npm install`, a `node_modules` and the TypeScript settings from wall 5. node-x keeps them in a cache where you never see them. Nothing got simpler, it just got out of your way.

For a project, hiding is the wrong call, because you want to see the lockfile. For a script, hiding is the whole point. Once a script grows into several files that each want their own packages, it's a project, and it should get a `package.json`.

It has rough edges. Windows has no shebang, so there it's `node-x hello.ts`. The first run needs the network. The editor part needs TypeScript 5 or 6, because TypeScript 7 can't load plugins yet, and a project that picks its own TypeScript skips it. The [guide](guide.md#limitations) has the full list.

It's also still npm. A pinned version can't change under you, but it can still be a bad version. Pinning narrows the risk, it doesn't remove it.

And none of this is out of reach for Node and TypeScript themselves: a version in the import, a shared package store, an editor that treats a Node script as a Node script. Maybe they'll get there; nobody has promised it. node-x is a makeshift fix for as long as they don't.
