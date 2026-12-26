package kb

import (
	"bytes"
	"context"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"log/slog"
	"path"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
)

const (
	washSampleRowLimit = 20
	washPreviewAfterN  = 5
	washMaxCommitRows  = 50000

	// MaxWashDocumentBytes caps document files eligible for Wash-on-Ingest (20 MiB) to prevent OOM.
	MaxWashDocumentBytes int64 = 20 << 20
	// MaxWashTabularBytes caps spreadsheet/CSV files eligible for Wash-on-Ingest (50 MiB) to prevent OOM.
	MaxWashTabularBytes int64 = 50 << 20

	WashModeAuto        = "auto"
	WashModeMarkdown    = "markdown"
	WashModeTable       = "table"
	WashModeSummaryCard = "summary_card"

	NormalizerNone       = "none"
	NormalizerTrim       = "trim"
	NormalizerCNCurrency = "cn_currency"
	NormalizerNumber     = "number"
	NormalizerPercent    = "percent"
	NormalizerISODate    = "iso_date"
	NormalizerBoolean    = "boolean"
)

// WashPreviewInput configures POST /api/v1/spaces/{slug}/kb/wash/preview.
type WashPreviewInput struct {
	RelPath      string `json:"rel_path"`
	TargetMode   string `json:"target_mode,omitempty"` // "auto" | "markdown" | "table" | "summary_card"
	TargetFolder string `json:"target_folder,omitempty"`
	SheetName    string `json:"sheet_name,omitempty"`
}

// NumericAudit reports deterministic numeric/date/amount/clause fidelity verification
// comparing Stage 1 raw extracted text against Stage 2 cleaned Markdown.
type NumericAudit struct {
	Passed            bool     `json:"passed"`
	SourceTokenCount  int      `json:"source_token_count"`
	CleanedTokenCount int      `json:"cleaned_token_count"`
	UnmatchedTokens   []string `json:"unmatched_tokens"`
	AddedTokens       []string `json:"added_tokens"`
	Warnings          []string `json:"warnings"`
}

// MarkdownWashPreview holds the Stage 2 cleaned Markdown preview & numeric audit.
type MarkdownWashPreview struct {
	RawExcerpt      string       `json:"raw_excerpt"`
	CleanedMarkdown string       `json:"cleaned_markdown"`
	PageCount       int          `json:"page_count"`
	NumericAudit    NumericAudit `json:"numeric_audit"`
}

// TableWashColumnPlan defines one output column mapping and deterministic normalizer.
type TableWashColumnPlan struct {
	SourceIdx  int    `json:"source_idx"`
	Key        string `json:"key"`
	Name       string `json:"name"`
	FieldType  string `json:"field_type"` // text|number|currency|percent|date|checkbox|single_select
	Normalizer string `json:"normalizer"` // none|trim|cn_currency|number|percent|iso_date|boolean
}

// TableWashPlan describes the deterministic Excel/CSV transformation rule inferred from
// only the first 20 sample rows (AI generates rules, Go executes all rows with 0 hallucination).
type TableWashPlan struct {
	SheetName          string                `json:"sheet_name"`
	Sheets             []string              `json:"sheets"`
	TableName          string                `json:"table_name"`
	RecommendedMode    string                `json:"recommended_mode"` // "table" | "summary_card"
	IrregularReason    string                `json:"irregular_reason,omitempty"`
	MergedCellCount    int                   `json:"merged_cell_count"`
	TotalRowsEstimate  int                   `json:"total_rows_estimate"`
	HeaderRowIndex     int                   `json:"header_row_index"`
	SkipRows           []int                 `json:"skip_rows"`
	ExcludeSummaryRows bool                  `json:"exclude_summary_rows"`
	DroppedSummaryRows int                   `json:"dropped_summary_rows"`
	Columns            []TableWashColumnPlan `json:"columns"`
	SampleBefore       [][]string            `json:"sample_before"`
	SampleAfter        []map[string]any      `json:"sample_after"`
}

// WashPreviewResult is the lightweight 3-second confirmation payload returned by PreviewWash.
type WashPreviewResult struct {
	WashID               string               `json:"wash_id"`
	SpaceSlug            string               `json:"space_slug"`
	SourceRelPath        string               `json:"source_rel_path"`
	SourceFileID         string               `json:"source_file_id,omitempty"`
	SourceSHA256         string               `json:"source_sha256"`
	SourceURI            string               `json:"source_uri"`
	SourceFormat         string               `json:"source_format"`
	RecommendedMode      string               `json:"recommended_mode"` // "markdown" | "table" | "summary_card"
	RecommendationReason string               `json:"recommendation_reason"`
	WashMode             string               `json:"wash_mode"` // "ai" | "deterministic"
	SuggestedTitle       string               `json:"suggested_title"`
	SuggestedTargetPath  string               `json:"suggested_target_path"`
	SummaryPoints        []string             `json:"summary_points"`
	Warnings             []string             `json:"warnings"`
	MarkdownPreview      *MarkdownWashPreview `json:"markdown_preview,omitempty"`
	TablePlan            *TableWashPlan       `json:"table_plan,omitempty"`
}

// WashCommitInput configures POST /api/v1/spaces/{slug}/kb/wash/commit.
type WashCommitInput struct {
	SourceRelPath    string         `json:"source_rel_path"`
	TargetMode       string         `json:"target_mode"` // "markdown" | "table" | "summary_card"
	TargetRelPath    string         `json:"target_rel_path,omitempty"`
	Title            string         `json:"title,omitempty"`
	CleanedMarkdown  string         `json:"cleaned_markdown,omitempty"`
	SummaryPoints    []string       `json:"summary_points,omitempty"`
	SubmitAsProposal bool           `json:"submit_as_proposal,omitempty"`
	TablePlan        *TableWashPlan `json:"table_plan,omitempty"`
}

// WashCommitTableSummary summarizes the created native table when TargetMode == "table".
type WashCommitTableSummary struct {
	TableID      string `json:"table_id"`
	TableSlug    string `json:"table_slug"`
	TableName    string `json:"table_name"`
	RecordsCount int    `json:"records_count"`
	SkippedRows  int    `json:"skipped_rows"`
	BatchID      string `json:"batch_id,omitempty"`
}

// WashCommitResult is returned by CommitWash.
type WashCommitResult struct {
	TargetMode     string                  `json:"target_mode"`
	SourceRelPath  string                  `json:"source_rel_path"`
	SourceArchived bool                    `json:"source_archived"`
	SourceURI      string                  `json:"source_uri"`
	TargetRelPath  string                  `json:"target_rel_path,omitempty"`
	TargetFileID   string                  `json:"target_file_id,omitempty"`
	Proposal       *KBProposal             `json:"proposal,omitempty"`
	Table          *WashCommitTableSummary `json:"table,omitempty"`
	NumericAudit   *NumericAudit           `json:"numeric_audit,omitempty"`
}

// --- Stage 1 & 2: PreviewWash ---

// PreviewWash runs Stage 1 (deterministic extraction) and Stage 2 (AI semantic refinement / rule inference
// with deterministic graceful degradation + Go numeric zero-tampering audit).
func (s *VFSService) PreviewWash(ctx context.Context, spaceSlug string, caller CallerIdentity, l1SpacePerm string, in WashPreviewInput) (*WashPreviewResult, error) {
	if s == nil {
		return nil, ErrInvalidInput
	}
	cleanPath, err := sanitizeRelPath(in.RelPath, false)
	if err != nil {
		return nil, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	if _, aclErr := s.EnforcePathACL(ctx, space.ID, cleanPath, false, caller, l1SpacePerm, ACLPermRead); aclErr != nil {
		return nil, aclErr
	}

	// P0-P4: StatFile size-limit guard BEFORE ReadFile to prevent OOM on giant files.
	statMeta, statErr := s.StatFile(ctx, space.Slug, cleanPath)
	if statErr != nil {
		return nil, statErr
	}
	if err := enforceWashFileSizeLimit(cleanPath, statMeta.MimeType, statMeta.SizeBytes); err != nil {
		return nil, err
	}

	rawBytes, meta, err := s.ReadFileBounded(ctx, space.Slug, cleanPath, washMaxBytesForSource(cleanPath, statMeta.MimeType))
	if err != nil {
		return nil, err
	}
	if meta == nil {
		return nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
	}

	sourceURI := ""
	if meta.ID != "" {
		sourceURI = BuildDocSourceURI(space.Slug, meta.ID)
	} else {
		sourceURI = fmt.Sprintf("fdb://%s/vfs/file/%s", space.Slug, cleanPath)
	}

	format := detectWashSourceFormat(cleanPath, meta.MimeType)
	targetFolder := strings.TrimSpace(in.TargetFolder)
	if targetFolder == "" {
		dir := path.Dir(cleanPath)
		if dir != "." && dir != "/" {
			targetFolder = dir
		}
	} else {
		normFolder, fErr := normalizeParentPath(targetFolder)
		if fErr != nil {
			return nil, fErr
		}
		targetFolder = normFolder
	}

	baseTitle := stripFileExtension(path.Base(cleanPath))
	suggestedTarget := baseTitle + ".md"
	if targetFolder != "" {
		suggestedTarget = path.Join(targetFolder, suggestedTarget)
	}
	if strings.EqualFold(suggestedTarget, cleanPath) {
		suggestedTarget = strings.TrimSuffix(suggestedTarget, ".md") + "-手册.md"
	}

	reqMode := strings.ToLower(strings.TrimSpace(in.TargetMode))
	if reqMode == "" {
		reqMode = WashModeAuto
	}
	switch reqMode {
	case WashModeAuto, WashModeMarkdown, WashModeTable, WashModeSummaryCard:
	default:
		return nil, fmt.Errorf("%w: invalid target_mode %q", ErrInvalidInput, in.TargetMode)
	}

	out := &WashPreviewResult{
		WashID:              uuid.NewString(),
		SpaceSlug:           space.Slug,
		SourceRelPath:       cleanPath,
		SourceFileID:        meta.ID,
		SourceSHA256:        meta.SHA256,
		SourceURI:           sourceURI,
		SourceFormat:        format,
		WashMode:            "deterministic",
		SuggestedTitle:      baseTitle,
		SuggestedTargetPath: suggestedTarget,
		SummaryPoints:       []string{},
		Warnings:            []string{},
	}

	// Branch A: Tabular sources (XLSX / CSV / TSV)
	if format == "xlsx" || format == "csv" || format == "tsv" {
		sample, sErr := s.extractTabularSample(ctx, format, rawBytes, in.SheetName, washSampleRowLimit)
		if sErr != nil {
			return nil, sErr
		}
		plan := InferTableWashPlanDeterministic(baseTitle, sample)

		// B2: Check whether this spreadsheet is under mode='restricted' ACL; if so, NEVER recommend
		// materializing it into a space-wide visible table — downgrade safely to same-folder summary_card.
		_, pubACLErr := s.EnforcePublicChannelPathACL(ctx, space.ID, cleanPath, false, ACLPermRead)
		sourceRestricted := pubACLErr != nil
		if sourceRestricted {
			plan.RecommendedMode = WashModeSummaryCard
			plan.IrregularReason = "原件受精细权限（Restricted）保护，为防止越权泄露至空间公开多维表，已自动降级推荐生成同目录 Markdown 摘要卡"
			out.Warnings = append(out.Warnings, plan.IrregularReason)
		}

		// P1-5: Scan tabular sample for formula injection cells and warn reviewer.
		if formulaCount := countFormulaInjectionCells(sample.sampleRows); formulaCount > 0 {
			out.Warnings = append(out.Warnings, fmt.Sprintf("检测到 %d 处疑似表格公式单元格（以 =/+/-/@ 开头），导出时将自动转义防护", formulaCount))
		}

		// P1-5: Scan tabular sample for prompt injection BEFORE calling LLM; skip LLM if flagged!
		sampleFlat := flattenTabularSampleText(sample.sampleRows)
		sampleInjected, sampleInjSignals := DetectPromptInjection(baseTitle, sampleFlat)
		if sampleInjected {
			out.Warnings = append(out.Warnings, sampleInjSignals...)
		}

		// Optional Stage 2 AI refinement on ONLY the first 20 sample rows (never full dataset, never if prompt-injected).
		if !sampleInjected {
			if llm := s.resolveWashLLMRunner(); llm != nil && plan.RecommendedMode == WashModeTable {
				if aiPlan, ok := s.tryRefineTablePlanWithLLM(ctx, space, llm, plan); ok {
					plan = aiPlan
					out.WashMode = "ai"
				}
			}
		}

		// Recompute sample_after deterministically with Go normalizer so 3-sec card shows exact Go output.
		plan.SampleAfter = PreviewTableWashRows(sample.sampleRows, plan, washPreviewAfterN)
		out.TablePlan = &plan

		if sourceRestricted {
			out.RecommendedMode = WashModeSummaryCard
		} else if reqMode == WashModeAuto {
			out.RecommendedMode = plan.RecommendedMode
		} else {
			out.RecommendedMode = reqMode
		}

		if out.RecommendedMode == WashModeTable {
			out.RecommendationReason = fmt.Sprintf("检测到规整二维台账（约 %d 行、%d 列），推荐按规则批量洗入强类型多维表（0 幻觉计算）", plan.TotalRowsEstimate, len(plan.Columns))
			pts := []string{
				fmt.Sprintf("识别表头位于第 %d 行，共 %d 个强类型字段", plan.HeaderRowIndex+1, len(plan.Columns)),
			}
			switch {
			case len(plan.SkipRows) > 0 && plan.DroppedSummaryRows > 0:
				pts = append(pts, fmt.Sprintf("自动跳过 %d 行说明/标题行，并剔除 %d 行末尾合计/汇总行", len(plan.SkipRows), plan.DroppedSummaryRows))
			case len(plan.SkipRows) > 0:
				pts = append(pts, fmt.Sprintf("自动跳过 %d 行说明/标题行", len(plan.SkipRows)))
			case plan.DroppedSummaryRows > 0:
				pts = append(pts, fmt.Sprintf("自动剔除 %d 行末尾合计/汇总行", plan.DroppedSummaryRows))
			}
			out.SummaryPoints = pts
		} else {
			if plan.IrregularReason != "" {
				out.RecommendationReason = plan.IrregularReason
			} else if plan.MergedCellCount > 0 {
				out.RecommendationReason = fmt.Sprintf("检测到 %d 处合并单元格，推荐洗出核心指标摘要卡并保留原件凭证", plan.MergedCellCount)
			} else {
				out.RecommendationReason = "已按指定模式生成结构化摘要手册卡，原始表格将保留为只读凭证"
			}
			summaryMD := renderTabularSummaryCardMarkdown(baseTitle, sample, plan, sourceURI, cleanPath)
			audit := AuditNumericFidelity(flattenTabularSampleText(sample.sampleRows), summaryMD)
			out.MarkdownPreview = &MarkdownWashPreview{
				RawExcerpt:      truncatePluginSnippet(flattenTabularSampleText(sample.sampleRows), 600),
				CleanedMarkdown: summaryMD,
				PageCount:       len(sample.sheets),
				NumericAudit:    audit,
			}
			firstSummaryPoint := fmt.Sprintf("已从表格（约 %d 行、%d 列）提炼核心指标与摘要手册卡", plan.TotalRowsEstimate, len(plan.Columns))
			if plan.MergedCellCount > 0 {
				firstSummaryPoint = fmt.Sprintf("已识别为异形报表（合并单元格 %d 处），自动分流为结构化摘要卡", plan.MergedCellCount)
			} else if plan.IrregularReason != "" {
				firstSummaryPoint = "已按结构化摘要卡方式整理核心指标并关联原件"
			}
			out.SummaryPoints = []string{
				firstSummaryPoint,
				"原始工作簿将保留在资料柜供随时下载或插件查看",
			}
		}
		return out, nil
	}

	// Branch B: Document sources (DOCX / PDF / PPTX / TXT / MD)
	rawMD, pageCount, extractWarnings, err := s.extractDocumentMarkdownStage1(ctx, space.Slug, cleanPath, meta.MimeType, meta.SHA256, rawBytes)
	if err != nil {
		return nil, err
	}
	out.Warnings = append(out.Warnings, extractWarnings...)

	cleanedMD := cleanMarkdownDeterministic(baseTitle, rawMD)
	washMode := "deterministic"
	var aiSummaryPoints []string

	// P1-5: Run S5 DetectPromptInjection BEFORE calling LLM; if flagged, skip LLM and surface warning!
	docInjected, docInjSignals := DetectPromptInjection(baseTitle, rawMD)
	if docInjected {
		out.Warnings = append(out.Warnings, docInjSignals...)
	} else if llm := s.resolveWashLLMRunner(); llm != nil && strings.TrimSpace(rawMD) != "" {
		if refined, pts, ok := s.tryRefineMarkdownWithLLM(ctx, space, llm, baseTitle, rawMD, reqMode == WashModeSummaryCard); ok {
			cleanedMD = refined
			aiSummaryPoints = pts
			washMode = "ai"
		}
	}

	if reqMode == WashModeSummaryCard && washMode == "deterministic" {
		cleanedMD = buildDeterministicSummaryCard(baseTitle, cleanedMD, sourceURI, cleanPath)
	}

	cleanedMD = ensureSourceCitationFooter(cleanedMD, cleanPath, sourceURI, pageCount)
	audit := AuditNumericFidelity(rawMD, cleanedMD)
	if !audit.Passed {
		out.Warnings = append(out.Warnings, audit.Warnings...)
	}

	out.WashMode = washMode
	if reqMode == WashModeAuto {
		out.RecommendedMode = WashModeMarkdown
		out.RecommendationReason = "文档内容适合精洗为白盒 Markdown 活手册，便于后续行级对比与 AI 持续维护"
	} else {
		out.RecommendedMode = reqMode
		out.RecommendationReason = "已按指定模式完成精洗预览"
	}
	out.SummaryPoints = sanitizeSummaryPoints(aiSummaryPoints, "", "", "", cleanedMD)
	out.MarkdownPreview = &MarkdownWashPreview{
		RawExcerpt:      truncatePluginSnippet(rawMD, 600),
		CleanedMarkdown: cleanedMD,
		PageCount:       pageCount,
		NumericAudit:    audit,
	}
	return out, nil
}

// --- Stage 3: CommitWash ---

// CommitWash materializes human-confirmed Wash-on-Ingest results into either a living Markdown handbook
// (directly or via kb_proposals) or a strongly-typed FDBase table (via Go deterministic batch normalizer
// and L2 contracts.TableWashWriter), while keeping the original file permanently archived as raw_archive.
func (s *VFSService) CommitWash(ctx context.Context, spaceSlug, actorID string, caller CallerIdentity, l1SpacePerm string, in WashCommitInput) (*WashCommitResult, error) {
	if s == nil {
		return nil, ErrInvalidInput
	}
	cleanSource, err := sanitizeRelPath(in.SourceRelPath, false)
	if err != nil {
		return nil, err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return nil, err
	}
	if _, aclErr := s.EnforcePathACL(ctx, space.ID, cleanSource, false, caller, l1SpacePerm, ACLPermRead); aclErr != nil {
		return nil, aclErr
	}

	// P0-P4: StatFile size-limit guard BEFORE ReadFile to prevent OOM on giant files.
	statMeta, statErr := s.StatFile(ctx, space.Slug, cleanSource)
	if statErr != nil {
		return nil, statErr
	}
	if err := enforceWashFileSizeLimit(cleanSource, statMeta.MimeType, statMeta.SizeBytes); err != nil {
		return nil, err
	}

	rawBytes, srcMeta, err := s.ReadFileBounded(ctx, space.Slug, cleanSource, washMaxBytesForSource(cleanSource, statMeta.MimeType))
	if err != nil {
		return nil, err
	}
	if srcMeta == nil {
		return nil, fmt.Errorf("%w: %s", ErrFileNotFound, cleanSource)
	}

	sourceURI := ""
	if srcMeta.ID != "" {
		sourceURI = BuildDocSourceURI(space.Slug, srcMeta.ID)
	} else {
		sourceURI = fmt.Sprintf("fdb://%s/vfs/file/%s", space.Slug, cleanSource)
	}

	targetMode := strings.ToLower(strings.TrimSpace(in.TargetMode))
	if targetMode == "" {
		format := detectWashSourceFormat(cleanSource, srcMeta.MimeType)
		if format == "xlsx" || format == "csv" || format == "tsv" {
			targetMode = WashModeTable
		} else {
			targetMode = WashModeMarkdown
		}
	}

	switch targetMode {
	case WashModeTable:
		return s.commitWashToTable(ctx, space, actorID, cleanSource, srcMeta, sourceURI, rawBytes, in)
	case WashModeMarkdown, WashModeSummaryCard:
		return s.commitWashToMarkdown(ctx, space, actorID, caller, l1SpacePerm, cleanSource, srcMeta, sourceURI, rawBytes, targetMode, in)
	default:
		return nil, fmt.Errorf("%w: unsupported target_mode %q", ErrInvalidInput, in.TargetMode)
	}
}

func (s *VFSService) commitWashToMarkdown(
	ctx context.Context,
	space spaceRecord,
	actorID string,
	caller CallerIdentity,
	l1SpacePerm string,
	cleanSource string,
	srcMeta *SpaceFile,
	sourceURI string,
	rawBytes []byte,
	targetMode string,
	in WashCommitInput,
) (*WashCommitResult, error) {
	targetRel := strings.TrimSpace(in.TargetRelPath)
	if targetRel == "" {
		dir := path.Dir(cleanSource)
		base := stripFileExtension(path.Base(cleanSource)) + ".md"
		if dir != "." && dir != "/" {
			targetRel = path.Join(dir, base)
		} else {
			targetRel = base
		}
		if strings.EqualFold(targetRel, cleanSource) {
			targetRel = strings.TrimSuffix(targetRel, ".md") + "-手册.md"
		}
	}
	cleanTarget, err := sanitizeRelPath(targetRel, false)
	if err != nil {
		return nil, err
	}
	if _, aclErr := s.EnforcePathACL(ctx, space.ID, cleanTarget, false, caller, l1SpacePerm, ACLPermWrite); aclErr != nil {
		return nil, aclErr
	}

	evidence := []EvidenceRef{{
		URI:     sourceURI,
		RelPath: cleanSource,
		Title:   path.Base(cleanSource),
		SHA256:  srcMeta.SHA256,
	}}
	// S1: Prevent washing a restricted source file into a wider/public Markdown handbook!
	if err := s.CheckACLDominance(ctx, space.ID, cleanTarget, evidence); err != nil {
		return nil, err
	}

	// M1: For tabular sources washed to Markdown summary_card, extract text via tabular sample
	// rather than feeding raw binary xlsx bytes into document markdown extractor.
	var rawMD string
	var pageCount int
	srcFormat := detectWashSourceFormat(cleanSource, srcMeta.MimeType)
	if srcFormat == "xlsx" || srcFormat == "csv" || srcFormat == "tsv" {
		sheetName := ""
		if in.TablePlan != nil {
			sheetName = in.TablePlan.SheetName
		}
		if sample, sErr := s.extractTabularSample(ctx, srcFormat, rawBytes, sheetName, washSampleRowLimit); sErr == nil {
			rawMD = flattenTabularSampleText(sample.sampleRows)
			pageCount = max(len(sample.sheets), 1)
		}
	} else {
		rawMD, pageCount, _, _ = s.extractDocumentMarkdownStage1(ctx, space.Slug, cleanSource, srcMeta.MimeType, srcMeta.SHA256, rawBytes)
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		title = stripFileExtension(path.Base(cleanSource))
	}
	cleaned := strings.TrimSpace(in.CleanedMarkdown)
	if cleaned == "" {
		cleaned = cleanMarkdownDeterministic(title, rawMD)
		if targetMode == WashModeSummaryCard {
			cleaned = buildDeterministicSummaryCard(title, cleaned, sourceURI, cleanSource)
		}
	}
	cleaned = ensureSourceCitationFooter(cleaned, cleanSource, sourceURI, pageCount)

	// S5: Deterministic Prompt Injection scan before writing or proposing.
	if flagged, signals := DetectPromptInjection(title, cleaned); flagged {
		prop, pErr := s.CreateProposal(ctx, space.Slug, CreateProposalInput{
			ProposalType:      ProposalTypeCreateDoc,
			TargetRelPath:     cleanTarget,
			Title:             title,
			Rationale:         "入库清洗内容命中安全拦截规则，已自动隔离等待管理员复核",
			SummaryPoints:     in.SummaryPoints,
			ProposedContent:   cleaned,
			EvidenceURIs:      evidence,
			TriggerSource:     TriggerSourceSourceUpsert,
			OriginActorID:     actorID,
			CreatedBy:         actorID,
			PreDetectedAlerts: signals,
		})
		if pErr != nil {
			return nil, fmt.Errorf("%w: wash content flagged (%v)", ErrACLForbidden, signals)
		}
		return &WashCommitResult{
			TargetMode:     targetMode,
			SourceRelPath:  cleanSource,
			SourceArchived: false,
			SourceURI:      sourceURI,
			TargetRelPath:  cleanTarget,
			Proposal:       prop,
		}, nil
	}

	audit := AuditNumericFidelity(rawMD, cleaned)

	// Check whether target requires proposal workflow:
	// explicit flag, enterprise space, existing canonical doc, OR M1 failed numeric zero-tampering audit!
	needProposal := in.SubmitAsProposal || strings.EqualFold(space.Kind, "enterprise") || !audit.Passed
	existingTarget, del, _ := s.lookupFileMeta(ctx, space, cleanTarget)
	if existingTarget != nil && !del {
		if gov, gErr := s.loadDocGovernanceByFileID(ctx, space, existingTarget.ID, existingTarget.RelPath); gErr == nil && gov != nil {
			if gov.AuthorityTier == AuthorityTierCanonical {
				needProposal = true
			}
		}
	}

	res := &WashCommitResult{
		TargetMode:    targetMode,
		SourceRelPath: cleanSource,
		SourceURI:     sourceURI,
		TargetRelPath: cleanTarget,
		NumericAudit:  &audit,
	}

	if needProposal {
		pType := ProposalTypeCreateDoc
		if existingTarget != nil && !del {
			pType = ProposalTypeUpdateDoc
		}
		rationale := fmt.Sprintf("由原件《%s》经三段式入库清洗生成", path.Base(cleanSource))
		summaryPts := append([]string(nil), in.SummaryPoints...)
		if !audit.Passed && len(audit.Warnings) > 0 {
			rationale = rationale + "；数字零篡改校对发现差异，已自动转交人工审核：" + strings.Join(audit.Warnings, "；")
			summaryPts = append([]string{"[数字校对告警] " + audit.Warnings[0]}, summaryPts...)
		}
		prop, pErr := s.CreateProposal(ctx, space.Slug, CreateProposalInput{
			ProposalType:    pType,
			TargetRelPath:   cleanTarget,
			Title:           "入库精洗：" + title,
			Rationale:       rationale,
			SummaryPoints:   summaryPts,
			ProposedContent: cleaned,
			EvidenceURIs:    evidence,
			TriggerSource:   TriggerSourceSourceUpsert,
			OriginActorID:   actorID,
			CreatedBy:       actorID,
		})
		if pErr != nil {
			return nil, pErr
		}
		res.Proposal = prop
		res.SourceArchived = s.markSourceFileArchived(ctx, srcMeta.ID, map[string]any{
			"washed_mode":   targetMode,
			"proposal_id":   prop.ID,
			"target_path":   cleanTarget,
			"washed_at":     s.now().Format(time.RFC3339),
			"numeric_audit": audit.Passed,
		})
		return res, nil
	}

	sf, wErr := s.WriteFile(ctx, space.Slug, cleanTarget, []byte(cleaned), "text/markdown", actorID)
	if wErr != nil {
		return nil, wErr
	}
	if s.pool != nil {
		metaJSON, _ := json.Marshal(map[string]any{
			"source_rel_path": cleanSource,
			"source_file_id":  srcMeta.ID,
			"source_uri":      sourceURI,
			"source_sha256":   srcMeta.SHA256,
			"washed_mode":     targetMode,
			"washed_at":       s.now().Format(time.RFC3339),
		})
		_, _ = s.pool.Exec(ctx, `
			UPDATE space_files SET source_role = $2, wash_metadata = $3::jsonb WHERE id = $1::uuid
		`, sf.ID, SourceRoleLivingHandbook, metaJSON)
	}
	res.TargetFileID = sf.ID
	res.SourceArchived = s.markSourceFileArchived(ctx, srcMeta.ID, map[string]any{
		"washed_mode":    targetMode,
		"target_path":    cleanTarget,
		"target_file_id": sf.ID,
		"washed_at":      s.now().Format(time.RFC3339),
		"numeric_audit":  audit.Passed,
	})
	return res, nil
}

func (s *VFSService) commitWashToTable(
	ctx context.Context,
	space spaceRecord,
	actorID string,
	cleanSource string,
	srcMeta *SpaceFile,
	sourceURI string,
	rawBytes []byte,
	in WashCommitInput,
) (*WashCommitResult, error) {
	writer := s.resolveTableWashWriter()
	if writer == nil {
		return nil, ErrTableWashUnavailable
	}
	// S1: Native tables inherit space-wide visibility, so restricted source files MUST NOT be washed into a space-wide table.
	if _, aclErr := s.EnforcePublicChannelPathACL(ctx, space.ID, cleanSource, false, ACLPermRead); aclErr != nil {
		return nil, fmt.Errorf("%w: restricted source %q cannot be materialized into a space-wide table", ErrACLForbidden, cleanSource)
	}
	format := detectWashSourceFormat(cleanSource, srcMeta.MimeType)
	if format != "xlsx" && format != "csv" && format != "tsv" {
		return nil, fmt.Errorf("%w: %s cannot be washed into a table", ErrUnsupportedFormat, cleanSource)
	}

	sheetName := ""
	if in.TablePlan != nil {
		sheetName = in.TablePlan.SheetName
	}
	allRows, sampleMeta, err := s.extractAllTabularRows(ctx, format, rawBytes, sheetName, washMaxCommitRows)
	if err != nil {
		return nil, err
	}

	var plan TableWashPlan
	if in.TablePlan != nil && len(in.TablePlan.Columns) > 0 {
		plan = *in.TablePlan
	} else {
		sampleRows := allRows
		if len(sampleRows) > washSampleRowLimit {
			sampleRows = sampleRows[:washSampleRowLimit]
		}
		sampleMeta.sampleRows = sampleRows
		plan = InferTableWashPlanDeterministic(stripFileExtension(path.Base(cleanSource)), sampleMeta)
	}
	if strings.TrimSpace(in.Title) != "" {
		plan.TableName = strings.TrimSpace(in.Title)
	}
	if strings.TrimSpace(plan.TableName) == "" {
		plan.TableName = stripFileExtension(path.Base(cleanSource))
	}

	// Go 100% deterministic batch normalization over ALL rows (0 LLM calls, 0 math hallucination!).
	normalizedRows, skippedRows := ExecuteTableWashPlan(allRows, plan)

	cols := make([]contracts.WashTableColumnSpec, 0, len(plan.Columns))
	for _, c := range plan.Columns {
		cols = append(cols, contracts.WashTableColumnSpec{
			Key:       c.Key,
			Name:      c.Name,
			FieldType: c.FieldType,
		})
	}

	// P1-5 TOCTOU guard: re-verify public channel ACL using fresh policies right before materializing table!
	if _, aclErr := s.enforcePublicChannelPathACLFresh(ctx, space.ID, cleanSource, false, ACLPermRead); aclErr != nil {
		return nil, fmt.Errorf("%w: restricted source %q cannot be materialized into a space-wide table", ErrACLForbidden, cleanSource)
	}

	tblRes, err := writer.CreateTableWithRows(ctx, contracts.WashCreateTableInput{
		OrgID:       space.OrgID,
		SpaceID:     space.ID,
		SpaceSlug:   space.Slug,
		Name:        plan.TableName,
		Description: fmt.Sprintf("由原件《%s》经确定性清洗入库（跳过 %d 行非数据/合计行）", path.Base(cleanSource), skippedRows),
		CreatedBy:   actorID,
		Columns:     cols,
		Rows:        normalizedRows,
		SourceURI:   sourceURI,
	})
	if err != nil {
		return nil, err
	}

	archived := s.markSourceFileArchived(ctx, srcMeta.ID, map[string]any{
		"washed_mode":   WashModeTable,
		"table_id":      tblRes.TableID,
		"table_slug":    tblRes.TableSlug,
		"table_name":    tblRes.TableName,
		"records_count": tblRes.RecordsCount,
		"skipped_rows":  skippedRows,
		"batch_id":      tblRes.BatchID,
		"washed_at":     s.now().Format(time.RFC3339),
	})

	return &WashCommitResult{
		TargetMode:     WashModeTable,
		SourceRelPath:  cleanSource,
		SourceArchived: archived,
		SourceURI:      sourceURI,
		Table: &WashCommitTableSummary{
			TableID:      tblRes.TableID,
			TableSlug:    tblRes.TableSlug,
			TableName:    tblRes.TableName,
			RecordsCount: tblRes.RecordsCount,
			SkippedRows:  skippedRows,
			BatchID:      tblRes.BatchID,
		},
	}, nil
}

func (s *VFSService) markSourceFileArchived(ctx context.Context, fileID string, meta map[string]any) bool {
	if s == nil || s.pool == nil || strings.TrimSpace(fileID) == "" {
		return false
	}
	raw, _ := json.Marshal(meta)
	_, err := s.pool.Exec(ctx, `
		UPDATE space_files
		SET source_role = $2,
		    wash_metadata = COALESCE(wash_metadata, '{}'::jsonb) || $3::jsonb,
		    updated_at = now()
		WHERE id = $1::uuid
	`, fileID, SourceRoleRawArchive, raw)
	if err != nil {
		slog.Warn("kb: mark source file archived failed", "file_id", fileID, "error", err)
		return false
	}
	return true
}

func washMaxBytesForSource(relPath, mimeType string) int64 {
	format := detectWashSourceFormat(relPath, mimeType)
	if format == "xlsx" || format == "csv" || format == "tsv" {
		return MaxWashTabularBytes
	}
	return MaxWashDocumentBytes
}

func enforceWashFileSizeLimit(relPath, mimeType string, sizeBytes int64) error {
	format := detectWashSourceFormat(relPath, mimeType)
	if format == "xlsx" || format == "csv" || format == "tsv" {
		if sizeBytes > MaxWashTabularBytes {
			return fmt.Errorf("%w: tabular file %q (%d bytes) exceeds 50MB wash limit", ErrTooLarge, relPath, sizeBytes)
		}
		return nil
	}
	if sizeBytes > MaxWashDocumentBytes {
		return fmt.Errorf("%w: document file %q (%d bytes) exceeds 20MB wash limit", ErrTooLarge, relPath, sizeBytes)
	}
	return nil
}

func (s *VFSService) enforcePublicChannelPathACLFresh(ctx context.Context, spaceID, relPath string, isDir bool, requiredPerm string) (string, error) {
	policies, err := s.loadSpaceRestrictedPoliciesFresh(ctx, spaceID)
	if err != nil {
		return "", err
	}
	kind := ACLTargetFile
	if isDir {
		kind = ACLTargetFolder
	}
	normPath, err := normalizeACLTargetPath(kind, relPath)
	if err != nil {
		return "", err
	}
	for _, p := range policies {
		if p.Mode == ACLModeRestricted && policyCoversPath(p, normPath, isDir) {
			return "", ErrACLForbidden
		}
	}
	return requiredPerm, nil
}

// --- Stage 1 Document Extraction & Stage 2 Deterministic / Optional LLM Refinement ---

func (s *VFSService) extractDocumentMarkdownStage1(ctx context.Context, spaceSlug, relPath, mimeType, sha string, data []byte) (string, int, []string, error) {
	if ext := s.resolveMarkdownExtractor(); ext != nil {
		if res, err := ext.ExtractMarkdown(ctx, contracts.MarkdownExtractRequest{
			SpaceSlug: spaceSlug,
			RelPath:   relPath,
			MimeType:  mimeType,
			SHA256:    sha,
			Data:      data,
		}); err == nil && res != nil && strings.TrimSpace(res.Markdown) != "" {
			return res.Markdown, max(res.PageCount, 1), res.Warnings, nil
		}
	}

	// Pure-Go deterministic fallback when ext-refinery is not mounted.
	format := detectWashSourceFormat(relPath, mimeType)
	switch format {
	case "docx":
		md, err := extractDOCXPlainMarkdownFallback(data)
		if err != nil {
			if isTooLargeErr(err) {
				return "", 1, nil, err
			}
			slog.Warn("kb: docx fallback extract failed", "rel_path", relPath, "error", err)
		} else if strings.TrimSpace(md) != "" {
			return md, 1, nil, nil
		}
	case "pptx":
		md, slides, err := extractPPTXPlainMarkdownFallback(data)
		if err != nil {
			if isTooLargeErr(err) {
				return "", 1, nil, err
			}
			slog.Warn("kb: pptx fallback extract failed", "rel_path", relPath, "error", err)
		} else if strings.TrimSpace(md) != "" {
			return md, max(slides, 1), nil, nil
		}
	}

	if utf8.Valid(data) && bytes.IndexByte(data, 0) < 0 {
		return string(data), 1, nil, nil
	}
	// Last resort for raw binary PDF without layout parser mounted: extract printable UTF-8/ASCII text runs.
	extracted := extractPrintableTextRuns(data)
	if strings.TrimSpace(extracted) == "" {
		return "", 1, []string{"当前未启用高级版面解析服务，已提取基础文本内容"}, nil
	}
	return extracted, 1, []string{"已使用内置轻量文本提取回退"}, nil
}

func isTooLargeErr(err error) bool {
	return err != nil && strings.Contains(err.Error(), ErrTooLarge.Error())
}

func extractDOCXPlainMarkdownFallback(data []byte) (string, error) {
	sz, err := openSafeZipReader(data)
	if err != nil {
		return "", err
	}
	for _, f := range sz.zr.File {
		if f.Name == "word/document.xml" {
			raw, err := sz.ReadEntry(f, maxSafeZipEntryBytes)
			if err != nil {
				return "", err
			}
			return extractXMLParagraphs(raw, "p", "t"), nil
		}
	}
	return "", fmt.Errorf("word/document.xml not found")
}

func extractPPTXPlainMarkdownFallback(data []byte) (string, int, error) {
	sz, err := openSafeZipReader(data)
	if err != nil {
		return "", 0, err
	}
	var b strings.Builder
	slides := 0
	for _, f := range sz.zr.File {
		if strings.HasPrefix(f.Name, "ppt/slides/slide") && strings.HasSuffix(f.Name, ".xml") {
			raw, rErr := sz.ReadEntry(f, 4<<20)
			if rErr != nil {
				if isTooLargeErr(rErr) {
					return "", 0, rErr
				}
				continue
			}
			slides++
			txt := extractXMLParagraphs(raw, "p", "t")
			if strings.TrimSpace(txt) != "" {
				fmt.Fprintf(&b, "## 第 %d 页\n\n%s\n\n", slides, txt)
			}
		}
	}
	return b.String(), slides, nil
}

func extractXMLParagraphs(raw []byte, paraLocal, textLocal string) string {
	dec := xml.NewDecoder(bytes.NewReader(raw))
	var out strings.Builder
	var cur strings.Builder
	inText := false
	for {
		tok, err := dec.Token()
		if err != nil {
			break
		}
		switch el := tok.(type) {
		case xml.StartElement:
			if el.Name.Local == textLocal {
				inText = true
			}
		case xml.EndElement:
			if el.Name.Local == textLocal {
				inText = false
			} else if el.Name.Local == paraLocal {
				if line := strings.TrimSpace(cur.String()); line != "" {
					out.WriteString(line)
					out.WriteString("\n\n")
				}
				cur.Reset()
			}
		case xml.CharData:
			if inText {
				cur.Write(el)
			}
		}
	}
	if line := strings.TrimSpace(cur.String()); line != "" {
		out.WriteString(line)
	}
	return strings.TrimSpace(out.String())
}

var (
	reWatermarkNoise = regexp.MustCompile(`(?i)^\s*(confidential|internal use only|机密文件|内部机密|严禁外传|仅供内部参考|第\s*\d+\s*页\s*(?:共\s*\d+\s*页)?|page\s+\d+\s*(?:of\s+\d+)?)\s*$`)
	reCNHeading1     = regexp.MustCompile(`^[一二三四五六七八九十]+、\s*(.+)$`)
	reCNHeading2     = regexp.MustCompile(`^(\d+\.\d+|（[一二三四五六七八九十]+）)\s*(.+)$`)
)

func cleanMarkdownDeterministic(title, raw string) string {
	normalized := strings.ReplaceAll(raw, "\r\n", "\n")
	lines := strings.Split(normalized, "\n")

	// Count repeated short lines (likely running headers/footers repeated >= 3 times).
	lineFreq := make(map[string]int)
	for _, l := range lines {
		t := strings.TrimSpace(l)
		if t != "" && len([]rune(t)) <= 40 && !strings.HasPrefix(t, "|") && !strings.HasPrefix(t, "-") {
			lineFreq[t]++
		}
	}

	var cleaned []string
	hasH1 := false
	blankRun := 0
	for _, l := range lines {
		t := strings.TrimSpace(l)
		if t == "" {
			blankRun++
			if blankRun <= 1 && len(cleaned) > 0 {
				cleaned = append(cleaned, "")
			}
			continue
		}
		if reWatermarkNoise.MatchString(t) {
			continue
		}
		if lineFreq[t] >= 3 && !strings.HasPrefix(t, "#") {
			continue
		}
		blankRun = 0

		if strings.HasPrefix(t, "# ") {
			hasH1 = true
		} else if m := reCNHeading1.FindStringSubmatch(t); len(m) == 2 {
			t = "## " + strings.TrimSpace(m[1])
		} else if m := reCNHeading2.FindStringSubmatch(t); len(m) == 3 {
			t = "### " + strings.TrimSpace(m[1]+" "+m[2])
		}
		cleaned = append(cleaned, t)
	}

	body := strings.TrimSpace(strings.Join(cleaned, "\n"))
	if !hasH1 && strings.TrimSpace(title) != "" {
		if body == "" {
			body = "# " + strings.TrimSpace(title)
		} else {
			body = "# " + strings.TrimSpace(title) + "\n\n" + body
		}
	}
	return body
}

func buildDeterministicSummaryCard(title, cleanedMD, sourceURI, sourceRelPath string) string {
	lines := splitLinesForDiff(cleanedMD)
	var bullets []string
	for _, l := range lines {
		t := strings.TrimSpace(l)
		if t == "" || strings.HasPrefix(t, "#") {
			continue
		}
		bullets = append(bullets, "- "+truncatePluginSnippet(t, 160))
		if len(bullets) >= 8 {
			break
		}
	}
	var b strings.Builder
	fmt.Fprintf(&b, "# %s（核心摘要卡）\n\n", title)
	if len(bullets) > 0 {
		b.WriteString("## 核心要点\n\n")
		b.WriteString(strings.Join(bullets, "\n"))
		b.WriteString("\n")
	}
	return ensureSourceCitationFooter(b.String(), sourceRelPath, sourceURI, 1)
}

func renderTabularSummaryCardMarkdown(title string, sample tabularSample, plan TableWashPlan, sourceURI, sourceRelPath string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "# %s（表格指标摘要卡）\n\n", title)
	rowCount := plan.TotalRowsEstimate
	if rowCount <= 0 {
		rowCount = sample.totalRows
	}
	if sample.mergedCellCount > 0 {
		fmt.Fprintf(&b, "> 说明：原工作簿共 %d 个工作表（当前工作表 `%s`，约 %d 行数据，合并单元格 %d 处），已保留为只读原件凭证。\n\n",
			len(sample.sheets), sample.sheetName, rowCount, sample.mergedCellCount)
	} else {
		fmt.Fprintf(&b, "> 说明：原工作簿共 %d 个工作表（当前工作表 `%s`，约 %d 行数据），已保留为只读原件凭证。\n\n",
			len(sample.sheets), sample.sheetName, rowCount)
	}
	b.WriteString("## 关键内容摘录\n\n")
	written := 0
	for _, row := range sample.sampleRows {
		parts := make([]string, 0, len(row))
		for _, c := range row {
			if t := strings.TrimSpace(c); t != "" {
				parts = append(parts, t)
			}
		}
		if len(parts) == 0 {
			continue
		}
		fmt.Fprintf(&b, "- %s\n", strings.Join(parts, " | "))
		written++
		if written >= 12 {
			break
		}
	}
	return ensureSourceCitationFooter(b.String(), sourceRelPath, sourceURI, len(sample.sheets))
}

func ensureSourceCitationFooter(md, sourceRelPath, sourceURI string, pageCount int) string {
	if strings.Contains(md, sourceURI) {
		return md
	}
	pageHint := ""
	if pageCount > 1 {
		pageHint = fmt.Sprintf("（共 %d 页）", pageCount)
	}
	return strings.TrimSpace(md) + fmt.Sprintf("\n\n---\n> 原件凭证：[%s](%s)%s\n", path.Base(sourceRelPath), sourceURI, pageHint)
}

func (s *VFSService) tryRefineMarkdownWithLLM(ctx context.Context, space spaceRecord, llm contracts.WashLLMRunner, title, rawMD string, summaryCard bool) (string, []string, bool) {
	modeHint := "精洗为结构清晰的 Markdown 活手册（去除页眉页脚、水印和乱断行，重建 H1-H3 标题层级与表格，严格保持所有金额、数字、日期与条款编号一字不改）"
	if summaryCard {
		modeHint = "提炼为简洁的核心指标 Markdown 摘要卡（严格保留所有关键数字、金额、日期与条款编号）"
	}
	sysPrompt := "你是企业知识库文档精洗助手。必须严格忠实原文数值、日期、金额与条号，严禁篡改或编造任何数字。仅返回 JSON：{\"cleaned_markdown\":\"...\",\"summary_points\":[\"...\",\"...\"]}。"
	userPrompt := fmt.Sprintf("标题：%s\n任务：%s\n\n原文：\n%s", title, modeHint, truncatePluginSnippet(rawMD, 12000))
	resp, err := llm.Complete(ctx, contracts.WashLLMRequest{
		OrgID:        space.OrgID,
		SpaceID:      space.ID,
		Kind:         "markdown_refine",
		SystemPrompt: sysPrompt,
		UserPrompt:   userPrompt,
		MaxTokens:    4096,
	})
	if err != nil || strings.TrimSpace(resp) == "" {
		return "", nil, false
	}
	var parsed struct {
		CleanedMarkdown string   `json:"cleaned_markdown"`
		SummaryPoints   []string `json:"summary_points"`
	}
	if err := json.Unmarshal([]byte(extractJSONBlock(resp)), &parsed); err != nil || strings.TrimSpace(parsed.CleanedMarkdown) == "" {
		return "", nil, false
	}
	return parsed.CleanedMarkdown, parsed.SummaryPoints, true
}

func (s *VFSService) tryRefineTablePlanWithLLM(ctx context.Context, space spaceRecord, llm contracts.WashLLMRunner, base TableWashPlan) (TableWashPlan, bool) {
	sampleJSON, _ := json.Marshal(base.SampleBefore)
	sysPrompt := "你是表格清洗规则分析助手。仅根据前20行样本输出 JSON 规则（header_row_index, skip_rows, exclude_summary_rows, recommended_mode: table|summary_card, irregular_reason, columns: [{source_idx,key,name,field_type,normalizer}]）。"
	userPrompt := fmt.Sprintf("工作表：%s，合并单元格数：%d，总行数估计：%d\n前20行样本：%s",
		base.SheetName, base.MergedCellCount, base.TotalRowsEstimate, string(sampleJSON))
	resp, err := llm.Complete(ctx, contracts.WashLLMRequest{
		OrgID:        space.OrgID,
		SpaceID:      space.ID,
		Kind:         "table_plan",
		SystemPrompt: sysPrompt,
		UserPrompt:   userPrompt,
		MaxTokens:    2048,
	})
	if err != nil || strings.TrimSpace(resp) == "" {
		return base, false
	}
	var ai struct {
		HeaderRowIndex     *int                  `json:"header_row_index"`
		SkipRows           []int                 `json:"skip_rows"`
		ExcludeSummaryRows *bool                 `json:"exclude_summary_rows"`
		RecommendedMode    string                `json:"recommended_mode"`
		IrregularReason    string                `json:"irregular_reason"`
		Columns            []TableWashColumnPlan `json:"columns"`
	}
	if err := json.Unmarshal([]byte(extractJSONBlock(resp)), &ai); err != nil {
		return base, false
	}
	out := base
	if ai.HeaderRowIndex != nil && *ai.HeaderRowIndex >= 0 && *ai.HeaderRowIndex < len(base.SampleBefore) {
		out.HeaderRowIndex = *ai.HeaderRowIndex
	}
	if ai.SkipRows != nil {
		out.SkipRows = ai.SkipRows
	}
	if ai.ExcludeSummaryRows != nil {
		out.ExcludeSummaryRows = *ai.ExcludeSummaryRows
	}
	if ai.RecommendedMode == WashModeTable || ai.RecommendedMode == WashModeSummaryCard {
		out.RecommendedMode = ai.RecommendedMode
	}
	if strings.TrimSpace(ai.IrregularReason) != "" {
		out.IrregularReason = strings.TrimSpace(ai.IrregularReason)
	}
	if len(ai.Columns) > 0 {
		used := make(map[string]int)
		cleanedCols := make([]TableWashColumnPlan, 0, len(ai.Columns))
		for i, c := range ai.Columns {
			if c.SourceIdx < 0 {
				continue
			}
			if strings.TrimSpace(c.Name) == "" {
				c.Name = fmt.Sprintf("列_%d", i+1)
			}
			c.Key = makeSafeFieldKey(c.Key, i, used)
			cleanedCols = append(cleanedCols, c)
		}
		if len(cleanedCols) > 0 {
			out.Columns = cleanedCols
		}
	}
	return out, true
}

func extractJSONBlock(raw string) string {
	s := strings.TrimSpace(raw)
	if idx := strings.Index(s, "```json"); idx >= 0 {
		s = s[idx+7:]
		if end := strings.Index(s, "```"); end >= 0 {
			s = s[:end]
		}
	} else if idx := strings.Index(s, "```"); idx >= 0 {
		s = s[idx+3:]
		if end := strings.Index(s, "```"); end >= 0 {
			s = s[:end]
		}
	}
	s = strings.TrimSpace(s)
	if start := strings.IndexByte(s, '{'); start >= 0 {
		if end := strings.LastIndexByte(s, '}'); end > start {
			return s[start : end+1]
		}
	}
	return s
}

func detectWashSourceFormat(relPath, mimeType string) string {
	ext := strings.ToLower(path.Ext(strings.TrimSpace(relPath)))
	switch ext {
	case ".xlsx", ".xlsm":
		return "xlsx"
	case ".csv":
		return "csv"
	case ".tsv":
		return "tsv"
	case ".docx":
		return "docx"
	case ".pdf":
		return "pdf"
	case ".pptx":
		return "pptx"
	case ".md", ".markdown":
		return "md"
	case ".txt":
		return "txt"
	}
	mt := strings.ToLower(strings.TrimSpace(mimeType))
	switch {
	case strings.Contains(mt, "spreadsheet"):
		return "xlsx"
	case strings.Contains(mt, "csv"):
		return "csv"
	case strings.Contains(mt, "wordprocessing"):
		return "docx"
	case strings.Contains(mt, "pdf"):
		return "pdf"
	case strings.Contains(mt, "presentation"):
		return "pptx"
	case strings.Contains(mt, "markdown"):
		return "md"
	default:
		return "txt"
	}
}

func stripFileExtension(name string) string {
	ext := path.Ext(name)
	if ext == "" {
		return name
	}
	base := strings.TrimSuffix(name, ext)
	if base == "" {
		return name
	}
	return base
}

func countNonEmptyCells(row []string) int {
	n := 0
	for _, c := range row {
		if strings.TrimSpace(c) != "" {
			n++
		}
	}
	return n
}

func flattenTabularSampleText(rows [][]string) string {
	var b strings.Builder
	for _, row := range rows {
		for _, c := range row {
			if t := strings.TrimSpace(c); t != "" {
				b.WriteString(t)
				b.WriteByte(' ')
			}
		}
		b.WriteByte('\n')
	}
	return b.String()
}

func extractPrintableTextRuns(data []byte) string {
	var b strings.Builder
	var run []byte
	flush := func() {
		if len(run) >= 6 {
			b.Write(run)
			b.WriteByte('\n')
		}
		run = run[:0]
	}
	for _, ch := range data {
		if (ch >= 32 && ch <= 126) || ch == '\t' {
			run = append(run, ch)
		} else {
			flush()
		}
	}
	flush()
	return b.String()
}

func sortStrings(xs []string) {
	slices.Sort(xs)
}

func limitSlice(xs []string, n int) []string {
	if len(xs) <= n {
		return xs
	}
	return xs[:n]
}
