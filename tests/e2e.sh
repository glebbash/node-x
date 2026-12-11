#!/usr/bin/env bash
# End-to-end check: real scripts, real npm installs, real tsserver.
#   tests/e2e.sh [path/to/node-x]
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
bin="${1:-$here/target/debug/node-x}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
export NODE_X_CACHE_DIR="$work/cache" NODE_X_DATA_DIR="$work/data"

echo "== run"
out="$("$bin" "$here/examples/hello.mjs" one two)"
echo "$out"
grep -q 'ms: 172800000' <<<"$out"
grep -q 'args: one two' <<<"$out"
"$bin" "$here/examples/server.ts" e2e | tee "$work/server.out"
grep -q "hello: 'e2e'" "$work/server.out"

echo "== exit code passes through"
printf 'process.exit(7)\n' > "$work/exit.mjs"
set +e; "$bin" "$work/exit.mjs"; code=$?; set -e
[ "$code" = 7 ]

echo "== unpinned import is an error"
printf "import x from 'npm:chalk'\n" > "$work/bad.mjs"
! "$bin" "$work/bad.mjs" 2>/dev/null

echo "== cache + tsserver plugin"
"$bin" cache "$here/examples/server.ts" "$here/examples/hello.mjs"
tsdk="$("$bin" tsdk)"
(cd "$work" && npm init -y >/dev/null && npm i typescript@5 --no-audit --no-fund --loglevel=error)
NODE_X_BIN="$bin" NODE_X_TSSERVER="$work/node_modules/typescript/lib/tsserver.js" \
  node "$here/tests/tsserver.mjs" "$tsdk" "$here/examples/server.ts" "$here/examples/hello.mjs"
echo "all good"
