#!/usr/bin/env bash
# Archives the Toodo iOS app (App + NotificationService extension), signs both for App Store
# distribution, and uploads the build to TestFlight, where it can be tested and attached to an
# App Store version for review. This script never submits for review or releases. Runs in CI
# (.github/workflows/ios.yml) and locally on a Mac after
# `npm --prefix mobile run build:web` and `npx cap sync ios` (in mobile/).
#
# Signing is manual: the Apple Distribution certificate comes from the .p12, and asc-profiles.mjs
# ensures the App Store provisioning profiles through the App Store Connect API (it enables the
# app's capabilities, registers the extension's bundle id, and creates the profiles when needed).
# Xcode never provisions on its own, so no Apple Development certificate is ever created.
#
# Environment:
#   APPLE_TEAM_ID          Apple developer team id (DEVELOPMENT_TEAM)
#   ASC_KEY_ID             App Store Connect API key id
#   ASC_ISSUER_ID          App Store Connect API issuer id
#   ASC_API_KEY_P8         PEM text of the API key's .p8 file
#   IOS_DIST_P12_B64       base64 of the Apple Distribution certificate .p12
#   IOS_DIST_P12_PASSWORD  password of that .p12
#   BUILD_NUMBER           CFBundleVersion of this build (positive integer, must increase)
#   UPLOAD                 1 = upload to TestFlight (default), 0 = export the signed .ipa only
#   TOODO_DISABLE_SPM_SANDBOX  1 = disable the SwiftPM manifest/plugin sandbox (for sandboxed hosts)
#   TOODO_IOS_BUILD_DIR    output directory (default mobile/ios/build)
#
# The marketing version (CFBundleShortVersionString) is mobile/package.json's version, which the
# Android app's versionName also uses (mobile/android/app/build.gradle).
#
# Secret values are never printed.
set -euo pipefail

die() {
  printf 'testflight.sh: %s\n' "$*" >&2
  exit 1
}

for name in APPLE_TEAM_ID ASC_KEY_ID ASC_ISSUER_ID ASC_API_KEY_P8 IOS_DIST_P12_B64 IOS_DIST_P12_PASSWORD BUILD_NUMBER; do
  [ -n "${!name:-}" ] || die "$name is not set"
done
UPLOAD="${UPLOAD:-1}"
case "$UPLOAD" in
  0 | 1) ;;
  *) die "UPLOAD must be 0 or 1" ;;
esac
[[ "$BUILD_NUMBER" =~ ^[1-9][0-9]*$ ]] || die "BUILD_NUMBER must be a positive integer"
case "$ASC_API_KEY_P8" in
  *"BEGIN PRIVATE KEY"*) ;;
  *) die "ASC_API_KEY_P8 must be the PEM text of the .p8 key" ;;
esac
command -v xcodebuild >/dev/null || die "xcodebuild not found (macOS with Xcode required)"
command -v node >/dev/null || die "node not found (Node.js 20 or later required)"
command -v openssl >/dev/null || die "openssl not found"

IOS_DIR="$(cd "$(dirname "$0")/.." && pwd)"
PROJECT="$IOS_DIR/App/App.xcodeproj"
BUILD_DIR="${TOODO_IOS_BUILD_DIR:-$IOS_DIR/build}"
ARCHIVE="$BUILD_DIR/Toodo.xcarchive"
EXPORT_DIR="$BUILD_DIR/export"

MARKETING_VERSION="$(node -p "require('$IOS_DIR/../package.json').version")" ||
  die "could not read the app version from mobile/package.json"
[[ "$MARKETING_VERSION" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]] ||
  die "mobile/package.json version $MARKETING_VERSION is not an App Store version (1 to 3 integers)"

[ -f "$IOS_DIR/App/App/public/index.html" ] ||
  die "web bundle missing: run 'npm --prefix mobile run build:web' and 'npx cap sync ios' in mobile/ first"

WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/toodo-testflight.XXXXXX")"
KEYCHAIN="$WORK_DIR/signing.keychain-db"
OLD_KEYCHAINS=()
INSTALLED_PROFILES=()

cleanup() {
  if [ "${#INSTALLED_PROFILES[@]}" -gt 0 ]; then
    rm -f "${INSTALLED_PROFILES[@]}" || true
  fi
  if [ "${#OLD_KEYCHAINS[@]}" -gt 0 ]; then
    security list-keychains -d user -s "${OLD_KEYCHAINS[@]}" || true
  fi
  if [ -f "$KEYCHAIN" ]; then
    security delete-keychain "$KEYCHAIN" || true
  fi
  rm -rf "$WORK_DIR"
}
trap cleanup EXIT

# App Store Connect API key, used by xcodebuild for the upload only (signing is manual).
UPLOAD_FLAGS=()
if [ "$UPLOAD" = 1 ]; then
  KEY_PATH="$WORK_DIR/AuthKey_$ASC_KEY_ID.p8"
  (umask 077 && printf '%s\n' "$ASC_API_KEY_P8" >"$KEY_PATH")
  UPLOAD_FLAGS=(
    -authenticationKeyPath "$KEY_PATH"
    -authenticationKeyID "$ASC_KEY_ID"
    -authenticationKeyIssuerID "$ASC_ISSUER_ID"
  )
fi

# Temporary keychain with the distribution certificate, prepended to the user search list.
KEYCHAIN_PASSWORD="$(uuidgen)"
P12_PATH="$WORK_DIR/dist.p12"
(umask 077 && printf '%s' "$IOS_DIST_P12_B64" | base64 --decode >"$P12_PATH") ||
  die "IOS_DIST_P12_B64 is not valid base64"
while IFS= read -r line; do
  line="${line#"${line%%[![:space:]]*}"}"
  line="${line#\"}"
  line="${line%\"}"
  [ -n "$line" ] && OLD_KEYCHAINS+=("$line")
done < <(security list-keychains -d user)
security create-keychain -p "$KEYCHAIN_PASSWORD" "$KEYCHAIN"
security set-keychain-settings -lut 21600 "$KEYCHAIN"
security unlock-keychain -p "$KEYCHAIN_PASSWORD" "$KEYCHAIN"
# The Apple Distribution certificate chains to the WWDR G3 intermediate, which a Mac may lack;
# without it the identity is not valid for codesign.
curl -fsSL -o "$WORK_DIR/AppleWWDRCAG3.cer" https://www.apple.com/certificateauthority/AppleWWDRCAG3.cer ||
  die "could not download the Apple WWDR G3 intermediate certificate"
security import "$WORK_DIR/AppleWWDRCAG3.cer" -k "$KEYCHAIN" >/dev/null
security import "$P12_PATH" -k "$KEYCHAIN" -f pkcs12 -P "$IOS_DIST_P12_PASSWORD" \
  -T /usr/bin/codesign -T /usr/bin/security >/dev/null ||
  die "could not import the distribution certificate (check IOS_DIST_P12_PASSWORD)"
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "$KEYCHAIN_PASSWORD" "$KEYCHAIN" >/dev/null

# Serial number of the .p12's own certificate, which asc-profiles.mjs looks up in the team.
# OpenSSL 3 needs -legacy for .p12 files encrypted with RC2/3DES (the macOS export default);
# LibreSSL (macOS /usr/bin/openssl) reads them without it and rejects the flag.
p12_serial() {
  openssl pkcs12 "$@" -in "$P12_PATH" -clcerts -nokeys -passin env:IOS_DIST_P12_PASSWORD 2>/dev/null |
    openssl x509 -noout -serial 2>/dev/null
}
CERT_SERIAL="$(p12_serial || p12_serial -legacy || true)"
CERT_SERIAL="${CERT_SERIAL#serial=}"
[ -n "$CERT_SERIAL" ] || die "could not read the certificate's serial number from the .p12"
rm -f "$P12_PATH"
security list-keychains -d user -s "$KEYCHAIN" "${OLD_KEYCHAINS[@]}"
security find-identity -v -p codesigning "$KEYCHAIN" | grep -qE '"(Apple|iPhone) Distribution' ||
  die "the .p12 holds no Apple Distribution identity"

# App Store profiles for both bundle ids, installed where Xcode looks for them (the location
# moved in Xcode 16) and removed again on exit. A profile already installed is left alone.
echo "Ensuring App Store provisioning profiles for certificate $CERT_SERIAL"
PROFILES_DIR="$WORK_DIR/profiles"
PROFILE_MAP="$(node "$IOS_DIR/scripts/asc-profiles.mjs" --serial "$CERT_SERIAL" --out "$PROFILES_DIR")" ||
  die "could not ensure the provisioning profiles"
for dir in "$HOME/Library/MobileDevice/Provisioning Profiles" \
  "$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"; do
  mkdir -p "$dir"
  for profile in "$PROFILES_DIR"/*.mobileprovision; do
    target="$dir/$(basename "$profile")"
    [ -e "$target" ] && continue
    cp "$profile" "$target"
    INSTALLED_PROFILES+=("$target")
  done
done
# provisioningProfiles entries of the export options, one per bundle id.
PROFILE_ENTRIES="$(printf '%s' "$PROFILE_MAP" | node -e '
  const map = JSON.parse(require("fs").readFileSync(0, "utf8"));
  for (const [id, name] of Object.entries(map)) {
    console.log(`    <key>${id}</key>\n    <string>${name}</string>`);
  }
')" || die "asc-profiles.mjs printed no profile map"

SPM_FLAGS=()
if [ "${TOODO_DISABLE_SPM_SANDBOX:-0}" = 1 ]; then
  SPM_FLAGS=(-IDEPackageSupportDisableManifestSandbox=YES -IDEPackageSupportDisablePluginExecutionSandbox=YES)
fi

mkdir -p "$BUILD_DIR"
rm -rf "$ARCHIVE" "$EXPORT_DIR"

echo "Archiving App $MARKETING_VERSION (build $BUILD_NUMBER) for team $APPLE_TEAM_ID"
xcodebuild archive \
  -project "$PROJECT" \
  -scheme App \
  -configuration Release \
  -destination generic/platform=iOS \
  -archivePath "$ARCHIVE" \
  -derivedDataPath "$BUILD_DIR/DerivedData" \
  ${SPM_FLAGS[@]+"${SPM_FLAGS[@]}"} \
  CODE_SIGN_STYLE=Manual \
  DEVELOPMENT_TEAM="$APPLE_TEAM_ID" \
  CODE_SIGN_IDENTITY="Apple Distribution" \
  PROVISIONING_PROFILE_SPECIFIER='Toodo App Store $(PRODUCT_BUNDLE_IDENTIFIER)' \
  OTHER_CODE_SIGN_FLAGS="--keychain=$KEYCHAIN" \
  MARKETING_VERSION="$MARKETING_VERSION" \
  CURRENT_PROJECT_VERSION="$BUILD_NUMBER"

if [ "$UPLOAD" = 1 ]; then DESTINATION=upload; else DESTINATION=export; fi
EXPORT_OPTIONS="$BUILD_DIR/ExportOptions.plist"
cat >"$EXPORT_OPTIONS" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>
  <string>app-store-connect</string>
  <key>teamID</key>
  <string>$APPLE_TEAM_ID</string>
  <key>signingStyle</key>
  <string>manual</string>
  <key>signingCertificate</key>
  <string>Apple Distribution</string>
  <key>provisioningProfiles</key>
  <dict>
$PROFILE_ENTRIES
  </dict>
  <key>destination</key>
  <string>$DESTINATION</string>
  <key>manageAppVersionAndBuildNumber</key>
  <false/>
  <key>uploadSymbols</key>
  <true/>
</dict>
</plist>
EOF

if [ "$UPLOAD" = 1 ]; then
  echo "Exporting and uploading to TestFlight"
else
  echo "Exporting the signed .ipa to $EXPORT_DIR"
fi
xcodebuild -exportArchive \
  -archivePath "$ARCHIVE" \
  -exportPath "$EXPORT_DIR" \
  -exportOptionsPlist "$EXPORT_OPTIONS" \
  ${UPLOAD_FLAGS[@]+"${UPLOAD_FLAGS[@]}"}

echo "Done: $MARKETING_VERSION build $BUILD_NUMBER ($DESTINATION)"
