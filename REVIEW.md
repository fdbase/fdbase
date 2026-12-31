---
description: Read before conducting code review, PR triage, or pre-merge self-audit on any change.
---

# Code Review Constitution (`REVIEW.md`)

Reviews exist to catch real defects—not to restate linter output or debate taste. Tag every comment `P1`, `P2`, or `Nit`.

## Mandatory Review Checks

- **Verify removed-line guarantees**: For every deleted or replaced line, confirm what invariant it protected (auth, `space_id` isolation, cancellation, validation, idempotency) still holds in the replacement.
- **Verify bug-fix reverse testing**: For every bug fix, confirm a behavior-named regression test fails without the fix and passes with it.

## P1 — Blocking (Must Fix Before Merge)

1. **Permission or isolation bypass**: Missing auth/RBAC check, cross-space leak (`space_id` boundary), or SSRF/path-traversal hole.
2. **Secret or credential leak**: Hardcoded keys, logged tokens/passwords, unencrypted secret storage, or tracked secret files.
3. **Data loss or corruption**: Non-atomic destructive writes, rollback-breaking migrations, race conditions losing user/audit records, or unhandled partial failures.
4. **Broken primary flow**: Setup, login, chat streaming, HITL approval, KB/tables CRUD, or updater health/rollback fails on the happy path or leaks tasks/streams.
5. **Broken schema or wire compatibility**: PG17 migration violating Expand-and-Contract, `schema_meta` mismatch, OpenAPI/frontend contract drift, or Wire v2 break.

## P2 — Should Fix (Concrete Defect)

Wrong behavior, edge-case bug, missing cancellation/cleanup, CJK IME `isComposing` regression, or missing regression test. Every `P2` comment MUST include:
- Exact **`file:line`** reference
- Concrete **trigger / reproduction condition**
- Specific **fix direction**

## Nit — Hard Cap: Max 3 per Review

- At most **3 `Nit` comments** per review, clearly labeled `Nit:`.
- **Never report what CI or lint enforces**: Skip formatting, Clippy, TypeScript, Stylelint, raw hex, `transition: all`, native dialogs, cross-mod deps, undocumented `#[allow]`, bidi chars, secret files, doc budgets, OpenAPI sync, or bare `TODO`/`FIXME`.
- If a recurring comment is mechanically checkable, encode it in `tools/repo-lint.mjs` instead of prose.
