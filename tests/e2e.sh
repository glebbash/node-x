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
NO_COLOR=1 "$bin" "$here/examples/hello.ts" e2e | tee "$work/hello.out"
grep -q 'hello, e2e!' "$work/hello.out"
out="$("$bin" "$here/examples/kitchen-sink.mjs" one two)"
echo "$out"
grep -q 'ms: 172800000' <<<"$out"
grep -q 'args: one two' <<<"$out"

echo "== server"
"$bin" cache --no-types "$here/examples/server.ts"
PORT=38765 "$bin" "$here/examples/server.ts" &
pid=$!
for _ in $(seq 1 50); do curl -fs "http://127.0.0.1:38765/?name=e2e" > "$work/server.out" 2>/dev/null && break; sleep 0.2; done
kill "$pid" 2>/dev/null || true
cat "$work/server.out"; echo
grep -q '"hello":"e2e"' "$work/server.out"

echo "== exit code passes through"
printf 'process.exit(7)\n' > "$work/exit.mjs"
set +e; "$bin" "$work/exit.mjs"; code=$?; set -e
[ "$code" = 7 ]

echo "== unpinned import is an error"
printf "import x from 'npm:chalk'\n" > "$work/bad.mjs"
! "$bin" "$work/bad.mjs" 2>/dev/null

echo "== a range or tag is an error that names an exact version"
printf "import ms from 'npm:ms@^2.0.0'\n" > "$work/range.mjs"
set +e; err="$("$bin" "$work/range.mjs" 2>&1)"; code=$?; set -e
echo "$err"
[ "$code" = 1 ]
grep -q "isn't an exact version" <<<"$err"
grep -q '"npm:ms@2\.' <<<"$err"

echo "== npm: imports don't work in a helper without a node-x shebang"
printf "import ms from 'npm:ms@2.1.1'\nexport const day = ms('1d')\n" > "$work/helper.mjs"
printf "import { day } from './helper.mjs'\nconsole.log(day)\n" > "$work/uses-helper.mjs"
set +e; err="$("$bin" "$work/uses-helper.mjs" 2>&1)"; code=$?; set -e
echo "$err"
[ "$code" = 1 ]
grep -q "helper.mjs imports \"npm:ms@2.1.1\", but it isn't a node-x script" <<<"$err"
grep -q 'move the import into uses-helper.mjs' <<<"$err"

echo "== node-x scripts imported by path get their own pins"
mkdir -p "$work/multi/one" "$work/multi/two"
printf "#!/usr/bin/env -S node-x\nimport ms from 'npm:ms@2.1.3'\nexport default () => 'one ' + ms('1m')\n" > "$work/multi/one/build.mjs"
printf "#!/usr/bin/env -S node-x\nimport { createRequire } from 'node:module'\nconst lp = createRequire(import.meta.url)('npm:left-pad@1.3.0')\nexport default () => 'two ' + lp('x', 3)\n" > "$work/multi/two/build.mjs"
printf "#!/usr/bin/env -S node-x\nimport ms from 'npm:ms@2.1.1'\nconsole.log('main ' + ms('1s'))\nfor (const s of ['one', 'two']) console.log((await import('./' + s + '/build.mjs')).default())\n" > "$work/multi/main.mjs"
out="$("$bin" "$work/multi/main.mjs" 2>&1)"
echo "$out"
grep -q 'main 1000' <<<"$out"
grep -q 'one 60000' <<<"$out"
grep -q 'two   x' <<<"$out"

echo "== npm packages can't use npm: imports"
mkdir -p "$work/multi/node_modules/pkg"
printf "import ms from 'npm:ms@2.1.1'\nexport default ms\n" > "$work/multi/node_modules/pkg/index.mjs"
printf "#!/usr/bin/env -S node-x\nimport pkg from './node_modules/pkg/index.mjs'\nconsole.log(pkg)\n" > "$work/multi/pkg.mjs"
set +e; err="$("$bin" "$work/multi/pkg.mjs" 2>&1)"; code=$?; set -e
echo "$err"
[ "$code" = 1 ]
grep -q "it's part of an npm package" <<<"$err"

echo "== watch picks up edits and new imports"
printf "console.log('watch one')\n" > "$work/w.mjs"
"$bin" --watch "$work/w.mjs" > "$work/watch.out" 2>&1 &
wpid=$!
wait_for() { for _ in $(seq 1 150); do grep -q "$1" "$work/watch.out" && return 0; sleep 0.2; done; cat "$work/watch.out"; return 1; }
wait_for 'watch one'
# Write in place, the way editors save.
printf "import ms from 'npm:ms@2.1.1'\nconsole.log('watch two', ms('2d'))\n" > "$work/w.mjs.new"
cat "$work/w.mjs.new" > "$work/w.mjs"
wait_for 'watch two 172800000'
kill "$wpid" 2>/dev/null || true
wait "$wpid" 2>/dev/null || true
cat "$work/watch.out"

echo "== cache skips install scripts, the first run does them once"
printf "import 'npm:core-js@3.39.0/actual/array/at.js'\nconsole.log([1, 2].at(-1))\n" > "$work/scripts.mjs"
"$bin" cache --no-types "$work/scripts.mjs"
deps="$(ls -d "$NODE_X_CACHE_DIR"/deps/*/ | while read -r d; do [ -f "$d/.node-x-scripts" ] && echo "$d"; done)"
[ -n "$deps" ]
"$bin" "$work/scripts.mjs" 2> "$work/scripts.err" | grep -q '^2$'
grep -q 'running install scripts for core-js' "$work/scripts.err"
[ ! -f "$deps/.node-x-scripts" ]
"$bin" "$work/scripts.mjs" 2> "$work/scripts.err" | grep -q '^2$'
! grep -q 'install scripts' "$work/scripts.err"

echo "== several first runs at once rebuild once"
"$bin" cache --force --no-types "$work/scripts.mjs"
[ -f "$deps/.node-x-scripts" ]
for i in 1 2 3 4; do "$bin" "$work/scripts.mjs" > "$work/par$i.out" 2> "$work/par$i.err" & done
wait
for i in 1 2 3 4; do grep -q '^2$' "$work/par$i.out"; done
[ "$(cat "$work"/par*.err | grep -c 'running install scripts')" = 1 ]

echo "== a package.json and node_modules nearby don't leak into the script"
near="$work/near" && mkdir -p "$near/node_modules/chalk" "$near/tmp"
printf '{"name":"near"}\n' > "$near/package.json"
printf '{"name":"chalk","main":"index.js"}\n' > "$near/node_modules/chalk/package.json"
printf 'module.exports = { blue: (s) => s }\n' > "$near/node_modules/chalk/index.js"
printf "export const greet = (who: string): string => 'near ' + who\n" > "$near/tmp/dep.ts"
printf "import { greet } from './dep.ts'\nconsole.log(greet(process.argv[2]))\n" > "$near/tmp/hello.ts"
"$bin" "$near/tmp/hello.ts" one > "$near/out" 2> "$near/err"
cat "$near/out" "$near/err"
grep -q 'near one' "$near/out"
! grep -q 'MODULE_TYPELESS_PACKAGE_JSON' "$near/err"
printf '{"name":"near","type":"commonjs"}\n' > "$near/package.json"
"$bin" "$near/tmp/hello.ts" two | grep -q 'near two'
printf "import chalk from 'chalk'\nconsole.log(chalk.blue('x'))\n" > "$near/tmp/bare.ts"
set +e; err="$("$bin" "$near/tmp/bare.ts" 2>&1)"; code=$?; set -e
echo "$err"
[ "$code" = 1 ]
grep -q '"npm:chalk@<version>"' <<<"$err"

echo "== cache + tsserver plugin"
"$bin" cache "$here/examples/server.ts" "$here/examples/hello.ts" "$here/examples/kitchen-sink.mjs"
tsdk="$("$bin" tsdk)"
# The plugin runs on whatever TypeScript the editor has: the newest, the
# newest 5.x, and the oldest it supports (5.0).
mkdir -p "$work/ts6" && (cd "$work/ts6" && npm init -y >/dev/null && npm i typescript@6 --no-audit --no-fund --loglevel=error)
(cd "$work" && npm init -y >/dev/null && npm i typescript@5 --no-audit --no-fund --loglevel=error)
mkdir -p "$work/ts50" && (cd "$work/ts50" && npm init -y >/dev/null && npm i typescript@5.0 --no-audit --no-fund --loglevel=error)
for ts in "$work/ts6/node_modules/typescript" "$work/node_modules/typescript" "$work/ts50/node_modules/typescript"; do
  v="$(node -p "require('$ts/package.json').version")"
  echo "-- TypeScript $v"
  NODE_X_BIN="$bin" NODE_X_TSSERVER="$ts/lib/tsserver.js" NODE_X_EXPECT_TS="$v" \
    node "$here/tests/tsserver.mjs" "$tsdk" "$here/examples/server.ts" "$here/examples/hello.ts" "$here/examples/kitchen-sink.mjs"
done

echo "== check"
"$bin" check "$here/examples"
mkdir -p "$work/check/sub"
printf "export const n = (): number => 1\n" > "$work/check/sub/helper.ts"
printf "#!/usr/bin/env -S node-x\nimport { n } from './sub/helper.ts'\nconst x: number = n()\nconsole.log(x)\n" > "$work/check/good.ts"
printf "const ignored: number = 'not a node-x script'\n" > "$work/check/plain.ts"
# chalk 6 only has "exports", no "types" or "main"
printf "#!/usr/bin/env -S node-x\nimport chalk from 'npm:chalk@6.0.1'\nconsole.log(chalk.green('world'))\n" > "$work/check/exports.ts"
"$bin" check "$work/check"
printf "#!/usr/bin/env -S node-x\nimport x from 'lodash'\nimport ms from 'npm:ms@2.1.3'\nconst s: string = n()\nconst t: number = ms('1s')\nconst u: number = ms(5)\nenum E { A }\nconsole.log(x, s, t, u, E)\nimport { n } from './sub/helper.ts'\n" > "$work/check/bad.ts"
set +e; out="$("$bin" check "$work/check" 2>&1)"; code=$?; set -e
echo "$out"
[ "$code" = 1 ]
# a number into a string, ms(5) returning a string, enum, lodash from nowhere
for c in "bad.ts(4,7): error TS2322" "bad.ts(6,7): error TS2322" TS1294 "Cannot find module 'lodash'"; do grep -qF "$c" <<<"$out"; done
! grep -q "bad.ts(5" <<<"$out"
grep -qE 'TypeScript [0-9]+\.' <<<"$out"
! grep -q plain.ts <<<"$out"
ls "$NODE_X_CACHE_DIR"/check/*/tsconfig.json >/dev/null

echo "== check follows node-x scripts imported by path, with their own pins"
mkdir -p "$work/check-multi/step"
printf "#!/usr/bin/env -S node-x\nimport ms from 'npm:ms@2.1.1'\nexport const run = (): number => ms('1s')\n" > "$work/check-multi/step/build.ts"
printf "#!/usr/bin/env -S node-x\nimport chalk from 'npm:chalk@5.4.1'\nconst { run } = await import('./step/build.ts')\nconsole.log(chalk.green(String(run())))\n" > "$work/check-multi/main.ts"
"$bin" check "$work/check-multi/main.ts"
# chalk 5: "exports" is the .js, its types sit next to it
printf "#!/usr/bin/env -S node-x\nimport ms from 'npm:ms@2.1.1'\nexport const run = (): number => ms(5)\n" > "$work/check-multi/step/build.ts"
printf "#!/usr/bin/env -S node-x\nimport chalk from 'npm:chalk@5.4.1'\nconst { run } = await import('./step/build.ts')\nconst s: number = chalk.green(String(run()))\n" > "$work/check-multi/main.ts"
set +e; out="$("$bin" check "$work/check-multi/main.ts" 2>&1)"; code=$?; set -e
echo "$out"
[ "$code" = 1 ]
grep -qF "build.ts(3," <<<"$out"
grep -qF "main.ts(4,7): error TS2322" <<<"$out"
! grep -q TS2307 <<<"$out"

echo "== --web scripts point to node-x web, and check gives them browser types"
mkdir -p "$work/web"
printf "#!/usr/bin/env -S node-x --web\nimport ms from 'npm:ms@2.1.3'\nconst n: number = ms('1s')\ndocument.title = String(n)\n" > "$work/web/page.ts"
set +e; out="$("$bin" "$work/web/page.ts" 2>&1)"; code=$?; set -e
echo "$out"
[ "$code" = 1 ]
grep -qF "https://node-x.dev/web/" <<<"$out"
"$bin" check "$work/web/page.ts"
printf "#!/usr/bin/env -S node-x --web\nconsole.log(process.argv)\n" > "$work/web/node-api.ts"
set +e; out="$("$bin" check "$work/web/node-api.ts" 2>&1)"; code=$?; set -e
echo "$out"
[ "$code" = 1 ]
grep -qF "node-api.ts(2,13)" <<<"$out"

echo "== version suggestions"
"$bin" versions ms | tee "$work/versions.out" | head -3
grep -q '^2\.1\.3' "$work/versions.out"
NODE_X_BIN="$bin" NODE_X_TSSERVER="$work/node_modules/typescript/lib/tsserver.js" \
  node "$here/tests/versions.mjs" "$tsdk"
echo "all good"
