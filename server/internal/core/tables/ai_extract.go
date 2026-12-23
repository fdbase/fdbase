package tables

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	// MaxAIExtractChunks caps the number of evidence chunks passed to AI extraction.
	MaxAIExtractChunks = 24
	// MaxAIExtractContextRunes caps total evidence characters across all chunks.
	MaxAIExtractContextRunes = 24000
	// MaxAIExtractRows caps candidate rows produced by a single AI extraction run.
	MaxAIExtractRows = 100

	// AIExtractModeLLM indicates extraction succeeded via an upstream LLM.
	AIExtractModeLLM = "llm"
	// AIExtractModeHeuristic indicates extraction fell back to deterministic local rules.
	AIExtractModeHeuristic = "heuristic_fallback"
)

// ErrNoExtractedRecords is returned when neither LLM nor heuristic extraction yields any rows.
var ErrNoExtractedRecords = errors.New("tables: no structured records could be extracted from the provided sources")

// AIExtractSourceDoc summarizes one input document or pasted-text source used for extraction.
type AIExtractSourceDoc struct {
	FileID  string `json:"file_id,omitempty"`
	RelPath string `json:"rel_path,omitempty"`
	Title   string `json:"title,omitempty"`
	URI     string `json:"uri,omitempty"`
	Pages   int    `json:"pages,omitempty"`
}

// AIExtractEvidenceChunk represents a single grounded evidence snippet with page/bbox provenance.
type AIExtractEvidenceChunk struct {
	ID          string    `json:"id,omitempty"`
	FileID      string    `json:"file_id,omitempty"`
	RelPath     string    `json:"rel_path,omitempty"`
	SourceTitle string    `json:"source_title,omitempty"`
	URI         string    `json:"uri,omitempty"`
	Page        int       `json:"page,omitempty"`
	BBox        []float64 `json:"bbox,omitempty"`
	Content     string    `json:"content"`
}

// AIExtractPrompt holds the rendered system and user prompts for LLM structured extraction.
type AIExtractPrompt struct {
	System string `json:"system"`
	User   string `json:"user"`
}

// AIExtractChatFunc invokes an upstream LLM with prompt and returns the raw assistant text.
type AIExtractChatFunc func(ctx context.Context, prompt AIExtractPrompt) (string, error)

// AIExtractFileReader reads raw file bytes and optional file_id from a space VFS.
type AIExtractFileReader func(ctx context.Context, spaceSlug, relPath string) (content []byte, fileID string, err error)

// AIExtractKBSearcher runs space-scoped KB search and returns evidence chunks.
type AIExtractKBSearcher func(ctx context.Context, spaceID, query string, topK int) ([]AIExtractEvidenceChunk, error)

// AIExtractInput configures Store.AIExtractTable.
type AIExtractInput struct {
	SpaceSlug        string
	FilePaths        []string
	RawText          string
	Query            string
	Instructions     string
	TargetFields     []string
	Mode             string // insert | upsert
	MatchFieldKey    string
	CanViewSensitive bool
	Actor            Actor
	CreatedBy        string

	// Optional pre-collected evidence chunks and source docs (merged before collecting FilePaths/Query/RawText).
	Chunks          []AIExtractEvidenceChunk
	SourceDocuments []AIExtractSourceDoc

	// Optional callbacks decoupling core/tables from model gateway, VFS, and KB search modules.
	ChatComplete     AIExtractChatFunc
	ReadSpaceFile    AIExtractFileReader
	SearchKB         AIExtractKBSearcher
	ClassifyLLMError func(err error) string

	// SkipPersistStaged skips saving the generated proposal to table_staged_batches when true.
	SkipPersistStaged bool
}

// AIExtractResult summarizes an AI extraction run and its staged diff proposal.
type AIExtractResult struct {
	BatchID         string               `json:"batch_id"`
	ProposalID      string               `json:"proposal_id"`
	TableID         string               `json:"table_id"`
	SummaryText     string               `json:"summary_text,omitempty"`
	Proposal        BatchProposal        `json:"proposal"`
	Summary         BatchProposalSummary `json:"summary"`
	Rows            []ProposedRow        `json:"rows"`
	ExtractedRows   []BatchRowInput      `json:"-"`
	ExceptionCount  int                  `json:"exception_count"`
	TotalChanges    int                  `json:"total_changes"`
	ExtractMode     string               `json:"extract_mode"`
	SourceDocuments []AIExtractSourceDoc `json:"source_documents,omitempty"`
	Warnings        []string             `json:"warnings,omitempty"`
	CreatedAt       time.Time            `json:"created_at"`
}

type llmExtractPayload struct {
	Rows []struct {
		Data    map[string]any `json:"data"`
		Sources map[string]struct {
			ChunkID    string  `json:"chunk_id"`
			Quote      string  `json:"quote"`
			Confidence float64 `json:"confidence"`
		} `json:"sources"`
	} `json:"rows"`
}

var (
	reAIKVLine        = regexp.MustCompile(`^\s*(?:[-*•]\s*)?([^:：]{1,40})\s*[:：]\s*(.+?)\s*$`)
	reAIDateToken     = regexp.MustCompile(`\b(20[0-9]{2}-[0-9]{2}-[0-9]{2})\b`)
	reAIEmailToken    = regexp.MustCompile(`[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}`)
	reAIURLToken      = regexp.MustCompile(`https?://[^\s<>"'\)\]]+`)
	reAICurrencyToken = regexp.MustCompile(`(?i)(?:USD|CNY|RMB|EUR|GBP|\$|¥|￥|€|£)\s*([0-9][0-9,]*(?:\.[0-9]+)?)`)
	reAIPercentToken  = regexp.MustCompile(`([0-9]+(?:\.[0-9]+)?)\s*%`)
)

// FilterWritableExtractFields selects table fields eligible for AI extraction, excluding
// auto_number/computed columns, hidden sensitive columns, and fields outside targetFields.
func FilterWritableExtractFields(fields []Field, targetFields []string, canViewSensitive bool) []Field {
	targetFilter := make(map[string]struct{}, len(targetFields))
	for _, tf := range targetFields {
		if k := strings.TrimSpace(tf); k != "" {
			targetFilter[k] = struct{}{}
		}
	}
	allowed := make([]Field, 0, len(fields))
	for _, f := range fields {
		if f.Type == FieldTypeAutoNumber || IsComputedFieldType(f.Type) {
			continue
		}
		if f.Sensitive && !canViewSensitive {
			continue
		}
		if len(targetFilter) > 0 {
			if _, ok := targetFilter[f.FieldKey]; !ok {
				continue
			}
		}
		allowed = append(allowed, f)
	}
	return allowed
}

// BuildAIExtractPrompt constructs the deterministic system and user prompts describing
// the table schema, optional user instructions, and grounded evidence chunks.
func BuildAIExtractPrompt(tbl Table, fields []Field, chunks []AIExtractEvidenceChunk, instructions string) AIExtractPrompt {
	type fieldSpec struct {
		FieldKey string   `json:"field_key"`
		Name     string   `json:"name"`
		Type     string   `json:"type"`
		Choices  []string `json:"choices,omitempty"`
		Currency string   `json:"currency,omitempty"`
		Required bool     `json:"required,omitempty"`
	}

	specs := make([]fieldSpec, 0, len(fields))
	for _, f := range fields {
		fs := fieldSpec{
			FieldKey: f.FieldKey,
			Name:     f.Name,
			Type:     f.Type,
		}
		if f.Options != nil {
			if cur, ok := f.Options["currency"].(string); ok {
				fs.Currency = cur
			}
			if req, ok := f.Options["required"].(bool); ok {
				fs.Required = req
			}
			fs.Choices = extractChoiceValuesSlice(f.Options)
		}
		specs = append(specs, fs)
	}
	schemaJSON, _ := json.Marshal(specs)

	var evBuilder strings.Builder
	for _, ch := range chunks {
		fmt.Fprintf(&evBuilder, "[%s | %s | p.%d]\n%s\n\n", ch.ID, ch.SourceTitle, ch.Page, ch.Content)
	}

	sysPrompt := `You are FDBase's structured data extraction engine.
Extract records from the provided evidence chunks into the target table schema.
Rules:
1. Return ONLY a valid JSON object matching: {"rows":[{"data":{"<field_key>":<value>},"sources":{"<field_key>":{"chunk_id":"C1","quote":"exact short quote","confidence":0.92}}}]}.
2. Use ONLY field_key values from the provided schema. Do NOT invent fields or computed columns.
3. For numeric/currency/percent fields output plain JSON numbers; for dates output YYYY-MM-DD; for checkbox output true/false; for multi_select output string arrays; for single_select prefer allowed choices values.
4. Always cite the exact chunk_id (e.g. "C1") and a concise verbatim quote for every extracted field, with an honest confidence score between 0.3 and 0.99. If unsure, lower confidence below 0.75.
5. Never wrap output in explanations outside JSON.`

	var userPrompt strings.Builder
	fmt.Fprintf(&userPrompt, "Target Table: %s (%s)\nSchema:\n%s\n", tbl.Name, tbl.Slug, string(schemaJSON))
	if strings.TrimSpace(instructions) != "" {
		fmt.Fprintf(&userPrompt, "\nUser Instructions:\n%s\n", strings.TrimSpace(instructions))
	}
	fmt.Fprintf(&userPrompt, "\nEvidence Chunks:\n%s", evBuilder.String())

	return AIExtractPrompt{
		System: sysPrompt,
		User:   userPrompt.String(),
	}
}

// ParseLLMExtractResponse extracts the JSON payload from raw LLM text, validates field keys
// against fields, coerces typed values, and attaches normalized CellSource provenance.
func ParseLLMExtractResponse(rawText string, fields []Field, chunks []AIExtractEvidenceChunk) ([]BatchRowInput, error) {
	if len(chunks) == 0 {
		return nil, fmt.Errorf("%w: no evidence chunks provided", ErrInvalid)
	}
	rawJSON := extractJSONObjectFromLLMText(rawText)
	if rawJSON == "" {
		return nil, fmt.Errorf("model output did not contain a JSON object")
	}

	var parsed llmExtractPayload
	if err := json.Unmarshal([]byte(rawJSON), &parsed); err != nil {
		return nil, fmt.Errorf("parse model JSON: %w", err)
	}
	if len(parsed.Rows) == 0 {
		return nil, fmt.Errorf("model returned 0 rows")
	}

	fieldByKey := make(map[string]Field, len(fields))
	for _, f := range fields {
		fieldByKey[f.FieldKey] = f
	}
	chunkByID := make(map[string]AIExtractEvidenceChunk, len(chunks))
	for _, ch := range chunks {
		chunkByID[ch.ID] = ch
	}

	defaultChunk := chunks[0]
	out := make([]BatchRowInput, 0, len(parsed.Rows))
	for _, r := range parsed.Rows {
		cleanData := make(map[string]any)
		cleanSources := make(map[string]CellSource)
		for k, v := range r.Data {
			fld, ok := fieldByKey[k]
			if !ok || v == nil {
				continue
			}
			coerced := CoerceExtractedValue(fld, v)
			if coerced == nil {
				continue
			}
			cleanData[fld.FieldKey] = coerced

			srcMeta := r.Sources[k]
			ch, hasChunk := chunkByID[strings.TrimSpace(srcMeta.ChunkID)]
			if !hasChunk {
				ch = defaultChunk
			}
			conf := srcMeta.Confidence
			if conf <= 0 || conf > 1 {
				conf = 0.85
			}
			quote := strings.TrimSpace(srcMeta.Quote)
			if quote == "" {
				quote = clipExtractText(ch.Content, 120)
			}
			cleanSources[fld.FieldKey] = NormalizeCellSource(CellSource{
				URI:         ch.URI,
				SourceURI:   ch.URI,
				FileID:      ch.FileID,
				SourceTitle: ch.SourceTitle,
				Page:        ch.Page,
				BBox:        ch.BBox,
				Confidence:  conf,
				Anchor:      quote,
				Snippet:     quote,
			})
		}
		if len(cleanData) == 0 {
			continue
		}
		out = append(out, BatchRowInput{
			Data:        cleanData,
			CellSources: cleanSources,
		})
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("no valid rows matched target table schema")
	}
	return out, nil
}

// ExtractRowsHeuristic provides deterministic, zero-API-key structured extraction from
// Markdown tables, Key:Value blocks, and prose paragraphs so the AI-extract -> Diff Review -> Commit
// flow works reliably even without an upstream LLM key.
func ExtractRowsHeuristic(fields []Field, chunks []AIExtractEvidenceChunk) []BatchRowInput {
	out := make([]BatchRowInput, 0)

	// Strategy 1: Parse Markdown tables inside chunks.
	for _, ch := range chunks {
		out = append(out, extractMarkdownTableRows(fields, ch)...)
	}
	if len(out) > 0 {
		return out
	}

	// Strategy 2: Parse Key:Value blocks separated by blank lines or '---'.
	for _, ch := range chunks {
		out = append(out, extractKeyValueBlockRows(fields, ch)...)
	}
	if len(out) > 0 {
		return out
	}

	// Strategy 3: Regex-assisted extraction from prose paragraphs.
	for _, ch := range chunks {
		if row, ok := extractProseFallbackRow(fields, ch); ok {
			out = append(out, row)
		}
	}
	return out
}

// CoerceExtractedValue normalizes a raw extracted JSON/text value to the target Field's type.
func CoerceExtractedValue(f Field, raw any) any {
	if raw == nil {
		return nil
	}
	switch f.Type {
	case FieldTypeNumber, FieldTypeCurrency, FieldTypePercent:
		switch v := raw.(type) {
		case float64, int, int64:
			return v
		case map[string]any:
			if amt, ok := v["amount"]; ok {
				return CoerceExtractedValue(f, amt)
			}
			return nil
		default:
			s := strings.TrimSpace(fmt.Sprintf("%v", v))
			s = strings.TrimLeft(s, "$€£¥￥")
			s = strings.ReplaceAll(s, ",", "")
			s = strings.TrimSuffix(s, "%")
			if parts := strings.Fields(s); len(parts) == 2 && len(parts[0]) == 3 {
				s = parts[1]
			}
			n, err := strconv.ParseFloat(strings.TrimSpace(s), 64)
			if err != nil {
				return nil
			}
			return n
		}
	case FieldTypeCheckbox:
		if b, ok := raw.(bool); ok {
			return b
		}
		switch strings.ToLower(strings.TrimSpace(fmt.Sprintf("%v", raw))) {
		case "true", "1", "yes", "y", "on", "是", "✓":
			return true
		case "false", "0", "no", "n", "off", "否":
			return false
		default:
			return nil
		}
	case FieldTypeMultiSelect:
		switch v := raw.(type) {
		case []string:
			return v
		case []any:
			out := make([]string, 0, len(v))
			for _, elem := range v {
				if s := strings.TrimSpace(fmt.Sprintf("%v", elem)); s != "" {
					out = append(out, s)
				}
			}
			return out
		default:
			parts := strings.Split(fmt.Sprintf("%v", raw), ",")
			out := make([]string, 0, len(parts))
			for _, p := range parts {
				if s := strings.TrimSpace(p); s != "" {
					out = append(out, s)
				}
			}
			return out
		}
	case FieldTypeSingleSelect:
		s := strings.TrimSpace(fmt.Sprintf("%v", raw))
		if s == "" {
			return nil
		}
		// Match against choice label -> canonical choice value if available.
		if f.Options != nil {
			if rawChoices, ok := f.Options["choices"].([]any); ok {
				for _, elem := range rawChoices {
					if m, ok := elem.(map[string]any); ok {
						val, _ := m["value"].(string)
						lbl, _ := m["label"].(string)
						if strings.EqualFold(s, val) || (lbl != "" && strings.EqualFold(s, lbl)) {
							if val != "" {
								return val
							}
						}
					}
				}
			}
		}
		return s
	default:
		s := strings.TrimSpace(fmt.Sprintf("%v", raw))
		if s == "" {
			return nil
		}
		return s
	}
}

// BuildAIExtractSummary builds a concise human-readable summary describing the extraction batch.
func BuildAIExtractSummary(mode string, docs []AIExtractSourceDoc, rowCount int, instructions string) string {
	docNames := make([]string, 0, len(docs))
	for _, d := range docs {
		if d.Title != "" {
			docNames = append(docNames, d.Title)
		}
	}
	sourceLabel := "文档/文本"
	if len(docNames) > 0 {
		if len(docNames) > 2 {
			sourceLabel = fmt.Sprintf("%s 等 %d 份来源", strings.Join(docNames[:2], "、"), len(docNames))
		} else {
			sourceLabel = strings.Join(docNames, "、")
		}
	}
	prefix := "AI 智能抽表"
	if mode == AIExtractModeHeuristic {
		prefix = "规则结构化抽表"
	}
	summary := fmt.Sprintf("%s · 从 %s 抽取 %d 条候选记录", prefix, sourceLabel, rowCount)
	if inst := strings.TrimSpace(instructions); inst != "" {
		summary += "（" + clipExtractText(inst, 40) + "）"
	}
	return summary
}

// ParseChunkAnchorMeta extracts (page, bbox) from a document_chunks.anchor_meta JSONB payload.
func ParseChunkAnchorMeta(raw []byte) (int, []float64) {
	if len(raw) == 0 {
		return 0, nil
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil || m == nil {
		return 0, nil
	}
	page, _ := toIntFromAny(m["page"])
	bbox := extractFloatSlice(m["bbox"])
	return page, bbox
}

// SplitTextIntoEvidenceChunks splits raw text along newline boundaries into bounded rune segments.
func SplitTextIntoEvidenceChunks(txt string, maxRunes int) []string {
	if maxRunes <= 0 {
		maxRunes = 4000
	}
	runes := []rune(strings.TrimSpace(txt))
	if len(runes) == 0 {
		return nil
	}
	var out []string
	for len(runes) > 0 && len(out) < 8 {
		if len(runes) <= maxRunes {
			out = append(out, string(runes))
			break
		}
		cut := maxRunes
		for i := maxRunes; i > maxRunes-400 && i > 0; i-- {
			if runes[i] == '\n' {
				cut = i
				break
			}
		}
		out = append(out, strings.TrimSpace(string(runes[:cut])))
		runes = runes[cut:]
	}
	return out
}

// CollectAIExtractEvidence gathers space-scoped evidence chunks from VFS files (preferring
// refined document_chunks with page/bbox provenance), optional KB search, and pasted raw text.
func (s *Store) CollectAIExtractEvidence(
	ctx context.Context,
	spaceID, spaceSlug, tableID string,
	filePaths []string,
	rawText, query string,
	readFile AIExtractFileReader,
	searchKB AIExtractKBSearcher,
) ([]AIExtractEvidenceChunk, []AIExtractSourceDoc, []string) {
	chunks := make([]AIExtractEvidenceChunk, 0)
	docs := make([]AIExtractSourceDoc, 0)
	warnings := make([]string, 0)
	totalRunes := 0
	nextID := 1

	addChunk := func(ch AIExtractEvidenceChunk) bool {
		content := strings.TrimSpace(ch.Content)
		if content == "" || len(chunks) >= MaxAIExtractChunks || totalRunes >= MaxAIExtractContextRunes {
			return false
		}
		runes := []rune(content)
		remaining := MaxAIExtractContextRunes - totalRunes
		if len(runes) > remaining {
			content = string(runes[:remaining])
		}
		ch.ID = fmt.Sprintf("C%d", nextID)
		ch.Content = content
		nextID++
		totalRunes += len([]rune(content))
		chunks = append(chunks, ch)
		return true
	}

	// 1. Read explicitly selected files inside the table's own space.
	seenFiles := make(map[string]struct{})
	for _, fp := range filePaths {
		relPath := strings.TrimLeft(strings.TrimSpace(fp), "/")
		if relPath == "" {
			continue
		}
		if _, dup := seenFiles[relPath]; dup {
			continue
		}
		seenFiles[relPath] = struct{}{}

		title := filepath.Base(relPath)
		if readFile == nil || spaceSlug == "" {
			warnings = append(warnings, fmt.Sprintf("无法读取空间文件 %s（VFS 未就绪）", relPath))
			continue
		}
		rawBytes, fileID, err := readFile(ctx, spaceSlug, relPath)
		if err != nil {
			warnings = append(warnings, fmt.Sprintf("跳过不可读文件 %s：%v", relPath, err))
			continue
		}
		fileURI := fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, relPath)
		if fileID != "" {
			fileURI = fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, fileID)
		}

		// Prefer refined document_chunks (which include real PDF/DOCX/XLSX page numbers & bbox coordinates).
		addedFromDB := 0
		maxPage := 0
		if s != nil && s.pooled != nil {
			qRows, qErr := s.pooled.Query(ctx, `
				SELECT content, source_uri, anchor_meta
				FROM document_chunks
				WHERE space_id = $1::uuid
				  AND source_provider = 'vfs'
				  AND (
					($2 <> '' AND (source_uri LIKE '%' || $2 || '%' OR anchor_meta->>'file_id' = $2))
					OR source_uri LIKE '%' || $3
					OR anchor_meta->>'rel_path' = $3
				  )
				ORDER BY chunk_index ASC
				LIMIT 12
			`, spaceID, fileID, relPath)
			if qErr == nil {
				for qRows.Next() {
					var content, srcURI string
					var anchorRaw []byte
					if qRows.Scan(&content, &srcURI, &anchorRaw) != nil {
						continue
					}
					page, bbox := ParseChunkAnchorMeta(anchorRaw)
					if page > maxPage {
						maxPage = page
					}
					useURI := strings.TrimSpace(srcURI)
					if useURI == "" {
						useURI = fileURI
					}
					if addChunk(AIExtractEvidenceChunk{
						FileID:      fileID,
						RelPath:     relPath,
						SourceTitle: title,
						URI:         useURI,
						Page:        page,
						BBox:        bbox,
						Content:     content,
					}) {
						addedFromDB++
					}
				}
				qRows.Close()
			}
		}

		// Fallback to direct text read if file hasn't been chunked yet and is text-like.
		if addedFromDB == 0 && len(rawBytes) > 0 && isLikelyUTF8Text(rawBytes) {
			segments := SplitTextIntoEvidenceChunks(string(rawBytes), 3200)
			for idx, seg := range segments {
				addChunk(AIExtractEvidenceChunk{
					FileID:      fileID,
					RelPath:     relPath,
					SourceTitle: title,
					URI:         fileURI,
					Page:        idx + 1,
					Content:     seg,
				})
			}
			if maxPage == 0 {
				maxPage = len(segments)
			}
		}

		docs = append(docs, AIExtractSourceDoc{
			FileID:  fileID,
			RelPath: relPath,
			Title:   title,
			URI:     fileURI,
			Pages:   maxPage,
		})
	}

	// 2. Optional KB search strictly scoped to this table's space_id.
	if q := strings.TrimSpace(query); q != "" && searchKB != nil {
		hits, err := searchKB(ctx, spaceID, q, 8)
		if err == nil {
			for _, h := range hits {
				addChunk(h)
			}
		}
	}

	// 3. Optional pasted raw text.
	if txt := strings.TrimSpace(rawText); txt != "" {
		segments := SplitTextIntoEvidenceChunks(txt, 4000)
		pastedURI := fmt.Sprintf("fdb://%s/tables/%s#pasted-text", spaceSlug, tableID)
		for idx, seg := range segments {
			addChunk(AIExtractEvidenceChunk{
				SourceTitle: "粘贴文本",
				URI:         pastedURI,
				Page:        idx + 1,
				Content:     seg,
			})
		}
		docs = append(docs, AIExtractSourceDoc{
			Title: "粘贴文本",
			URI:   pastedURI,
			Pages: len(segments),
		})
	}

	return chunks, docs, warnings
}

// AttachUpsertRecordIDs matches extracted rows against existing active records by matchFieldKey
// (case-insensitive trimmed text equality) and populates RecordID for upsert staging.
func (s *Store) AttachUpsertRecordIDs(ctx context.Context, tws TableWithSchema, matchFieldKey string, rows []BatchRowInput) error {
	matchFieldKey = strings.TrimSpace(matchFieldKey)
	if s == nil || s.pooled == nil || matchFieldKey == "" || len(rows) == 0 {
		return nil
	}
	validField := false
	for _, f := range tws.Fields {
		if f.FieldKey == matchFieldKey {
			validField = true
			break
		}
	}
	if !validField {
		return nil
	}

	qRows, err := s.pooled.Query(ctx, `
		SELECT id::text, fdbase_jsonb_text(data -> $2)
		FROM table_records
		WHERE table_id = $1::uuid AND deleted_at IS NULL
	`, tws.Table.ID, matchFieldKey)
	if err != nil {
		return mapPGError(err)
	}
	defer qRows.Close()

	byVal := make(map[string]string)
	for qRows.Next() {
		var rid string
		var val *string
		if qRows.Scan(&rid, &val) == nil && val != nil {
			if norm := strings.ToLower(strings.TrimSpace(*val)); norm != "" {
				byVal[norm] = rid
			}
		}
	}
	if err := qRows.Err(); err != nil {
		return err
	}

	for i := range rows {
		if rows[i].RecordID != "" {
			continue
		}
		if raw, ok := rows[i].Data[matchFieldKey]; ok && raw != nil {
			norm := strings.ToLower(strings.TrimSpace(fmt.Sprintf("%v", raw)))
			if rid, found := byVal[norm]; found {
				rows[i].RecordID = rid
			}
		}
	}
	return nil
}

// AIExtractTable executes the complete table AI extraction workflow:
// schema field filtering -> evidence collection -> LLM extraction (with deterministic heuristic fallback) ->
// optional upsert key matching -> ProposeUpsertBatch -> durable staging persistence -> sensitive stripping.
func (s *Store) AIExtractTable(ctx context.Context, tableID string, in AIExtractInput) (AIExtractResult, error) {
	if s.pooled == nil {
		return AIExtractResult{}, fmt.Errorf("%w: database pool is nil", ErrInvalid)
	}

	tws, err := s.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return AIExtractResult{}, err
	}

	allowedFields := FilterWritableExtractFields(tws.Fields, in.TargetFields, in.CanViewSensitive)
	if len(allowedFields) == 0 {
		return AIExtractResult{}, fmt.Errorf("%w: table has no writable fields available for extraction", ErrInvalid)
	}

	spaceSlug := s.resolveSpaceSlug(ctx, tws.Table.SpaceID, in.SpaceSlug)

	chunks := make([]AIExtractEvidenceChunk, 0, len(in.Chunks))
	sourceDocs := append([]AIExtractSourceDoc(nil), in.SourceDocuments...)
	totalRunes := 0
	for _, ch := range in.Chunks {
		content := strings.TrimSpace(ch.Content)
		if content == "" || len(chunks) >= MaxAIExtractChunks || totalRunes >= MaxAIExtractContextRunes {
			break
		}
		runes := []rune(content)
		remaining := MaxAIExtractContextRunes - totalRunes
		if len(runes) > remaining {
			content = string(runes[:remaining])
		}
		ch.ID = fmt.Sprintf("C%d", len(chunks)+1)
		ch.Content = content
		totalRunes += len([]rune(content))
		chunks = append(chunks, ch)
	}

	collectedChunks, collectedDocs, collectWarnings := s.CollectAIExtractEvidence(
		ctx,
		tws.Table.SpaceID,
		spaceSlug,
		tws.Table.ID,
		in.FilePaths,
		in.RawText,
		in.Query,
		in.ReadSpaceFile,
		in.SearchKB,
	)
	for _, ch := range collectedChunks {
		if len(chunks) >= MaxAIExtractChunks || totalRunes >= MaxAIExtractContextRunes {
			break
		}
		runes := []rune(ch.Content)
		remaining := MaxAIExtractContextRunes - totalRunes
		if len(runes) > remaining {
			ch.Content = string(runes[:remaining])
		}
		ch.ID = fmt.Sprintf("C%d", len(chunks)+1)
		totalRunes += len([]rune(ch.Content))
		chunks = append(chunks, ch)
	}
	sourceDocs = append(sourceDocs, collectedDocs...)

	if len(chunks) == 0 {
		return AIExtractResult{}, fmt.Errorf("%w: provide at least one space file_path, raw_text, or kb query with readable content", ErrInvalid)
	}

	var (
		extractedRows []BatchRowInput
		extractMode   = AIExtractModeLLM
		warnings      = append([]string{}, collectWarnings...)
	)

	if in.ChatComplete != nil {
		prompt := BuildAIExtractPrompt(tws.Table, allowedFields, chunks, in.Instructions)
		rawResp, llmErr := in.ChatComplete(ctx, prompt)
		if llmErr == nil {
			llmRows, parseErr := ParseLLMExtractResponse(rawResp, allowedFields, chunks)
			if parseErr == nil && len(llmRows) > 0 {
				extractedRows = llmRows
			} else {
				llmErr = parseErr
			}
		}
		if len(extractedRows) == 0 {
			extractMode = AIExtractModeHeuristic
			if llmErr != nil {
				if in.ClassifyLLMError != nil {
					if msg := strings.TrimSpace(in.ClassifyLLMError(llmErr)); msg != "" {
						warnings = append(warnings, msg)
					} else {
						warnings = append(warnings, fmt.Sprintf("模型抽取回退至规则结构化抽取：%v", llmErr))
					}
				} else {
					warnings = append(warnings, fmt.Sprintf("模型抽取回退至规则结构化抽取：%v", llmErr))
				}
			}
		}
	} else {
		extractMode = AIExtractModeHeuristic
		warnings = append(warnings, "模型网关未启用，已使用确定性规则结构化抽取（置信度已标低供审阅）。")
	}

	if len(extractedRows) == 0 {
		extractMode = AIExtractModeHeuristic
		extractedRows = ExtractRowsHeuristic(allowedFields, chunks)
	}
	if len(extractedRows) == 0 {
		return AIExtractResult{}, ErrNoExtractedRecords
	}
	if len(extractedRows) > MaxAIExtractRows {
		extractedRows = extractedRows[:MaxAIExtractRows]
		warnings = append(warnings, fmt.Sprintf("抽取结果已截断至前 %d 行。", MaxAIExtractRows))
	}

	if strings.EqualFold(strings.TrimSpace(in.Mode), "upsert") && strings.TrimSpace(in.MatchFieldKey) != "" {
		_ = s.AttachUpsertRecordIDs(ctx, tws, strings.TrimSpace(in.MatchFieldKey), extractedRows)
	}

	actor := in.Actor
	if strings.TrimSpace(actor.Type) == "" {
		actor.Type = ActorAgent
	}
	prop, err := s.ProposeUpsertBatch(ctx, tws.Table.ID, actor, extractedRows)
	if err != nil {
		return AIExtractResult{}, err
	}

	summaryText := BuildAIExtractSummary(extractMode, sourceDocs, len(extractedRows), in.Instructions)
	createdAt := time.Now().UTC()

	if !in.SkipPersistStaged {
		_ = s.SaveStagedBatch(ctx, StagedBatchRecord{
			ID:          prop.ProposalID,
			TableID:     tws.Table.ID,
			SpaceID:     tws.Table.SpaceID,
			SummaryText: summaryText,
			ExtractMode: extractMode,
			Rows:        extractedRows,
			Proposal:    prop,
			CreatedBy:   strings.TrimSpace(in.CreatedBy),
			CreatedAt:   createdAt,
			ExpiresAt:   createdAt.Add(24 * time.Hour),
		})
	}

	StripSensitiveProposal(tws.Fields, &prop, in.CanViewSensitive)
	rowsOut := prop.Rows
	if rowsOut == nil {
		rowsOut = []ProposedRow{}
	}

	return AIExtractResult{
		BatchID:         prop.ProposalID,
		ProposalID:      prop.ProposalID,
		TableID:         prop.TableID,
		SummaryText:     summaryText,
		Proposal:        prop,
		Summary:         prop.Summary,
		Rows:            rowsOut,
		ExtractedRows:   extractedRows,
		ExceptionCount:  prop.ExceptionCount,
		TotalChanges:    len(rowsOut),
		ExtractMode:     extractMode,
		SourceDocuments: sourceDocs,
		Warnings:        warnings,
		CreatedAt:       createdAt,
	}, nil
}

func (s *Store) resolveSpaceSlug(ctx context.Context, spaceID, fallback string) string {
	if s != nil && s.pooled != nil && strings.TrimSpace(spaceID) != "" {
		var slug string
		if err := s.pooled.QueryRow(ctx, `SELECT slug FROM spaces WHERE id = $1::uuid`, spaceID).Scan(&slug); err == nil && strings.TrimSpace(slug) != "" {
			return strings.TrimSpace(slug)
		}
	}
	return strings.TrimSpace(fallback)
}

// --- Heuristic Extractors & Pure Helpers ---

func extractMarkdownTableRows(fields []Field, ch AIExtractEvidenceChunk) []BatchRowInput {
	lines := strings.Split(ch.Content, "\n")
	var out []BatchRowInput

	for i := 0; i+2 < len(lines); i++ {
		hdrLine := strings.TrimSpace(lines[i])
		sepLine := strings.TrimSpace(lines[i+1])
		if !strings.Contains(hdrLine, "|") || !isMarkdownTableSeparator(sepLine) {
			continue
		}
		headers := splitMarkdownRow(hdrLine)
		if len(headers) == 0 {
			continue
		}
		colFields := matchHeadersToFields(headers, fields)
		matchedAny := false
		for _, f := range colFields {
			if f != nil {
				matchedAny = true
				break
			}
		}
		if !matchedAny {
			continue
		}
		j := i + 2
		for ; j < len(lines); j++ {
			rowLine := strings.TrimSpace(lines[j])
			if rowLine == "" || !strings.Contains(rowLine, "|") {
				break
			}
			cells := splitMarkdownRow(rowLine)
			data := make(map[string]any)
			sources := make(map[string]CellSource)
			for idx, cell := range cells {
				if idx >= len(colFields) || colFields[idx] == nil {
					continue
				}
				val := strings.TrimSpace(cell)
				if val == "" || val == "-" || val == "—" {
					continue
				}
				fld := *colFields[idx]
				if coerced := CoerceExtractedValue(fld, val); coerced != nil {
					data[fld.FieldKey] = coerced
					sources[fld.FieldKey] = NormalizeCellSource(CellSource{
						URI:         ch.URI,
						SourceURI:   ch.URI,
						FileID:      ch.FileID,
						SourceTitle: ch.SourceTitle,
						Page:        ch.Page,
						BBox:        ch.BBox,
						Confidence:  0.76,
						Anchor:      clipExtractText(rowLine, 140),
						Snippet:     clipExtractText(rowLine, 140),
					})
				}
			}
			if len(data) > 0 {
				out = append(out, BatchRowInput{Data: data, CellSources: sources})
			}
		}
		i = j
	}
	return out
}

func extractKeyValueBlockRows(fields []Field, ch AIExtractEvidenceChunk) []BatchRowInput {
	blocks := splitIntoKVBlocks(ch.Content)
	out := make([]BatchRowInput, 0)
	for _, blk := range blocks {
		data := make(map[string]any)
		sources := make(map[string]CellSource)
		for _, line := range strings.Split(blk, "\n") {
			m := reAIKVLine.FindStringSubmatch(line)
			if len(m) != 3 {
				continue
			}
			k := strings.TrimSpace(m[1])
			v := strings.TrimSpace(m[2])
			if k == "" || v == "" {
				continue
			}
			fld := matchSingleHeaderToField(k, fields)
			if fld == nil {
				continue
			}
			if coerced := CoerceExtractedValue(*fld, v); coerced != nil {
				data[fld.FieldKey] = coerced
				sources[fld.FieldKey] = NormalizeCellSource(CellSource{
					URI:         ch.URI,
					SourceURI:   ch.URI,
					FileID:      ch.FileID,
					SourceTitle: ch.SourceTitle,
					Page:        ch.Page,
					BBox:        ch.BBox,
					Confidence:  0.74,
					Anchor:      clipExtractText(line, 140),
					Snippet:     clipExtractText(line, 140),
				})
			}
		}
		if len(data) > 0 {
			out = append(out, BatchRowInput{Data: data, CellSources: sources})
		}
	}
	return out
}

func extractProseFallbackRow(fields []Field, ch AIExtractEvidenceChunk) (BatchRowInput, bool) {
	text := strings.TrimSpace(ch.Content)
	if text == "" {
		return BatchRowInput{}, false
	}
	data := make(map[string]any)
	sources := make(map[string]CellSource)
	snippet := clipExtractText(text, 140)
	makeSrc := func(conf float64, quote string) CellSource {
		if strings.TrimSpace(quote) == "" {
			quote = snippet
		}
		return NormalizeCellSource(CellSource{
			URI:         ch.URI,
			SourceURI:   ch.URI,
			FileID:      ch.FileID,
			SourceTitle: ch.SourceTitle,
			Page:        ch.Page,
			BBox:        ch.BBox,
			Confidence:  conf,
			Anchor:      quote,
			Snippet:     quote,
		})
	}

	firstLine := strings.TrimSpace(strings.Split(text, "\n")[0])
	firstLine = strings.TrimLeft(firstLine, "#-*• ")
	usedText := false

	for _, f := range fields {
		switch f.Type {
		case FieldTypeDate, FieldTypeDateTime:
			if m := reAIDateToken.FindStringSubmatch(text); len(m) == 2 {
				data[f.FieldKey] = m[1]
				sources[f.FieldKey] = makeSrc(0.68, m[0])
			}
		case FieldTypeEmail:
			if m := reAIEmailToken.FindString(text); m != "" {
				data[f.FieldKey] = m
				sources[f.FieldKey] = makeSrc(0.75, m)
			}
		case FieldTypeURL:
			if m := reAIURLToken.FindString(text); m != "" {
				data[f.FieldKey] = m
				sources[f.FieldKey] = makeSrc(0.75, m)
			}
		case FieldTypeCurrency:
			if m := reAICurrencyToken.FindStringSubmatch(text); len(m) == 2 {
				cleaned := strings.ReplaceAll(m[1], ",", "")
				if num, err := strconv.ParseFloat(cleaned, 64); err == nil {
					data[f.FieldKey] = num
					sources[f.FieldKey] = makeSrc(0.65, m[0])
				}
			}
		case FieldTypePercent:
			if m := reAIPercentToken.FindStringSubmatch(text); len(m) == 2 {
				if num, err := strconv.ParseFloat(m[1], 64); err == nil {
					data[f.FieldKey] = num
					sources[f.FieldKey] = makeSrc(0.65, m[0])
				}
			}
		case FieldTypeSingleSelect:
			if val := matchChoiceInText(f.Options, text); val != "" {
				data[f.FieldKey] = val
				sources[f.FieldKey] = makeSrc(0.68, val)
			}
		case FieldTypeText, FieldTypeLongText:
			if !usedText && firstLine != "" {
				data[f.FieldKey] = clipExtractText(firstLine, 160)
				sources[f.FieldKey] = makeSrc(0.62, clipExtractText(firstLine, 120))
				usedText = true
			}
		}
	}
	if len(data) == 0 {
		return BatchRowInput{}, false
	}
	return BatchRowInput{Data: data, CellSources: sources}, true
}

func toIntFromAny(v any) (int, bool) {
	switch n := v.(type) {
	case float64:
		return int(n), true
	case int:
		return n, true
	case int64:
		return int(n), true
	case string:
		i, err := strconv.Atoi(strings.TrimSpace(n))
		return i, err == nil
	default:
		return 0, false
	}
}

func extractFloatSlice(v any) []float64 {
	raw, ok := v.([]any)
	if !ok || len(raw) == 0 {
		return nil
	}
	out := make([]float64, 0, len(raw))
	for _, elem := range raw {
		if f, ok := elem.(float64); ok {
			out = append(out, f)
		}
	}
	return out
}

func isLikelyUTF8Text(b []byte) bool {
	checkLen := len(b)
	if checkLen > 4096 {
		checkLen = 4096
	}
	for i := 0; i < checkLen; i++ {
		if b[i] == 0 {
			return false
		}
	}
	return true
}

func extractJSONObjectFromLLMText(raw string) string {
	s := strings.TrimSpace(raw)
	if idx := strings.Index(s, "```"); idx >= 0 {
		rest := s[idx+3:]
		if nl := strings.IndexByte(rest, '\n'); nl >= 0 {
			rest = rest[nl+1:]
		}
		if end := strings.Index(rest, "```"); end >= 0 {
			s = strings.TrimSpace(rest[:end])
		}
	}
	start := strings.IndexByte(s, '{')
	end := strings.LastIndexByte(s, '}')
	if start >= 0 && end > start {
		return s[start : end+1]
	}
	return ""
}

func extractChoiceValuesSlice(opts map[string]any) []string {
	if opts == nil {
		return nil
	}
	raw, ok := opts["choices"]
	if !ok {
		return nil
	}
	var out []string
	switch list := raw.(type) {
	case []string:
		out = append(out, list...)
	case []any:
		for _, elem := range list {
			switch x := elem.(type) {
			case string:
				if strings.TrimSpace(x) != "" {
					out = append(out, strings.TrimSpace(x))
				}
			case map[string]any:
				if v, ok := x["value"].(string); ok && strings.TrimSpace(v) != "" {
					out = append(out, strings.TrimSpace(v))
				} else if v, ok := x["label"].(string); ok && strings.TrimSpace(v) != "" {
					out = append(out, strings.TrimSpace(v))
				}
			}
		}
	}
	return out
}

func matchChoiceInText(opts map[string]any, text string) string {
	lowerText := strings.ToLower(text)
	if opts == nil {
		return ""
	}
	raw, ok := opts["choices"]
	if !ok {
		return ""
	}
	list, ok := raw.([]any)
	if !ok {
		if sl, ok := raw.([]string); ok {
			for _, c := range sl {
				if c != "" && strings.Contains(lowerText, strings.ToLower(c)) {
					return c
				}
			}
		}
		return ""
	}
	for _, elem := range list {
		switch x := elem.(type) {
		case string:
			if x != "" && strings.Contains(lowerText, strings.ToLower(x)) {
				return x
			}
		case map[string]any:
			val, _ := x["value"].(string)
			lbl, _ := x["label"].(string)
			if val != "" && strings.Contains(lowerText, strings.ToLower(val)) {
				return val
			}
			if lbl != "" && strings.Contains(lowerText, strings.ToLower(lbl)) {
				if val != "" {
					return val
				}
				return lbl
			}
		}
	}
	return ""
}

func isMarkdownTableSeparator(line string) bool {
	trimmed := strings.TrimSpace(strings.Trim(line, "|"))
	if trimmed == "" {
		return false
	}
	for _, part := range strings.Split(trimmed, "|") {
		p := strings.TrimSpace(part)
		if p == "" {
			continue
		}
		p = strings.Trim(p, ":")
		if len(p) < 2 || strings.Trim(p, "-") != "" {
			return false
		}
	}
	return true
}

func splitMarkdownRow(line string) []string {
	trimmed := strings.TrimSpace(line)
	trimmed = strings.TrimPrefix(trimmed, "|")
	trimmed = strings.TrimSuffix(trimmed, "|")
	parts := strings.Split(trimmed, "|")
	for i := range parts {
		parts[i] = strings.TrimSpace(parts[i])
	}
	return parts
}

func splitIntoKVBlocks(txt string) []string {
	var blocks []string
	var cur []string
	flush := func() {
		if len(cur) > 0 {
			blocks = append(blocks, strings.Join(cur, "\n"))
			cur = nil
		}
	}
	for _, line := range strings.Split(txt, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || trimmed == "---" || trimmed == "===" {
			flush()
			continue
		}
		cur = append(cur, line)
	}
	flush()
	return blocks
}

func matchHeadersToFields(headers []string, fields []Field) []*Field {
	out := make([]*Field, len(headers))
	for i, h := range headers {
		out[i] = matchSingleHeaderToField(h, fields)
	}
	return out
}

func matchSingleHeaderToField(header string, fields []Field) *Field {
	h := strings.TrimSpace(header)
	if h == "" {
		return nil
	}
	hl := strings.ToLower(h)
	hNorm := normalizeMatchToken(h)
	for i := range fields {
		f := fields[i]
		if strings.ToLower(f.FieldKey) == hl || strings.ToLower(f.Name) == hl {
			return &fields[i]
		}
	}
	for i := range fields {
		f := fields[i]
		if normalizeMatchToken(f.FieldKey) == hNorm || normalizeMatchToken(f.Name) == hNorm {
			return &fields[i]
		}
	}
	if len([]rune(hNorm)) >= 2 {
		for i := range fields {
			fn := normalizeMatchToken(fields[i].Name)
			if len([]rune(fn)) >= 2 && (strings.Contains(hNorm, fn) || strings.Contains(fn, hNorm)) {
				return &fields[i]
			}
		}
	}
	return nil
}

func clipExtractText(s string, maxRunes int) string {
	s = strings.TrimSpace(strings.Join(strings.Fields(s), " "))
	r := []rune(s)
	if len(r) <= maxRunes {
		return s
	}
	return string(r[:maxRunes]) + "…"
}
