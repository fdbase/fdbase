#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# FDBase Deployment Smoke Test Script
# Usage: ./deploy/scripts/smoke-deploy.sh [base-url]
# Default base URL: http://127.0.0.1:8080
#
# Verifies:
#   1. GET /healthz                -> HTTP 200
#   2. GET /api/v1/system/version  -> HTTP 200 + JSON with non-empty `version`
#   3. GET /api/v1/openapi.json    -> HTTP 200 + valid OpenAPI JSON with `paths`
#   4. GET /api/v1/setup/status    -> HTTP 200 + valid JSON object
#   5. GET /                       -> HTTP 200 + HTML containing `<!doctype html>`
# ==============================================================================

BASE_URL="${1:-http://127.0.0.1:${SMOKE_PORT:-8080}}"
BASE_URL="${BASE_URL%/}"
TIMEOUT_SEC="${SMOKE_TIMEOUT_SEC:-10}"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

PASS_COUNT=0
FAIL_COUNT=0

pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  printf '[PASS] %s\n' "$*"
}

fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  printf '[FAIL] %s\n' "$*" >&2
}

fetch() {
  local path="$1"
  local out_file="$2"
  curl -sS --max-time "$TIMEOUT_SEC" -o "$out_file" -w '%{http_code}' "${BASE_URL}${path}" 2>/dev/null || printf '000'
}

validate_json() {
  local file="$1"
  local mode="$2"

  if command -v python3 >/dev/null 2>&1; then
    python3 - "$file" "$mode" <<'PY'
import json, sys

path, mode = sys.argv[1], sys.argv[2]
try:
    with open(path, "r", encoding="utf-8") as fh:
        data = json.load(fh)
except Exception as exc:
    sys.stderr.write(f"invalid JSON: {exc}\n")
    sys.exit(1)

if mode == "version":
    ver = data.get("version") if isinstance(data, dict) else None
    if not isinstance(ver, str) or not ver.strip():
        sys.stderr.write("missing non-empty 'version' string\n")
        sys.exit(1)
    print(ver)
elif mode == "openapi":
    if not isinstance(data, dict):
        sys.stderr.write("OpenAPI document is not a JSON object\n")
        sys.exit(1)
    paths = data.get("paths")
    if not isinstance(paths, dict) or len(paths) == 0:
        sys.stderr.write("OpenAPI document missing non-empty 'paths'\n")
        sys.exit(1)
    print(f"{data.get('openapi', 'unknown')} ({len(paths)} paths)")
elif mode == "object":
    if not isinstance(data, dict):
        sys.stderr.write("response is not a JSON object\n")
        sys.exit(1)
    print("ok")
PY
    return $?
  elif command -v jq >/dev/null 2>&1; then
    case "$mode" in
      version)
        jq -er '.version | select(type == "string" and length > 0)' "$file"
        ;;
      openapi)
        jq -er 'select(type == "object" and (.paths | type == "object") and ((.paths | length) > 0)) | "\(.openapi // "unknown") (\(.paths | length) paths)"' "$file"
        ;;
      object)
        jq -er 'select(type == "object") | "ok"' "$file"
        ;;
    esac
    return $?
  else
    printf 'neither python3 nor jq is available to validate JSON\n' >&2
    return 1
  fi
}

printf 'Running FDBase deployment smoke checks against %s\n' "$BASE_URL"

# 1. /healthz == 200
HEALTH_BODY="${TMP_DIR}/healthz.txt"
HEALTH_CODE="$(fetch "/healthz" "$HEALTH_BODY")"
if [[ "$HEALTH_CODE" == "200" ]]; then
  pass "GET /healthz -> HTTP 200"
else
  fail "GET /healthz -> expected HTTP 200, got HTTP ${HEALTH_CODE}"
fi

# 2. /api/v1/system/version returns JSON with version
VERSION_BODY="${TMP_DIR}/version.json"
VERSION_CODE="$(fetch "/api/v1/system/version" "$VERSION_BODY")"
if [[ "$VERSION_CODE" == "200" ]]; then
  if VERSION_STR="$(validate_json "$VERSION_BODY" version)"; then
    pass "GET /api/v1/system/version -> HTTP 200 (version=${VERSION_STR})"
  else
    fail "GET /api/v1/system/version -> invalid JSON payload"
  fi
else
  fail "GET /api/v1/system/version -> expected HTTP 200, got HTTP ${VERSION_CODE}"
fi

# 3. /api/v1/openapi.json returns valid OpenAPI paths
OPENAPI_BODY="${TMP_DIR}/openapi.json"
OPENAPI_CODE="$(fetch "/api/v1/openapi.json" "$OPENAPI_BODY")"
if [[ "$OPENAPI_CODE" == "200" ]]; then
  if OPENAPI_INFO="$(validate_json "$OPENAPI_BODY" openapi)"; then
    pass "GET /api/v1/openapi.json -> HTTP 200 (openapi=${OPENAPI_INFO})"
  else
    fail "GET /api/v1/openapi.json -> invalid OpenAPI JSON or empty paths"
  fi
else
  fail "GET /api/v1/openapi.json -> expected HTTP 200, got HTTP ${OPENAPI_CODE}"
fi

# 4. /api/v1/setup/status returns JSON
SETUP_BODY="${TMP_DIR}/setup-status.json"
SETUP_CODE="$(fetch "/api/v1/setup/status" "$SETUP_BODY")"
if [[ "$SETUP_CODE" == "200" ]]; then
  if validate_json "$SETUP_BODY" object >/dev/null; then
    pass "GET /api/v1/setup/status -> HTTP 200 (valid JSON)"
  else
    fail "GET /api/v1/setup/status -> invalid JSON payload"
  fi
else
  fail "GET /api/v1/setup/status -> expected HTTP 200, got HTTP ${SETUP_CODE}"
fi

# 5. / returns HTML containing <!doctype html>
INDEX_BODY="${TMP_DIR}/index.html"
INDEX_CODE="$(fetch "/" "$INDEX_BODY")"
if [[ "$INDEX_CODE" == "200" ]]; then
  if grep -qi '<!doctype html>' "$INDEX_BODY"; then
    pass "GET / -> HTTP 200 (contains <!doctype html>)"
  else
    fail "GET / -> HTTP 200 but body does not contain <!doctype html>"
  fi
else
  fail "GET / -> expected HTTP 200, got HTTP ${INDEX_CODE}"
fi

printf 'Smoke summary: %d passed, %d failed\n' "$PASS_COUNT" "$FAIL_COUNT"
if (( FAIL_COUNT > 0 )); then
  exit 1
fi
