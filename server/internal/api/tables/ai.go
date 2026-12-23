package tables

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	coretables "github.com/realchendahuang/fdbase/server/internal/modules/tables"
)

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
		BatchID         string                          `json:"batch_id"`
		ProposalID      string                          `json:"proposal_id"`
		TableID         string                          `json:"table_id"`
		SummaryText     string                          `json:"summary_text,omitempty"`
		Summary         coretables.BatchProposalSummary `json:"summary"`
		Rows            []coretables.ProposedRow        `json:"rows"`
		Items           []coretables.ProposedRow        `json:"items"`
		ExceptionCount  int                             `json:"exception_count"`
		TotalChanges    int                             `json:"total_changes"`
		ExtractMode     string                          `json:"extract_mode"`
		SourceDocuments []coretables.AIExtractSourceDoc `json:"source_documents,omitempty"`
		Warnings        []string                        `json:"warnings,omitempty"`
		CreatedAt       time.Time                       `json:"created_at"`
	}
}

func (h *Handler) registerAIRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "ai-extract-table",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/{id}/ai-extract",
		Summary:     "Extract structured records from space documents or pasted text into a reviewable Staging Diff proposal",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *AIExtractTableInput) (*AIExtractTableOutput, error) {
		if h.Tables == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "tables service requires PostgreSQL backend")
		}
		tws, err := h.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, tws.Table.SpaceID, auth.PermWrite); err != nil {
			return nil, err
		}

		canSensitive := httpx.CanViewSensitiveColumns(ctx, h.Auth)
		actor := httpx.CurrentTableActor(ctx)
		actor.Type = coretables.ActorAgent

		extractIn := coretables.AIExtractInput{
			SpaceSlug:        strings.TrimSpace(in.Body.SpaceSlug),
			FilePaths:        in.Body.FilePaths,
			RawText:          in.Body.RawText,
			Query:            in.Body.Query,
			Instructions:     in.Body.Instructions,
			TargetFields:     in.Body.TargetFields,
			Mode:             in.Body.Mode,
			MatchFieldKey:    in.Body.MatchFieldKey,
			CanViewSensitive: canSensitive,
			Actor:            actor,
			CreatedBy:        httpx.CurrentUserID(ctx),
		}

		if h.KBVFS != nil {
			extractIn.ReadSpaceFile = func(rCtx context.Context, spaceSlug, relPath string) ([]byte, string, error) {
				raw, sf, rErr := h.KBVFS.ReadFile(rCtx, spaceSlug, relPath)
				if rErr != nil {
					return nil, "", rErr
				}
				fileID := ""
				if sf != nil {
					fileID = sf.ID
				}
				return raw, fileID, nil
			}
		}

		if h.KBSearch != nil {
			extractIn.SearchKB = func(sCtx context.Context, spaceID, query string, topK int) ([]coretables.AIExtractEvidenceChunk, error) {
				hits, sErr := h.KBSearch.Search(sCtx, kb.SearchInput{
					AllowedSpaceIDs: []string{spaceID},
					Query:           query,
					TopK:            topK,
				})
				if sErr != nil {
					return nil, sErr
				}
				out := make([]coretables.AIExtractEvidenceChunk, 0, len(hits))
				for _, hit := range hits {
					var anchorRaw []byte
					if hit.AnchorMeta != nil {
						anchorRaw, _ = json.Marshal(hit.AnchorMeta)
					}
					page, bbox := coretables.ParseChunkAnchorMeta(anchorRaw)
					fileID, _ := hit.AnchorMeta["file_id"].(string)
					relPath, _ := hit.AnchorMeta["rel_path"].(string)
					title := hit.HeadingPath
					if title == "" {
						title = relPath
					}
					if title == "" {
						title = hit.SourceURI
					}
					out = append(out, coretables.AIExtractEvidenceChunk{
						FileID:      fileID,
						RelPath:     relPath,
						SourceTitle: title,
						URI:         hit.SourceURI,
						Page:        page,
						BBox:        bbox,
						Content:     hit.Snippet,
					})
				}
				return out, nil
			}
		}

		if h.Gateway != nil {
			gwClient := gateway.NewClient(h.Gateway)
			orgID := httpx.CurrentOrgID(ctx)
			userID := httpx.CurrentUserID(ctx)
			modelAlias := strings.TrimSpace(in.Body.ModelAlias)
			if modelAlias == "" {
				modelAlias = "default"
			}
			extractIn.ChatComplete = func(cCtx context.Context, prompt coretables.AIExtractPrompt) (string, error) {
				reqCtx, cancel := context.WithTimeout(cCtx, 45*time.Second)
				defer cancel()
				temp := 0.1
				resp, cErr := gwClient.ChatCompletion(reqCtx, gateway.ChatRequest{
					OrgID:       orgID,
					SpaceID:     tws.Table.SpaceID,
					UserID:      userID,
					ModelAlias:  modelAlias,
					Temperature: &temp,
					MaxTokens:   4096,
					Source:      "table_ai_extract",
					Messages: []gateway.ChatMessage{
						{Role: "system", Content: prompt.System},
						{Role: "user", Content: prompt.User},
					},
				})
				if cErr != nil {
					return "", cErr
				}
				return resp.Content, nil
			}
			extractIn.ClassifyLLMError = func(llmErr error) string {
				if errors.Is(llmErr, gateway.ErrNoUsableModel) || errors.Is(llmErr, gateway.ErrModelNotFound) {
					return "未配置可用上游大模型，已自动切换为确定性规则结构化抽取（置信度已标低供审阅）。"
				}
				return fmt.Sprintf("模型抽取回退至规则结构化抽取：%v", llmErr)
			}
		}

		res, err := h.Tables.AIExtractTable(ctx, tws.Table.ID, extractIn)
		if err != nil {
			if errors.Is(err, coretables.ErrNoExtractedRecords) {
				return nil, httpx.NewCodedError(http.StatusUnprocessableEntity, "INVALID_INPUT", err.Error())
			}
			return nil, httpx.MapErr(err)
		}

		out := &AIExtractTableOutput{}
		out.Body.BatchID = res.BatchID
		out.Body.ProposalID = res.ProposalID
		out.Body.TableID = res.TableID
		out.Body.SummaryText = res.SummaryText
		out.Body.Summary = res.Summary
		out.Body.Rows = res.Rows
		out.Body.Items = res.Rows
		out.Body.ExceptionCount = res.ExceptionCount
		out.Body.TotalChanges = res.TotalChanges
		out.Body.ExtractMode = res.ExtractMode
		out.Body.SourceDocuments = res.SourceDocuments
		out.Body.Warnings = res.Warnings
		out.Body.CreatedAt = res.CreatedAt
		return out, nil
	})
}
