# ADR-0001: Zero-Dependency C `sqlite3` `1W+3R` WAL Pool, Built-In FTS5 & Atomic Per-Server Outbox

- **Status**: Accepted (Landed in Wave 1 · PR #21)
- **Date**: 2026-12-26
- **Scope**: `Sources/FDBPersistence` (`SQLiteConnection.swift`, `SQLiteOfflineCacheStore.swift`, `DatabaseMigrator.swift`, `OfflineSearchAndSyncModels.swift`, `OutboxGuard.swift`)
- **Supersedes**: Aspirational `GRDB.swift` recommendation in earlier drafts of [IOS_CONSTITUTION.md](../IOS_CONSTITUTION.md)

---

## 1. Context

Early architecture drafts considered adopting `GRDB.swift` for local offline caching and outbox persistence to avoid SwiftData's non-`Sendable` `@Model` concurrency pitfalls. However, evaluating `fdbase/ios` against our core constraints surfaced four decisive engineering tensions:

1. **Zero Third-Party Supply-Chain & Binary Bloat Budget**: `fdbase/ios` targets `< 25 MB` IPA size, deterministic offline builds, and zero third-party `PrivacyInfo.xcprivacy` / SHA-pinning drift. Adding an external ORM/SQLite wrapper introduces transitive Package.resolved maintenance and build-time overhead across all 15 library targets.
2. **Swift 6 Strict Concurrency & Cooperative Thread Pool Starvation**: Calling synchronous C `sqlite3_*` APIs directly inside a default Swift `actor` blocks threads in Swift's fixed-width cooperative thread pool, risking priority inversions and UI/SSE stalls under load.
3. **Sub-Millisecond Offline Search Across English & CJK**: Users expect instant (`< 1ms`) local search across cached spaces, conversations, messages, and approvals while offline or on weak networks—including contiguous CJK phrases and English prefix matching—without external tokenization libraries.
4. **Atomic Per-Server Isolation & Idempotent Outbox**: Multi-server support requires strict physical database isolation per `serverID`, iOS hardware-backed file protection, bounded WAL growth, and atomic outbox mutations (RFC 4122 UUID `idempotencyKey`, exponential retry backoff, dead-lettering, HTTP `409 Conflict` tracking, and coalesced `mark_read_outbox`).

---

## 2. Decision

Implement `FDBPersistence` with **zero third-party dependencies** directly on Apple's system `libsqlite3` (`import SQLite3`), structured around four invariants:

1. **Dedicated `DispatchSerialQueue` Custom `SerialExecutor` + `1W+3R` WAL Pool**:
   - `SQLiteOfflineCacheStore` conforms to a custom `SerialExecutor` backed by a dedicated serial `DispatchSerialQueue`, ensuring C `sqlite3` write transactions never block Swift's cooperative thread pool.
   - Each `serverID` opens **1 dedicated read-write WAL connection (`1W`)** paired with a bounded **`SQLiteReaderPool` of 3 concurrent read-only WAL connections (`3R`, clamped `1..6`)**, allowing parallel UI reads and FTS5 queries without stalling behind background sync writes.
2. **32-Entry LRU Prepared Statement Cache & Bounded WAL Protection**:
   - `SQLiteConnection` maintains a per-connection **32-entry LRU prepared statement cache** (`maxCachedStatements = 32`) to eliminate repeated `sqlite3_prepare_v2` parsing on hot read/upsert paths.
   - Databases open with `SQLITE_OPEN_FILEPROTECTION_COMPLETEUNTILFIRSTUSERAUTHENTICATION` (`0x00300000`), `PRAGMA journal_mode = WAL`, `PRAGMA foreign_keys = ON`, `PRAGMA journal_size_limit = 4194304` (4 MiB cap), periodic `WAL_TRUNCATE` checkpointing, and a **64 MiB per-server disk quota eviction** guard.
3. **Built-In SQLite FTS5 (`offline_search_fts`) with CJK-Aware Tokenization**:
   - Schema v2 (`DatabaseMigrator.swift`) provisions a built-in SQLite **FTS5** virtual table (`offline_search_fts` using `unicode61`) with automatic backfill when upgrading from v1 databases.
   - `OfflineFTS5Tokenizer` normalizes CJK character boundaries while preserving Latin/digit tokens and compiles arbitrary user queries into injection-proof FTS5 `MATCH` expressions (contiguous CJK runs become exact phrase clauses; Latin words get prefix matching; all FTS5 operator syntax is stripped).
4. **Single-DB Atomic Per-Server Outbox**:
   - Cache snapshots (`spaces_cache`, `conversations_cache`, `messages_cache`, `approvals_cache`, `brand_cache`, `sync_cursors`) and write outbox tables (`outbox_mutations`, `mark_read_outbox`) live in the same per-server SQLite WAL database, guaranteeing atomic local state + outbox enqueueing within a single transaction.
   - `OutboxGuard` enforces strict lowercase RFC 4122 UUID `idempotencyKey` validation, retry backoff, dead-letter caps, `409 Conflict` surfacing, and coalesced read-cursor updates. High-risk governance mutations (HITL approvals, ontology action execution) remain strictly server-authoritative and are never optimistically marked succeeded offline.

---

## 3. Alternatives Considered

| Option | Verdict | Rationale |
| :--- | :---: | :--- |
| **Apple SwiftData** | Rejected | `@Model` classes are non-`Sendable` reference types; `ModelContext` thread affinity conflicts with Swift 6 strict concurrency; multi-server physical file teardown and deterministic SQL migrations are brittle. |
| **GRDB.swift** | Rejected | Solid SQLite wrapper, but adds an external dependency, larger compile surface, and third-party supply-chain maintenance for capabilities we can implement cleanly in ~2,400 LOC of audited Swift 6 over system `libsqlite3`. |
| **Raw `sqlite3` on default Swift `actor`** | Rejected | Synchronous C I/O on Swift's cooperative executor risks thread-pool starvation during concurrent SSE streaming and UI rendering. |

---

## 4. Consequences

- **Positive**:
  - Zero third-party packages in `Package.swift`; deterministic sub-second `FDBPersistenceTests` runs across macOS and iOS Simulator.
  - True non-blocking concurrency (`1W+3R` WAL + custom `DispatchSerialQueue` executor) and `< 1ms` local FTS5 search across English and CJK content.
  - Logout or server removal atomically closes handles and wipes the server's physical `.sqlite` / `-wal` / `-shm` files with zero cross-tenant residue.
- **Trade-offs**:
  - Schema migrations and SQL bindings are authored explicitly in `DatabaseMigrator.swift` and `SQLiteOfflineCacheStore.swift` rather than via macro-generated ORM models; mitigated by comprehensive contract tests in `Tests/FDBPersistenceTests/SQLiteOfflineCacheStoreTests.swift`.
