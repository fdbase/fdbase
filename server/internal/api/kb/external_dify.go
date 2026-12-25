package kb

import (
	"context"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	modkb "github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/storage"
)

// Dify External Knowledge API standard error codes.
const (
	DifyErrInvalidAuthHeader = 1001
	DifyErrAuthFailed        = 1002
	DifyErrKnowledgeNotFound = 2001
)

type difyExternalError struct {
	status    int
	ErrorCode int    `json:"error_code"`
	ErrorMsg  string `json:"error_msg"`
}

func (e *difyExternalError) Error() string {
	return e.ErrorMsg
}

func (e *difyExternalError) GetStatus() int {
	return e.status
}

func newDifyExternalError(status, code int, msg string) error {
	return &difyExternalError{
		status:    status,
		ErrorCode: code,
		ErrorMsg:  msg,
	}
}

// DifyRetrievalSetting mirrors Dify External Knowledge API `retrieval_setting`.
type DifyRetrievalSetting struct {
	TopK           int     `json:"top_k,omitempty"`
	ScoreThreshold float64 `json:"score_threshold,omitempty"`
}

// DifyMetadataConditionItem defines a single metadata filter clause.
type DifyMetadataConditionItem struct {
	Name               []string `json:"name"`
	ComparisonOperator string   `json:"comparison_operator"`
	Value              any      `json:"value,omitempty"`
}

// DifyMetadataCondition defines optional metadata filtering criteria.
type DifyMetadataCondition struct {
	LogicalOperator string                      `json:"logical_operator,omitempty"` // "and" | "or"
	Conditions      []DifyMetadataConditionItem `json:"conditions,omitempty"`
}

// DifyExternalRetrievalInput models POST /api/v1/kb/external/dify/retrieval.
type DifyExternalRetrievalInput struct {
	Authorization string `header:"Authorization"`
	Body          struct {
		KnowledgeID       string                 `json:"knowledge_id"`
		Query             string                 `json:"query"`
		RetrievalSetting  *DifyRetrievalSetting  `json:"retrieval_setting,omitempty"`
		MetadataCondition *DifyMetadataCondition `json:"metadata_condition,omitempty"`
	}
}

// DifyExternalRetrievalRecord is a single Dify-compatible knowledge chunk record.
type DifyExternalRetrievalRecord struct {
	Content  string         `json:"content"`
	Score    float64        `json:"score"`
	Title    string         `json:"title"`
	Metadata map[string]any `json:"metadata"`
}

// DifyExternalRetrievalOutput models the Dify External Knowledge `/retrieval` response.
type DifyExternalRetrievalOutput struct {
	Body struct {
		Records []DifyExternalRetrievalRecord `json:"records"`
	}
}

var _ httpx.PublicRouteDeclarer = (*Handler)(nil)

// PublicRoutes bypasses the generic apiAuthGate for Dify External Knowledge `/retrieval`
// so the endpoint can enforce strict Bearer PAT authentication, read-only KB PAT scopes
// (`kb:read`/`read`/`spaces:read`), and Dify-standard error codes (1001/1002/2001).
func (h *Handler) PublicRoutes() []httpx.PublicRoute {
	return []httpx.PublicRoute{
		{Method: http.MethodPost, Path: "/api/v1/kb/external/dify/retrieval"},
	}
}

func hasDifyKBReadScope(p auth.Principal) bool {
	if len(p.Scopes) == 0 {
		return true
	}
	isDesktop := p.IsDesktopToken()
	for _, raw := range p.Scopes {
		switch strings.TrimSpace(raw) {
		case "*", "read", "write", "cli", "kb:read", "spaces:read":
			return true
		case "desktop":
			if isDesktop {
				return true
			}
		}
	}
	return false
}

func (h *Handler) registerExternalDifyRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "dify-external-knowledge-retrieval",
		Method:      http.MethodPost,
		Path:        "/api/v1/kb/external/dify/retrieval",
		Summary:     "Dify External Knowledge API compatible retrieval endpoint with Space Read ACL enforcement",
		Tags:        []string{"KB"},
	}, func(ctx context.Context, in *DifyExternalRetrievalInput) (*DifyExternalRetrievalOutput, error) {
		// 1. Strictly require Authorization: Bearer <api-key> (Dify code 1001); never trust/fallback to session cookies.
		rawAuth := strings.TrimSpace(in.Authorization)
		if rawAuth != "" {
			if len(rawAuth) < 7 || !strings.EqualFold(rawAuth[:7], "Bearer ") || strings.TrimSpace(rawAuth[7:]) == "" {
				return nil, newDifyExternalError(
					http.StatusForbidden,
					DifyErrInvalidAuthHeader,
					"Invalid Authorization header format. Expected 'Bearer <api-key>' format.",
				)
			}
		}

		if h.Auth != nil {
			if rawAuth == "" {
				return nil, newDifyExternalError(
					http.StatusForbidden,
					DifyErrInvalidAuthHeader,
					"Invalid Authorization header format. Expected 'Bearer <api-key>' format.",
				)
			}
			bearer := strings.TrimSpace(rawAuth[7:])
			p, err := h.Auth.AuthenticateAPIToken(ctx, bearer)
			if err != nil || p.User.MustChangePassword || !hasDifyKBReadScope(p) {
				return nil, newDifyExternalError(http.StatusForbidden, DifyErrAuthFailed, "Authorization failed")
			}
			ctx = auth.WithPrincipal(ctx, p)
		}

		knowledgeID := strings.TrimSpace(in.Body.KnowledgeID)
		if knowledgeID == "" {
			return nil, newDifyExternalError(http.StatusNotFound, DifyErrKnowledgeNotFound, "The knowledge does not exist")
		}
		if h.Store == nil {
			return nil, newDifyExternalError(http.StatusNotFound, DifyErrKnowledgeNotFound, "The knowledge does not exist")
		}

		orgID := httpx.CurrentOrgID(ctx)
		sp, found, err := h.resolveDifyKnowledgeSpace(ctx, orgID, knowledgeID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if !found {
			return nil, newDifyExternalError(http.StatusNotFound, DifyErrKnowledgeNotFound, "The knowledge does not exist")
		}

		// 2. Enforce strict Space Read ACL (DECISIONS #20 zero unauthorized disclosure).
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, newDifyExternalError(http.StatusForbidden, DifyErrAuthFailed, "Authorization failed")
		}

		out := &DifyExternalRetrievalOutput{}
		out.Body.Records = []DifyExternalRetrievalRecord{}
		if h.KBSearch == nil {
			return out, nil
		}

		q := strings.TrimSpace(in.Body.Query)
		topK := 5
		var scoreThreshold float64
		if in.Body.RetrievalSetting != nil {
			if in.Body.RetrievalSetting.TopK > 0 {
				topK = in.Body.RetrievalSetting.TopK
			}
			if in.Body.RetrievalSetting.ScoreThreshold > 0 {
				scoreThreshold = in.Body.RetrievalSetting.ScoreThreshold
			}
		}
		if topK > 50 {
			topK = 50
		}

		searchIn := modkb.SearchInput{
			AllowedSpaceIDs: []string{sp.ID},
			Query:           q,
			TopK:            topK,
		}
		if emb := h.queryEmbedder(); emb != nil && q != "" {
			if vec, model, dim, ok := emb.EmbedQuery(ctx, orgID, sp.ID, q); ok {
				searchIn.QueryEmbedding = vec
				searchIn.EmbeddingModel = model
				searchIn.EmbeddingDim = dim
			}
		}

		hits, err := h.KBSearch.Search(ctx, searchIn)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		// File-level ACL / governance fail-closed filtering (DECISIONS #20).
		hits = h.filterSearchHitsForCaller(ctx, hits)

		records := make([]DifyExternalRetrievalRecord, 0, len(hits))
		for _, hit := range hits {
			if scoreThreshold > 0 && hit.Score < scoreThreshold {
				continue
			}
			meta := buildDifyRecordMetadata(sp, hit)
			if in.Body.MetadataCondition != nil && len(in.Body.MetadataCondition.Conditions) > 0 {
				if !matchDifyMetadataCondition(meta, in.Body.MetadataCondition) {
					continue
				}
			}
			records = append(records, DifyExternalRetrievalRecord{
				Content:  hit.Snippet,
				Score:    hit.Score,
				Title:    deriveDifyRecordTitle(sp, hit),
				Metadata: meta,
			})
			if len(records) >= topK {
				break
			}
		}

		out.Body.Records = records
		return out, nil
	})
}

type spaceByIDGetter interface {
	GetSpaceByID(ctx context.Context, spaceID string) (storage.Space, error)
}

func (h *Handler) resolveDifyKnowledgeSpace(ctx context.Context, orgID, knowledgeID string) (storage.Space, bool, error) {
	if _, err := uuid.Parse(knowledgeID); err == nil {
		if getter, ok := h.Store.(spaceByIDGetter); ok {
			sp, err := getter.GetSpaceByID(ctx, knowledgeID)
			if err == nil {
				// Cross-org isolation: never leak existence of spaces belonging to another organization.
				if orgID != "" && sp.OrgID != "" && sp.OrgID != orgID {
					return storage.Space{}, false, nil
				}
				return sp, true, nil
			}
		} else if spaces, err := h.Store.ListSpaces(ctx); err == nil {
			for _, sp := range spaces {
				if sp.ID == knowledgeID {
					if orgID != "" && sp.OrgID != "" && sp.OrgID != orgID {
						return storage.Space{}, false, nil
					}
					return sp, true, nil
				}
			}
		}
		// Fall through to slug lookup in case a slug happens to resemble a UUID.
	}
	sp, err := h.Store.GetSpaceBySlug(ctx, orgID, knowledgeID)
	if err != nil {
		return storage.Space{}, false, nil
	}
	if orgID != "" && sp.OrgID != "" && sp.OrgID != orgID {
		return storage.Space{}, false, nil
	}
	return sp, true, nil
}

func buildDifyRecordMetadata(sp storage.Space, hit modkb.SearchHit) map[string]any {
	meta := map[string]any{
		"chunk_id":        hit.ChunkID,
		"space_id":        sp.ID,
		"space_slug":      sp.Slug,
		"source_provider": hit.SourceProvider,
		"source_kind":     hit.SourceKind,
		"source_uri":      hit.SourceURI,
	}
	if hit.HeadingPath != "" {
		meta["heading_path"] = hit.HeadingPath
	}
	if hit.SourceRev != "" {
		meta["source_rev"] = hit.SourceRev
	}
	for k, v := range hit.AnchorMeta {
		if _, exists := meta[k]; !exists {
			meta[k] = v
		}
	}
	return meta
}

func deriveDifyRecordTitle(sp storage.Space, hit modkb.SearchHit) string {
	if s := strings.TrimSpace(hit.HeadingPath); s != "" {
		return s
	}
	if hit.AnchorMeta != nil {
		for _, k := range []string{"title", "rel_path", "file_path", "name"} {
			if v, ok := hit.AnchorMeta[k].(string); ok && strings.TrimSpace(v) != "" {
				return strings.TrimSpace(v)
			}
		}
	}
	if s := strings.TrimSpace(hit.SourceURI); s != "" {
		return s
	}
	return sp.Name
}

func matchDifyMetadataCondition(meta map[string]any, cond *DifyMetadataCondition) bool {
	if cond == nil || len(cond.Conditions) == 0 {
		return true
	}
	isOr := strings.EqualFold(strings.TrimSpace(cond.LogicalOperator), "or")
	for _, item := range cond.Conditions {
		matched := evalDifyMetadataItem(meta, item)
		if isOr && matched {
			return true
		}
		if !isOr && !matched {
			return false
		}
	}
	return !isOr
}

func evalDifyMetadataItem(meta map[string]any, item DifyMetadataConditionItem) bool {
	if len(item.Name) == 0 {
		return true
	}
	op := strings.ToLower(strings.TrimSpace(item.ComparisonOperator))
	for _, field := range item.Name {
		val, exists := meta[strings.TrimSpace(field)]
		if evalDifyMetadataOp(val, exists, op, item.Value) {
			return true
		}
	}
	return false
}

func evalDifyMetadataOp(actual any, exists bool, op string, target any) bool {
	actualStr := ""
	if exists && actual != nil {
		actualStr = strings.TrimSpace(fmt.Sprintf("%v", actual))
	}
	targetStr := ""
	if target != nil {
		targetStr = strings.TrimSpace(fmt.Sprintf("%v", target))
	}

	switch op {
	case "empty", "is empty":
		return !exists || actualStr == ""
	case "not empty", "is not empty":
		return exists && actualStr != ""
	case "is", "equals", "=", "==":
		return exists && strings.EqualFold(actualStr, targetStr)
	case "is not", "not equals", "!=", "≠":
		return !exists || !strings.EqualFold(actualStr, targetStr)
	case "contains", "in":
		return exists && strings.Contains(strings.ToLower(actualStr), strings.ToLower(targetStr))
	case "not contains", "not in":
		return !exists || !strings.Contains(strings.ToLower(actualStr), strings.ToLower(targetStr))
	case "start with", "starts_with":
		return exists && strings.HasPrefix(strings.ToLower(actualStr), strings.ToLower(targetStr))
	case "end with", "ends_with":
		return exists && strings.HasSuffix(strings.ToLower(actualStr), strings.ToLower(targetStr))
	case ">", ">=", "<", "<=":
		af, aErr := strconv.ParseFloat(actualStr, 64)
		tf, tErr := strconv.ParseFloat(targetStr, 64)
		if aErr != nil || tErr != nil {
			return false
		}
		switch op {
		case ">":
			return af > tf
		case ">=":
			return af >= tf
		case "<":
			return af < tf
		case "<=":
			return af <= tf
		}
	}
	return false
}
