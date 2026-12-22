package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/core/kb"
	"github.com/realchendahuang/fdbase/server/internal/core/tables"
)

const (
	maxAIExtractChunks       = 24
	maxAIExtractContextRunes = 24000
	maxAIExtractRows         = 100
)

type AIExtractSourceDoc struct {
	FileID  string `json:"file_id,omitempty"`
	RelPath string `json:"rel_path,omitempty"`
	Title   string `json:"title,omitempty"`
	URI     string `json:"uri,omitempty"`
	Pages   int    `json:"pages,omitempty"`
}

type AIExtractTableInput struct {
	ID   string `path:"id"`
	Body struct {
		SpaceSlug     string   `json:"space_slug,omitempty"`
		FilePaths     []string `json:"file_paths,omitempty"`
		RawText       string   `json:"raw_text,omitempty"`
		Query         string   `json:"query,omitempty"`
		Instructions  string   `json:"instructions,omitempty"`
		TargetFields  []string `json:"target_fields,omitempty"`
		Mode          string   `json:"mode,omitempty"` // insert | upsert
		MatchFieldKey string   `json:"match_field_key,omitempty"`
		ModelAlias    string   `json:"model_alias,omitempty"`
	}
}

type AIExtractTableOutput struct {
	Body struct {
		BatchID         string                      `json:"batch_id"`
		ProposalID      string                      `json:"proposal_id"`
		TableID         string                      `json:"table_id"`
		SummaryText     string                      `json:"summary_text,omitempty"`
		Summary         tables.BatchProposalSummary `json:"summary"`
		Rows            []tables.ProposedRow        `json:"rows"`
		Items           []tables.ProposedRow        `json:"items"`
		ExceptionCount  int                         `json:"exception_count"`
		TotalChanges    int                         `json:"total_changes"`
		ExtractMode     string                      `json:"extract_mode"`
		SourceDocuments []AIExtractSourceDoc        `json:"source_documents,omitempty"`
		Warnings        []string                    `json:"warnings,omitempty"`
		CreatedAt       time.Time                   `json:"created_at"`
	}
}

type extractEvidenceChunk struct {
	ID          string
	FileID      string
	RelPath     string
	SourceTitle string
	URI         string
	Page        int
	BBox        []float64
	Content     string
}

func registerTableAIRoutes(api huma.API, deps Dependencies, proposals *stagedProposalCache) {
	huma.Register(api, huma.Operation{
		OperationID: "ai-extract-table",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/{id}/ai-extract",
		Summary:     "Extract structured records from space documents or pasted text into a reviewable Staging Diff proposal",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *AIExtractTableInput) (*AIExtractTableOutput, error) {
		if deps.Tables == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "tables service requires PostgreSQL backend")
		}
		tws, err := deps.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, tws.Table.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}

		canSensitive := canViewSensitiveColumns(ctx, deps)
		spaceSlug := resolveTableSpaceSlug(ctx, deps, tws.Table.SpaceID, in.Body.SpaceSlug)

		// Determine writable allowed fields (respecting sensitive column permissions & target_fields filter).
		targetFilter := make(map[string]struct{}, len(in.Body.TargetFields))
		for _, tf := range in.Body.TargetFields {
			if k := strings.TrimSpace(tf); k != "" {
				targetFilter[k] = struct{}{}
			}
		}
		allowedFields := make([]tables.Field, 0, len(tws.Fields))
		for _, f := range tws.Fields {
			if f.Type == tables.FieldTypeAutoNumber || tables.IsComputedFieldType(f.Type) {
				continue
			}
			if f.Sensitive && !canSensitive {
				continue
			}
			if len(targetFilter) > 0 {
				if _, ok := targetFilter[f.FieldKey]; !ok {
					continue
				}
			}
			allowedFields = append(allowedFields, f)
		}
		if len(allowedFields) == 0 {
			return nil, huma.NewError(http.StatusBadRequest, "table has no writable fields available for extraction")
		}

		// Collect verified evidence strictly within tws.Table.SpaceID.
		chunks, sourceDocs, collectWarnings := collectAIExtractEvidence(
			ctx,
			deps,
			tws.Table.SpaceID,
			spaceSlug,
			tws.Table.ID,
			in.Body.FilePaths,
			in.Body.RawText,
			in.Body.Query,
		)
		if len(chunks) == 0 {
			return nil, huma.NewError(http.StatusBadRequest, "provide at least one space file_path, raw_text, or kb query with readable content")
		}

		var (
			extractedRows []tables.BatchRowInput
			extractMode   = "llm"
			warnings      = append([]string{}, collectWarnings...)
		)

		// Primary path: Gateway LLM extraction (strictly enforces space.model_policy).
		if deps.Gateway != nil {
			llmRows, llmErr := extractRowsWithGatewayLLM(
				ctx,
				deps,
				tws.Table,
				allowedFields,
				chunks,
				in.Body.Instructions,
				in.Body.ModelAlias,
			)
			if llmErr == nil && len(llmRows) > 0 {
				extractedRows = llmRows
			} else {
				extractMode = "heuristic_fallback"
				if llmErr != nil {
					if errors.Is(llmErr, gateway.ErrNoUsableModel) || errors.Is(llmErr, gateway.ErrModelNotFound) {
						warnings = append(warnings, "未配置可用上游大模型，已自动切换为确定性规则结构化抽取（置信度已标低供审阅）。")
					} else {
						warnings = append(warnings, fmt.Sprintf("模型抽取回退至规则结构化抽取：%v", llmErr))
					}
				}
			}
		} else {
			extractMode = "heuristic_fallback"
			warnings = append(warnings, "模型网关未启用，已使用确定性规则结构化抽取（置信度已标低供审阅）。")
		}

		if len(extractedRows) == 0 {
			extractMode = "heuristic_fallback"
			extractedRows = extractRowsHeuristic(allowedFields, chunks)
		}
		if len(extractedRows) == 0 {
			return nil, huma.NewError(http.StatusUnprocessableEntity, "no structured records could be extracted from the provided sources")
		}
		if len(extractedRows) > maxAIExtractRows {
			extractedRows = extractedRows[:maxAIExtractRows]
			warnings = append(warnings, fmt.Sprintf("抽取结果已截断至前 %d 行。", maxAIExtractRows))
		}

		// Optional upsert matching against existing records by match_field_key.
		if strings.EqualFold(strings.TrimSpace(in.Body.Mode), "upsert") && strings.TrimSpace(in.Body.MatchFieldKey) != "" {
			attachUpsertRecordIDs(ctx, deps, tws, strings.TrimSpace(in.Body.MatchFieldKey), extractedRows)
		}

		actor := currentTableActor(ctx)
		actor.Type = tables.ActorAgent
		prop, err := deps.Tables.ProposeUpsertBatch(ctx, tws.Table.ID, actor, extractedRows)
		if err != nil {
			return nil, mapErr(err)
		}

		summaryText := buildAIExtractSummary(extractMode, sourceDocs, len(extractedRows), in.Body.Instructions)
		createdAt := time.Now().UTC()
		persistStagedProposal(ctx, deps, proposals, tws.Table, prop, extractedRows, summaryText, extractMode, currentUserID(ctx))

		tables.StripSensitiveProposal(tws.Fields, &prop, canSensitive)
		rowsOut := prop.Rows
		if rowsOut == nil {
			rowsOut = []tables.ProposedRow{}
		}

		out := &AIExtractTableOutput{}
		out.Body.BatchID = prop.ProposalID
		out.Body.ProposalID = prop.ProposalID
		out.Body.TableID = prop.TableID
		out.Body.SummaryText = summaryText
		out.Body.Summary = prop.Summary
		out.Body.Rows = rowsOut
		out.Body.Items = rowsOut
		out.Body.ExceptionCount = prop.ExceptionCount
		out.Body.TotalChanges = len(rowsOut)
		out.Body.ExtractMode = extractMode
		out.Body.SourceDocuments = sourceDocs
		out.Body.Warnings = warnings
		out.Body.CreatedAt = createdAt
		return out, nil
	})
}

func resolveTableSpaceSlug(ctx context.Context, deps Dependencies, spaceID, fallback string) string {
	if deps.DBPool != nil && strings.TrimSpace(spaceID) != "" {
		var slug string
		if err := deps.DBPool.QueryRow(ctx, `SELECT slug FROM spaces WHERE id = $1::uuid`, spaceID).Scan(&slug); err == nil && strings.TrimSpace(slug) != "" {
			return strings.TrimSpace(slug)
		}
	}
	if deps.Store != nil && strings.TrimSpace(fallback) != "" {
		if sp, err := deps.Store.GetSpaceBySlug(ctx, strings.TrimSpace(fallback)); err == nil && sp.ID == spaceID {
			return sp.Slug
		}
	}
	return strings.TrimSpace(fallback)
}

func collectAIExtractEvidence(
	ctx context.Context,
	deps Dependencies,
	spaceID, spaceSlug, tableID string,
	filePaths []string,
	rawText, query string,
) ([]extractEvidenceChunk, []AIExtractSourceDoc, []string) {
	chunks := make([]extractEvidenceChunk, 0)
	docs := make([]AIExtractSourceDoc, 0)
	warnings := make([]string, 0)
	totalRunes := 0
	nextID := 1

	addChunk := func(ch extractEvidenceChunk) bool {
		content := strings.TrimSpace(ch.Content)
		if content == "" || len(chunks) >= maxAIExtractChunks || totalRunes >= maxAIExtractContextRunes {
			return false
		}
		runes := []rune(content)
		remaining := maxAIExtractContextRunes - totalRunes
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
		if deps.KBVFS == nil || spaceSlug == "" {
			warnings = append(warnings, fmt.Sprintf("无法读取空间文件 %s（VFS 未就绪）", relPath))
			continue
		}
		rawBytes, meta, err := deps.KBVFS.ReadFile(ctx, spaceSlug, relPath)
		if err != nil {
			warnings = append(warnings, fmt.Sprintf("跳过不可读文件 %s：%v", relPath, err))
			continue
		}
		fileID := ""
		if meta != nil {
			fileID = meta.ID
		}
		fileURI := fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, relPath)
		if fileID != "" {
			fileURI = fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, fileID)
		}

		// Prefer refined document_chunks (which include real PDF/DOCX/XLSX page numbers & bbox coordinates).
		addedFromDB := 0
		maxPage := 0
		if deps.DBPool != nil {
			qRows, qErr := deps.DBPool.Query(ctx, `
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
					page, bbox := parseChunkAnchorMeta(anchorRaw)
					if page > maxPage {
						maxPage = page
					}
					useURI := strings.TrimSpace(srcURI)
					if useURI == "" {
						useURI = fileURI
					}
					if addChunk(extractEvidenceChunk{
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
			segments := splitTextIntoEvidenceChunks(string(rawBytes), 3200)
			for idx, seg := range segments {
				addChunk(extractEvidenceChunk{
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
	if q := strings.TrimSpace(query); q != "" && deps.KBSearch != nil {
		hits, err := deps.KBSearch.Search(ctx, kb.SearchInput{
			AllowedSpaceIDs: []string{spaceID},
			Query:           q,
			TopK:            8,
		})
		if err == nil {
			for _, h := range hits {
				page, bbox := 0, []float64(nil)
				if h.AnchorMeta != nil {
					if p, ok := toIntFromAny(h.AnchorMeta["page"]); ok {
						page = p
					}
					bbox = extractFloatSlice(h.AnchorMeta["bbox"])
				}
				fileID, _ := h.AnchorMeta["file_id"].(string)
				relPath, _ := h.AnchorMeta["rel_path"].(string)
				title := filepath.Base(relPath)
				if title == "" || title == "." {
					title = filepath.Base(h.SourceURI)
				}
				addChunk(extractEvidenceChunk{
					FileID:      strings.TrimSpace(fileID),
					RelPath:     strings.TrimSpace(relPath),
					SourceTitle: title,
					URI:         h.SourceURI,
					Page:        page,
					BBox:        bbox,
					Content:     h.Snippet,
				})
			}
		}
	}

	// 3. Optional pasted raw text.
	if txt := strings.TrimSpace(rawText); txt != "" {
		segments := splitTextIntoEvidenceChunks(txt, 4000)
		pastedURI := fmt.Sprintf("fdb://%s/tables/%s#pasted-text", spaceSlug, tableID)
		for idx, seg := range segments {
			addChunk(extractEvidenceChunk{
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

func extractRowsWithGatewayLLM(
	ctx context.Context,
	deps Dependencies,
	tbl tables.Table,
	fields []tables.Field,
	chunks []extractEvidenceChunk,
	instructions string,
	modelAlias string,
) ([]tables.BatchRowInput, error) {
	client := gateway.NewClient(deps.Gateway)
	alias := strings.TrimSpace(modelAlias)
	if alias == "" {
		alias = "default"
	}

	// Build concise schema specification for the LLM.
	type fieldSpec struct {
		FieldKey string   `json:"field_key"`
		Name     string   `json:"name"`
		Type     string   `json:"type"`
		Choices  []string `json:"choices,omitempty"`
		Currency string   `json:"currency,omitempty"`
		Required bool     `json:"required,omitempty"`
	}
	specs := make([]fieldSpec, 0, len(fields))
	fieldByKey := make(map[string]tables.Field, len(fields))
	for _, f := range fields {
		fieldByKey[f.FieldKey] = f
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
	chunkByID := make(map[string]extractEvidenceChunk, len(chunks))
	for _, ch := range chunks {
		chunkByID[ch.ID] = ch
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

	temp := 0.1
	resp, err := client.ChatCompletion(ctx, gateway.ChatRequest{
		OrgID:       currentOrgID(ctx),
		SpaceID:     tbl.SpaceID,
		UserID:      currentUserID(ctx),
		ModelAlias:  alias,
		Temperature: &temp,
		MaxTokens:   4096,
		Source:      "table_ai_extract",
		Messages: []gateway.ChatMessage{
			{Role: "system", Content: sysPrompt},
			{Role: "user", Content: userPrompt.String()},
		},
	})
	if err != nil {
		return nil, err
	}

	rawJSON := extractJSONObjectFromLLMText(resp.Content)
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

	defaultChunk := chunks[0]
	out := make([]tables.BatchRowInput, 0, len(parsed.Rows))
	for _, r := range parsed.Rows {
		cleanData := make(map[string]any)
		cleanSources := make(map[string]tables.CellSource)
		for k, v := range r.Data {
			fld, ok := fieldByKey[k]
			if !ok || v == nil {
				continue
			}
			coerced := coerceExtractedValue(fld, v)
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
			cleanSources[fld.FieldKey] = tables.NormalizeCellSource(tables.CellSource{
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
		out = append(out, tables.BatchRowInput{
			Data:        cleanData,
			CellSources: cleanSources,
		})
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("no valid rows matched target table schema")
	}
	return out, nil
}

// extractRowsHeuristic provides deterministic, zero-API-key structured extraction from
// Markdown tables, Key:Value blocks, and free text so the full AI-extract -> Diff Review -> Commit
// flow works reliably even without an upstream LLM key.
func extractRowsHeuristic(fields []tables.Field, chunks []extractEvidenceChunk) []tables.BatchRowInput {
	out := make([]tables.BatchRowInput, 0)

	// Strategy 1: Parse Markdown tables inside chunks.
	for _, ch := range chunks {
		mdRows := extractMarkdownTableRows(fields, ch)
		out = append(out, mdRows...)
	}
	if len(out) > 0 {
		return out
	}

	// Strategy 2: Parse Key:Value blocks separated by blank lines or '---'.
	for _, ch := range chunks {
		kvRows := extractKeyValueBlockRows(fields, ch)
		out = append(out, kvRows...)
	}
	if len(out) > 0 {
		return out
	}

	// Strategy 3: Regex-assisted extraction from prose paragraphs (one candidate row per non-empty chunk).
	for _, ch := range chunks {
		if row, ok := extractProseFallbackRow(fields, ch); ok {
			out = append(out, row)
		}
	}
	return out
}

func extractMarkdownTableRows(fields []tables.Field, ch extractEvidenceChunk) []tables.BatchRowInput {
	lines := strings.Split(ch.Content, "\n")
	var out []tables.BatchRowInput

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
			sources := make(map[string]tables.CellSource)
			for idx, cell := range cells {
				if idx >= len(colFields) || colFields[idx] == nil {
					continue
				}
				val := strings.TrimSpace(cell)
				if val == "" || val == "-" || val == "—" {
					continue
				}
				fld := *colFields[idx]
				if coerced := coerceExtractedValue(fld, val); coerced != nil {
					data[fld.FieldKey] = coerced
					sources[fld.FieldKey] = tables.NormalizeCellSource(tables.CellSource{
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
				out = append(out, tables.BatchRowInput{Data: data, CellSources: sources})
			}
		}
		i = j
	}
	return out
}

var (
	reKVLine        = regexp.MustCompile(`^\s*(?:[-*•]\s*)?([^:：]{1,40})\s*[:：]\s*(.+?)\s*$`)
	reDateToken     = regexp.MustCompile(`\b(20[0-9]{2}-[0-9]{2}-[0-9]{2})\b`)
	reEmailToken    = regexp.MustCompile(`[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}`)
	reURLToken      = regexp.MustCompile(`https?://[^\s<>"'\)\]]+`)
	reCurrencyToken = regexp.MustCompile(`(?i)(?:USD|CNY|RMB|EUR|GBP|\$|¥|￥|€|£)\s*([0-9][0-9,]*(?:\.[0-9]+)?)`)
	rePercentToken  = regexp.MustCompile(`([0-9]+(?:\.[0-9]+)?)\s*%`)
)

func extractKeyValueBlockRows(fields []tables.Field, ch extractEvidenceChunk) []tables.BatchRowInput {
	blocks := splitIntoKVBlocks(ch.Content)
	out := make([]tables.BatchRowInput, 0)
	for _, blk := range blocks {
		data := make(map[string]any)
		sources := make(map[string]tables.CellSource)
		for _, line := range strings.Split(blk, "\n") {
			m := reKVLine.FindStringSubmatch(line)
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
			if coerced := coerceExtractedValue(*fld, v); coerced != nil {
				data[fld.FieldKey] = coerced
				sources[fld.FieldKey] = tables.NormalizeCellSource(tables.CellSource{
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
			out = append(out, tables.BatchRowInput{Data: data, CellSources: sources})
		}
	}
	return out
}

func extractProseFallbackRow(fields []tables.Field, ch extractEvidenceChunk) (tables.BatchRowInput, bool) {
	text := strings.TrimSpace(ch.Content)
	if text == "" {
		return tables.BatchRowInput{}, false
	}
	data := make(map[string]any)
	sources := make(map[string]tables.CellSource)
	snippet := clipExtractText(text, 140)
	makeSrc := func(conf float64, quote string) tables.CellSource {
		if strings.TrimSpace(quote) == "" {
			quote = snippet
		}
		return tables.NormalizeCellSource(tables.CellSource{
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
		case tables.FieldTypeDate, tables.FieldTypeDateTime:
			if m := reDateToken.FindStringSubmatch(text); len(m) == 2 {
				data[f.FieldKey] = m[1]
				sources[f.FieldKey] = makeSrc(0.68, m[0])
			}
		case tables.FieldTypeEmail:
			if m := reEmailToken.FindString(text); m != "" {
				data[f.FieldKey] = m
				sources[f.FieldKey] = makeSrc(0.75, m)
			}
		case tables.FieldTypeURL:
			if m := reURLToken.FindString(text); m != "" {
				data[f.FieldKey] = m
				sources[f.FieldKey] = makeSrc(0.75, m)
			}
		case tables.FieldTypeCurrency:
			if m := reCurrencyToken.FindStringSubmatch(text); len(m) == 2 {
				cleaned := strings.ReplaceAll(m[1], ",", "")
				if num, err := strconv.ParseFloat(cleaned, 64); err == nil {
					data[f.FieldKey] = num
					sources[f.FieldKey] = makeSrc(0.65, m[0])
				}
			}
		case tables.FieldTypePercent:
			if m := rePercentToken.FindStringSubmatch(text); len(m) == 2 {
				if num, err := strconv.ParseFloat(m[1], 64); err == nil {
					data[f.FieldKey] = num
					sources[f.FieldKey] = makeSrc(0.65, m[0])
				}
			}
		case tables.FieldTypeSingleSelect:
			if val := matchChoiceInText(f.Options, text); val != "" {
				data[f.FieldKey] = val
				sources[f.FieldKey] = makeSrc(0.68, val)
			}
		case tables.FieldTypeText, tables.FieldTypeLongText:
			if !usedText && firstLine != "" {
				data[f.FieldKey] = clipExtractText(firstLine, 160)
				sources[f.FieldKey] = makeSrc(0.62, clipExtractText(firstLine, 120))
				usedText = true
			}
		}
	}
	if len(data) == 0 {
		return tables.BatchRowInput{}, false
	}
	return tables.BatchRowInput{Data: data, CellSources: sources}, true
}

func attachUpsertRecordIDs(ctx context.Context, deps Dependencies, tws tables.TableWithSchema, matchFieldKey string, rows []tables.BatchRowInput) {
	if deps.DBPool == nil || matchFieldKey == "" {
		return
	}
	validField := false
	for _, f := range tws.Fields {
		if f.FieldKey == matchFieldKey {
			validField = true
			break
		}
	}
	if !validField {
		return
	}
	qRows, err := deps.DBPool.Query(ctx, `
		SELECT id::text, fdbase_jsonb_text(data -> $2)
		FROM table_records
		WHERE table_id = $1::uuid AND deleted_at IS NULL
	`, tws.Table.ID, matchFieldKey)
	if err != nil {
		return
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
}

func buildAIExtractSummary(mode string, docs []AIExtractSourceDoc, rowCount int, instructions string) string {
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
	if mode == "heuristic_fallback" {
		prefix = "规则结构化抽表"
	}
	summary := fmt.Sprintf("%s · 从 %s 抽取 %d 条候选记录", prefix, sourceLabel, rowCount)
	if inst := strings.TrimSpace(instructions); inst != "" {
		summary += "（" + clipExtractText(inst, 40) + "）"
	}
	return summary
}

// --- Small Pure Helpers ---

func parseChunkAnchorMeta(raw []byte) (int, []float64) {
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

func splitTextIntoEvidenceChunks(txt string, maxRunes int) []string {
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

func coerceExtractedValue(f tables.Field, raw any) any {
	if raw == nil {
		return nil
	}
	switch f.Type {
	case tables.FieldTypeNumber, tables.FieldTypeCurrency, tables.FieldTypePercent:
		switch v := raw.(type) {
		case float64, int, int64:
			return v
		case map[string]any:
			if amt, ok := v["amount"]; ok {
				return coerceExtractedValue(f, amt)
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
	case tables.FieldTypeCheckbox:
		if b, ok := raw.(bool); ok {
			return b
		}
		switch strings.ToLower(strings.TrimSpace(fmt.Sprintf("%v", raw))) {
		case "true", "1", "yes", "y", "是", "✓":
			return true
		case "false", "0", "no", "n", "否":
			return false
		default:
			return nil
		}
	case tables.FieldTypeMultiSelect:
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
	case tables.FieldTypeSingleSelect:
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

func normalizeTokenForMatch(s string) string {
	s = strings.ToLower(strings.TrimSpace(s))
	return strings.NewReplacer("_", "", "-", "", " ", "", "/", "", "(", "", ")", "", "（", "", "）", "").Replace(s)
}

func matchHeadersToFields(headers []string, fields []tables.Field) []*tables.Field {
	out := make([]*tables.Field, len(headers))
	for i, h := range headers {
		out[i] = matchSingleHeaderToField(h, fields)
	}
	return out
}

func matchSingleHeaderToField(header string, fields []tables.Field) *tables.Field {
	h := strings.TrimSpace(header)
	if h == "" {
		return nil
	}
	hl := strings.ToLower(h)
	hNorm := normalizeTokenForMatch(h)
	for i := range fields {
		f := fields[i]
		if strings.ToLower(f.FieldKey) == hl || strings.ToLower(f.Name) == hl {
			return &fields[i]
		}
	}
	for i := range fields {
		f := fields[i]
		if normalizeTokenForMatch(f.FieldKey) == hNorm || normalizeTokenForMatch(f.Name) == hNorm {
			return &fields[i]
		}
	}
	if len([]rune(hNorm)) >= 2 {
		for i := range fields {
			fn := normalizeTokenForMatch(fields[i].Name)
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
