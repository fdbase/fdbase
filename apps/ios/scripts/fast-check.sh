#!/usr/bin/env bash
# Fast local verification loop for FDBase iOS (bash 3.2 compatible).
# Usage: scripts/fast-check.sh [--all]
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "${REPO_ROOT}"

RUN_ALL=0
for arg in "$@"; do
  case "${arg}" in
    --all) RUN_ALL=1 ;;
    -h|--help)
      echo "Usage: scripts/fast-check.sh [--all]"
      echo "  default : zero-secret scan, workflow YAML check, repo hygiene/contracts/tests, + Swift build if Swift/Xcode files changed"
      echo "  --all   : full repo secret scan + all gates + full swift test suite"
      exit 0
      ;;
    *)
      echo "Unknown option: ${arg}" >&2
      exit 2
      ;;
  esac
done

now_ms() {
  python3 -c 'import time; print(int(time.monotonic() * 1000))'
}

fmt_elapsed() {
  local start_ms="$1"
  local end_ms="$2"
  python3 -c "print(f'{(${end_ms} - ${start_ms}) / 1000.0:.2f}s')"
}

TOTAL_START="$(now_ms)"
FAILED=0

run_stage() {
  local name="$1"
  shift
  local s_start s_end dur
  s_start="$(now_ms)"
  printf "==> [%s]\n" "${name}"
  if "$@"; then
    s_end="$(now_ms)"
    dur="$(fmt_elapsed "${s_start}" "${s_end}")"
    printf "PASS [%s] (%s)\n\n" "${name}" "${dur}"
  else
    s_end="$(now_ms)"
    dur="$(fmt_elapsed "${s_start}" "${s_end}")"
    printf "FAIL [%s] (%s)\n\n" "${name}" "${dur}" >&2
    FAILED=1
  fi
}

# Collect changed files (staged, unstaged, untracked) relative to apps/ios/ (bash 3.2 compatible).
CHANGED_FILES=()
if [ "${RUN_ALL}" -eq 0 ]; then
  while IFS= read -r f; do
    [ -n "${f}" ] || continue
    CHANGED_FILES+=("${f}")
  done <<EOF
$( {
  git -c core.quotePath=false diff --relative --name-only HEAD 2>/dev/null \
    || git -c core.quotePath=false diff --relative --name-only --cached 2>/dev/null \
    || true
  git -c core.quotePath=false ls-files --others --exclude-standard 2>/dev/null || true
} | sort -u )
EOF
fi

stage_secret_scan() {
  python3 - "${RUN_ALL}" "${CHANGED_FILES[@]+"${CHANGED_FILES[@]}"}" <<'PY'
import pathlib, re, subprocess, sys

run_all = sys.argv[1] == "1"
changed = sys.argv[2:]
repo = pathlib.Path.cwd()

binary_suffixes = {
    ".png", ".icns", ".ico", ".jpg", ".jpeg", ".gif", ".webp",
    ".woff", ".woff2", ".ttf", ".otf", ".zip", ".gz", ".tar",
    ".ipa", ".dylib", ".bin",
}
allowlist = {"contracts/diagnostics-redaction-golden.json"}

# Split literals dynamically so repo self-sanitization never flags this script.
home_re = re.compile(
    "(?:"
    + "/" + "Users" + "/[A-Za-z0-9._-]{2,}/"
    + "|" + "/" + "home" + "/(?!runner/)[A-Za-z0-9._-]{2,}/"
    + "|(?<![A-Za-z0-9_])C:\\\\" + "Users" + "\\\\[A-Za-z0-9._-]{2,}\\\\"
    + ")"
)
pkey_re = re.compile("-----" + "BEGIN " + "(?:RSA |EC |DSA |OPENSSH |PGP )?" + "PRIVATE " + "KEY-----")
tok_re = re.compile(
    r"\b(?:"
    + "ghp" + r"_[A-Za-z0-9]{20,}"
    + "|" + "github_pat" + r"_[A-Za-z0-9_]{20,}"
    + "|" + "gho" + r"_[A-Za-z0-9]{20,}"
    + "|" + "AKIA" + r"[0-9A-Z]{16}"
    + "|" + "sk" + r"-(?!ant-xxx|proj-xxx|live-xxx|test-xxx)[A-Za-z0-9]{28,}"
    + r")\b"
)

if run_all:
    raw = subprocess.check_output(["git", "-c", "core.quotePath=false", "ls-files", "-z"]).decode("utf-8")
    raw += subprocess.check_output(
        ["git", "-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard", "-z"]
    ).decode("utf-8")
    targets = sorted({p for p in raw.split("\0") if p})
else:
    targets = changed

if not targets:
    print("No uncommitted changes to scan (full repo sanitization still runs in repo-hygiene).")
    sys.exit(0)

checked = 0
errors = []
for rel in targets:
    if rel in allowlist or rel.startswith(".gemini-task/"):
        continue
    p = repo / rel
    if not p.is_file() or p.suffix.lower() in binary_suffixes:
        continue
    try:
        text = p.read_text(encoding="utf-8")
    except UnicodeDecodeError:
        continue
    checked += 1
    for lineno, line in enumerate(text.splitlines(), 1):
        if home_re.search(line):
            errors.append(f"Workstation path leaked in {rel}:{lineno}")
        if pkey_re.search(line):
            errors.append(f"Private key material detected in {rel}:{lineno}")
        if tok_re.search(line):
            errors.append(f"Secret token detected in {rel}:{lineno}")

if errors:
    for err in errors:
        print(f"ERROR: {err}", file=sys.stderr)
    sys.exit(1)

mode = "all" if run_all else "changed"
print(f"Scanned {checked} {mode} text file(s): zero secrets or workstation paths.")
PY
}

stage_workflow_yaml() {
  local wf
  local count=0
  local failed=0
  for wf in .github/workflows/*.yml .github/workflows/*.yaml; do
    [ -f "${wf}" ] || continue
    count=$((count + 1))
    if python3 -c "import yaml" >/dev/null 2>&1; then
      if ! python3 -c 'import sys, yaml; data = yaml.safe_load(open(sys.argv[1], encoding="utf-8")); assert data is not None' "${wf}"; then
        failed=1
      fi
    elif command -v ruby >/dev/null 2>&1; then
      if ! ruby -ryaml -e 'data = YAML.safe_load_file(ARGV[0], aliases: true); raise "empty YAML" if data.nil?' "${wf}"; then
        failed=1
      fi
    else
      echo "WARN: neither PyYAML nor ruby available for YAML parse of ${wf}" >&2
    fi
  done
  if [ "${failed}" -ne 0 ]; then
    return 1
  fi
  echo "Validated YAML syntax for ${count} workflow file(s)."
}

stage_repo_hygiene() {
  local rc=0
  python3 scripts/check-ios-repo.py || rc=1
  python3 scripts/check-ios-tooling-config.py || rc=1
  python3 scripts/verify-ios-release-bundle.py --source-manifests || rc=1
  return "${rc}"
}

stage_script_tests() {
  python3 -m unittest \
    scripts/test_generate_tone_tokens.py \
    scripts/test_check_ios_repo.py \
    scripts/test_check_ios_openapi_parity.py \
    scripts/test_check_ios_tooling_config.py \
    scripts/test_verify_ios_release_bundle.py
}

has_swift_or_xcode_changes() {
  if [ "${RUN_ALL}" -eq 1 ]; then
    return 0
  fi
  local f
  for f in "${CHANGED_FILES[@]+"${CHANGED_FILES[@]}"}"; do
    case "${f}" in
      *.swift|Package.swift|Package.resolved|project.yml|FDBase.xcodeproj/*|App/*|.swiftlint.yml|.swiftformat)
        return 0
        ;;
    esac
  done
  return 1
}

stage_swift_verify() {
  if ! has_swift_or_xcode_changes; then
    echo "SKIP: no Swift/Xcode files changed (pass --all to run full swift test)."
    return 0
  fi

  if ! command -v swift >/dev/null 2>&1; then
    echo "SKIP: swift toolchain not installed in this shell environment."
    return 0
  fi

  local swift_pm_flags=()
  if ! sandbox-exec -p '(version 1)(allow default)' /usr/bin/true >/dev/null 2>&1; then
    swift_pm_flags+=(--disable-sandbox)
  fi

  if [ "${RUN_ALL}" -eq 1 ]; then
    swift test "${swift_pm_flags[@]+"${swift_pm_flags[@]}"}" --disable-index-store --parallel -Xswiftc -warnings-as-errors
  else
    swift build "${swift_pm_flags[@]+"${swift_pm_flags[@]}"}" --disable-index-store -Xswiftc -warnings-as-errors
  fi
}

run_stage "secret-scan" stage_secret_scan
run_stage "workflow-yaml" stage_workflow_yaml
run_stage "repo-hygiene" stage_repo_hygiene
run_stage "script-tests" stage_script_tests
run_stage "swift-verify" stage_swift_verify

TOTAL_END="$(now_ms)"
TOTAL_DUR="$(fmt_elapsed "${TOTAL_START}" "${TOTAL_END}")"

if [ "${FAILED}" -ne 0 ]; then
  printf "OVERALL: FAILED (%s)\n" "${TOTAL_DUR}" >&2
  exit 1
fi
printf "OVERALL: PASS (%s)\n" "${TOTAL_DUR}"
