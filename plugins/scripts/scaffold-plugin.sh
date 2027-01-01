#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: scaffold-plugin.sh <plugin-slug> [target-parent-dir] [--verify]

Arguments:
  <plugin-slug>        Lowercase kebab-case slug (^[a-z][a-z0-9-]*[a-z0-9]$)
  [target-parent-dir]  Destination parent directory (default: /tmp/fdbase-scaffold)
  --verify             Run cargo fmt --check, clippy -D warnings, cargo test, and --validate-only
EOF
}

if [[ $# -lt 1 ]]; then
  usage >&2
  exit 1
fi

SLUG="$1"
shift

TARGET_PARENT="/tmp/fdbase-scaffold"
VERIFY=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --verify)
      VERIFY=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      TARGET_PARENT="$1"
      shift
      ;;
  esac
done

if [[ ! "$SLUG" =~ ^[a-z][a-z0-9-]{0,46}[a-z0-9]$ ]]; then
  echo "Error: invalid plugin slug '$SLUG' (must match ^[a-z][a-z0-9-]{0,46}[a-z0-9]$)" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGINS_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
TEMPLATE_DIR="${PLUGINS_ROOT}/templates/starter-plugin"
SDK_DIR="${PLUGINS_ROOT}/crates/fdbase-plugin-sdk"
DEST_DIR="${TARGET_PARENT}/${SLUG}"

if [[ ! -d "$TEMPLATE_DIR" ]]; then
  echo "Error: template directory not found at ${TEMPLATE_DIR}" >&2
  exit 1
fi

if [[ -e "$DEST_DIR" ]]; then
  echo "Error: destination already exists: ${DEST_DIR}" >&2
  exit 1
fi

mkdir -p "$DEST_DIR/src"
cp "${TEMPLATE_DIR}/Cargo.toml" "${DEST_DIR}/Cargo.toml"
cp "${TEMPLATE_DIR}/manifest.v2.json" "${DEST_DIR}/manifest.v2.json"
cp "${TEMPLATE_DIR}/src/main.rs" "${DEST_DIR}/src/main.rs"
cp "${TEMPLATE_DIR}/README.md" "${DEST_DIR}/README.md"

python3 - "$DEST_DIR" "$SLUG" "$SDK_DIR" <<'PY'
import pathlib, sys

dest = pathlib.Path(sys.argv[1])
slug = sys.argv[2]
sdk_dir = sys.argv[3]

for rel in ["Cargo.toml", "manifest.v2.json", "src/main.rs", "README.md"]:
    p = dest / rel
    text = p.read_text(encoding="utf-8")
    text = text.replace('path = "../../crates/fdbase-plugin-sdk"', f'path = "{sdk_dir}"')
    text = text.replace("ext.starter-plugin", f"ext.{slug}")
    text = text.replace("starter-plugin", slug)
    p.write_text(text, encoding="utf-8")
PY

echo "Scaffolded FDBase plugin '${SLUG}' at ${DEST_DIR}"

if [[ "$VERIFY" -eq 1 ]]; then
  echo "Verifying scaffolded plugin '${SLUG}'..."
  (
    cd "$DEST_DIR"
    cargo fmt --all --check
    cargo clippy --all-targets -- -D warnings
    cargo test
    cargo run --quiet -- --validate-only >/dev/null
  )
  echo "Scaffold verification passed for '${SLUG}'!"
fi
