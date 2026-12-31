#!/usr/bin/env bash
# FDBase Desktop fast local pre-push gate (bash 3.2 compatible).
# Usage:
#   scripts/fast-check.sh [--all] [--base <git-ref>]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
cd "${REPO_ROOT}"

RUN_ALL="false"
BASE_REF=""

usage() {
  cat <<'EOF'
Usage: scripts/fast-check.sh [options]

Fast local pre-push verification for fdbase-desktop:
  1. secrets+hygiene : changed-file zero-secret scan, check-repo-hygiene.py,
                       check-client-routes-openapi.py, bash -n scripts/*.sh
  2. desktop-fast    : pnpm --dir desktop run typecheck && test:unit (if desktop/ changed)
  3. edge-fast       : (cd edge && cargo check --workspace) (if edge/ changed)

Options:
  --all           Run all stages regardless of git diff
  --base <ref>    Diff against <ref> instead of working tree / origin/main
  -h, --help      Show this help message
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --all)
      RUN_ALL="true"
      shift
      ;;
    --base)
      if [ $# -lt 2 ]; then
        echo "ERROR: --base requires an argument" >&2
        exit 2
      fi
      BASE_REF="$2"
      shift 2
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

now_ms() {
  python3 -c 'import time; print(int(time.monotonic() * 1000))'
}

fmt_sec() {
  python3 -c 'import sys; print(f"{int(sys.argv[1]) / 1000.0:.2f}s")' "$1"
}

TOTAL_START="$(now_ms)"
STAGE_SUMMARY=""

record_stage() {
  local name="$1"
  local status="$2"
  local elapsed="$3"
  STAGE_SUMMARY="${STAGE_SUMMARY}  - ${name}: ${status} (${elapsed})
"
}

collect_changed_files() {
  local tmp_list
  tmp_list="$(mktemp)"
  if [ -n "${BASE_REF}" ]; then
    git diff --name-only "${BASE_REF}...HEAD" >> "${tmp_list}" 2>/dev/null || git diff --name-only "${BASE_REF}" HEAD >> "${tmp_list}" 2>/dev/null || true
  fi
  git diff --name-only >> "${tmp_list}" 2>/dev/null || true
  git diff --cached --name-only >> "${tmp_list}" 2>/dev/null || true
  git ls-files --others --exclude-standard >> "${tmp_list}" 2>/dev/null || true

  if [ -z "${BASE_REF}" ] && [ ! -s "${tmp_list}" ]; then
    if git rev-parse --verify origin/main >/dev/null 2>&1; then
      local ahead
      ahead="$(git rev-list --count origin/main..HEAD 2>/dev/null || echo 0)"
      if [ "${ahead}" -gt 0 ]; then
        git diff --name-only origin/main..HEAD >> "${tmp_list}" 2>/dev/null || true
      fi
    fi
  fi

  grep -v '^\.gemini-task/' "${tmp_list}" | sed '/^$/d' | sort -u || true
  rm -f "${tmp_list}"
}

CHANGED_FILES=""
if [ "${RUN_ALL}" != "true" ]; then
  CHANGED_FILES="$(collect_changed_files)"
fi

RUN_DESKTOP="false"
RUN_EDGE="false"
if [ "${RUN_ALL}" = "true" ]; then
  RUN_DESKTOP="true"
  RUN_EDGE="true"
else
  while IFS= read -r f; do
    [ -z "${f}" ] && continue
    case "${f}" in
      desktop/*) RUN_DESKTOP="true" ;;
      edge/*) RUN_EDGE="true" ;;
    esac
  done <<EOF
${CHANGED_FILES}
EOF
fi

# --- Stage 1: secrets + hygiene (always runs) ---
S1_START="$(now_ms)"
echo "==> [1/3] secrets+hygiene"
python3 - "${RUN_ALL}" "${CHANGED_FILES}" <<'PY'
import pathlib, re, subprocess, sys

run_all = sys.argv[1] == "true"
changed_raw = sys.argv[2]
repo = pathlib.Path(".")

# Build patterns dynamically so this script never matches its own literals.
patterns = [
    ("private key", re.compile(r"-----BEGIN " + r"(?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----")),
    ("GitHub token", re.compile(r"\b(?:" + r"gh" + r"[pousr]_[A-Za-z0-9]{20,}|" + r"github_pat" + r"_[A-Za-z0-9_]{20,})\b")),
    ("AWS key", re.compile(r"\b" + r"AKIA" + r"[0-9A-Z]{16}\b")),
    ("API key", re.compile(r"\b" + r"sk" + r"-(?!ant-xxx|proj-xxx|live-xxx|test-xxx)[A-Za-z0-9]{28,}\b")),
    ("local home path", re.compile(r"(?:/Us" + r"ers/[A-Za-z0-9._-]{2,}/|C:\\Us" + r"ers\\[A-Za-z0-9._-]{2,}\\)")),
]
bin_ext = {".png", ".icns", ".ico", ".jpg", ".jpeg", ".gif", ".webp", ".woff", ".woff2", ".ttf", ".otf", ".zip", ".gz", ".tar", ".dmg", ".exe", ".dll", ".so", ".dylib", ".wasm", ".bin"}

if run_all:
    out = subprocess.check_output(["git", "ls-files", "-z"]).decode("utf-8")
    untracked = subprocess.check_output(["git", "ls-files", "--others", "--exclude-standard", "-z"]).decode("utf-8")
    rels = sorted({p for p in (out + untracked).split("\0") if p and not p.startswith(".gemini-task/")})
else:
    rels = [line.strip() for line in changed_raw.splitlines() if line.strip()]

hits = []
scanned = 0
for rel in rels:
    p = repo / rel
    if not p.is_file() or p.suffix.lower() in bin_ext:
        continue
    try:
        text = p.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        continue
    scanned += 1
    for lineno, line in enumerate(text.splitlines(), 1):
        for label, rx in patterns:
            if rx.search(line):
                hits.append(f"{rel}:{lineno}: matched {label}")

if hits:
    for h in hits:
        print(f"FAIL: {h}", file=sys.stderr)
    raise SystemExit(1)
print(f"PASS: fast zero-secret scan ({scanned} file(s), 0 hits)")
PY

python3 scripts/check-repo-hygiene.py
python3 scripts/check-client-routes-openapi.py
for s in scripts/*.sh; do
  if [ -f "${s}" ]; then
    bash -n "${s}"
  fi
done
S1_END="$(now_ms)"
record_stage "secrets+hygiene" "PASS" "$(fmt_sec $((S1_END - S1_START)))"

# --- Stage 2: desktop-fast ---
if [ "${RUN_DESKTOP}" = "true" ]; then
  S2_START="$(now_ms)"
  echo "==> [2/3] desktop-fast (typecheck + test:unit)"
  pnpm --dir desktop run typecheck
  pnpm --dir desktop run test:unit
  S2_END="$(now_ms)"
  record_stage "desktop-fast" "PASS" "$(fmt_sec $((S2_END - S2_START)))"
else
  echo "==> [2/3] desktop-fast (SKIP: desktop/ unchanged)"
  record_stage "desktop-fast" "SKIP" "0.00s"
fi

# --- Stage 3: edge-fast ---
if [ "${RUN_EDGE}" = "true" ]; then
  S3_START="$(now_ms)"
  echo "==> [3/3] edge-fast (cargo check --workspace)"
  (cd edge && cargo check --workspace)
  S3_END="$(now_ms)"
  record_stage "edge-fast" "PASS" "$(fmt_sec $((S3_END - S3_START)))"
else
  echo "==> [3/3] edge-fast (SKIP: edge/ unchanged)"
  record_stage "edge-fast" "SKIP" "0.00s"
fi

TOTAL_END="$(now_ms)"
TOTAL_FMT="$(fmt_sec $((TOTAL_END - TOTAL_START)))"
echo ""
echo "FAST_CHECK_PASS (fdbase-desktop, total ${TOTAL_FMT}):"
printf "%s" "${STAGE_SUMMARY}"
