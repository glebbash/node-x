#!/usr/bin/env -S node-x --node=24
// Usage:
//   ./build.ts              // landing page, install.sh and node-x web
//   ./build.ts serve [port] // start a server for local dev, rebuilding on changes

import { spawn } from "node:child_process";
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
    watch();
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
    ".woff2": "font/woff2",
    ".sh": "text/plain; charset=utf-8",
  };
  http
    .createServer((req, res) => {
      const pathname = decodeURIComponent(
        new URL(req.url ?? "/", "http://x").pathname,
      );
      let file = path.join(DIST, pathname);
      if (!file.startsWith(DIST)) {
        return res.writeHead(403).end();
      }

      if (fs.statSync(file, { throwIfNoEntry: false })?.isDirectory()) {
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

      for (const rule of parseHeaders(path.join(DIST, "_headers"))) {
        if (rule.match.test(pathname)) {
          for (const [k, v] of rule.headers) {
            res.setHeader(k, v);
          }
        }
      }

      // a rebuild can remove the file at any moment
      fs.createReadStream(file)
        .on("error", () => res.destroy())
        .pipe(res);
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

/**
 * Rebuilds when a source changes, in a new process so that edits to web/build.ts apply too. Polls, because recursive
 * fs.watch on Linux misses changes.
 */
function watch() {
  // not all of site/: the build writes to dist/, .cache/ and web/core/target/
  const sources = [
    "src/**",
    "public/**",
    "web/{src,extensions,core/src}/**",
    "build.ts",
    "web/{build.ts,config.json}",
    "../{install.sh,src/script.rs}",
  ];
  const snapshot = () =>
    fs
      // the build writes script.wasm itself
      .globSync(sources, { cwd: ROOT, exclude: ["**/script.wasm"] })
      .map((file) => {
        const stat = fs.statSync(path.join(ROOT, file), {
          throwIfNoEntry: false,
        });
        return `${file} ${stat?.mtimeMs}`;
      })
      .join("\n");

  let built = snapshot();
  const poll = () => {
    const current = snapshot();
    if (current === built) {
      setTimeout(poll, 500);
      return;
    }

    built = current;
    const script = url.fileURLToPath(import.meta.url);
    spawn(process.execPath, [...process.execArgv, script], {
      stdio: "inherit",
    }).on("exit", () => setTimeout(poll, 500));
  };
  poll();
}
