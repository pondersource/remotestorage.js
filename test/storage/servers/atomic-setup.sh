#!/usr/bin/env bash
# Installs what backends/atomic.cjs needs: a released AtomicServer binary and
# the published @tomic/lib of the same version, bundled for the test app.
# Usage: atomic-setup.sh [directory]   (default: servers/cache/atomic, not in git)
set -euo pipefail

version=0.42.6
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64)
    asset=atomic-server-x86_64-unknown-linux-musl
    checksum=bea0bc61b9912768cda943340f0fab70ae25cf0c919a4e6aec27f5d5dec458ff ;;
  Linux-aarch64)
    asset=atomic-server-aarch64-unknown-linux-musl
    checksum=275163ec407fdef7576b17579f23b3ba87435fc6e705f2d7eb86d444d8fa5bf8 ;;
  *) echo "No pinned AtomicServer for this system. Install one and set ATOMIC_SERVER_BIN." >&2; exit 1 ;;
esac

here=$(cd "$(dirname "$0")" && pwd)
target=${1:-$here/cache/atomic}
mkdir -p "$target/sdk"
target=$(cd "$target" && pwd)

if ! echo "$checksum  $target/atomic-server" | sha256sum --check --status 2>/dev/null; then
  curl -fL -o "$target/atomic-server.download" \
    "https://github.com/ontola/atomic-server/releases/download/v$version/$asset"
  echo "$checksum  $target/atomic-server.download" | sha256sum --check
  chmod +x "$target/atomic-server.download"
  mv "$target/atomic-server.download" "$target/atomic-server"
fi

[ -f "$target/package.json" ] || echo '{ "private": true }' > "$target/package.json"
npm install --prefix "$target" --ignore-scripts --no-audit --no-fund --save-exact "@tomic/lib@$version"

# scripts/build-atomic-sdk.mjs does the same from a source checkout. In the
# browser the library uses loro-crdt/web. The bare import is only for Node.
loro=$target/node_modules/loro-crdt/web
"$here/../../../node_modules/.bin/esbuild" "$target/node_modules/@tomic/lib/dist/index.js" \
  --bundle --minify --platform=browser --format=esm --target=es2022 \
  --alias:loro-crdt/web="$loro/index.js" --external:loro-crdt \
  --outfile="$target/sdk/index.mjs"
cp "$loro/loro_wasm_bg.wasm" "$target/sdk/"
