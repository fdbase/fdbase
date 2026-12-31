---
description: Read when diagnosing rising RSS memory or latency degradation on list endpoints under sustained load.
---

# Unbounded List Queries Caused +683% RSS Growth During 15m Soak Gate (2026-12-31)

## 1. Symptom & Reproduction
- Command: `node tools/soak-test.mjs --duration-sec 900 --sse-clients 100 --api-workers 6`
- Failure output:
  `[FAIL] soak-test: duration=904.24s api=175190 (5xx=0, p95=143.05ms) sse_events=4671699 reconnects=4404 resyncs=0 ooo=0 dropped=0 rss_growth=683.61% fd_delta(steady=1,drain=13) panics=0 — rssGrowthPct=683.61% > maxRssGrowthPct=20% (baseline=76640KiB peak=600560KiB)`
- Environment: `fdbased v0.1.0`, schema version `11`, PostgreSQL 17, macOS arm64.

## 2. Impact & Blast Radius
- Any long-lived organization accumulating thousands of historical decided HITL approvals (or conversations / KB documents) would experience linearly growing memory allocations and serialization latency on `GET /api/v1/approvals`, risking OOM under concurrent traffic.
- Data integrity was unaffected (`0` panics, `0` HTTP 5xx, `0` dropped SSE events, `0` FD leaks).

## 3. Timeline
- `2026-12-30T22:19:43Z` — First 15-minute T28 Soak Gate started against isolated PG17 DB.
- `2026-12-30T22:34:47Z` — Soak Gate failed with `+683.61%` steady-state RSS growth (`76.6 MiB -> 600.6 MiB`) and `p95=143.05ms`.
- `2026-12-30T22:35:30Z` — Root-caused to unbounded `SELECT ... ORDER BY ...` without `LIMIT` in `list_approvals`, `list_conversations`, and `list_documents`.
- `2026-12-30T22:37:23Z` — 60-second post-fix verification passed (`rss_growth=0%`, `p95=8.96ms`).
- `2026-12-30T22:52:37Z` — Full 15-minute post-fix Soak Gate passed (`430,045` API reqs, `11,468,000` SSE events, `rss_growth=0%`, `p95=9.44ms`).

## 4. Root Cause
- `crates/fdbase-core/src/approvals.rs` (`ApprovalService::list_approvals`) executed `SELECT ... FROM approvals ... ORDER BY created_at DESC` with no `LIMIT`.
- Over 15 minutes of mixed soak traffic, ~11,679 decided approvals accumulated in `approvals`. Each `GET /api/v1/approvals` fetched all rows, allocated `Vec<ApprovalSummary>` + JSON payloads (~6.5 MiB serialized), and ran concurrently across 6 API workers, inflating RSS to `600 MiB` (`postDrainRssKb=462 MiB`).
- Code audit also uncovered missing `LIMIT` ceilings on `crates/fdbase-mod-chat/src/repo.rs` (`list_conversations`) and `crates/fdbase-mod-kb/src/repo.rs` (`list_documents`).
- Short unit/E2E tests only seeded 1–5 rows, so unbounded `fetch_all` queries never surfaced until the 15-minute endurance Soak Gate ran.

## 5. Fix & Regression Lock
- Added bounded `LIMIT` ceilings with zero OpenAPI contract break:
  - `crates/fdbase-core/src/approvals.rs`: `MAX_APPROVALS_LIST_LIMIT = 200` (`LIMIT $6`).
  - `crates/fdbase-mod-chat/src/repo.rs`: `LIMIT 500`.
  - `crates/fdbase-mod-kb/src/repo.rs`: `LIMIT 500`.
- Reverse-verified via `tools/soak-test.mjs`:
  - **Before fix (904s)**: `rss_growth=683.61%`, `p95=143.05ms`, `api=175,190` -> **FAIL**.
  - **After fix (904s)**: `rss_growth=0%`, `p95=9.44ms`, `api=430,045`, `sse_events=11,468,000` -> **PASS**.

## 6. Prevention
- `make soak` (`tools/soak-test.mjs --duration-sec 900 --sse-clients 100`) is now a permanent milestone gate enforcing `rssGrowthPct <= 20%`, zero FD leaks, zero panics, zero HTTP 5xx, and zero out-of-order/dropped SSE events.
- All new `list_*` SQL queries in Stage V–VII modules must include explicit bounded `LIMIT` clauses.
