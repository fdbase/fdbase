package tables

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/compose/tablesaiwire"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coretables "github.com/fdbase/fdbase/server/internal/modules/tables"
)

// AIFillTableInput is the Huma request schema for POST /api/v1/tables/{id}/ai/fill.
type AIFillTableInput struct {
	ID   string `path:"id"`
	Body struct {
		Mode            string   `json:"mode,omitempty"`              // selection | empty_only | all
		RecordIDs       []string `json:"record_ids,omitempty"`        // required in selection mode (max 500)
		FieldKeys       []string `json:"field_keys,omitempty"`        // target field keys; defaults to all ai fields in empty_only/all
		PromptOverride  string   `json:"prompt_override,omitempty"`   // optional temporary prompt override
		SourceFieldKeys []string `json:"source_field_keys,omitempty"` // optional source field allowlist override
		ModelAlias      string   `json:"model_alias,omitempty"`       // optional model alias override
		Limit           int      `json:"limit,omitempty"`             // default 100, max 500
	}
}

// AIFillTableOutput is the HTTP 200 response schema for POST /api/v1/tables/{id}/ai/fill.
type AIFillTableOutput struct {
	Body coretables.AIFillResult
}

// aiFillApprovalRequiredHTTPResponse implements huma.StatusError to return HTTP 202 Accepted
// with both Wave 1 APPROVAL_REQUIRED fields (code, approval_id, batch_id, locked_fields, message)
// and Wave 2 AI fill summary fields (status="approval_required", updated_count, skipped_count, failed_count, results).
type aiFillApprovalRequiredHTTPResponse struct {
	Code         string                        `json:"code"`
	Status       string                        `json:"status"`
	Mode         string                        `json:"mode,omitempty"`
	ApprovalID   string                        `json:"approval_id,omitempty"`
	BatchID      string                        `json:"batch_id"`
	LockedFields []string                      `json:"locked_fields"`
	Message      string                        `json:"message"`
	UpdatedCount int                           `json:"updated_count"`
	SkippedCount int                           `json:"skipped_count"`
	FailedCount  int                           `json:"failed_count"`
	Results      []coretables.AIFillCellResult `json:"results"`
}

func (e *aiFillApprovalRequiredHTTPResponse) Error() string  { return e.Message }
func (e *aiFillApprovalRequiredHTTPResponse) GetStatus() int { return http.StatusAccepted }

// RecordProvenanceOutput is the HTTP 200 response schema for GET /api/v1/tables/{id}/records/{record_id}/provenance.
type RecordProvenanceOutput struct {
	Body coretables.RecordProvenanceResult
}

func (h *Handler) resolveAIFieldExecutor() coretables.AIFieldExecutor {
	if h.AIExecutor != nil {
		return h.AIExecutor
	}
	if h.Tables != nil {
		if exec := h.Tables.AIFieldExecutor(); exec != nil {
			return exec
		}
	}
	if h.Gateway != nil {
		return tablesaiwire.NewGatewayExecutor(h.Gateway)
	}
	return nil
}

func (h *Handler) registerAIColumnRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "ai-fill-table-columns",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/{id}/ai/fill",
		Summary:     "Run AI native column fill across selection, empty cells, or all rows with OSP/PSP/HITL and cell provenance",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *AIFillTableInput) (*AIFillTableOutput, error) {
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

		actor := currentTableActor(ctx)
		actor.Type = coretables.ActorAgent

		res, err := h.Tables.FillAIColumns(ctx, tws.Table.ID, coretables.AIFillInput{
			Mode:             strings.TrimSpace(in.Body.Mode),
			RecordIDs:        in.Body.RecordIDs,
			FieldKeys:        in.Body.FieldKeys,
			PromptOverride:   in.Body.PromptOverride,
			SourceFieldKeys:  in.Body.SourceFieldKeys,
			ModelAlias:       strings.TrimSpace(in.Body.ModelAlias),
			Limit:            in.Body.Limit,
			CanViewSensitive: httpx.CanViewSensitiveColumns(ctx, h.Auth),
			Actor:            actor,
			OrgID:            httpx.CurrentOrgID(ctx),
			UserID:           httpx.CurrentUserID(ctx),
			Executor:         h.resolveAIFieldExecutor(),
		})
		if err != nil {
			var appErr *coretables.ApprovalRequiredError
			if errors.As(err, &appErr) {
				results := res.Results
				if results == nil {
					results = []coretables.AIFillCellResult{}
				}
				locked := appErr.LockedFields
				if locked == nil {
					locked = []string{}
				}
				return nil, &aiFillApprovalRequiredHTTPResponse{
					Code:         "APPROVAL_REQUIRED",
					Status:       "approval_required",
					Mode:         res.Mode,
					ApprovalID:   appErr.ApprovalID,
					BatchID:      appErr.BatchID,
					LockedFields: locked,
					Message:      appErr.Message,
					UpdatedCount: 0,
					SkippedCount: res.SkippedCount,
					FailedCount:  res.FailedCount,
					Results:      results,
				}
			}
			if errors.Is(err, coretables.ErrAIProviderNotConfigured) {
				return nil, httpx.NewCodedError(
					http.StatusServiceUnavailable,
					"AI_PROVIDER_NOT_CONFIGURED",
					"No usable AI model provider or API key is configured for this organization/space",
				)
			}
			return nil, mapTableMutationErr(err)
		}
		if res.Results == nil {
			res.Results = []coretables.AIFillCellResult{}
		}
		return &AIFillTableOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-table-record-provenance",
		Method:      http.MethodGet,
		Path:        "/api/v1/tables/{id}/records/{record_id}/provenance",
		Summary:     "Get OSP/PSP/Sensitive-protected cell-level provenance for a table record",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *TableRecordPathInput) (*RecordProvenanceOutput, error) {
		if h.Tables == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "tables service requires PostgreSQL backend")
		}
		tws, err := h.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, tws.Table.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		res, err := h.Tables.GetRecordProvenance(ctx, tws.Table.ID, in.RecordID, httpx.CanViewSensitiveColumns(ctx, h.Auth))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if res.Cells == nil {
			res.Cells = map[string]coretables.AICellProvenance{}
		}
		return &RecordProvenanceOutput{Body: res}, nil
	})
}
