// Builds node-x web (VS Code in the browser with node-x scripts) into dist/web.
// Modeled on the LO playground (github.com/glebbash/LO, extras/playground): the same VS Code web build and the same
// trick for a persistent scratch workspace, with a node-x runtime instead of a wasm one.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const CACHE = path.join(ROOT, '..', '.cache');
type Config = {
  vscodeWeb: string;
  esbuildWasm: string;
  isomorphicGit: string;
  defaultTheme: string;
  vendor: Record<string, string>;
  openVsx: Record<string, string>;
};
const CFG: Config = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));

/** The part of esbuild's API used here (it's loaded from the unpacked tarball, so there are no types for it). */
type Esbuild = { build(options: Record<string, unknown>): Promise<unknown>; stop?(): void };

async function get(url: string) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res;
}

/** Downloads an npm package tarball once and unpacks it into .cache/node_modules/<name>, returns that folder. */
async function npmPackage(name: string, version: string) {
  const dir = path.join(CACHE, 'node_modules', name);
  const stamp = path.join(dir, '.version');
  if (fs.existsSync(stamp) && fs.readFileSync(stamp, 'utf8') === version) return dir;
  const tgz = path.join(CACHE, `${name.replace('/', '+')}-${version}.tgz`);
  if (!fs.existsSync(tgz)) {
    const url = `https://registry.npmjs.org/${name}/-/${name.split('/').pop()}-${version}.tgz`;
    console.log('downloading', url);
    fs.mkdirSync(CACHE, { recursive: true });
    fs.writeFileSync(tgz, Buffer.from(await (await get(url)).arrayBuffer()));
  }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('tar', ['xzf', tgz, '-C', dir, '--strip-components=1'], { stdio: 'inherit' });
  fs.writeFileSync(stamp, version);
  return dir;
}

/** Downloads a pinned extension from Open VSX once, unpacks its extension/ folder into `target`, returns its manifest. */
async function openVsxExtension(id: string, version: string, target: string) {
  const [publisher, name] = id.split('.');
  const vsix = path.join(CACHE, 'vsix', `${id}-${version}.vsix`);
  if (!fs.existsSync(vsix)) {
    const url = `https://open-vsx.org/api/${publisher}/${name}/${version}/file/${id}-${version}.vsix`;
    console.log('downloading', url);
    fs.mkdirSync(path.dirname(vsix), { recursive: true });
    fs.writeFileSync(vsix, Buffer.from(await (await get(url)).arrayBuffer()));
  }
  const tmp = path.join(CACHE, 'unzip', id);
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  execFileSync('unzip', ['-q', vsix, 'extension/*', '-d', tmp], { stdio: 'inherit' });
  fs.rmSync(target, { recursive: true, force: true });
  fs.cpSync(path.join(tmp, 'extension'), target, { recursive: true });
  return JSON.parse(fs.readFileSync(path.join(target, 'package.json'), 'utf8'));
}

/** node-x's script rules (src/script.rs) as wasm. Rebuilt when Rust can target wasm, else the committed copy is used. */
function buildCore(target: string) {
  const crate = path.join(ROOT, 'core');
  let canBuild = false;
  try {
    canBuild = execFileSync('rustup', ['target', 'list', '--installed'], { encoding: 'utf8' }).includes('wasm32-unknown-unknown');
  } catch {}
  if (!canBuild) {
    console.log('no Rust wasm target, using the committed core/script.wasm');
    return;
  }
  execFileSync('cargo', ['build', '--release', '--target', 'wasm32-unknown-unknown'], { cwd: crate, stdio: 'inherit' });
  fs.copyFileSync(path.join(crate, 'target/wasm32-unknown-unknown/release/node_x_play_core.wasm'), target);
}

export async function buildWeb(out: string) {
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const vscodeOut = path.join(out, 'vscode');

  // VS Code web client (Code - OSS built by the github1s project, MIT). Microsoft's own web-standalone build doesn't
  // allow hosting it. Its vscode/ folder becomes out/, the rest keeps its name, the workbench loads files by path.
  const vscodeDir = await npmPackage('@github1s/vscode-web', CFG.vscodeWeb);
  for (const [from, to] of [
    ['vscode', 'out'],
    ['extensions', 'extensions'],
    ['dependencies', 'dependencies'],
    ['favicon.ico', 'favicon.ico'],
  ]) {
    fs.cpSync(path.join(vscodeDir, from), path.join(vscodeOut, to), { recursive: true });
  }
  const workbenchJs = path.join(vscodeOut, 'out/vs/workbench/workbench.web.main.internal.js');

  // Built-ins we don't want. Their manifests are baked into the workbench bundle, so they get a no-op entry point
  // instead of being deleted. The TypeScript language features stay: they are the editor side of node-x.
  for (const ext of ['TypeScriptTeam.jsts-chat-features', 'prompt-basics', 'html-language-features', 'css-language-features']) {
    const dir = path.join(vscodeOut, 'extensions', ext);
    const manifest = path.join(dir, 'package.json');
    const entry = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, 'utf8')).browser : undefined;
    fs.rmSync(dir, { recursive: true, force: true });
    if (entry) {
      const file = path.join(dir, entry.endsWith('.js') ? entry : `${entry}.js`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'exports.activate = function () {};\nexports.deactivate = function () {};\n');
    }
  }
  dropBuiltinExtension(vscodeOut, workbenchJs, 'mermaid-markdown-features'); // 59 MB
  saveStateMoreOften(workbenchJs);
  // The agents window, unused and close to Cloudflare Pages' 25 MiB per file limit.
  fs.rmSync(path.join(vscodeOut, 'out/vs/sessions'), { recursive: true, force: true });

  // Our extension: its sources and the runtime scripts run on are bundled with esbuild (the wasm build, which
  // runs anywhere Node does), the TypeScript plugin goes where the TypeScript server looks for plugins.
  for (const [name, version] of Object.entries(CFG.vendor)) await npmPackage(name, version);
  const esbuildDir = await npmPackage('esbuild-wasm', CFG.esbuildWasm);
  const esbuild: Esbuild = (await import(pathToFileURL(path.join(esbuildDir, 'lib/main.js')).href)).default;
  const extSrc = path.join(ROOT, 'extensions/node-x');
  const ext = path.join(out, 'extensions/node-x');
  buildCore(path.join(extSrc, 'core/script.wasm'));
  fs.mkdirSync(ext, { recursive: true });
  const common = { bundle: true, logLevel: 'warning', nodePaths: [path.join(CACHE, 'node_modules')], target: 'es2022', legalComments: 'none' };
  await esbuild.build({
    ...common,
    entryPoints: [path.join(extSrc, 'src/extension.js')],
    outfile: path.join(ext, 'extension.js'),
    format: 'cjs',
    platform: 'browser',
    external: ['vscode'],
    alias: { 'esbuild-wasm/lib/browser.js': path.join(esbuildDir, 'lib/browser.js') },
    plugins: [
      {
        // esbuild's own timers, see src/timers.js.
        name: 'esbuild-timers',
        setup(build: { onLoad(options: { filter: RegExp }, cb: (args: { path: string }) => unknown): void }) {
          build.onLoad({ filter: /esbuild-wasm[\\/]lib[\\/]browser\.js$/ }, (a) => ({
            contents:
              `var { setTimeout, clearTimeout } = require(${JSON.stringify(path.join(extSrc, 'src/timers.js'))});\n` +
              fs.readFileSync(a.path, 'utf8'),
            loader: 'js',
          }));
        },
      },
    ],
  });
  await esbuild.build({
    ...common,
    entryPoints: [path.join(extSrc, 'src/runtime/index.js')],
    outfile: path.join(ext, 'runtime.js'),
    format: 'iife',
    platform: 'browser',
    minify: true,
  });
  esbuild.stop?.();
  fs.copyFileSync(path.join(extSrc, 'package.json'), path.join(ext, 'package.json'));
  fs.cpSync(path.join(extSrc, 'core'), path.join(ext, 'core'), { recursive: true });
  fs.cpSync(path.join(extSrc, 'ts-plugin'), path.join(ext, 'node_modules/node-x-ts-plugin-web'), { recursive: true });
  fs.mkdirSync(path.join(ext, 'vendor/esbuild'), { recursive: true });
  for (const f of ['esbuild.wasm', 'LICENSE.md']) fs.copyFileSync(path.join(esbuildDir, f), path.join(ext, 'vendor/esbuild', f));
  // isomorphic-git for the Source Control view and the shell's git, like the LO playground: its UMD build has its
  // dependencies inside and is loaded when git starts, with the bundled Buffer passed in (src/git.js).
  const gitDir = await npmPackage('isomorphic-git', CFG.isomorphicGit);
  fs.mkdirSync(path.join(ext, 'vendor/isomorphic-git'), { recursive: true });
  for (const f of ['index.umd.min.js', 'LICENSE.md']) fs.copyFileSync(path.join(gitDir, f), path.join(ext, 'vendor/isomorphic-git', f));
  // Licenses of what's bundled in.
  const notices = Object.keys(CFG.vendor)
    .map((name) => {
      const dir = path.join(CACHE, 'node_modules', name);
      const lic = fs.readdirSync(dir).find((f) => /^licen[cs]e/i.test(f));
      return lic ? `${name}\n\n${fs.readFileSync(path.join(dir, lic), 'utf8').trim()}\n` : null;
    })
    .filter(Boolean);
  fs.writeFileSync(path.join(ext, 'THIRD-PARTY-NOTICES.txt'), notices.join('\n---\n\n'));
  const extensions = ['node-x'];

  // Extensions from Open VSX, at the versions pinned in config.json (the GitHub theme, like the LO playground).
  const themes: string[] = [];
  for (const [id, version] of Object.entries(CFG.openVsx)) {
    const dir = id.toLowerCase();
    const manifest = await openVsxExtension(id, version, path.join(out, 'extensions', dir));
    themes.push(...(manifest.contributes?.themes ?? []).map((t: { label: string }) => t.label));
    extensions.push(dir);
  }
  if (CFG.defaultTheme !== 'Dark Modern' && !themes.includes(CFG.defaultTheme)) {
    throw new Error(`defaultTheme "${CFG.defaultTheme}" isn't in any extension, these are: ${themes.join(', ')}`);
  }

  // VS Code asks for package.nls.json of every extension, avoid the 404s.
  for (const name of extensions) {
    const nls = path.join(out, 'extensions', name, 'package.nls.json');
    if (!fs.existsSync(nls)) fs.writeFileSync(nls, '{}\n');
  }

  fs.cpSync(path.join(ROOT, 'src'), out, { recursive: true });
  fs.writeFileSync(
    path.join(out, 'web-config.json'),
    JSON.stringify({ extensions, defaultTheme: CFG.defaultTheme, vscodeWeb: CFG.vscodeWeb }),
  );
}

/**
 * VS Code web saves UI state (open editors, panels) to IndexedDB every 5s when idle. A browser reload doesn't wait for
 * a save, so whatever changed since the last one (often the file just opened) was lost. Saving every second makes
 * that window small, and main.js sends the reload keys through VS Code's own reload, which saves first.
 */
function saveStateMoreOften(workbenchJs: string) {
  const from = 'BROWSER_DEFAULT_FLUSH_INTERVAL=5*1e3';
  const src = fs.readFileSync(workbenchJs, 'utf8');
  if (src.split(from).length !== 2) throw new Error('state save interval not found in the workbench bundle, check saveStateMoreOften');
  fs.writeFileSync(workbenchJs, src.replace(from, 'BROWSER_DEFAULT_FLUSH_INTERVAL=1e3'));
}

/** Removes a built-in extension: its folder and its entry in the list baked into the workbench bundle. */
function dropBuiltinExtension(vscodeOut: string, workbenchJs: string, name: string) {
  fs.rmSync(path.join(vscodeOut, 'extensions', name), { recursive: true, force: true });
  const src = fs.readFileSync(workbenchJs, 'utf8');
  const start = src.indexOf(`{extensionPath:${JSON.stringify(name)},`);
  if (start < 0) throw new Error(`built-in extension ${name} not found in the workbench bundle`);
  // the end of the object literal, skipping over string literals
  let depth = 0;
  let end = -1;
  for (let i = start; i < src.length; i++) {
    const c = src[i];
    if (c === '"' || c === "'" || c === '`') {
      for (i++; src[i] !== c; i++) if (src[i] === '\\') i++;
    } else if (c === '{') {
      depth++;
    } else if (c === '}' && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  if (end < 0) throw new Error(`end of the ${name} entry not found`);
  const [from, to] = src[start - 1] === ',' ? [start - 1, end] : [start, end + 1];
  fs.writeFileSync(workbenchJs, src.slice(0, from) + src.slice(to));
}
