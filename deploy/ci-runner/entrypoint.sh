#!/usr/bin/env bash
# Ephemeral GitHub Actions Runner entrypoint for FDBase.
# Requests a short-lived registration token on startup, runs ONE job (--ephemeral),
# then deregisters and exits cleanly so Docker restarts a fresh instance.
set -euo pipefail

: "${GITHUB_SCOPE:?GITHUB_SCOPE must be 'org' or 'repo'}"
: "${GITHUB_TARGET:?GITHUB_TARGET must be '<org>' or '<owner>/<repo>'}"
: "${GITHUB_ADMIN_TOKEN:?GITHUB_ADMIN_TOKEN must be provided via host .env (never commit)}"

RUNNER_NAME_PREFIX="${RUNNER_NAME_PREFIX:-fdbase-macmini}"
RUNNER_LABELS="${RUNNER_LABELS:-self-hosted,linux,fdbase-ci}"
RUNNER_GROUP="${RUNNER_GROUP:-Default}"
RUNNER_NAME="${RUNNER_NAME_PREFIX}-$(hostname)-$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')"

if [[ "${GITHUB_SCOPE}" == "org" ]]; then
  TOKEN_URL="https://api.github.com/orgs/${GITHUB_TARGET}/actions/runners/registration-token"
  TARGET_URL="https://github.com/${GITHUB_TARGET}"
elif [[ "${GITHUB_SCOPE}" == "repo" ]]; then
  TOKEN_URL="https://api.github.com/repos/${GITHUB_TARGET}/actions/runners/registration-token"
  TARGET_URL="https://github.com/${GITHUB_TARGET}"
else
  echo "ERROR: GITHUB_SCOPE must be 'org' or 'repo', got '${GITHUB_SCOPE}'" >&2
  exit 2
fi

echo "==> Requesting ephemeral registration token for ${TARGET_URL} (${RUNNER_NAME})..."
REG_TOKEN="$(curl -fsSL -X POST \
  -H "Authorization: Bearer ${GITHUB_ADMIN_TOKEN}" \
  -H "Accept: application/vnd.github+json" \
  -H "X-GitHub-Api-Version: 2022-11-28" \
  "${TOKEN_URL}" | jq -r '.token // empty')"

if [[ -z "${REG_TOKEN}" ]]; then
  unset GITHUB_ADMIN_TOKEN
  echo "ERROR: failed to obtain GitHub Actions runner registration token from ${TOKEN_URL}" >&2
  exit 1
fi

# Scrub the admin PAT immediately once the short-lived registration token is minted.
unset GITHUB_ADMIN_TOKEN

./config.sh \
  --unattended \
  --ephemeral \
  --replace \
  --url "${TARGET_URL}" \
  --token "${REG_TOKEN}" \
  --name "${RUNNER_NAME}" \
  --labels "${RUNNER_LABELS}" \
  --runnergroup "${RUNNER_GROUP}" \
  --work "_work"

# Scrub registration secrets and replace PID 1 via exec so neither child CI jobs
# nor /proc/1/environ can read GITHUB_ADMIN_TOKEN or REG_TOKEN.
# Because the runner is registered with --ephemeral, GitHub automatically deregisters
# it on job completion, and ./run.sh handles SIGTERM directly as PID 1 without keeping
# any token in shell memory or environment.
unset GITHUB_ADMIN_TOKEN
unset REG_TOKEN
exec env -u GITHUB_ADMIN_TOKEN -u REG_TOKEN ./run.sh
