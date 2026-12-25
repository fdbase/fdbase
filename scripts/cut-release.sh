#!/usr/bin/env bash
# ==============================================================================
# FDBase 1-Command Release & Kill-Switch Yank Helper
# ==============================================================================
# Usage:
#   bash scripts/cut-release.sh release --version 0.4.0 [--channel stable|beta|lts] [--dry-run] [--skip-check] [--tag] [--push]
#   bash scripts/cut-release.sh yank --version 0.4.0 --reason "..." [--superseded-by 0.3.0] [--dry-run]
# ==============================================================================

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

SUBCMD="${1:-}"
if [[ -z "${SUBCMD}" || "${SUBCMD}" == "-h" || "${SUBCMD}" == "--help" ]]; then
  cat <<'EOF'
FDBase 1-Command Release & Kill-Switch Yank Helper

Usage:
  cut-release.sh release --version <X.Y.Z> [--channel stable|beta|lts] [--dry-run] [--skip-check] [--allow-dirty] [--tag] [--push]
  cut-release.sh yank --version <X.Y.Z> --reason "<reason>" [--superseded-by <X.Y.Z>] [--dry-run]

Examples:
  make release VERSION=0.4.0 CHANNEL=stable DRY_RUN=1
  make release VERSION=0.4.0 CHANNEL=stable
  make yank VERSION=0.4.0 REASON="Critical migration bug" SUPERSEDED_BY=0.3.0
EOF
  exit 0
fi
shift

VERSION=""
CHANNEL="stable"
REASON=""
SUPERSEDED_BY=""
DRY_RUN="false"
SKIP_CHECK="false"
ALLOW_DIRTY="false"
CREATE_TAG="false"
PUSH_TAG="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      VERSION="${2:-}"
      shift 2
      ;;
    --channel)
      CHANNEL="${2:-}"
      shift 2
      ;;
    --reason)
      REASON="${2:-}"
      shift 2
      ;;
    --superseded-by)
      SUPERSEDED_BY="${2:-}"
      shift 2
      ;;
    --dry-run)
      DRY_RUN="true"
      shift
      ;;
    --skip-check)
      SKIP_CHECK="true"
      shift
      ;;
    --allow-dirty)
      ALLOW_DIRTY="true"
      shift
      ;;
    --tag)
      CREATE_TAG="true"
      shift
      ;;
    --push)
      CREATE_TAG="true"
      PUSH_TAG="true"
      shift
      ;;
    -h|--help)
      exec bash "$0" --help
      ;;
    *)
      echo "ERROR: unknown option: $1" >&2
      exit 1
      ;;
  esac
done

VERSION="${VERSION#v}"
if [[ ! "${VERSION}" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$ ]]; then
  echo "ERROR: --version must be a valid SemVer without leading v (got: '${VERSION}')" >&2
  exit 1
fi

infer_migration_risk() {
  local risk="safe"
  local sql_files
  sql_files="$(find server/internal/storage server/internal/modules -type f -name '*.sql' 2>/dev/null || true)"
  if [[ -n "${sql_files}" ]]; then
    if echo "${sql_files}" | xargs grep -q "fdbase:risk=breaking" 2>/dev/null; then
      risk="breaking"
    elif [[ -n "$(git status --porcelain -- 'server/internal/storage/**.sql' 'server/internal/modules/**.sql' 2>/dev/null || true)" ]]; then
      risk="backup_recommended"
    fi
  fi
  echo "${risk}"
}

case "${SUBCMD}" in
  release)
    if [[ ! "${CHANNEL}" =~ ^(stable|beta|lts)$ ]]; then
      echo "ERROR: --channel must be stable, beta, or lts (got: '${CHANNEL}')" >&2
      exit 1
    fi

    CURRENT_VERSION="$(tr -d '[:space:]' < VERSION)"
    MIGRATION_RISK="$(infer_migration_risk)"

    echo "==> FDBase Release Cut Plan"
    echo "    Current VERSION : ${CURRENT_VERSION}"
    echo "    Target  VERSION : ${VERSION} (tag v${VERSION})"
    echo "    Channel         : ${CHANNEL}"
    echo "    Migration Risk  : ${MIGRATION_RISK}"
    echo "    Dry Run         : ${DRY_RUN}"

    if [[ "${DRY_RUN}" != "true" && "${CREATE_TAG}" == "true" ]]; then
      if [[ "${ALLOW_DIRTY}" == "true" ]]; then
        echo "ERROR: --allow-dirty cannot be combined with --tag/--push (release tags must point to a clean committed tree)." >&2
        exit 1
      fi
      if git rev-parse -q --verify "refs/tags/v${VERSION}" >/dev/null 2>&1; then
        echo "ERROR: Git tag v${VERSION} already exists locally." >&2
        exit 1
      fi
    fi

    if [[ "${DRY_RUN}" != "true" && "${ALLOW_DIRTY}" != "true" ]]; then
      if [[ -n "$(git status --porcelain)" ]]; then
        echo "ERROR: working tree is not clean. Commit/stash changes or pass --allow-dirty / --dry-run." >&2
        exit 1
      fi
    fi

    if [[ "${DRY_RUN}" == "true" ]]; then
      echo "==> [dry-run] Validating current VERSION sync & deploy invariants..."
      bash scripts/sync-deploy-manifests.sh --check
      echo "==> [dry-run] Running release manifest generator dry-run..."
      node scripts/build-release-manifest.mjs generate \
        --version "${VERSION}" \
        --channel "${CHANNEL}" \
        --migration-risk "${MIGRATION_RISK}" \
        --dry-run
      echo "==> [dry-run] Previewing release notes since last tag..."
      LAST_TAG="$(git describe --tags --abbrev=0 2>/dev/null || true)"
      if [[ -n "${LAST_TAG}" ]]; then
        git log --oneline "${LAST_TAG}..HEAD" | head -n 20 || true
      else
        git log --oneline -n 10 || true
      fi
      echo "DRY-RUN OK: no files modified, no tags created."
      exit 0
    fi

    echo "==> [1/4] Updating root VERSION -> ${VERSION}"
    printf '%s\n' "${VERSION}" > VERSION

    echo "==> [2/4] Syncing all deploy manifests & package versions..."
    bash scripts/sync-deploy-manifests.sh --sync

    if [[ "${SKIP_CHECK}" != "true" ]]; then
      echo "==> [3/4] Running deploy verification gate (make verify-deploy)..."
      make verify-deploy
    else
      echo "==> [3/4] Skipping verification gate (--skip-check)"
    fi

    echo "==> [4/4] Generating release notes preview..."
    if command -v git-cliff >/dev/null 2>&1; then
      git-cliff --unreleased --tag "v${VERSION}" --strip header || true
    else
      LAST_TAG="$(git describe --tags --abbrev=0 2>/dev/null || true)"
      if [[ -n "${LAST_TAG}" ]]; then
        git log --oneline "${LAST_TAG}..HEAD" || true
      fi
    fi

    if [[ "${CREATE_TAG}" == "true" ]]; then
      RELEASE_FILES=(
        VERSION
        deploy/compose/docker-compose.prod.yml
        deploy/compose/.env.prod.example
        deploy/stores/1panel/docker-compose.yml
        deploy/stores/casaos/docker-compose.yml
        deploy/systemd/install.sh
        deploy/helm/fdbase/Chart.yaml
        deploy/oem/cloud-init/user-data.yaml
        web/package.json
      )
      if [[ -n "$(git status --porcelain -- "${RELEASE_FILES[@]}")" ]]; then
        echo "==> Committing synced release bump files for v${VERSION}..."
        git add -- "${RELEASE_FILES[@]}"
        git commit -m "chore(release): bump version to v${VERSION}"
      fi

      # Fail-closed: refuse to tag if any uncommitted files remain or if HEAD:VERSION != target VERSION.
      if [[ -n "$(git status --porcelain)" ]]; then
        echo "ERROR: working tree still has uncommitted changes before tagging v${VERSION}. Commit or clean them first." >&2
        git status --short >&2
        exit 1
      fi
      HEAD_VERSION="$(git show HEAD:VERSION | tr -d '[:space:]')"
      if [[ "${HEAD_VERSION}" != "${VERSION}" ]]; then
        echo "ERROR: committed HEAD:VERSION (${HEAD_VERSION}) does not match target tag v${VERSION} (fail-closed)." >&2
        exit 1
      fi

      echo "==> Creating annotated Git tag v${VERSION} on $(git rev-parse --short HEAD)..."
      git tag -a "v${VERSION}" -m "FDBase v${VERSION} (${CHANNEL})"
      if [[ "${PUSH_TAG}" == "true" ]]; then
        echo "==> Pushing release commit (HEAD) and tag v${VERSION} to origin..."
        git push origin HEAD "v${VERSION}"
      else
        echo "Next step: review commit $(git rev-parse --short HEAD) and run: git push origin HEAD v${VERSION}"
      fi
    else
      echo "Release files synced to ${VERSION}."
      echo "Next steps:"
      echo "  1. Run full gate: make openapi && make check && make verify-deploy"
      echo "  2. Commit release bump: git add VERSION deploy/ web/package.json && git commit -m 'chore(release): bump version to v${VERSION}'"
      echo "  3. Create & push tag: git tag -a v${VERSION} -m 'FDBase v${VERSION}' && git push origin HEAD v${VERSION}"
    fi
    ;;

  yank)
    if [[ -z "${REASON}" ]]; then
      echo "ERROR: yank requires --reason \"<explanation>\"" >&2
      exit 1
    fi

    echo "==> FDBase 30-Second Kill-Switch Yank"
    echo "    Target Version : ${VERSION}"
    echo "    Reason         : ${REASON}"
    echo "    Superseded By  : ${SUPERSEDED_BY:-<auto-select previous non-yanked>}"
    echo "    Dry Run        : ${DRY_RUN}"

    GH_CMD=(gh workflow run yank-release.yml -f "version=${VERSION}" -f "reason=${REASON}")
    if [[ -n "${SUPERSEDED_BY}" ]]; then
      GH_CMD+=(-f "superseded_by=${SUPERSEDED_BY#v}")
    fi

    if [[ "${DRY_RUN}" == "true" ]]; then
      echo "==> [dry-run] Would execute: ${GH_CMD[*]}"
      echo "==> [dry-run] Running manifest yank & signature self-test..."
      node scripts/build-release-manifest.mjs --self-test
      exit 0
    fi

    if ! command -v gh >/dev/null 2>&1; then
      echo "ERROR: GitHub CLI (gh) not installed. Trigger .github/workflows/yank-release.yml manually in GitHub Actions." >&2
      exit 1
    fi

    "${GH_CMD[@]}"
    echo "Dispatched yank-release.yml for v${VERSION}. Monitor progress with: gh run list --workflow=yank-release.yml"
    ;;

  *)
    echo "ERROR: unknown subcommand '${SUBCMD}' (expected: release | yank)" >&2
    exit 1
    ;;
esac
