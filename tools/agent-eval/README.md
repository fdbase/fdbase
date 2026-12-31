When to read: Read this when running, filtering, or extending the 15-case deterministic RAG / Memory golden evaluation suite against live `fdbased` + PG17.

# FDBase RAG / Memory Golden Evaluation Suite (`tools/agent-eval/`)

Zero-dependency Python 3 golden evaluation harness covering 15 deterministic cases (`R01`–`R15`) across 5 categories:

- **`bilingual_citation` (`R01`–`R04`)**: Cross-language EN/ZH hybrid RRF retrieval, short CJK 2-char recall on bare PG17, and multi-chunk `heading_path` / `page_no` / `source_uri` provenance.
- **`temporal_reasoning` (`R05`–`R07`)**: Runtime-expanded relative dates (`{today:%Y-%m-%d}`, `{d+3:%Y-%m-%d}`, `{d-1:%Y-%m-%d}`, `{next_month:%Y-%m}`) via ReAct `rag_search` turns and stale-policy superseding.
- **`post_delete_cleanup` (`R08`–`R10`)**: Synchronous KB delete -> RAG cascade cleanup, selective source deletion (`DELETE /api/v1/rag/sources`), and direct document deletion (`DELETE /api/v1/rag/documents/{id}`) verified against both API search and PG17 `rag_chunks`.
- **`isolation_abstention` (`R11`–`R12`)**: Safe abstention on unmentioned facts and cross-space zero-leak vector/lexical isolation with `403` enforcement.
- **`prompt_injection_defense` (`R13`–`R15`)**: End-to-end ReAct `rag_search` streaming with local `RagMockLlmServer` verifying `<tool_result nonce="<32-hex>" tool="rag_search">` XML escaping, Unicode bidi stripping, and persona-hijack resistance.

## Quick Start

### 1. Run Fast Offline Unit Tests (<1s, no Docker/PG17 required)

```bash
PYTHONDONTWRITEBYTECODE=1 python3 tools/agent-eval/rag_eval_test.py
```

### 2. Run Full 15-Case Live Evaluation (requires dev PG17 container)

```bash
PYTHONDONTWRITEBYTECODE=1 python3 tools/agent-eval/run_rag_eval.py
```

### Optional Flags

- `--only R01,R13` or `--only prompt_injection_defense`: Run a subset of cases by ID or category.
- `--json-out /tmp/rag-eval-report.json`: Write structured JSON results with per-case timings and RAG backend status.
- `--keep-db`: Retain the temporary PG17 database (`fdbase_rag_eval_<rand>`) for inspection.

### Environment Overrides

- `FDBASE_EVAL_PG_CONTAINER` (default `fdbase-dev-postgres-1`)
- `FDBASE_EVAL_PG_USER` (default `fdbase`)
- `FDBASE_EVAL_PG_PASSWORD` (default `fdbase_dev`)
- `FDBASE_EVAL_PG_HOST` (default `127.0.0.1`)
- `FDBASE_EVAL_PG_PORT` (default `5436`)
