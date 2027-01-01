#!/usr/bin/env node
/**
 * Fast PR metadata, secret-leak, and outside-contributor supply-chain guard.
 *
 * Designed to run from the default branch on `pull_request_target` without checking
 * out untrusted PR code. Validates:
 *   1. PR title follows Conventional Commits (via `tools/commit-msg.mjs`).
 *   2. PR body does not contain secret-shaped tokens or private keys.
 *   3. Outside contributor PRs do not modify build/CI/hooks/dependency/agent-instruction files.
 *
 * Usage (CI env):
 *   PR_TITLE="..." PR_BODY="..." PR_AUTHOR="..." PR_AUTHOR_ASSOC="FIRST_TIME_CONTRIBUTOR" \
 *   PR_AUTHOR_TYPE="User" PR_FILES_JSON='["README.md"]' node tools/pr-outside-files.mjs
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateCommitMessage } from './commit-msg.mjs';

const TRUSTED_ASSOCIATIONS = new Set(['OWNER', 'MEMBER', 'COLLABORATOR']);

const AGENT_STEERING_PATTERNS = [
  /(?:^|\/)AGENTS\.md$/,
  /(?:^|\/)CLAUDE\.md$/,
  /^REVIEW\.md$/,
  /^\.claude\//,
  /^\.agents\//,
];

const OUTSIDE_BLOCKED_PATTERNS = [
  ...AGENT_STEERING_PATTERNS,
  /^\.github\//,
  /^\.githooks\//,
  /^tools\//,
  /^scripts\//,
  /^deploy\//,
  /^Makefile$/,
  /(?:^|\/)Cargo\.(?:toml|lock)$/,
  /(?:^|\/)build\.rs$/,
  /(?:^|\/)package(?:-lock)?\.json$/,
  /(?:^|\/)pnpm-lock\.yaml$/,
  /(?:^|\/)Package\.(?:swift|resolved)$/,
  /(?:^|\/)build\.gradle(?:\.kts)?$/,
  /(?:^|\/)settings\.gradle(?:\.kts)?$/,
  /\.sh$/,
];

const SECRET_PATTERNS = [
  { kind: 'GitHub token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { kind: 'GitHub PAT', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { kind: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { kind: 'Private key block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { kind: 'OpenAI/Anthropic API key', re: /\bsk-(?:proj-|ant-)?[A-Za-z0-9_-]{24,}\b/ },
];

function toPosix(p) {
  return String(p || '').split(path.sep).join('/');
}

export function findBlockedOutsideFiles(files, { authorAssociation = '', authorType = 'User', authorLogin = '' } = {}) {
  const assoc = String(authorAssociation || '').toUpperCase();
  if (TRUSTED_ASSOCIATIONS.has(assoc)) {
    return [];
  }

  const normalized = files.map(toPosix);
  const isDependabot = authorType === 'Bot' && String(authorLogin).toLowerCase() === 'dependabot[bot]';
  const patterns = isDependabot ? AGENT_STEERING_PATTERNS : OUTSIDE_BLOCKED_PATTERNS;

  return normalized.filter((f) => patterns.some((re) => re.test(f)));
}

export function findBodySecrets(body) {
  const text = String(body || '');
  const hits = [];
  for (const { kind, re } of SECRET_PATTERNS) {
    if (re.test(text)) {
      hits.push(kind);
    }
  }
  return hits;
}

export function validatePullRequest({
  title = '',
  body = '',
  files = [],
  authorAssociation = '',
  authorType = 'User',
  authorLogin = '',
} = {}) {
  const errors = [];
  const isBot = authorType === 'Bot';

  if (!isBot) {
    const titleCheck = validateCommitMessage(String(title || ''));
    if (!titleCheck.ok) {
      errors.push(`[pr-title] ${titleCheck.error}`);
    }
  }

  const secretHits = findBodySecrets(body);
  if (secretHits.length > 0) {
    errors.push(
      `[pr-body-secret] PR description appears to contain credential-shaped text (${secretHits.join(', ')}). Remove/redact secrets immediately and rotate any exposed credentials.`,
    );
  }

  const blocked = findBlockedOutsideFiles(files, {
    authorAssociation,
    authorType,
    authorLogin,
  });
  if (blocked.length > 0) {
    errors.push(
      `[outside-files] External PR modifies protected build/CI/dependency/agent-instruction files: ${blocked.join(', ')}. ` +
        'For user host security, please remove these files from the PR and open an issue explaining what change is needed (see CONTRIBUTING.md).',
    );
  }

  return { ok: errors.length === 0, errors };
}

function main() {
  let files = [];
  const filesJson = process.env.PR_FILES_JSON || '[]';
  try {
    const parsed = JSON.parse(filesJson);
    if (Array.isArray(parsed)) {
      files = parsed.map(String);
    }
  } catch (err) {
    console.error(`[pr-validation] Failed to parse PR_FILES_JSON: ${err.message}`);
    process.exit(1);
  }

  const res = validatePullRequest({
    title: process.env.PR_TITLE || '',
    body: process.env.PR_BODY || '',
    files,
    authorAssociation: process.env.PR_AUTHOR_ASSOC || '',
    authorType: process.env.PR_AUTHOR_TYPE || 'User',
    authorLogin: process.env.PR_AUTHOR || '',
  });

  if (!res.ok) {
    for (const err of res.errors) {
      console.error(err);
    }
    process.exit(1);
  }

  console.log(`pr-validation: ok (${files.length} changed file(s))`);
}

const isMain =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
