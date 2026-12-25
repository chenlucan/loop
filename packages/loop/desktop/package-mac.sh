#!/bin/sh
# Packages Loop.app for this Mac: OpenCode's Rune desktop built as Loop (packages/desktop, white-label
# build variables), with the Loop plugin and the Loop server inside the bundle.
#
#   packages/loop/desktop/package-mac.sh            # -> packages/loop/desktop/build/Loop.app
#
# A local development package: it uses a dev-fast build, which reads OpenCode's built-in plugins,
# fonts and other locales from this checkout, and Node.js from this machine. A distributable
# package needs a release build with embedded assets, a bundled Node.js and signing.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
loop=$(cd "$here/.." && pwd)
desktop=$(cd "$loop/../desktop" && pwd)
node=$(command -v node) || { echo "node not found on PATH" >&2; exit 1; }
app="$here/build/Loop.app"
target="$desktop/target-loop-app"

# Paths inside the bundle are relative to Contents/MacOS, where the executable runs.
(
  cd "$desktop"
  CARGO_TARGET_DIR="$target" \
  OPENCODE_RUNE_BUNDLE_I18N=1 \
  OPENCODE_RUNE_PRODUCT_NAME=Loop \
  OPENCODE_RUNE_WINDOW_TITLE=Loop \
  OPENCODE_RUNE_DATA_ID=rune-loop \
  OPENCODE_RUNE_BUNDLE_ID=io.github.chenlucan.loop \
  OPENCODE_RUNE_URL_SCHEME=loop \
  OPENCODE_RUNE_UPDATER=off \
  OPENCODE_RUNE_TIPS=off \
  OPENCODE_RUNE_START=home \
  OPENCODE_RUNE_TAB_LAYOUT=vertical \
  OPENCODE_RUNE_HOME=plugin \
  OPENCODE_RUNE_WORDMARK=loop \
  OPENCODE_RUNE_SITE_URL="${LOOP_SITE_URL:-https://github.com/chenlucan/loop}" \
  OPENCODE_RUNE_DOCS_URL="${LOOP_DOCS_URL:-https://github.com/chenlucan/loop#readme}" \
  OPENCODE_RUNE_ISSUES_URL="${LOOP_ISSUES_URL:-https://github.com/chenlucan/loop/issues/new}" \
  OPENCODE_RUNE_BUNDLED_PLUGINS=../Resources/plugins \
  OPENCODE_RUNE_LOOP_SERVER=../Resources/loop/src/cli.ts \
  OPENCODE_RUNE_LOOP_NODE="$node" \
  cargo build --profile dev-fast -p opencode-desktop --no-default-features --features knobs
)

rm -rf "$app"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources/plugins" "$app/Contents/Resources/loop"
cp "$target/dev-fast/opencode-desktop" "$app/Contents/MacOS/Loop"
cp -R "$loop/plugins/loop" "$app/Contents/Resources/plugins/loop"
cp -R "$loop/src" "$app/Contents/Resources/loop/src"
cp "$loop/package.json" "$app/Contents/Resources/loop/package.json"
cp "$here/assets/Loop.icns" "$app/Contents/Resources/Loop.icns"
# OpenCode's license and notices travel with any build of its desktop.
cp "$desktop/LICENSE" "$app/Contents/Resources/LICENSE"
cp "$desktop/THIRD_PARTY_NOTICES.md" "$app/Contents/Resources/THIRD_PARTY_NOTICES.md"

cat > "$app/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Loop</string>
  <key>CFBundleDisplayName</key><string>Loop</string>
  <key>CFBundleIdentifier</key><string>io.github.chenlucan.loop</string>
  <key>CFBundleExecutable</key><string>Loop</string>
  <key>CFBundleIconFile</key><string>Loop</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$(node -p "require('$loop/package.json').version")</string>
  <key>LSMinimumSystemVersion</key><string>13.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSPrincipalClass</key><string>NSApplication</string>
  <key>CFBundleURLTypes</key>
  <array><dict>
    <key>CFBundleURLName</key><string>io.github.chenlucan.loop</string>
    <key>CFBundleURLSchemes</key><array><string>loop</string></array>
  </dict></array>
</dict>
</plist>
EOF
plutil -lint "$app/Contents/Info.plist" >/dev/null
codesign --force --deep --sign - "$app" 2>/dev/null
echo "Built $app"
