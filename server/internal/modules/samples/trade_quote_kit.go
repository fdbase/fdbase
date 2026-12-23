package samples

import "context"

const (
	sampleFileInquiry  = "inquiries/ACME-2026-RFQ-089.md"
	sampleFileFactory  = "quotes/shenzhen-factory-cost-2026.csv"
	sampleFileTemplate = "templates/proforma-invoice-en.md"
)

// InstallTradeQuoteKit idempotently installs the flagship bilingual Global Trade Quote & PI Suite
// from its declarative pack specification (`kits/trade-quote-bilingual.json`).
func InstallTradeQuoteKit(ctx context.Context, deps Dependencies, in InstallInput) (InstallResult, error) {
	return InstallKit(ctx, KitTradeQuoteBilingual, deps, in)
}
