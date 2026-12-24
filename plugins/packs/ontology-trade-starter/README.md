# Foreign Trade Ontology Fit-Out Starter (`ontology-trade-starter`)

Gold-certified L4 Fit-Out reference bundle demonstrating FDBase Open Enterprise Ontology (`fdbase.ontology/v1`) across all three backing sources, Dynamic Security (OSP/PSP), Kinetic HITL Actions, Tone IR `ontology://` & `action://` bindings, deterministic OSDK codegen, and sandboxed AI evaluations (`fdbase.eval/v1`).

## Included Assets
- `fdbase-extension.json` — ManifestV2 (`fdbase.ext/v2`) with `app_ontology_trade_starter` schema isolation and `x-secret` Vault config.
- `fitout.json` — L4 Fit-Out descriptor declaring `ontology: "ontology.yaml"` and `evals: ["evals/trade-eval.yaml"]`.
- `ontology.yaml` — `foreign_trade` Ontology (`customer` external ERP projection, `sales_order` native table, `contract_pdf` VFS asset, `customer_orders` & `order_contracts` LinkTypes, `request_special_discount` HITL ActionType).
- `tone-blocks.json` — L1 Tone IR cockpit bound to `ontology://foreign_trade/sales_order` and `action://foreign_trade/request_special_discount`.
- `overlay-v1.0.json` / `overlay-v1.1.json` — Versioned defaults demonstrating L5 Tenant Overlay preservation across upgrade & rollback.
- `SKILL.md` — Safety-scanned domain assistant skill.
- `evals/trade-eval.yaml` — 10-case deterministic evaluation suite.

## Verification Commands
```bash
fdbase-conformance fitout plugins/packs/ontology-trade-starter
fdbase-conformance ontology plugins/packs/ontology-trade-starter
fdbase ontology validate plugins/packs/ontology-trade-starter/ontology.yaml
fdbase ontology codegen plugins/packs/ontology-trade-starter/ontology.yaml --lang ts --out /tmp/trade-sdk-ts
fdbase eval run plugins/packs/ontology-trade-starter/evals/trade-eval.yaml
```
