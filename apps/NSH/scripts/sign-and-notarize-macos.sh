#!/usr/bin/env bash
# Standardized macOS Developer ID signing, Hardened Runtime, Apple Notarization,
# Stapling, and Gatekeeper verification script for FDBase.app and DMG artifacts.
#
# Environment variables (ZERO hardcoded credentials):
#   APPLE_SIGNING_IDENTITY  - Developer ID Application identity (required unless --dry-run)
#   APPLE_NOTARY_PROFILE    - Keychain profile created via `xcrun notarytool store-credentials`
#                             (preferred), OR provide all three of:
#   APPLE_ID                - Apple Developer account email
#   APPLE_TEAM_ID           - 10-char Apple Developer Team ID
#   APPLE_APP_PASSWORD      - App-specific password (never echoed to stdout/logs)
#   APPLE_ENTITLEMENTS_PATH - Optional entitlements plist path for codesign
#
# Usage:
#   bash scripts/sign-and-notarize-macos.sh --app build/release/FDBase.app [--dmg build/release/FDBase-arm64.dmg] [--dry-run]

set -euo pipefail

APP_PATH=""
DMG_PATH=""
DRY_RUN=0
SKIP_NOTARIZE=0

usage() {
  cat <<'EOF'
Usage: sign-and-notarize-macos.sh --app <path/to/FDBase.app> [options]

Options:
  --app <path>       Path to FDBase.app bundle (required)
  --dmg <path>       Optional path to FDBase DMG artifact to sign & notarize
  --dry-run          Validate arguments and print exact commands without mutating or uploading
  --skip-notarize    Sign with Hardened Runtime and verify locally without notarytool submission
  -h, --help         Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --app)
      APP_PATH="${2:-}"
      shift 2
      ;;
    --dmg)
      DMG_PATH="${2:-}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --skip-notarize)
      SKIP_NOTARIZE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "error: unknown option '$1'" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ -z "$APP_PATH" ]]; then
  if [[ "$DRY_RUN" -eq 1 ]]; then
    APP_PATH="build/release/FDBase.app"
  else
    echo "error: --app <path/to/FDBase.app> is required" >&2
    usage >&2
    exit 2
  fi
fi

IDENTITY="${APPLE_SIGNING_IDENTITY:-}"
NOTARY_PROFILE="${APPLE_NOTARY_PROFILE:-}"
ENTITLEMENTS="${APPLE_ENTITLEMENTS_PATH:-}"

if [[ "$DRY_RUN" -eq 0 ]]; then
  if [[ ! -d "$APP_PATH" ]]; then
    echo "error: app bundle not found at '$APP_PATH'" >&2
    exit 1
  fi
  if [[ -z "$IDENTITY" ]]; then
    echo "error: APPLE_SIGNING_IDENTITY environment variable is required" >&2
    exit 1
  fi
  if [[ "$SKIP_NOTARIZE" -eq 0 && -z "$NOTARY_PROFILE" ]]; then
    if [[ -z "${APPLE_ID:-}" || -z "${APPLE_TEAM_ID:-}" || -z "${APPLE_APP_PASSWORD:-}" ]]; then
      echo "error: set APPLE_NOTARY_PROFILE or (APPLE_ID + APPLE_TEAM_ID + APPLE_APP_PASSWORD)" >&2
      exit 1
    fi
  fi
  if [[ -n "$DMG_PATH" && ! -f "$DMG_PATH" ]]; then
    echo "error: DMG artifact not found at '$DMG_PATH'" >&2
    exit 1
  fi
else
  IDENTITY="${IDENTITY:-<APPLE_SIGNING_IDENTITY>}"
  if [[ -z "$NOTARY_PROFILE" ]]; then
    NOTARY_PROFILE="<APPLE_NOTARY_PROFILE>"
  fi
fi

run_cmd() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[dry-run] %s\n' "$*"
  else
    "$@"
  fi
}

codesign_binary() {
  local target="$1"
  local extra_args=(--force --options runtime --timestamp --sign "$IDENTITY")
  if [[ -n "$ENTITLEMENTS" && -f "$ENTITLEMENTS" ]]; then
    extra_args+=(--entitlements "$ENTITLEMENTS")
  fi
  run_cmd codesign "${extra_args[@]}" "$target"
}

notarize_artifact() {
  local artifact="$1"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    printf '[dry-run] xcrun notarytool submit %s --keychain-profile %s --wait\n' "$artifact" "$NOTARY_PROFILE"
    return 0
  fi
  if [[ -n "$NOTARY_PROFILE" ]]; then
    xcrun notarytool submit "$artifact" --keychain-profile "$NOTARY_PROFILE" --wait
  else
    xcrun notarytool submit "$artifact" \
      --apple-id "$APPLE_ID" \
      --team-id "$APPLE_TEAM_ID" \
      --password "$APPLE_APP_PASSWORD" \
      --wait
  fi
}

echo "==> [1/5] Signing nested Mach-O helpers, libraries, and PG17 binaries inside $APP_PATH"
if [[ -d "$APP_PATH/Contents/Helpers" ]]; then
  while IFS= read -r -d '' helper; do
    codesign_binary "$helper"
  done < <(find "$APP_PATH/Contents/Helpers" -type f -perm -111 -print0)
elif [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] sign nested executables in $APP_PATH/Contents/Helpers"
fi

if [[ -d "$APP_PATH/Contents/Resources/pg17" ]]; then
  while IFS= read -r -d '' lib; do
    codesign_binary "$lib"
  done < <(find "$APP_PATH/Contents/Resources/pg17" -type f \( -name '*.dylib' -o -name '*.so' \) -print0)
  while IFS= read -r -d '' bin; do
    codesign_binary "$bin"
  done < <(find "$APP_PATH/Contents/Resources/pg17/bin" -type f -perm -111 -print0 2>/dev/null || true)
elif [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[dry-run] sign nested dylibs/so/bin in $APP_PATH/Contents/Resources/pg17"
fi

echo "==> [2/5] Signing outer app bundle with Hardened Runtime"
codesign_binary "$APP_PATH"

echo "==> [3/5] Verifying strict deep codesign signature"
run_cmd codesign --verify --deep --strict --verbose=2 "$APP_PATH"

if [[ "$SKIP_NOTARIZE" -eq 0 ]]; then
  echo "==> [4/5] Submitting archive to Apple Notary Service and stapling ticket"
  if [[ -n "$DMG_PATH" ]]; then
    run_cmd codesign --force --timestamp --sign "$IDENTITY" "$DMG_PATH"
    run_cmd codesign --verify --verbose=2 "$DMG_PATH"
    notarize_artifact "$DMG_PATH"
    run_cmd xcrun stapler staple "$DMG_PATH"
    run_cmd xcrun stapler validate "$DMG_PATH"
  else
    if [[ "$DRY_RUN" -eq 1 ]]; then
      NOTARY_ZIP="/tmp/fdbase-notary.dry-run.zip"
    else
      NOTARY_TMP_DIR="$(mktemp -d -t fdbase-notary)"
      NOTARY_ZIP="$NOTARY_TMP_DIR/FDBase-notary.zip"
      trap 'rm -rf "$NOTARY_TMP_DIR"' EXIT
    fi
    run_cmd ditto -c -k --keepParent "$APP_PATH" "$NOTARY_ZIP"
    notarize_artifact "$NOTARY_ZIP"
    run_cmd xcrun stapler staple "$APP_PATH"
    run_cmd xcrun stapler validate "$APP_PATH"
  fi
else
  echo "==> [4/5] Skipping notarization (--skip-notarize)"
fi

echo "==> [5/5] Gatekeeper assessment"
if [[ -n "$DMG_PATH" ]]; then
  run_cmd spctl --assess --type open --context context:primary-signature --verbose=4 "$DMG_PATH"
else
  run_cmd spctl --assess --type execute --verbose=4 "$APP_PATH"
fi

echo "Done: macOS sign/notarize pipeline completed cleanly."
