# Acme Operations Fit-Out Starter (`acme-fitout`)

Reference external industry Fit-Out bundle demonstrating:

1. **Three-Layer Overlay Architecture** (`Base <- Fit-Out Bundle <- Tenant Overlay`):
   - `overlay-v1.0.json` and `overlay-v1.1.json` define versioned Layer 2 Fit-Out defaults.
   - Upgrading from `v1.0` to `v1.1` surfaces new `sla_alerts` and `fld_sla_score` defaults while preserving every Layer 3 Tenant Overlay customization intact.
   - 1-click Reset (`DELETE /api/v1/extensions/fitouts/acme-fitout/overlay`) cleanly reverts to `v1.1` defaults.
2. **PostgreSQL `app_acme_fitout` Schema Isolation**:
   - Declares `storage.pgIsolation = "app_schema"` with `storage.schemaName = "app_acme_fitout"`.
   - Companion Tier C plugin (`plugins/ext-fitout-acme`) runs strictly under `role_app_acme_fitout` with `search_path = app_acme_fitout` and zero access to core `public.users` or `public.audit_logs`.
3. **Conformance Gold**:
   - Passes `fdbase-conformance fitout plugins/packs/fitout-starter-acme` with `PASS Gold`.
