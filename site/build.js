// Builds node-x.dev into dist/ and serves it locally.
//
//   node build.js            landing page, install.sh and the playground
//   node build.js --no-play  landing page and install.sh only (fast)
//   node build.js serve [port]
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(ROOT, '..');
const DIST = path.join(ROOT, 'dist');

const [command, ...rest] = process.argv.slice(2);
if (command === 'serve') {
  serve(Number(rest[0] ?? 8080));
} else {
  await build({ play: !process.argv.includes('--no-play') });
}

async function build({ play }) {
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(DIST, { recursive: true });

  fs.cpSync(path.join(ROOT, 'src'), DIST, { recursive: true });
  fs.cpSync(path.join(ROOT, 'public'), DIST, { recursive: true });
  // The installer is served from the site, straight from the repo.
  fs.copyFileSync(path.join(REPO_ROOT, 'install.sh'), path.join(DIST, 'install.sh'));

  if (play) {
    const { buildPlayground } = await import('./play/build.js');
    await buildPlayground(path.join(DIST, 'play'));
  }
  console.log('built ->', DIST);
}

/** Static server for dist/ that applies the rules from _headers, like Cloudflare Pages. */
function serve(port) {
  const TYPES = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript',
    '.mjs': 'text/javascript',
    '.css': 'text/css',
    '.json': 'application/json',
    '.wasm': 'application/wasm',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.ico': 'image/x-icon',
    '.ttf': 'font/ttf',
    '.woff': 'font/woff',
    '.woff2': 'font/woff2',
    '.sh': 'text/plain; charset=utf-8',
  };
  const rules = parseHeaders(path.join(DIST, '_headers'));

  http
    .createServer((req, res) => {
      const pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
      let file = path.join(DIST, pathname);
      if (!file.startsWith(DIST)) return res.writeHead(403).end();
      if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
        if (!pathname.endsWith('/')) return res.writeHead(301, { Location: pathname + '/' }).end();
        file = path.join(file, 'index.html');
      }
      if (!fs.existsSync(file)) return res.writeHead(404).end('not found');
      res.setHeader('Content-Type', TYPES[path.extname(file)] ?? 'application/octet-stream');
      for (const rule of rules) {
        if (rule.match.test(pathname)) for (const [k, v] of rule.headers) res.setHeader(k, v);
      }
      fs.createReadStream(file).pipe(res);
    })
    .listen(port, () => console.log(`http://localhost:${port}`));
}

function parseHeaders(file) {
  if (!fs.existsSync(file)) return [];
  const rules = [];
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      const pattern = line.trim().replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      rules.push({ match: new RegExp(`^${pattern}$`), headers: [] });
    } else {
      const i = line.indexOf(':');
      rules.at(-1)?.headers.push([line.slice(0, i).trim(), line.slice(i + 1).trim()]);
    }
  }
  return rules;
}
