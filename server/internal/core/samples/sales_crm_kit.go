package samples

import (
	"context"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
)

const (
	// KitSalesCRMStarter is the built-in zero-key SMB Sales Leads & Pipeline CRM starter kit.
	KitSalesCRMStarter = "sales-crm-starter"

	// SalesOpportunitiesTableSlug is the canonical multi-dimensional table slug for the CRM kit.
	SalesOpportunitiesTableSlug = "sales_opportunities"

	// SalesCRMSampleApprovalKey is the idempotency marker stored in approval payload.sample_key.
	SalesCRMSampleApprovalKey = "sales-crm-starter:special-discount-horizon-22pct"

	crmFileInbound   = "01-inbound-leads/horizon-rfq-lead.md"
	crmFileDiscovery = "02-discovery-notes/horizon-bant-notes.md"
	crmFileSkill     = "SKILL.md"
)

func salesCRMKitInfo() SampleKitInfo {
	return SampleKitInfo{
		ID:             KitSalesCRMStarter,
		Name:           "SMB 销售线索与商机漏斗套件 / SMB Sales Leads & Pipeline CRM",
		NameZh:         "SMB 销售线索与商机漏斗套件",
		NameEn:         "SMB Sales Leads & Pipeline CRM",
		Description:    "Zero-key SMB CRM starter: inbound lead & BANT discovery notes, sales_opportunities pipeline table with immutable fld_* schema, weighted forecast formula, fdb:// provenance, and special-discount (>12%) HITL approval.",
		DescriptionZh:  "零 API Key 开箱体验 SMB 销售漏斗：线索与 BANT 拜访纪要、sales_opportunities 商机多维表（加权预测金额公式 + 客户敏感联系方式裁剪 + fdb:// 溯源）及超 12% 折扣特批审批卡。",
		DescriptionEn:  "Zero-key SMB sales pipeline sandbox with inbound lead briefs, BANT discovery notes, sales_opportunities base with weighted forecast formula, sensitive contact masking, fdb:// provenance, and a live >12% discount HITL approval card.",
		Locales:        []string{"zh-CN", "en"},
		RequiresAPIKey: false,
		Flagship:       false,
		EstimatedSec:   10,
		Tags:           []string{"bilingual", "sales-crm", "pipeline", "kanban", "hitl", "zero-key"},
		Includes: SampleKitIncludes{
			Files: []string{
				crmFileInbound,
				crmFileDiscovery,
				crmFileSkill,
			},
			Tables:    []string{SalesOpportunitiesTableSlug},
			Approvals: 1,
		},
	}
}

// InstallSalesCRMKit idempotently installs the SMB Sales Leads & Pipeline CRM starter kit.
func InstallSalesCRMKit(ctx context.Context, deps Dependencies, in InstallInput) (InstallResult, error) {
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

	type sampleDoc struct {
		relPath  string
		mimeType string
		content  []byte
	}
	docs := []sampleDoc{
		{
			relPath:  crmFileInbound,
			mimeType: "text/markdown",
			content:  []byte(horizonInboundLeadMD),
		},
		{
			relPath:  crmFileDiscovery,
			mimeType: "text/markdown",
			content:  []byte(horizonDiscoveryNotesMD),
		},
		{
			relPath:  crmFileSkill,
			mimeType: "text/markdown",
			content:  []byte(salesCRMSkillMD),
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

	inboundURI := buildProvenanceURI(spaceSlug, fileResults[crmFileInbound], crmFileInbound, "page=1")
	discoveryURI := buildProvenanceURI(spaceSlug, fileResults[crmFileDiscovery], crmFileDiscovery, "page=1")

	tableSeed := buildSalesOpportunitiesTableSeed(in, spaceSlug, fileResults, inboundURI, discoveryURI)
	tableRes, err := deps.Tables.EnsureSampleTable(ctx, tableSeed)
	if err != nil {
		return InstallResult{}, fmt.Errorf("samples: seed sales_opportunities table: %w", err)
	}

	apvRes, err := deps.Approvals.EnsureSampleApproval(ctx, ApprovalSeedInput{
		OrgID:       in.OrgID,
		SpaceID:     in.SpaceID,
		SpaceSlug:   spaceSlug,
		Kind:        approvals.KindToolL3,
		SampleKey:   SalesCRMSampleApprovalKey,
		RequestedBy: in.ActorID,
		ContextSummary: map[string]any{
			"title":                  "Special Discount Approval / 商机超额折扣特批: Horizon Logistics (22%)",
			"title_en":               "Special Discount Approval: Horizon Logistics Enterprise Rollout (22%)",
			"title_zh":               "超额折扣特批：Horizon Logistics 企业版采购（申请 22% 折扣）",
			"summary":                "Horizon Logistics requested a 22% multi-year volume discount on a $64,000 USD annual contract (exceeding the 12% standard discount policy). Requires manager HITL approval before issuing the binding proposal.",
			"summary_zh":             "客户 Horizon Logistics 针对 $64,000 USD 年度合同申请 22% 多年期批量折扣，超出 12% 标准折扣授权红线，需管理层 HITL 审批后方可发出正式报价方案。",
			"account":                "Horizon Logistics Group",
			"deal_id":                "OPP-2026-014",
			"deal_value_usd":         64000.00,
			"requested_discount_pct": 22.0,
			"policy_limit_pct":       12.0,
			"risk_level":             "medium",
			"source_uri":             discoveryURI,
			"table_slug":             SalesOpportunitiesTableSlug,
			"table_id":               tableRes.TableID,
			"record_id":              tableRes.FirstRecordID,
		},
		Payload: map[string]any{
			"kit_id":                 KitSalesCRMStarter,
			"action":                 "sales_special_discount",
			"table_slug":             SalesOpportunitiesTableSlug,
			"table_id":               tableRes.TableID,
			"record_id":              tableRes.FirstRecordID,
			"deal_id":                "OPP-2026-014",
			"account":                "Horizon Logistics Group",
			"requested_discount_pct": 22.0,
		},
		ImpactMetrics: map[string]any{
			"documents_processed": 3,
			"risk_blocked":        1,
		},
	})
	if err != nil {
		return InstallResult{}, fmt.Errorf("samples: seed sales discount approval: %w", err)
	}

	return InstallResult{
		KitID:              KitSalesCRMStarter,
		SpaceID:            in.SpaceID,
		SpaceSlug:          spaceSlug,
		AlreadyInstalled:   !tableRes.Created && !apvRes.Created,
		FilesWritten:       filesWritten,
		TableID:            tableRes.TableID,
		TableSlug:          SalesOpportunitiesTableSlug,
		RecordsSeeded:      tableRes.RecordsSeeded,
		ApprovalID:         apvRes.ApprovalID,
		LowMarginHighlight: false,
	}, nil
}

func buildSalesOpportunitiesTableSeed(in InstallInput, spaceSlug string, files map[string]FileWriteResult, inboundURI, discoveryURI string) TableSeedInput {
	inboundFileID := files[crmFileInbound].FileID
	discoveryFileID := files[crmFileDiscovery].FileID

	fields := []FieldSpec{
		{
			FieldKey: "fld_deal_id",
			Name:     "Deal ID / 商机编号",
			Type:     "text",
			Position: 1,
			Indexed:  true,
		},
		{
			FieldKey: "fld_deal_name",
			Name:     "Opportunity Name / 商机名称",
			Type:     "text",
			Position: 2,
		},
		{
			FieldKey: "fld_account_name",
			Name:     "Account / 客户名称",
			Type:     "text",
			Position: 3,
			Indexed:  true,
		},
		{
			FieldKey: "fld_stage",
			Name:     "Stage / 漏斗阶段",
			Type:     "single_select",
			Options: map[string]any{
				"choices": []map[string]any{
					{"value": "lead", "label": "Lead / 线索", "color": "sand"},
					{"value": "qualified", "label": "Qualified / BANT 已确认", "color": "blue"},
					{"value": "proposal", "label": "Proposal / 方案报价", "color": "amber"},
					{"value": "negotiation", "label": "Negotiation / 商务谈判", "color": "purple"},
					{"value": "closed_won", "label": "Closed Won / 赢单", "color": "green"},
					{"value": "closed_lost", "label": "Closed Lost / 输单", "color": "red"},
				},
			},
			Position: 4,
			Indexed:  true,
		},
		{
			FieldKey: "fld_deal_value_usd",
			Name:     "Deal Value (USD) / 预计金额",
			Type:     "currency",
			Options: map[string]any{
				"currency":  "USD",
				"precision": 2,
			},
			Position: 5,
		},
		{
			FieldKey: "fld_discount_pct",
			Name:     "Discount (%) / 申请折扣",
			Type:     "number",
			Options: map[string]any{
				"unit":      "%",
				"precision": 1,
			},
			Position: 6,
		},
		{
			FieldKey: "fld_win_probability_pct",
			Name:     "Win Prob (%) / 赢单率",
			Type:     "number",
			Options: map[string]any{
				"unit":      "%",
				"precision": 0,
			},
			Position: 7,
		},
		{
			FieldKey: "fld_weighted_usd",
			Name:     "Weighted Forecast (USD) / 加权预测",
			Type:     "formula",
			Options: map[string]any{
				"expression": `ROUND(fld_deal_value_usd * (1 - fld_discount_pct / 100) * (fld_win_probability_pct / 100), 2)`,
				"precision":  2,
			},
			Position: 8,
		},
		{
			FieldKey:  "fld_contact_email",
			Name:      "Decision Maker Email / 关键人邮箱",
			Type:      "text",
			Position:  9,
			Sensitive: true,
		},
		{
			FieldKey: "fld_next_followup_date",
			Name:     "Next Follow-Up / 下次跟进",
			Type:     "date",
			Options: map[string]any{
				"format": "YYYY-MM-DD",
			},
			Position: 10,
		},
		{
			FieldKey: "fld_bant_summary",
			Name:     "BANT Summary / 资格摘要",
			Type:     "text",
			Position: 11,
		},
	}

	records := []RecordSpec{
		{
			Data: map[string]any{
				"fld_deal_id":             "OPP-2026-014",
				"fld_deal_name":           "Horizon Logistics Fleet AI Copilot (200 Seats)",
				"fld_account_name":        "Horizon Logistics Group",
				"fld_stage":               "negotiation",
				"fld_deal_value_usd":      64000.00,
				"fld_discount_pct":        22.0,
				"fld_win_probability_pct": 75.0,
				"fld_contact_email":       "vp.ops@horizon-logistics.example",
				"fld_next_followup_date":  "2026-04-12",
				"fld_bant_summary":        "Budget approved ($50k-$65k); VP Ops champion; Q2 go-live required; awaiting HITL sign-off on 22% multi-year discount.",
			},
			CellSources: map[string]map[string]any{
				"fld_deal_value_usd": {
					"uri":        inboundURI,
					"file_id":    inboundFileID,
					"rel_path":   crmFileInbound,
					"page":       1,
					"confidence": 0.96,
				},
				"fld_bant_summary": {
					"uri":        discoveryURI,
					"file_id":    discoveryFileID,
					"rel_path":   crmFileDiscovery,
					"page":       1,
					"confidence": 0.97,
				},
			},
		},
		{
			Data: map[string]any{
				"fld_deal_id":             "OPP-2026-019",
				"fld_deal_name":           "BluePeak Manufacturing Quote Desk Rollout",
				"fld_account_name":        "BluePeak Precision Ltd.",
				"fld_stage":               "proposal",
				"fld_deal_value_usd":      36000.00,
				"fld_discount_pct":        8.0,
				"fld_win_probability_pct": 60.0,
				"fld_contact_email":       "it.director@bluepeak.example",
				"fld_next_followup_date":  "2026-04-15",
				"fld_bant_summary":        "Standard 8% discount within policy; IT security review passed; commercial proposal sent.",
			},
		},
		{
			Data: map[string]any{
				"fld_deal_id":             "OPP-2026-022",
				"fld_deal_name":           "Vanguard Retail Ops Knowledge Base",
				"fld_account_name":        "Vanguard Retail Co.",
				"fld_stage":               "qualified",
				"fld_deal_value_usd":      24000.00,
				"fld_discount_pct":        5.0,
				"fld_win_probability_pct": 40.0,
				"fld_contact_email":       "head.ops@vanguard-retail.example",
				"fld_next_followup_date":  "2026-04-18",
				"fld_bant_summary":        "Discovery call completed; needs multi-store SOP search + DingTalk channel integration.",
			},
		},
		{
			Data: map[string]any{
				"fld_deal_id":             "OPP-2026-025",
				"fld_deal_name":           "Apex Components Export Automation",
				"fld_account_name":        "Apex Components Corp",
				"fld_stage":               "closed_won",
				"fld_deal_value_usd":      48000.00,
				"fld_discount_pct":        10.0,
				"fld_win_probability_pct": 100.0,
				"fld_contact_email":       "cfo@apex-components.example",
				"fld_next_followup_date":  "2026-04-20",
				"fld_bant_summary":        "Signed 12-month agreement; onboarding scheduled.",
			},
		},
	}

	return TableSeedInput{
		OrgID:              in.OrgID,
		SpaceID:            in.SpaceID,
		SpaceSlug:          spaceSlug,
		Slug:               SalesOpportunitiesTableSlug,
		Name:               "销售商机漏斗 / Sales Opportunities",
		Description:        "SMB opportunity pipeline with immutable fld_* keys, weighted forecast formula, sensitive contact masking, and HITL special-discount governance.",
		ApprovalLockFields: []string{"fld_deal_value_usd", "fld_discount_pct"},
		Fields:             fields,
		Records:            records,
		ActorID:            in.ActorID,
	}
}

const horizonInboundLeadMD = `# Inbound Enterprise Lead — Horizon Logistics Group

<!-- anchor: page=1 -->

- **Deal ID**: ` + "`OPP-2026-014`" + `
- **Account**: Horizon Logistics Group (Regional Freight & Cold-Chain)
- **Seats Requested**: 200 internal operators + 12 dispatch supervisors
- **Estimated Annual Value**: USD 64,000.00
- **Primary Pain Point**: Dispatch SOPs and rate sheets scattered across Excel, email, and WhatsApp; quoting turnaround takes 4 hours.
`

const horizonDiscoveryNotesMD = `# BANT Discovery Notes — Horizon Logistics Group

<!-- anchor: page=1 -->

- **Budget**: $50,000–$65,000 USD earmarked in Q2 digital operations budget.
- **Authority**: VP of Operations (economic buyer) + IT Infrastructure Lead (technical sign-off).
- **Need**: Unified KB search over carrier tariffs + structured quote approval workflow.
- **Timeline**: Target pilot live by May 15, 2026.
- **Commercial Request**: Customer requested a **22% multi-year commitment discount** (exceeds 12% standard discount policy; requires executive HITL approval).
`

const salesCRMSkillMD = `# SMB Sales Leads & Pipeline CRM Skill (sales-crm-starter)

## Operating Rules

1. Cite concrete ` + "`fdb://`" + ` references from ` + "`01-inbound-leads/`" + ` and ` + "`02-discovery-notes/`" + ` when updating BANT summaries.
2. Treat ` + "`fld_contact_email`" + ` as sensitive PII; never expose it in public summaries.
3. Any requested discount above **12%** requires an FDBase HITL approval request before issuing a binding proposal.
`
