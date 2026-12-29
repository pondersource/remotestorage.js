#!/usr/bin/env bash
# Builds what backends/nextgraph-broker.cjs needs: NextGraph's own broker and wallet
# pages, with the patches in test/fixtures/nextgraph-broker.
# Needs git, a C and C++ compiler, clang, Rust, wasm-pack and Node 22. Uses about 10 GB.
# Usage: nextgraph-setup.sh <directory>
set -euo pipefail

[ $# = 1 ] || { echo "Usage: $0 <directory>" >&2; exit 1; }
commit=8ac26762
fixture=$(cd "$(dirname "$0")/../../fixtures/nextgraph-broker" && pwd)
mkdir -p "$1/bin"
target=$(cd "$1" && pwd)
source=$target/source

if [ ! -d "$source/.git" ]; then
  git clone --branch before-shell https://github.com/nextgraph-org/nextgraph-rs.git "$source"
fi
cd "$source"
git checkout --quiet --force "$commit"
git clean --quiet -fd
git apply "$fixture/local-build.patch" "$fixture/live-updates.patch"

rustup target add wasm32-unknown-unknown
(cd sdk/js/lib-wasm && CARGO_TARGET_DIR="$target/target-wasm" wasm-pack build --profiling --target bundler && node prepare-web.js)

# Use the addresses of a local broker in all pages.
export NG_DEV3=1
pnpm() { npx --yes pnpm@10.15.0 "$@"; }
pnpm install --frozen-lockfile
for page in engine/broker/wallet engine/broker/auth infra/ngnet/auth infra/ngnet/redir infra/ngnet/bootstrap infra/ngnet/web; do
  pnpm -C "$page" build
done
mkdir -p app/nextgraph/dist-web
cp engine/broker/wallet/dist/index.gzip engine/broker/wallet/dist/index.sha256 app/nextgraph/dist-web/

# One at a time: built together, their TLS options do not fit each other.
export CARGO_TARGET_DIR=$target/target CARGO_PROFILE_RELEASE_LTO=false
for program in ngd ngnet ngcli; do
  cargo build --locked --release --package "$program"
  cp "$CARGO_TARGET_DIR/release/$program" "$target/bin/"
done
cp "$fixture/start.sh" "$fixture/invite.sh" "$target/"
echo "Done. Start both servers with $target/start.sh"
