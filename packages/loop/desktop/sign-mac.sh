#!/bin/sh
# Signs a built Loop.app for distribution and wraps it in a disk image.
#
#   packages/loop/desktop/sign-mac.sh [path/to/Loop.app]     # default: build/release/Loop.app
#
# Uses LOOP_SIGN_IDENTITY, else the first "Developer ID Application" identity in the keychain, else
# an ad-hoc signature (runs on this Mac only). Developer ID signing uses the hardened runtime and a
# secure timestamp, as notarization requires; macOS may ask once to let codesign use the key.
# Notarization needs Apple credentials, so this script prints the commands instead of running them.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
app=${1:-"$here/build/release/Loop.app"}
test -d "$app" || { echo "no app at $app (run package-mac-release.sh first)" >&2; exit 1; }
out=$(dirname "$app")
dmg="$out/Loop.dmg"

identity=${LOOP_SIGN_IDENTITY:-$(security find-identity -v -p codesigning | sed -n 's/.*\([0-9A-F]\{40\}\) "Developer ID Application:.*/\1/p' | head -1)}
if [ -n "$identity" ]; then
  flags="--force --options runtime --timestamp --sign $identity"
else
  echo "no Developer ID identity found: signing ad-hoc (runs on this Mac only)" >&2
  flags="--force --sign -"
fi

# Inside out: nested code first, the bundle last (`--deep` is not for distribution signing).
node="$app/Contents/Resources/node/bin/node"
if [ -f "$node" ]; then
  # shellcheck disable=SC2086
  codesign $flags --entitlements "$here/entitlements/node.plist" "$node"
fi
find "$app/Contents/Frameworks" -name '*.dylib' -type f 2>/dev/null | while read -r lib; do
  # shellcheck disable=SC2086
  codesign $flags "$lib"
done
# shellcheck disable=SC2086
codesign $flags --entitlements "$here/entitlements/app.plist" "$app"
codesign --verify --strict --deep "$app"

rm -f "$dmg"
staging=$(mktemp -d)
cp -R "$app" "$staging/"
ln -s /Applications "$staging/Applications"
hdiutil create -quiet -volname Loop -srcfolder "$staging" -ov -format UDZO "$dmg"
rm -rf "$staging"
if [ -n "$identity" ]; then
  codesign --force --timestamp --sign "$identity" "$dmg"
fi
echo "Signed $app"
echo "Disk image $dmg"
if [ -n "$identity" ]; then
  cat <<EOF

Notarize (needs your Apple ID; store credentials once with
  xcrun notarytool store-credentials loop-notary --apple-id <you@example.com> --team-id <TEAM_ID>):
  xcrun notarytool submit "$dmg" --keychain-profile loop-notary --wait
  xcrun stapler staple "$dmg"
EOF
fi
