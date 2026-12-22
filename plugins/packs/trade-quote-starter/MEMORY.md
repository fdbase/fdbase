# Trade Quote Space Memory

## Pricing & Margin Policy

- Default Incoterm: `FOB` (Incoterms 2020).
- Standard quote validity: `14` calendar days from issue date.
- Gross margin guardrail: any quote below `15%` gross margin or above `$50,000 USD` requires manager HITL approval before issuing a Proforma Invoice (PI).

## Document Conventions

- Store incoming RFQ PDFs and Excel BOMs in `01-inquiries/`.
- Store approved Proforma Invoices in `03-proforma-invoices/` using naming format `PI-<QuoteNo>-<Buyer>.pdf`.
- Keep sensitive factory unit cost (`fld_factory_cost_usd`) restricted to internal sales managers only.
