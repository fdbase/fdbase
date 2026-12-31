#!/usr/bin/env bash
# Validate the pinned Rust wire-protocol golden contract fixture offline by default,
# or compare against a local/upstream fdbase Go control-plane fixture when requested.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
LOCAL_FIXTURE="${REPO_ROOT}/edge/crates/edge-core/tests/fixtures/compute_node_wire_golden.json"
UPSTREAM_REL_PATH="server/internal/ext/bridge/testdata/compute_node_wire_golden.json"
UPSTREAM_REF="${FDBASE_UPSTREAM_REF:-}"
UPSTREAM_URL="${FDBASE_UPSTREAM_GOLDEN_URL:-}"
LOCAL_UPSTREAM_PATH=""
UPDATE_MODE="false"
RUN_TEST="false"

usage() {
  cat <<'EOF'
Usage: scripts/check-wire-parity.sh [options]

By default (no --local, --url, or --ref), validates
edge/crates/edge-core/tests/fixtures/compute_node_wire_golden.json offline
(valid JSON, protocol_version, methods, SHA-256).

Options:
  --run-test           Also run `(cd edge && cargo test --workspace --test wire_parity)`
  --local <path>       Compare against a local fdbase/fdbase repo root or fixture file (offline)
  --ref <git-ref>      Compare against upstream fdbase/fdbase branch, tag, or commit
  --url <url>          Compare against an explicit upstream raw JSON URL
  --update             Overwrite local fixture with upstream golden JSON after validation
  -h, --help           Show this help message
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ref)
      UPSTREAM_REF="${2:?missing argument for --ref}"
      shift 2
      ;;
    --url)
      UPSTREAM_URL="${2:?missing argument for --url}"
      shift 2
      ;;
    --local)
      LOCAL_UPSTREAM_PATH="${2:?missing argument for --local}"
      shift 2
      ;;
    --update)
      UPDATE_MODE="true"
      shift
      ;;
    --run-test)
      RUN_TEST="true"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "ERROR: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

if [[ ! -f "${LOCAL_FIXTURE}" ]]; then
  echo "ERROR: local golden fixture not found: ${LOCAL_FIXTURE}" >&2
  exit 1
fi

sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

validate_fixture_json() {
  python3 - "$@" <<'PY'
import json, pathlib, sys

args = sys.argv[1:]
for i in range(0, len(args), 2):
    label, p = args[i], args[i + 1]
    data = json.loads(pathlib.Path(p).read_text(encoding="utf-8"))
    if not isinstance(data, dict) or "protocol_version" not in data or "methods" not in data:
        raise SystemExit(f"ERROR: {label} fixture ({p}) is missing required wire schema keys")
    if not isinstance(data["methods"], (list, dict)) or len(data["methods"]) == 0:
        raise SystemExit(f"ERROR: {label} fixture ({p}) has empty methods")
PY
}

LOCAL_SHA="$(sha256_file "${LOCAL_FIXTURE}")"

# Default hermetic offline mode when no upstream comparison target was requested.
if [[ -z "${LOCAL_UPSTREAM_PATH}" && -z "${UPSTREAM_URL}" && -z "${UPSTREAM_REF}" ]]; then
  if [[ "${UPDATE_MODE}" == "true" ]]; then
    echo "ERROR: --update requires --local, --url, or --ref" >&2
    exit 2
  fi
  validate_fixture_json "local" "${LOCAL_FIXTURE}"
  echo "PASS: compute_node_wire_golden.json passed offline schema validation"
  echo "      fixture=${LOCAL_FIXTURE}"
  echo "      sha256=${LOCAL_SHA}"
  if [[ "${RUN_TEST}" == "true" ]]; then
    (cd "${REPO_ROOT}/edge" && cargo test --workspace --test wire_parity)
  fi
  exit 0
fi

TMP_UPSTREAM="$(mktemp)"
trap 'rm -f "${TMP_UPSTREAM}"' EXIT

if [[ -n "${LOCAL_UPSTREAM_PATH}" ]]; then
  if [[ -d "${LOCAL_UPSTREAM_PATH}" ]]; then
    SOURCE_FILE="${LOCAL_UPSTREAM_PATH}/${UPSTREAM_REL_PATH}"
  else
    SOURCE_FILE="${LOCAL_UPSTREAM_PATH}"
  fi
  if [[ ! -f "${SOURCE_FILE}" ]]; then
    echo "ERROR: local upstream fixture not found: ${SOURCE_FILE}" >&2
    exit 1
  fi
  cp "${SOURCE_FILE}" "${TMP_UPSTREAM}"
  SOURCE_LABEL="local:${SOURCE_FILE}"
else
  if [[ -z "${UPSTREAM_URL}" ]]; then
    UPSTREAM_URL="https://raw.githubusercontent.com/fdbase/fdbase/${UPSTREAM_REF}/${UPSTREAM_REL_PATH}"
  fi
  if ! command -v curl >/dev/null 2>&1; then
    echo "ERROR: curl is required to fetch ${UPSTREAM_URL}" >&2
    exit 1
  fi
  echo "Fetching upstream golden fixture from ${UPSTREAM_URL} ..."
  curl -fsSL --proto '=https' --tlsv1.2 --retry 3 --retry-delay 2 --max-time 30 \
    "${UPSTREAM_URL}" -o "${TMP_UPSTREAM}"
  SOURCE_LABEL="${UPSTREAM_URL}"
fi

validate_fixture_json "local" "${LOCAL_FIXTURE}" "upstream" "${TMP_UPSTREAM}"

UPSTREAM_SHA="$(sha256_file "${TMP_UPSTREAM}")"

if cmp -s "${LOCAL_FIXTURE}" "${TMP_UPSTREAM}"; then
  echo "PASS: compute_node_wire_golden.json is 100% identical to ${SOURCE_LABEL}"
  echo "      sha256=${LOCAL_SHA}"
  if [[ "${RUN_TEST}" == "true" ]]; then
    (cd "${REPO_ROOT}/edge" && cargo test --workspace --test wire_parity)
  fi
  exit 0
fi

if [[ "${UPDATE_MODE}" == "true" ]]; then
  cp "${TMP_UPSTREAM}" "${LOCAL_FIXTURE}"
  echo "UPDATED: ${LOCAL_FIXTURE} synced from ${SOURCE_LABEL}"
  echo "         old sha256=${LOCAL_SHA}"
  echo "         new sha256=${UPSTREAM_SHA}"
  if [[ "${RUN_TEST}" == "true" ]]; then
    (cd "${REPO_ROOT}/edge" && cargo test --workspace --test wire_parity)
  else
    echo "Next: run '(cd edge && cargo test --workspace --test wire_parity)' to verify Rust parity."
  fi
  exit 0
fi

echo "DRIFT DETECTED: local compute_node_wire_golden.json differs from ${SOURCE_LABEL}" >&2
echo "  local    sha256=${LOCAL_SHA}" >&2
echo "  upstream sha256=${UPSTREAM_SHA}" >&2
diff -u "${LOCAL_FIXTURE}" "${TMP_UPSTREAM}" | head -n 120 >&2 || true
echo "" >&2
echo "Run 'bash scripts/check-wire-parity.sh --update --local <path>' (or --ref <ref>) and update edge-core if upstream protocol changed." >&2
exit 1
