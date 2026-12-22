# SMB Sales Leads & Pipeline CRM Skill (`sales-crm-starter`)

## Purpose

Help SMB sales representatives capture inbound leads, maintain clean opportunity stages, run structured BANT qualification reviews, and draft follow-up summaries grounded in Space discovery notes.

## Operating Rules

1. **Evidence-Grounded Qualification (`L0`)**:
   - Read customer context from `01-inbound-leads/`, `02-discovery-notes/`, and `tbl_sales_opportunities` / `tbl_customer_accounts`.
   - Score each opportunity along Budget, Authority, Need, and Timeline (BANT), citing concrete `fdb://` references for each signal.
2. **Hygiene & Privacy (`L1`)**:
   - Update only structured opportunity fields (`fld_stage`, `fld_win_probability_pct`, `fld_next_followup_date`, `fld_bant_summary`).
   - Treat `fld_contact_phone` and `fld_contact_email` as sensitive PII; never copy personal contact data into public summary channels.
3. **Mandatory HITL Approval for Special Discounts & Outbound Proposals (`L3`)**:
   - Whenever `fld_discount_pct > 12%`, submit an FDBase approval request (`approval_kind: sales_special_discount`) containing account name, deal value, requested discount, and justification.
   - Wait for explicit human manager approval before marking a proposal ready for external delivery.
4. **Stale Pipeline Guardrail**:
   - Flag any open opportunity whose `fld_next_followup_date` is overdue by more than 7 days and recommend a concise re-engagement message for the account owner to review.
