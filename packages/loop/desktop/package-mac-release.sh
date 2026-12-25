#!/bin/sh
# Packages a self-contained Loop.app: a release build of OpenCode's Rune desktop as Loop, with its
# plugins, fonts, locales and other assets embedded or staged in the bundle (OpenCode's own
# `apps/desktop/scripts/build-app.sh`), plus the Loop plugin and server.
#
#   packages/loop/desktop/package-mac-release.sh    # -> packages/loop/desktop/build/release/Loop.app
#
# Long: a release build takes 25-60 minutes (LOOP_PROFILE=release-quick is faster). The Loop server
# runs on a bundled Node.js (the official macOS arm64 build, fetched once into `.cache/` and checked
# against nodejs.org's SHA-256). Not yet included: Developer ID signing (ad-hoc here).
set -eu
here=$(cd "$(dirname "$0")" && pwd)
loop=$(cd "$here/.." && pwd)
desktop=$(cd "$loop/../desktop" && pwd)
out="$here/build/release"
version=$(node -p "require('$loop/package.json').version")

# Node.js for the server, pinned and checksummed (https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt).
NODE_VERSION=v26.5.0
NODE_SHA256=48231d6204eca6be13e6c5184dfdffa1d64ad88880364cc2cfb198f872cb2b13
node_dir="$here/.cache/node-$NODE_VERSION"
if [ ! -x "$node_dir/bin/node" ]; then
  mkdir -p "$here/.cache/download" "$node_dir"
  tarball="$here/.cache/download/node.tar.xz"
  curl -fsSL -o "$tarball" "https://nodejs.org/dist/$NODE_VERSION/node-$NODE_VERSION-darwin-arm64.tar.xz"
  echo "$NODE_SHA256  $tarball" | shasum -a 256 -c - >/dev/null || { echo "Node.js checksum mismatch" >&2; rm -f "$tarball"; exit 1; }
  tar -xJf "$tarball" -C "$node_dir" --strip-components=1 "node-$NODE_VERSION-darwin-arm64/bin/node" "node-$NODE_VERSION-darwin-arm64/LICENSE"
  rm -rf "$here/.cache/download"
fi

export CARGO_TARGET_DIR="$desktop/target-loop-release"
export OPENCODE_RUNE_VERSION="$version"
export OPENCODE_RUNE_BUILD_CHANNEL=local
export OPENCODE_RUNE_PROFILE="${LOOP_PROFILE:-release-quick}"
export OPENCODE_RUNE_BUNDLE_CLI=0
export OPENCODE_RUNE_APP_NAME=Loop
export OPENCODE_RUNE_EXECUTABLE=Loop
export OPENCODE_RUNE_ICON="$here/assets/Loop.icns"
export OPENCODE_RUNE_WINDOW_TITLE=Loop
export OPENCODE_RUNE_PRODUCT_NAME=Loop
export OPENCODE_RUNE_DATA_ID=rune-loop
export OPENCODE_RUNE_BUNDLE_ID=io.github.chenlucan.loop
export OPENCODE_RUNE_URL_SCHEME=loop
export OPENCODE_RUNE_UPDATER=off
export OPENCODE_RUNE_TIPS=off
export OPENCODE_RUNE_START=home
export OPENCODE_RUNE_TAB_LAYOUT=vertical
export OPENCODE_RUNE_HOME=plugin
export OPENCODE_RUNE_WORDMARK=loop
export OPENCODE_RUNE_SITE_URL="${LOOP_SITE_URL:-https://github.com/chenlucan/loop}"
export OPENCODE_RUNE_DOCS_URL="${LOOP_DOCS_URL:-https://github.com/chenlucan/loop#readme}"
export OPENCODE_RUNE_ISSUES_URL="${LOOP_ISSUES_URL:-https://github.com/chenlucan/loop/issues/new}"
export OPENCODE_RUNE_BUNDLED_PLUGINS=../Resources/plugins
export OPENCODE_RUNE_LOOP_SERVER=../Resources/loop/src/cli.ts
export OPENCODE_RUNE_LOOP_NODE=../Resources/node/bin/node

rm -rf "$out"
"$desktop/apps/desktop/scripts/build-app.sh" "$out"

app="$out/Loop.app"
test -d "$app" || { echo "build-app.sh made no $app" >&2; exit 1; }
mkdir -p "$app/Contents/Resources/plugins" "$app/Contents/Resources/loop"
cp -R "$loop/plugins/loop" "$app/Contents/Resources/plugins/loop"
cp -R "$loop/src" "$app/Contents/Resources/loop/src"
cp "$loop/package.json" "$app/Contents/Resources/loop/package.json"
mkdir -p "$app/Contents/Resources/node/bin"
cp "$node_dir/bin/node" "$app/Contents/Resources/node/bin/node"
cp "$node_dir/LICENSE" "$app/Contents/Resources/node/LICENSE"
codesign --force --deep --sign - "$app"
echo "Built $app"
