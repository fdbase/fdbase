package samples

import "context"

const (
	// KitSalesCRMStarter is the built-in zero-key SMB Sales Leads & Pipeline CRM starter kit.
	KitSalesCRMStarter = "sales-crm-starter"

	// SalesOpportunitiesTableSlug is the canonical multi-dimensional table slug for the CRM kit.
	SalesOpportunitiesTableSlug = "sales_opportunities"

	// SalesCRMSampleApprovalKey is the idempotency marker stored in approval payload.sample_key.
	SalesCRMSampleApprovalKey = "sales-crm-starter:special-discount-horizon-22pct"
)

// InstallSalesCRMKit idempotently installs the SMB Sales Leads & Pipeline CRM starter kit
// from its declarative pack specification (`kits/sales-crm-starter.json`).
func InstallSalesCRMKit(ctx context.Context, deps Dependencies, in InstallInput) (InstallResult, error) {
	return InstallKit(ctx, KitSalesCRMStarter, deps, in)
}
