#!/usr/bin/env -S node-x --node=24
// Usage:
//   ./build.ts              // landing page, install.sh and node-x web
//   ./build.ts serve [port] // start a server for local dev

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import url from "node:url";

const ROOT = path.dirname(url.fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(ROOT, "..");
const DIST = path.join(ROOT, "dist");

main();

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "serve") {
    await build();
    serve(Number(rest[0] ?? 8080));
  } else {
    await build();
  }
}

async function build() {
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(DIST, { recursive: true });

  fs.cpSync(path.join(ROOT, "src"), DIST, { recursive: true });
  fs.cpSync(path.join(ROOT, "public"), DIST, { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, "install.sh"),
    path.join(DIST, "install.sh"),
  );

  const { buildWeb } = await import("./web/build.ts");
  await buildWeb(path.join(DIST, "web"));

  console.log("built ->", DIST);
}

/** Static server for dist/ that applies the rules from _headers, like Cloudflare Pages. */
function serve(port: number) {
  const TYPES: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".css": "text/css",
    ".json": "application/json",
    ".wasm": "application/wasm",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".gif": "image/gif",
    ".ico": "image/x-icon",
    ".ttf": "font/ttf",
    ".woff": "font/woff",
    ".woff2": "font/woff",
    ".sh": "text/plain; charset=utf-8",
  };
  const rules = parseHeaders(path.join(DIST, "_headers"));

  http
    .createServer((req, res) => {
      const pathname = decodeURIComponent(
        new URL(req.url ?? "/", "http://x").pathname,
      );
      let file = path.join(DIST, pathname);
      if (!file.startsWith(DIST)) {
        return res.writeHead(403).end();
      }

      if (fs.existsSync(file) && fs.statSync(file).isDirectory()) {
        if (!pathname.endsWith("/")) {
          return res.writeHead(301, { Location: pathname + "/" }).end();
        }

        file = path.join(file, "index.html");
      }

      if (!fs.existsSync(file)) {
        return res.writeHead(404).end("not found");
      }

      res.setHeader(
        "Content-Type",
        TYPES[path.extname(file)] ?? "application/octet-stream",
      );

      for (const rule of rules) {
        if (rule.match.test(pathname)) {
          for (const [k, v] of rule.headers) {
            res.setHeader(k, v);
          }
        }
      }

      fs.createReadStream(file).pipe(res);
    })
    .listen(port, () => console.log(`http://localhost:${port}`));
}

type Rule = { match: RegExp; headers: [string, string][] };

function parseHeaders(file: string): Rule[] {
  if (!fs.existsSync(file)) {
    return [];
  }

  const rules: Rule[] = [];
  for (const line of fs.readFileSync(file, "utf8").split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) {
      continue;
    }

    if (!/^\s/.test(line)) {
      const pattern = line
        .trim()
        .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\*/g, ".*");
      rules.push({ match: new RegExp(`^${pattern}$`), headers: [] });
    } else {
      const i = line.indexOf(":");
      const lastRuleHeaders = rules.at(-1)?.headers;
      lastRuleHeaders?.push([
        line.slice(0, i).trim(),
        line.slice(i + 1).trim(),
      ]);
    }
  }

  return rules;
}
