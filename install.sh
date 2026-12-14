#!/usr/bin/env bash
# node-x installer.
#
#   curl -fsSL https://node-x.dev/install.sh | bash
#
# node-x.dev serves this file from main. The copy on main works the same:
#   curl -fsSL https://raw.githubusercontent.com/glebbash/node-x/main/install.sh | bash
#
# Downloads the node-x binary for this machine into ~/.local/bin and checks its
# sha256. Then it asks whether to set up VS Code (and Cursor, VSCodium,
# Insiders, Windsurf, whichever you have) for node-x scripts, see
# https://github.com/glebbash/node-x#editor-setup
#
# Env knobs:
#   NODE_X_VERSION=v0.1.0   a specific release (default: latest)
#   NODE_X_BIN_DIR=...      where the binary goes (default: ~/.local/bin)
#   NODE_X_EDITOR=yes|no    answer the editor question up front. Without a
#                           terminal to ask in, the default is no.
set -euo pipefail

REPO="${NODE_X_REPO:-glebbash/node-x}"
VERSION="${NODE_X_VERSION:-latest}"
BIN_DIR="${NODE_X_BIN_DIR:-$HOME/.local/bin}"

say() { printf 'node-x: %s\n' "$*" >&2; }
die() { say "$*"; exit 1; }
command -v curl >/dev/null || die "needs curl"

ext=""
case "$(uname -s)" in
  Linux) os="unknown-linux-musl" ;;
  Darwin) os="apple-darwin" ;;
  MINGW* | MSYS* | CYGWIN*) os="pc-windows-msvc"; ext=".exe" ;;
  *) die "no build for $(uname -s), build it with: cargo install --git https://github.com/$REPO" ;;
esac
case "$(uname -m)" in
  x86_64 | amd64) arch="x86_64" ;;
  arm64 | aarch64) arch="aarch64" ;;
  *) die "no build for $(uname -m)" ;;
esac
[ "$os" = "pc-windows-msvc" ] && [ "$arch" != "x86_64" ] && die "only x86_64 Windows builds for now"
asset="node-x-${arch}-${os}${ext}"

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

if [ "$VERSION" = "latest" ]; then
  public="https://github.com/$REPO/releases/latest/download"
else
  public="https://github.com/$REPO/releases/download/$VERSION"
fi

# For testing against a local mirror of the release files.
[ -n "${NODE_X_BASE_URL:-}" ] && public="$NODE_X_BASE_URL"

fetch() { # fetch <asset name> <output file>
  curl -fsSL "$public/$1" -o "$2" || die "couldn't download $public/$1"
}

say "downloading $asset ($VERSION)"
fetch "$asset" "$tmp/$asset"
fetch "SHA256SUMS" "$tmp/SHA256SUMS"

want="$(grep " \*\{0,1\}$asset\$" "$tmp/SHA256SUMS" | head -n 1 | cut -d ' ' -f 1)"
[ -n "$want" ] || die "$asset is missing from SHA256SUMS"
if command -v sha256sum >/dev/null 2>&1; then
  got="$(sha256sum "$tmp/$asset" | cut -d ' ' -f 1)"
else
  got="$(shasum -a 256 "$tmp/$asset" | cut -d ' ' -f 1)"
fi
[ "$want" = "$got" ] || die "checksum mismatch for $asset, not installing"

mkdir -p "$BIN_DIR"
chmod +x "$tmp/$asset"
mv -f "$tmp/$asset" "$BIN_DIR/node-x$ext"
say "installed $("$BIN_DIR/node-x$ext" --version) to $BIN_DIR/node-x$ext"

# The editor setup changes your editor's user settings, so it asks first.
docs="https://github.com/$REPO#editor-setup"
answer="${NODE_X_EDITOR:-}"
[ "${NODE_X_NO_VSCODE:-}" = "1" ] && answer="no"
plan="$("$BIN_DIR/node-x$ext" setup vscode --dry-run 2>&1 || true)"
if [ -z "$answer" ] && ! printf '%s' "$plan" | grep -q "would update"; then
  # Nothing to change: no editor found, or it's already set up.
  printf '%s\n' "$plan" >&2
  answer="no"
fi
if [ -z "$answer" ]; then
  say "set up your editor for node-x scripts? It sets typescript.tsdk in your user settings"
  say "so the editor's own TypeScript loads the node-x plugin. What it does: $docs"
  printf '%s\n' "$plan" | sed 's/^/  /' >&2
  if (exec </dev/tty) 2>/dev/null; then
    printf 'node-x: set it up? [Y/n] ' >&2
    read -r reply </dev/tty || reply="n"
    case "$reply" in [nN]*) answer="no" ;; *) answer="yes" ;; esac
  else
    say "no terminal to ask in, skipping it"
    answer="no"
  fi
fi
case "$answer" in
  y | yes | 1 | true)
    "$BIN_DIR/node-x$ext" setup vscode || say "editor setup failed" ;;
esac
say "editor setup: turn it on with \`node-x setup vscode\`, off with \`node-x setup vscode --remove\` ($docs)"

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) say "$BIN_DIR isn't on your PATH yet, add this to your shell profile:"
     printf '  export PATH="%s:$PATH"\n' "$BIN_DIR" >&2 ;;
esac
