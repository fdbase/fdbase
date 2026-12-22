package samples

import (
	"context"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	sampleFileInquiry  = "inquiries/ACME-2026-RFQ-089.md"
	sampleFileFactory  = "quotes/shenzhen-factory-cost-2026.csv"
	sampleFileTemplate = "templates/proforma-invoice-en.md"
)

// ListKits returns the catalog of built-in zero-API-key bilingual sample kits.
func ListKits() []SampleKitInfo {
	return []SampleKitInfo{
		{
			ID:             KitTradeQuoteBilingual,
			Name:           "外贸全链路报价与单证（双语旗舰） / Global Trade Quote & PI Suite",
			NameZh:         "外贸全链路报价与单证（双语旗舰）",
			NameEn:         "Global Trade Quote & PI Suite",
			Description:    "Zero-key bilingual sandbox: English RFQ + multi-currency factory cost CSV + trade_quotes table with FX() locked-rate margin formula, sensitive floor cost column, fdb:// provenance anchors, and low-margin HITL approval card.",
			DescriptionZh:  "零 API Key 开箱体验完整脊椎：英文客户询盘 + 多币种工厂底价表 + trade_quotes 多维表（含 FX() 锁汇率毛利公式、sensitive 工厂底价裁剪列、fdb:// 单元格溯源锚点）与低毛利特批审批卡。",
			DescriptionEn:  "Experience the full FDBase spine in 10 seconds with zero API keys: English buyer RFQ, multi-currency factory cost sheet, trade_quotes base with FX() locked-rate margin formula, sensitive floor cost column, fdb:// cell provenance, and a live low-margin HITL approval card.",
			Locales:        []string{"zh-CN", "en"},
			RequiresAPIKey: false,
			Flagship:       true,
			EstimatedSec:   10,
			Tags:           []string{"bilingual", "global-trade", "fx", "hitl", "zero-key"},
			Includes: SampleKitIncludes{
				Files: []string{
					sampleFileInquiry,
					sampleFileFactory,
					sampleFileTemplate,
				},
				Tables:    []string{TradeQuotesTableSlug},
				Approvals: 1,
			},
		},
		salesCRMKitInfo(),
	}
}

// GetKit looks up a built-in sample kit by ID (accepting canonical aliases).
func GetKit(kitID string) (SampleKitInfo, bool) {
	id := normalizeKitID(kitID)
	for _, k := range ListKits() {
		if k.ID == id {
			return k, true
		}
	}
	return SampleKitInfo{}, false
}

func normalizeKitID(kitID string) string {
	id := strings.TrimSpace(kitID)
	switch id {
	case "trade-quote-starter":
		return KitTradeQuoteBilingual
	default:
		return id
	}
}

// InstallKit dispatches installation for a named built-in sample kit.
func InstallKit(ctx context.Context, kitID string, deps Dependencies, in InstallInput) (InstallResult, error) {
	switch normalizeKitID(kitID) {
	case KitTradeQuoteBilingual:
		return InstallTradeQuoteKit(ctx, deps, in)
	case KitSalesCRMStarter:
		return InstallSalesCRMKit(ctx, deps, in)
	default:
		return InstallResult{}, fmt.Errorf("%w: %q", ErrUnknownKit, kitID)
	}
}

// InstallTradeQuoteKit idempotently installs the flagship bilingual Global Trade Quote & PI Suite
// into the target space: 3 sample files (written & indexed), the `trade_quotes` multi-dimensional
// table with 4 realistic rows (including 1 low-margin <15% exception row with fdb:// provenance),
// and 1 pending low-margin HITL approval request.
func InstallTradeQuoteKit(ctx context.Context, deps Dependencies, in InstallInput) (InstallResult, error) {
	spaceSlug := strings.TrimSpace(in.SpaceSlug)
	if spaceSlug == "" {
		return InstallResult{}, fmt.Errorf("%w: space_slug is required", ErrInvalidInput)
	}
	if deps.Files == nil {
		return InstallResult{}, fmt.Errorf("%w: Files dependency (FileWriter) is required", ErrInvalidInput)
	}
	if deps.Tables == nil {
		return InstallResult{}, fmt.Errorf("%w: Tables dependency (TableSeeder) is required", ErrInvalidInput)
	}
	if deps.Approvals == nil {
		return InstallResult{}, fmt.Errorf("%w: Approvals dependency (ApprovalSeeder) is required", ErrInvalidInput)
	}

	// 1. Write & index the 3 real bilingual sample business documents.
	type sampleDoc struct {
		relPath  string
		mimeType string
		content  []byte
	}
	docs := []sampleDoc{
		{
			relPath:  sampleFileInquiry,
			mimeType: "text/markdown",
			content:  []byte(acmeRFQMarkdown),
		},
		{
			relPath:  sampleFileFactory,
			mimeType: "text/csv",
			content:  []byte(shenzhenFactoryCSV),
		},
		{
			relPath:  sampleFileTemplate,
			mimeType: "text/markdown",
			content:  []byte(proformaInvoiceTemplateMD),
		},
	}

	fileResults := make(map[string]FileWriteResult, len(docs))
	filesWritten := make([]string, 0, len(docs))
	for _, doc := range docs {
		res, err := deps.Files.WriteAndIndexFile(ctx, FileWriteInput{
			SpaceID:   in.SpaceID,
			SpaceSlug: spaceSlug,
			RelPath:   doc.relPath,
			MimeType:  doc.mimeType,
			Content:   doc.content,
			ActorID:   in.ActorID,
		})
		if err != nil {
			return InstallResult{}, fmt.Errorf("samples: write %s: %w", doc.relPath, err)
		}
		if res.RelPath == "" {
			res.RelPath = doc.relPath
		}
		fileResults[doc.relPath] = res
		filesWritten = append(filesWritten, res.RelPath)
	}

	inquiryURI1 := buildProvenanceURI(spaceSlug, fileResults[sampleFileInquiry], sampleFileInquiry, "page=1")
	inquiryURI2 := buildProvenanceURI(spaceSlug, fileResults[sampleFileInquiry], sampleFileInquiry, "page=2")
	factoryURI4 := buildProvenanceURI(spaceSlug, fileResults[sampleFileFactory], sampleFileFactory, "row=4")
	factoryURI5 := buildProvenanceURI(spaceSlug, fileResults[sampleFileFactory], sampleFileFactory, "row=5")
	factoryURI6 := buildProvenanceURI(spaceSlug, fileResults[sampleFileFactory], sampleFileFactory, "row=6")
	factoryURI7 := buildProvenanceURI(spaceSlug, fileResults[sampleFileFactory], sampleFileFactory, "row=7")

	// 2. Idempotently seed the `trade_quotes` multi-dimensional table with 9 fields & 4 rows.
	tableSeed := buildTradeQuotesTableSeed(in, spaceSlug, fileResults, map[string]string{
		"inquiry_p1": inquiryURI1,
		"inquiry_p2": inquiryURI2,
		"factory_r4": factoryURI4,
		"factory_r5": factoryURI5,
		"factory_r6": factoryURI6,
		"factory_r7": factoryURI7,
	})
	tableRes, err := deps.Tables.EnsureSampleTable(ctx, tableSeed)
	if err != nil {
		return InstallResult{}, fmt.Errorf("samples: seed trade_quotes table: %w", err)
	}

	// 3. Idempotently create 1 pending low-margin HITL approval card.
	apvRes, err := deps.Approvals.EnsureSampleApproval(ctx, ApprovalSeedInput{
		OrgID:       in.OrgID,
		SpaceID:     in.SpaceID,
		SpaceSlug:   spaceSlug,
		Kind:        approvals.KindToolL3,
		SampleKey:   TradeQuoteSampleApprovalKey,
		RequestedBy: in.ActorID,
		ContextSummary: map[string]any{
			"title":                       "Low Margin Quote Exception / 低毛利报价特批: ACME-DRV-48V-20A (11.4%)",
			"title_en":                    "Low Margin Quote Exception: ACME-DRV-48V-20A (11.4%)",
			"title_zh":                    "低毛利报价特批：ACME-DRV-48V-20A（毛利率 11.4%）",
			"summary":                     "ACME Industrial Corp (USA) requested $30.00/unit (2,500 pcs, $75,000 USD total, FOB Shenzhen). Against historical factory floor cost ¥192.60 CNY ($26.57 USD @ 7.25 locked FX), projected margin is 11.4% — 3.6 pts below the 15.0% floor.",
			"summary_zh":                  "客户 ACME Industrial Corp (USA) 目标单价 $30.00（2,500 套，总额 $75,000 USD，FOB 深圳）。按锁单汇率 7.25 与工厂历史底价 ¥192.60 核算，当前毛利率仅 11.4%，低于 15.0% 红线 3.6 个百分点，需拍板特批后方可发英文 PI。",
			"customer":                    "ACME Industrial Corp (USA)",
			"product_sku":                 "ACME-DRV-48V-20A",
			"quantity":                    2500,
			"quote_price_usd":             30.00,
			"historical_floor_cost_cny":   192.60,
			"historical_floor_margin_pct": 15.0,
			"current_margin_pct":          11.4,
			"fx_lock_date":                "2026-03-10",
			"fx_rate_cny_per_usd":         7.25,
			"impact_amount_usd":           75000.00,
			"margin_gap_usd":              -2700.00,
			"incoterms":                   "FOB Shenzhen",
			"source_uri":                  inquiryURI1,
			"factory_cost_uri":            factoryURI4,
			"table_slug":                  TradeQuotesTableSlug,
			"table_id":                    tableRes.TableID,
			"record_id":                   tableRes.LowMarginRowID,
		},
		Payload: map[string]any{
			"kit_id":        KitTradeQuoteBilingual,
			"action":        "approve_low_margin_quote_and_release_pi",
			"table_slug":    TradeQuotesTableSlug,
			"table_id":      tableRes.TableID,
			"record_id":     tableRes.LowMarginRowID,
			"product_sku":   "ACME-DRV-48V-20A",
			"customer":      "ACME Industrial Corp (USA)",
			"template_path": sampleFileTemplate,
		},
		ImpactMetrics: map[string]any{
			"documents_processed": 3,
			"risk_blocked":        1,
		},
	})
	if err != nil {
		return InstallResult{}, fmt.Errorf("samples: seed low-margin approval: %w", err)
	}

	return InstallResult{
		KitID:              KitTradeQuoteBilingual,
		SpaceID:            in.SpaceID,
		SpaceSlug:          spaceSlug,
		AlreadyInstalled:   !tableRes.Created && !apvRes.Created,
		FilesWritten:       filesWritten,
		TableID:            tableRes.TableID,
		TableSlug:          TradeQuotesTableSlug,
		RecordsSeeded:      tableRes.RecordsSeeded,
		ApprovalID:         apvRes.ApprovalID,
		LowMarginHighlight: true,
	}, nil
}

func buildTradeQuotesTableSeed(in InstallInput, spaceSlug string, files map[string]FileWriteResult, uris map[string]string) TableSeedInput {
	inquiryFileID := files[sampleFileInquiry].FileID
	factoryFileID := files[sampleFileFactory].FileID

	fields := []FieldSpec{
		{
			FieldKey: "quote_no",
			Name:     "Quote No / 报价单号",
			Type:     "auto_number",
			Options: map[string]any{
				"prefix": "QT-2026-",
			},
			Position: 1,
		},
		{
			FieldKey: "customer",
			Name:     "Customer / 客户名称",
			Type:     "text",
			Position: 2,
			Indexed:  true,
		},
		{
			FieldKey: "product_sku",
			Name:     "Product SKU / 产品型号",
			Type:     "text",
			Position: 3,
			Indexed:  true,
		},
		{
			FieldKey: "factory_cost_cny",
			Name:     "Factory Floor Cost (CNY) / 工厂底价",
			Type:     "currency",
			Options: map[string]any{
				"currency":  "CNY",
				"precision": 2,
			},
			Position:  4,
			Sensitive: true,
		},
		{
			FieldKey: "quote_price_usd",
			Name:     "Quote Price (USD) / 对外报价",
			Type:     "currency",
			Options: map[string]any{
				"currency":  "USD",
				"precision": 2,
			},
			Position: 5,
		},
		{
			FieldKey: "fx_lock_date",
			Name:     "FX Lock Date / 锁汇日期",
			Type:     "date",
			Options: map[string]any{
				"format": "YYYY-MM-DD",
			},
			Position: 6,
		},
		{
			FieldKey: "margin_pct",
			Name:     "Gross Margin (%) / 锁汇毛利率",
			Type:     "formula",
			Options: map[string]any{
				"expression":  `IF(quote_price_usd > 0, ROUND((quote_price_usd - FX(factory_cost_cny, "CNY", "USD", fx_lock_date)) / quote_price_usd * 100, 1), 0)`,
				"unit":        "%",
				"precision":   1,
				"alert_below": 15.0,
			},
			Position: 7,
		},
		{
			FieldKey:      "bilingual_note",
			Name:          "Bilingual Summary / 双语对照备注",
			Type:          "ai",
			AIBlockPreset: "bilingual_summary",
			Options: map[string]any{
				"source_locales": []string{"en", "zh-CN"},
			},
			Position: 8,
		},
		{
			FieldKey: "status",
			Name:     "Status / 审批状态",
			Type:     "single_select",
			Options: map[string]any{
				"choices": []map[string]any{
					{"value": "draft", "label": "Draft / 草稿", "color": "sand"},
					{"value": "pending_approval", "label": "Pending Approval / 待特批", "color": "amber"},
					{"value": "approved", "label": "Approved / 已批准", "color": "green"},
					{"value": "sent_pi", "label": "PI Sent / 已发 PI", "color": "blue"},
					{"value": "rejected", "label": "Rejected / 已驳回", "color": "red"},
				},
			},
			Position: 9,
			Indexed:  true,
		},
	}

	records := []RecordSpec{
		{
			// Row 1: Low-margin exception row (< 15%, highlighted red in UI & linked to HITL approval).
			Data: map[string]any{
				"customer":         "ACME Industrial Corp (USA)",
				"product_sku":      "ACME-DRV-48V-20A",
				"factory_cost_cny": 192.60,
				"quote_price_usd":  30.00,
				"fx_lock_date":     "2026-03-10",
				"bilingual_note":   "EN: Q2 volume order (2,500 pcs, FOB Shenzhen). Buyer target $30.00 breaches 15% margin floor (11.4%); escalated for executive HITL approval. | ZH: Q2 批量询盘（2,500 套，FOB 深圳），客户目标价 $30.00 跌破 15% 毛利红线（11.4%），已自动触发低毛利特批。",
				"status":           "pending_approval",
			},
			Computed: map[string]any{
				"margin_pct":   11.4,
				"margin_alert": true,
			},
			CellSources: map[string]map[string]any{
				"quote_price_usd": {
					"uri":        uris["inquiry_p1"],
					"file_id":    inquiryFileID,
					"rel_path":   sampleFileInquiry,
					"page":       1,
					"bbox":       []int{72, 214, 520, 268},
					"confidence": 0.96,
					"excerpt":    "ACME-DRV-48V-20A Target Unit Price: USD 30.00 (FOB Shenzhen, 2,500 pcs)",
				},
				"factory_cost_cny": {
					"uri":        uris["factory_r4"],
					"file_id":    factoryFileID,
					"rel_path":   sampleFileFactory,
					"row":        4,
					"confidence": 0.98,
					"excerpt":    "ACME-DRV-48V-20A ex-factory floor cost: CNY 192.60",
				},
			},
		},
		{
			Data: map[string]any{
				"customer":         "ACME Industrial Corp (USA)",
				"product_sku":      "ACME-ENC-IP67-M12",
				"factory_cost_cny": 84.00,
				"quote_price_usd":  16.80,
				"fx_lock_date":     "2026-03-10",
				"bilingual_note":   "EN: IP67 anodized aluminum enclosure (2,500 pcs, FOB Shenzhen). Healthy 31.0% margin; ready for PI bundling. | ZH: IP67 阳极氧化铝外壳（2,500 套，FOB 深圳），毛利率 31.0% 健康，可随主单合并出英文 PI。",
				"status":           "approved",
			},
			Computed: map[string]any{
				"margin_pct":   31.0,
				"margin_alert": false,
			},
			CellSources: map[string]map[string]any{
				"quote_price_usd": {
					"uri":        uris["inquiry_p2"],
					"file_id":    inquiryFileID,
					"rel_path":   sampleFileInquiry,
					"page":       2,
					"bbox":       []int{72, 148, 520, 202},
					"confidence": 0.97,
					"excerpt":    "ACME-ENC-IP67-M12 Target Unit Price: USD 16.80 (FOB Shenzhen, 2,500 pcs)",
				},
				"factory_cost_cny": {
					"uri":        uris["factory_r5"],
					"file_id":    factoryFileID,
					"rel_path":   sampleFileFactory,
					"row":        5,
					"confidence": 0.99,
				},
			},
		},
		{
			Data: map[string]any{
				"customer":         "Nordic Motion GmbH (DE)",
				"product_sku":      "NM-SENS-HALL-5V",
				"factory_cost_cny": 42.50,
				"quote_price_usd":  8.20,
				"fx_lock_date":     "2026-03-11",
				"bilingual_note":   "EN: CE-certified Hall-effect sensor module (5,000 pcs, CIF Hamburg). PI issued; follow up on German business days. | ZH: CE 认证霍尔传感模块（5,000 件，CIF 汉堡），已发英文 PI，按德国工作日日历自动跟进。",
				"status":           "sent_pi",
			},
			Computed: map[string]any{
				"margin_pct":   28.5,
				"margin_alert": false,
			},
			CellSources: map[string]map[string]any{
				"factory_cost_cny": {
					"uri":        uris["factory_r6"],
					"file_id":    factoryFileID,
					"rel_path":   sampleFileFactory,
					"row":        6,
					"confidence": 0.98,
				},
			},
		},
		{
			Data: map[string]any{
				"customer":         "Pacific Robotics Inc. (US)",
				"product_sku":      "PR-HARN-CAN-3M",
				"factory_cost_cny": 65.00,
				"quote_price_usd":  12.50,
				"fx_lock_date":     "2026-03-12",
				"bilingual_note":   "EN: Shielded CAN-Bus 3m harness (1,200 pcs, FOB Shenzhen). Awaiting final connector UL confirmation. | ZH: 屏蔽 CAN 总线 3 米线束（1,200 条，FOB 深圳），待确认端子 UL 认证后转正式报价。",
				"status":           "draft",
			},
			Computed: map[string]any{
				"margin_pct":   28.3,
				"margin_alert": false,
			},
			CellSources: map[string]map[string]any{
				"factory_cost_cny": {
					"uri":        uris["factory_r7"],
					"file_id":    factoryFileID,
					"rel_path":   sampleFileFactory,
					"row":        7,
					"confidence": 0.97,
				},
			},
		},
	}

	return TableSeedInput{
		OrgID:              in.OrgID,
		SpaceID:            in.SpaceID,
		SpaceSlug:          spaceSlug,
		Slug:               TradeQuotesTableSlug,
		Name:               "外贸报价台账 / Trade Quotes",
		Description:        "Multi-currency export quote ledger with FX() locked-rate gross margin, sensitive factory floor cost column, and fdb:// inquiry provenance.",
		ApprovalLockFields: []string{"factory_cost_cny", "quote_price_usd", "fx_lock_date"},
		Fields:             fields,
		Records:            records,
		ActorID:            in.ActorID,
	}
}

func buildProvenanceURI(spaceSlug string, res FileWriteResult, relPath, anchor string) string {
	base := strings.TrimSpace(res.SourceURI)
	if base != "" {
		if idx := strings.IndexByte(base, '#'); idx >= 0 {
			base = base[:idx]
		}
		candidate := base
		if anchor != "" {
			candidate = base + "#" + anchor
		}
		if _, err := extsdk.ParseURI(candidate); err == nil {
			return candidate
		}
	}

	resourceID := strings.TrimSpace(res.FileID)
	if resourceID == "" {
		resourceID = strings.TrimLeft(relPath, "/")
	}
	u := extsdk.ResourceURI{
		Space:      spaceSlug,
		Provider:   "vfs",
		Kind:       "file",
		ResourceID: resourceID,
		Anchor:     anchor,
	}
	return u.Format()
}

const acmeRFQMarkdown = `# Request for Quotation — ACME-2026-RFQ-089

<!-- anchor: page=1 -->

- **Buyer**: ACME Industrial Corp (Chicago, IL, USA)
- **Contact**: Sarah Lin, VP of Global Procurement (` + "`s.lin@acme-industrial.example`" + `)
- **RFQ Date**: 2026-03-10
- **Requested Delivery**: 28 calendar days from PO confirmation (Q2 2026 production wave)
- **Incoterms**: FOB Shenzhen (primary) / CIF Chicago (optional comparison quote)
- **Payment Terms**: 30% T/T deposit upon PI confirmation, 70% against copy of B/L
- **Compliance**: CE, RoHS, UL 508C / IEC 61800-5-1 test report required prior to shipment

## Line Item 1 — Brushless DC Motor Controller (48V / 20A)

- **SKU**: ` + "`ACME-DRV-48V-20A`" + `
- **Quantity**: 2,500 pcs
- **Target Unit Price**: **USD 30.00 / pc (FOB Shenzhen)**
- **Total Target Order Value**: USD 75,000.00
- **Technical Specs**:
  - Rated Voltage: 48V DC (operating range 36V–60V)
  - Continuous Current: 20A, Peak 40A (3s)
  - Interface: CANopen + RS485 Modbus RTU, isolated 2500Vrms
  - Operating Temperature: -20°C to +65°C, conformal coated PCB

<!-- anchor: page=2 -->

## Line Item 2 — Waterproof Aluminum Enclosure (IP67)

- **SKU**: ` + "`ACME-ENC-IP67-M12`" + `
- **Quantity**: 2,500 pcs
- **Target Unit Price**: **USD 16.80 / pc (FOB Shenzhen)**
- **Total Target Order Value**: USD 42,000.00
- **Technical Specs**:
  - Material: 6063-T5 extruded aluminum, black hard anodizing
  - Ingress Protection: IP67 with EPDM gasket and 2x M12 waterproof cable glands
  - Packaging: Export 5-ply carton, max 18 kg/carton, ISPM-15 fumigated pallet

## Commercial Notes

1. Please lock the USD/CNY exchange rate on the quotation date (**2026-03-10**) for 30 days validity.
2. Separate Proforma Invoice (PI) in English (US Letter / A4 PDF) must be issued after pricing approval.
`

const shenzhenFactoryCSV = `Shenzhen HuaChuang Precision Manufacturing Co. Ltd. (深圳华创精密制造有限公司) - 2026 Q2 Factory Floor Price List,,,,,,
Effective Date: 2026-03-10,Reference FX (CNY/USD): 7.25,CONFIDENTIAL: Factory Floor Cost (Internal Only),,,,
SKU,Product Name (EN/ZH),Factory Floor Cost,Currency,MOQ,Lead Time (Days),Notes
ACME-DRV-48V-20A,Brushless DC Motor Controller 48V 20A / 无刷直流电机控制器,192.60,CNY,1000,22,Includes conformal coating & CANopen isolator
ACME-ENC-IP67-M12,IP67 Aluminum Enclosure M12 / IP67 防水铝外壳,84.00,CNY,1000,15,Black anodized + EPDM gasket + M12 glands
NM-SENS-HALL-5V,Precision Hall-Effect Sensor 5V / 高精度霍尔传感模块,42.50,CNY,2000,14,CE/RoHS certified batch
PR-HARN-CAN-3M,Shielded CAN-Bus Wire Harness 3m / 屏蔽 CAN 总线线束,65.00,CNY,500,12,UL-listed twisted pair + Deutsch connector
Subtotal (4 SKUs Reference Avg),,,,4500,16,Internal baseline — do not share CNY floor cost with external buyers
`

const proformaInvoiceTemplateMD = `# PROFORMA INVOICE (PI)

| Field | Value |
| :--- | :--- |
| **PI Number** | ` + "`{{quote_no}}`" + ` |
| **Issue Date / FX Lock Date** | ` + "`{{fx_lock_date}}`" + ` |
| **Buyer** | ` + "`{{customer}}`" + ` |
| **Incoterms** | FOB Shenzhen, China |
| **Currency** | USD |

## Line Items

| Quote No | Product SKU | Unit Price (USD) | Status | Notes |
| :--- | :--- | ---: | :--- | :--- |
| ` + "`{{quote_no}}`" + ` | ` + "`{{product_sku}}`" + ` | ` + "`${{quote_price_usd}}`" + ` | ` + "`{{status}}`" + ` | ` + "`{{bilingual_note}}`" + ` |

## Banking & Trade Terms

- **Payment**: 30% T/T deposit upon signed PI; 70% balance against copy of Bill of Lading.
- **Validity**: 30 days from FX lock date (` + "`{{fx_lock_date}}`" + `).
- **Packing**: Export standard seaworthy cartons on ISPM-15 pallets.
- **Compliance**: CE / RoHS / UL certificates provided with commercial shipping documents.

---
*Authorized Seller Signature / 卖方签章*: ___________________________
`
