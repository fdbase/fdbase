# Trade Quote & Export Docs Skill (`trade-quote-starter`)

## Purpose

Assist foreign trade specialists in preparing accurate export quotations, verifying HS tariff codes, checking Incoterms 2020 cost components, and drafting Proforma Invoice (PI) and Packing List checklists inside the bound FDBase Space.

## Operating Rules

1. **Read-Only Reference First (`L0`)**:
   - Inspect buyer inquiry files under `01-inquiries/` and historical pricing in `tbl_trade_quotes` and `tbl_hs_tariff_catalog`.
   - Always cite exact `fdb://` URIs for source inquiries, BOM sheets, and tariff tables.
2. **Cost & Margin Calculation (`L1`)**:
   - Compute landed quotation totals using immutable `fld_*` columns:
     - `fld_fob_usd` = unit factory price + domestic inland & customs clearance.
     - `fld_total_usd` = `fld_fob_usd` + `fld_freight_usd` + `fld_insurance_usd` (according to `fld_incoterm`).
     - `fld_margin_pct` = (`fld_total_usd` - total direct cost) / `fld_total_usd`.
   - Never expose sensitive cost columns (`fld_factory_cost_usd`) in external buyer-facing PI exports.
3. **Mandatory Human-in-the-Loop (HITL) Approval Gate (`L3`)**:
   - Whenever `fld_margin_pct < 15%` OR `fld_total_usd >= 50000`, create a formal FDBase approval request (`approval_kind: trade_quote_discount`) and wait for explicit manager approval before finalizing or sending any quotation to the buyer.
   - Always summarize the buyer name, HS code, Incoterm, quoted value, and margin delta clearly in the approval card.
4. **Export Document Checklist**:
   - Confirm commercial description matches the 6-to-10-digit `fld_hs_code`.
   - Confirm port of loading, port of discharge, currency, payment terms (T/T or L/C), and `fld_valid_until` date before triggering Proforma Invoice export.
