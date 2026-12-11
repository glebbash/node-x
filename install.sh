#!/usr/bin/env bash
# node-x installer.
#
#   curl -fsSL https://github.com/glebbash/node-x/releases/latest/download/install.sh | bash
#
# Downloads the node-x binary for this machine into ~/.local/bin, checks its
# sha256, then runs `node-x setup vscode` so VS Code (and Cursor, VSCodium,
# Insiders, Windsurf, whichever you have) uses the node-x TypeScript server.
#
# Env knobs:
#   NODE_X_VERSION=v0.1.0   a specific release (default: latest)
#   NODE_X_BIN_DIR=...      where the binary goes (default: ~/.local/bin)
#   NODE_X_NO_VSCODE=1      skip the editor setup
#   GITHUB_TOKEN / GH_TOKEN token for a private repo (or a logged-in `gh`)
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
  api="https://api.github.com/repos/$REPO/releases/latest"
else
  public="https://github.com/$REPO/releases/download/$VERSION"
  api="https://api.github.com/repos/$REPO/releases/tags/$VERSION"
fi

# For testing against a local mirror of the release files.
[ -n "${NODE_X_BASE_URL:-}" ] && public="$NODE_X_BASE_URL"

token=""
release_json=""
fetch() { # fetch <asset name> <output file>
  if [ -z "$token" ] && curl -fsSL "$public/$1" -o "$2" 2>/dev/null; then
    return 0
  fi
  # Private repo (or rate limits): go through the API with a token.
  if [ -z "$token" ]; then
    token="${GITHUB_TOKEN:-${GH_TOKEN:-}}"
    if [ -z "$token" ] && command -v gh >/dev/null 2>&1; then
      token="$(gh auth token 2>/dev/null || true)"
    fi
    [ -n "$token" ] || die "couldn't download $1. If $REPO is private, set GITHUB_TOKEN or log in with gh."
  fi
  if [ -z "$release_json" ]; then
    release_json="$(curl -fsSL -H "Authorization: Bearer $token" -H "Accept: application/vnd.github+json" "$api")" ||
      die "couldn't read the $VERSION release of $REPO"
  fi
  local url
  url="$(printf '%s' "$release_json" | tr -d '\n' | awk '{ gsub(/}, *\{/, "}\n{"); print }' | grep "\"name\": *\"$1\"" |
    grep -o '"url": *"https://api.github.com/repos/[^"]*/releases/assets/[0-9]*"' | head -n 1 |
    sed 's/.*"\(https[^"]*\)"/\1/')" || true
  [ -n "$url" ] || die "the $VERSION release has no $1"
  curl -fsSL -H "Authorization: Bearer $token" -H "Accept: application/octet-stream" "$url" -o "$2"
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

if [ "${NODE_X_NO_VSCODE:-}" != "1" ]; then
  "$BIN_DIR/node-x$ext" setup vscode || say "editor setup failed, you can rerun it with: node-x setup vscode"
fi

case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) say "$BIN_DIR isn't on your PATH yet, add this to your shell profile:"
     printf '  export PATH="%s:$PATH"\n' "$BIN_DIR" >&2 ;;
esac
