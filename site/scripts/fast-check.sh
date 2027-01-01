#!/usr/bin/env bash
# Fast local verification gate for fdbase-site (bash 3.2 compatible).
# Usage: bash scripts/fast-check.sh [--all]
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${REPO_ROOT}"

RUN_ALL=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --all) RUN_ALL=1; shift ;;
    -h|--help)
      echo "Usage: bash scripts/fast-check.sh [--all]"
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

TOTAL_START="${SECONDS}"
FAIL=0

run_stage() {
  local name="$1"
  shift
  local t0="${SECONDS}"
  if "$@"; then
    local dt=$((SECONDS - t0))
    printf '[fast-check] %-26s PASS (%ds)\n' "${name}" "${dt}"
  else
    local dt=$((SECONDS - t0))
    printf '[fast-check] %-26s FAIL (%ds)\n' "${name}" "${dt}" >&2
    FAIL=1
  fi
}

stage_hygiene() {
  local err=0
  local tracked
  tracked="$(git ls-files)"

  # 1. No tracked .env or .wrangler files
  local forbidden
  forbidden="$(printf '%s\n' "${tracked}" | grep -E '(^|/)\.env($|\.(local|prod|production|dev|development|staging))|(^|/)\.wrangler/' || true)"
  if [ -n "${forbidden}" ]; then
    echo "ERROR: forbidden tracked env/wrangler files:" >&2
    printf '%s\n' "${forbidden}" >&2
    err=1
  fi

  # 2. Zero-secret & workstation path scan across tracked text files
  local priv_key_pat="-----BEGIN [A-Z ]*PRIVATE ""KEY-----"
  local token_pat="(ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}|AKIA[0-9A-Z]{16})"
  local home_pat="/""Users/[A-Za-z0-9._-]+/"

  local hits
  hits="$(git grep -nI -E -e "${priv_key_pat}|${token_pat}" -- . ':!pnpm-lock.yaml' ':!scripts/fast-check.sh' || true)"
  if [ -n "${hits}" ]; then
    echo "ERROR: potential secret detected:" >&2
    printf '%s\n' "${hits}" >&2
    err=1
  fi

  local path_hits
  path_hits="$(git grep -nI -E -e "${home_pat}" -- . ':!pnpm-lock.yaml' ':!scripts/fast-check.sh' || true)"
  if [ -n "${path_hits}" ]; then
    echo "ERROR: local workstation path detected:" >&2
    printf '%s\n' "${path_hits}" >&2
    err=1
  fi

  # 3. Validate workflow YAML syntax and 40-char SHA pinning
  local wf
  for wf in .github/workflows/*.yml .github/workflows/*.yaml; do
    [ -f "${wf}" ] || continue
    if command -v ruby >/dev/null 2>&1; then
      if ! ruby -ryaml -e 'Psych.parse_file(ARGV[0])' "${wf}" >/dev/null; then
        echo "ERROR: invalid YAML: ${wf}" >&2
        err=1
      fi
    elif command -v python3 >/dev/null 2>&1 && python3 -c 'import yaml' >/dev/null 2>&1; then
      if ! python3 -c 'import sys, yaml; yaml.safe_load(open(sys.argv[1]))' "${wf}" >/dev/null; then
        echo "ERROR: invalid YAML: ${wf}" >&2
        err=1
      fi
    fi

    local unpinned
    unpinned="$(grep -nE '^[[:space:]]*-?[[:space:]]*uses:[[:space:]]*' "${wf}" | grep -vE '@[0-9a-f]{40}([[:space:]]|$|#)' || true)"
    if [ -n "${unpinned}" ]; then
      echo "ERROR: unpinned action in ${wf}:" >&2
      printf '%s\n' "${unpinned}" >&2
      err=1
    fi
  done

  # 4. CODEBASE_MAP.md line budget (<= 80 lines)
  if [ -f "CODEBASE_MAP.md" ]; then
    local lines
    lines="$(wc -l < CODEBASE_MAP.md | tr -d ' ')"
    if [ "${lines}" -gt 80 ]; then
      echo "ERROR: CODEBASE_MAP.md has ${lines} lines (max 80)" >&2
      err=1
    fi
  fi

  return "${err}"
}

detect_changed_files() {
  {
    git diff --relative --name-only 2>/dev/null || true
    git diff --relative --cached --name-only 2>/dev/null || true
    git ls-files --others --exclude-standard 2>/dev/null || true
  } | sort -u
}

run_site_typecheck() {
  pnpm run typecheck >/dev/null && node --test scripts/safeHref.test.mjs >/dev/null
}

run_worker_gate() {
  ./node_modules/.bin/tsc -p worker/tsconfig.json --noEmit && node --test worker/seo.test.ts >/dev/null
}

run_releases_worker_gate() {
  ./node_modules/.bin/tsc -p releases-worker/tsconfig.json --noEmit && (cd releases-worker && node --test test/worker.test.ts) >/dev/null
}

run_ingest_worker_gate() {
  ./node_modules/.bin/tsc -p ingest-worker/tsconfig.json --noEmit && (cd ingest-worker && node --test test/worker.test.ts) >/dev/null
}

# Always run hygiene
run_stage "hygiene" stage_hygiene

CHANGED="$(detect_changed_files)"
NEED_SITE=0
NEED_WORKER=0
NEED_RELEASES=0
NEED_INGEST=0

if [ "${RUN_ALL}" -eq 1 ]; then
  NEED_SITE=1
  NEED_WORKER=1
  NEED_RELEASES=1
  NEED_INGEST=1
elif [ -z "${CHANGED}" ]; then
  # Clean tree: run core site typecheck so `make fast` always exercises the toolchain
  NEED_SITE=1
else
  if printf '%s\n' "${CHANGED}" | grep -qE '^(src/|index\.html$|vite\.config\.ts$|tsconfig\.json$|package\.json$|pnpm-lock\.yaml$)'; then
    NEED_SITE=1
  fi
  if printf '%s\n' "${CHANGED}" | grep -qE '^(worker/|wrangler\.jsonc$|src/data/registry\.ts$)'; then
    NEED_WORKER=1
  fi
  if printf '%s\n' "${CHANGED}" | grep -qE '^releases-worker/'; then
    NEED_RELEASES=1
  fi
  if printf '%s\n' "${CHANGED}" | grep -qE '^ingest-worker/'; then
    NEED_INGEST=1
  fi
fi

if [ "${NEED_SITE}" -eq 1 ]; then
  run_stage "site-typecheck" run_site_typecheck
else
  printf '[fast-check] %-26s SKIP (web/src unchanged; use --all)\n' "site-typecheck"
fi

if [ "${NEED_WORKER}" -eq 1 ]; then
  run_stage "worker-check" run_worker_gate
fi

if [ "${NEED_RELEASES}" -eq 1 ]; then
  run_stage "releases-worker-check" run_releases_worker_gate
fi

if [ "${NEED_INGEST}" -eq 1 ]; then
  run_stage "ingest-worker-check" run_ingest_worker_gate
fi

TOTAL_DT=$((SECONDS - TOTAL_START))
if [ "${FAIL}" -ne 0 ]; then
  printf '[fast-check] FAILED (total %ds)\n' "${TOTAL_DT}" >&2
  exit 1
fi
printf '[fast-check] ALL PASS (total %ds)\n' "${TOTAL_DT}"
