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
	"github.com/go-chi/chi/v5"

	"github.com/fdbase/fdbase/server/internal/api/httpx"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coretables "github.com/fdbase/fdbase/server/internal/modules/tables"
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
		case errors.Is(err, coretables.ErrApprovalRequired):
			return http.StatusAccepted, "APPROVAL_REQUIRED"
		case errors.Is(err, coretables.ErrForbidden):
			return http.StatusForbidden, "FORBIDDEN"
		case errors.Is(err, coretables.ErrNotFound):
			return http.StatusNotFound, "NOT_FOUND"
		case errors.Is(err, coretables.ErrVersionConflict):
			return http.StatusConflict, "VERSION_CONFLICT"
		case errors.Is(err, coretables.ErrFieldHasDependents):
			return http.StatusConflict, "FIELD_HAS_DEPENDENTS"
		case errors.Is(err, coretables.ErrRecordLocked):
			return http.StatusConflict, "RECORD_LOCKED"
		case errors.Is(err, coretables.ErrConflict),
			errors.Is(err, coretables.ErrIndexLimitExceeded):
			return http.StatusConflict, "CONFLICT"
		case errors.Is(err, coretables.ErrCellValueTooLarge):
			return http.StatusBadRequest, "PAYLOAD_TOO_LARGE"
		case errors.Is(err, coretables.ErrCyclicFormula),
			errors.Is(err, coretables.ErrFormulaInvalid),
			errors.Is(err, coretables.ErrFormulaTooComplex):
			return http.StatusBadRequest, "FORMULA_INVALID"
		case errors.Is(err, coretables.ErrInvalid):
			return http.StatusBadRequest, "INVALID_INPUT"
		default:
			return 0, ""
		}
	})
}

// approvalRequiredHTTPResponse implements huma.StatusError to return structured HTTP 202 Accepted
// whenever an approval_lock_fields or Ontology HITL rule stages a mutation pending approval.
type approvalRequiredHTTPResponse struct {
	StatusCode   int      `json:"-"`
	Code         string   `json:"code"`
	Status       string   `json:"status"`
	ApprovalID   string   `json:"approval_id,omitempty"`
	BatchID      string   `json:"batch_id"`
	LockedFields []string `json:"locked_fields"`
	Message      string   `json:"message"`
}

func (e *approvalRequiredHTTPResponse) Error() string  { return e.Message }
func (e *approvalRequiredHTTPResponse) GetStatus() int { return http.StatusAccepted }

// cellConflictHTTPResponse implements huma.StatusError to return structured HTTP 409 Conflict
// with exact per-cell current values & hashes so the frontend can offer non-destructive merge.
type cellConflictHTTPResponse struct {
	Code               string                          `json:"code"`
	Message            string                          `json:"message"`
	RecordID           string                          `json:"record_id"`
	CurrentDataVersion int                             `json:"current_data_version"`
	Conflicts          []coretables.CellConflictDetail `json:"conflicts"`
}

func (e *cellConflictHTTPResponse) Error() string  { return e.Message }
func (e *cellConflictHTTPResponse) GetStatus() int { return http.StatusConflict }

func mapTableMutationErr(err error) error {
	if err == nil {
		return nil
	}
	var appErr *coretables.ApprovalRequiredError
	if errors.As(err, &appErr) {
		return &approvalRequiredHTTPResponse{
			StatusCode:   http.StatusAccepted,
			Code:         "APPROVAL_REQUIRED",
			Status:       appErr.Status,
			ApprovalID:   appErr.ApprovalID,
			BatchID:      appErr.BatchID,
			LockedFields: appErr.LockedFields,
			Message:      appErr.Message,
		}
	}
	var conflictErr *coretables.CellConflictError
	if errors.As(err, &conflictErr) {
		return &cellConflictHTTPResponse{
			Code:               "CELL_CONFLICT",
			Message:            conflictErr.Error(),
			RecordID:           conflictErr.RecordID,
			CurrentDataVersion: conflictErr.CurrentDataVersion,
			Conflicts:          conflictErr.Conflicts,
		}
	}
	return httpx.MapErr(err)
}

type TablePresenceInput struct {
	ID   string `path:"id"`
	Body struct {
		RecordID    string `json:"record_id,omitempty"`
		FieldKey    string `json:"field_key,omitempty"`
		Editing     bool   `json:"editing,omitempty"`
		Leaving     bool   `json:"leaving,omitempty"`
		DisplayName string `json:"display_name,omitempty"`
	}
}

type TablePresenceOutput struct {
	Body struct {
		OK    bool                       `json:"ok"`
		Peers []coretables.PresenceState `json:"peers"`
	}
}

type PatchTableRecordCellsInput struct {
	ID       string `path:"id"`
	RecordID string `path:"record_id"`
	Body     coretables.PatchRecordCellsInput
}

type PromoteTablePhysicalOutput struct {
	Body coretables.PromotionResult
}

func (h *Handler) registerRealtimeAndAdminRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "update-table-presence",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/{id}/presence",
		Summary:     "Broadcast ephemeral collaborator presence & focused cell cursor (30s TTL in-memory)",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *TablePresenceInput) (*TablePresenceOutput, error) {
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

		actorID := httpx.CurrentUserID(ctx)
		displayName := strings.TrimSpace(in.Body.DisplayName)
		if p, ok := auth.PrincipalFromContext(ctx); ok {
			if actorID == "" {
				actorID = p.User.ID
			}
			if displayName == "" {
				displayName = strings.TrimSpace(p.User.DisplayName)
				if displayName == "" {
					displayName = strings.TrimSpace(p.User.Username)
				}
			}
		}
		if actorID == "" {
			actorID = "anonymous"
		}
		if displayName == "" {
			displayName = actorID
		}

		hub := h.Tables.EnsureRealtimeHub()
		hub.UpdatePresence(in.ID, coretables.PresenceState{
			ActorID:     actorID,
			DisplayName: displayName,
			RecordID:    strings.TrimSpace(in.Body.RecordID),
			FieldKey:    strings.TrimSpace(in.Body.FieldKey),
			Editing:     in.Body.Editing,
			Leaving:     in.Body.Leaving,
		})
		out := &TablePresenceOutput{}
		out.Body.OK = true
		out.Body.Peers = hub.ListPresence(in.ID)
		if out.Body.Peers == nil {
			out.Body.Peers = []coretables.PresenceState{}
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "patch-table-record-cells",
		Method:      http.MethodPatch,
		Path:        "/api/v1/tables/{id}/records/{record_id}/cells",
		Summary:     "Conflict-free cell-level patch with per-cell hash/version conflict detection",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *PatchTableRecordCellsInput) (*TableRecordOutput, error) {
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
		rec, err := h.Tables.PatchRecordCells(ctx, in.ID, in.RecordID, currentTableActor(ctx), in.Body)
		if err != nil {
			return nil, mapTableMutationErr(err)
		}
		coretables.StripSensitiveRecord(tws.Fields, &rec, httpx.CanViewSensitiveColumns(ctx, h.Auth))
		return &TableRecordOutput{Body: rec}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "promote-table-physical",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/{id}/promote-physical",
		Summary:     "Online hot-promote a Tier-1 JSONB table to Tier-2 strongly-typed physical storage",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*PromoteTablePhysicalOutput, error) {
		if h.Tables == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "tables service requires PostgreSQL backend")
		}
		tws, err := h.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, tws.Table.SpaceID, auth.PermAdmin); err != nil {
			return nil, err
		}
		res, err := h.Tables.PromoteTableToPhysical(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &PromoteTablePhysicalOutput{Body: res}, nil
	})
}

func (h *Handler) handleTableEventsSSE() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if h.Tables == nil {
			httpx.WriteRawErr(w, httpx.ErrServiceUnavailable("tables service"))
			return
		}
		tableID := strings.TrimSpace(chi.URLParam(r, "id"))
		tws, err := h.Tables.GetTableWithSchema(r.Context(), tableID)
		if err != nil {
			httpx.WriteRawErr(w, err)
			return
		}
		if permErr := httpx.CheckSpacePermission(r.Context(), h.Auth, tws.Table.SpaceID, auth.PermRead); permErr != nil {
			httpx.WriteHumaOrPlainErr(w, permErr)
			return
		}

		flusher, ok := w.(http.Flusher)
		if !ok {
			httpx.WriteJSONStatusError(w, http.StatusInternalServerError, "streaming unsupported")
			return
		}

		canViewSensitive := httpx.CanViewSensitiveColumns(r.Context(), h.Auth)
		sensitiveKeys := make(map[string]struct{})
		if !canViewSensitive {
			for _, f := range tws.Fields {
				if f.Sensitive {
					sensitiveKeys[f.FieldKey] = struct{}{}
				}
			}
		}

		hub := h.Tables.EnsureRealtimeHub()
		ch, peers, unsub := hub.Subscribe(tableID)
		defer unsub()

		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Connection", "keep-alive")
		w.Header().Set("X-Accel-Buffering", "no")
		w.WriteHeader(http.StatusOK)
		_, _ = fmt.Fprintf(w, ": connected table=%s\n\n", tableID)

		for _, peer := range peers {
			raw, _ := json.Marshal(peer)
			_, _ = fmt.Fprintf(w, "event: presence\ndata: %s\n\n", raw)
		}
		flusher.Flush()

		keepalive := time.NewTicker(25 * time.Second)
		defer keepalive.Stop()

		for {
			select {
			case <-r.Context().Done():
				return
			case <-keepalive.C:
				_, _ = fmt.Fprint(w, ": ping\n\n")
				flusher.Flush()
			case env, open := <-ch:
				if !open {
					return
				}
				if env.Op == coretables.RealtimeOpPresence && env.Presence != nil {
					raw, _ := json.Marshal(env.Presence)
					_, _ = fmt.Fprintf(w, "event: presence\ndata: %s\n\n", raw)
					flusher.Flush()
					continue
				}
				safeEnv := sanitizeSSEEnvelope(env, sensitiveKeys)
				raw, _ := json.Marshal(safeEnv)
				if safeEnv.Rev > 0 {
					_, _ = fmt.Fprintf(w, "id: %d\nevent: %s\ndata: %s\n\n", safeEnv.Rev, safeEnv.Op, raw)
				} else {
					_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", safeEnv.Op, raw)
				}
				flusher.Flush()
			}
		}
	}
}

func sanitizeSSEEnvelope(env coretables.RealtimeEnvelope, sensitiveKeys map[string]struct{}) coretables.RealtimeEnvelope {
	if len(sensitiveKeys) == 0 {
		return env
	}
	if len(env.ChangedFields) > 0 {
		clean := make(map[string]any, len(env.ChangedFields))
		for k, v := range env.ChangedFields {
			if _, blocked := sensitiveKeys[k]; !blocked {
				clean[k] = v
			}
		}
		env.ChangedFields = clean
	}
	if len(env.Computed) > 0 {
		clean := make(map[string]any, len(env.Computed))
		for k, v := range env.Computed {
			if _, blocked := sensitiveKeys[k]; !blocked {
				clean[k] = v
			}
		}
		env.Computed = clean
	}
	return env
}
