#!/usr/bin/env node
/**
 * Commit message validator for fdbase.
 * Enforces Conventional Commits (or `swarm: merge ...`) with clear, non-vague descriptions.
 *
 * Usage:
 *   node tools/commit-msg.mjs <path-to-commit-msg-file>
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const CONVENTIONAL_RE =
  /^(feat|fix|refactor|test|docs|chore|build|perf|style|ci)(\([a-z0-9_./,-]+\))?!?: (.+)$/;
const SWARM_MERGE_RE = /^swarm(?:\([a-z0-9_.-]+\))?:\s+\S+/;
const GIT_AUTO_RE = /^(Merge |Revert ")/;

const VAGUE_SUBJECTS = new Set([
  'fix',
  'fix bug',
  'bug fix',
  'bugfix',
  'fix issue',
  'fix stuff',
  'fix things',
  'fix error',
  'fix errors',
  'update',
  'updates',
  'update code',
  'update files',
  'update file',
  'wip',
  'work in progress',
  'temp',
  'tmp',
  'test',
  'testing',
  'changes',
  'some changes',
  'minor changes',
  'misc',
  'stuff',
  'cleanup',
  'clean up',
  'refactor',
  'initial',
  'commit',
]);

const MIN_DESC_LENGTH = 8;

export function validateCommitMessage(rawMessage) {
  const lines = rawMessage
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((line) => !line.startsWith('#'));

  const subject = (lines.find((line) => line.trim().length > 0) ?? '').trim();

  if (!subject) {
    return {
      ok: false,
      error:
        'Commit message is empty. Fix: write a Conventional Commit subject, e.g. "feat(chat): cancel upstream stream on disconnect" (see AGENTS.md).',
    };
  }

  if (GIT_AUTO_RE.test(subject) || SWARM_MERGE_RE.test(subject)) {
    return { ok: true };
  }

  const m = CONVENTIONAL_RE.exec(subject);
  if (!m) {
    return {
      ok: false,
      error: `Invalid commit subject "${subject}". Fix: use "<type>(<scope>): <description>" where type is one of feat|fix|refactor|test|docs|chore|build|perf|style|ci (or "swarm: merge <branch>").`,
    };
  }

  const description = m[3].trim();
  if (description.length < MIN_DESC_LENGTH) {
    return {
      ok: false,
      error: `Commit description "${description}" is too short (${description.length} chars, minimum ${MIN_DESC_LENGTH}). Fix: describe what changed and why, e.g. "fix(auth): reject revoked refresh tokens".`,
    };
  }

  const normalized = description.toLowerCase().replace(/[.!?]+$/, '').trim();
  if (VAGUE_SUBJECTS.has(normalized)) {
    return {
      ok: false,
      error: `Commit description "${description}" is too vague. Fix: state the concrete behavior or module change (avoid "fix bug", "update", "wip", etc.).`,
    };
  }

  return { ok: true };
}

function main() {
  const msgFile = process.argv[2];
  if (!msgFile) {
    console.error('Usage: node tools/commit-msg.mjs <commit-msg-file>');
    process.exit(1);
  }
  const content = fs.readFileSync(msgFile, 'utf8');
  const result = validateCommitMessage(content);
  if (!result.ok) {
    console.error(`[commit-msg] ${result.error}`);
    process.exit(1);
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
