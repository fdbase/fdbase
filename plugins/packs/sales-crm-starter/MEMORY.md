# SMB Sales CRM Space Memory

## Pipeline Stages

1. `lead` — New inbound or outbound prospect
2. `qualified` — BANT verified and discovery call completed
3. `proposal` — Commercial proposal drafted and reviewed
4. `negotiation` — Pricing and contract terms under review
5. `closed_won` / `closed_lost` — Terminal outcome (record reason in `05-win-loss-reviews/`)

## Approval & Governance Rules

- Discounts exceeding `12%` require manager HITL approval via FDBase before issuing a binding proposal.
- Keep customer contact phones (`fld_contact_phone`) and emails (`fld_contact_email`) marked sensitive and masked in shared dashboards.
