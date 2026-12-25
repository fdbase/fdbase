package tables

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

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
		RecordID    *string `json:"record_id,omitempty"`
		FieldKey    *string `json:"field_key,omitempty"`
		Editing     bool    `json:"editing,omitempty"`
		Leaving     bool    `json:"leaving,omitempty"`
		DisplayName *string `json:"display_name,omitempty"`
	}
}

func derefTrimString(p *string) string {
	if p == nil {
		return ""
	}
	return strings.TrimSpace(*p)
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

const maxMGetRecordIDs = 200

type MGetTableRecordsInput struct {
	ID   string `path:"id"`
	Body struct {
		RecordIDs []string `json:"record_ids"`
	}
}

type MGetTableRecordsOutput struct {
	Body struct {
		Items      []coretables.Record `json:"items"`
		MissingIDs []string            `json:"missing_ids"`
	}
}

type SearchTableRecordsInput struct {
	ID   string `path:"id"`
	Body struct {
		Query     string `json:"query"`
		Limit     int    `json:"limit,omitempty" default:"20"`
		IndexOnly bool   `json:"index_only,omitempty"`
	}
}

type SearchTableRecordsOutput struct {
	Body struct {
		Items []coretables.TableRecordHit `json:"items"`
		Total int                         `json:"total"`
	}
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
		displayName := derefTrimString(in.Body.DisplayName)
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
			RecordID:    derefTrimString(in.Body.RecordID),
			FieldKey:    derefTrimString(in.Body.FieldKey),
			Editing:     in.Body.Editing,
			Leaving:     in.Body.Leaving,
		})
		out := &TablePresenceOutput{}
		out.Body.OK = true
		rawPeers := hub.ListPresence(in.ID)
		filteredPeers := make([]coretables.PresenceState, 0, len(rawPeers))
		for _, peer := range rawPeers {
			filteredPeers = append(filteredPeers, h.Tables.FilterPresenceForSubscriber(ctx, in.ID, peer))
		}
		out.Body.Peers = filteredPeers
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
		canViewSensitive := httpx.CanViewSensitiveColumns(ctx, h.Auth)
		rec, err := h.Tables.PatchRecordCells(ctx, in.ID, in.RecordID, currentTableActor(ctx), in.Body)
		if err != nil {
			if !canViewSensitive {
				var conflictErr *coretables.CellConflictError
				if errors.As(err, &conflictErr) {
					scrubSensitiveCellConflicts(tws.Fields, conflictErr)
				}
			}
			return nil, mapTableMutationErr(err)
		}
		coretables.StripSensitiveRecord(tws.Fields, &rec, canViewSensitive)
		return &TableRecordOutput{Body: rec}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "mget-table-records",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/{id}/records:mget",
		Summary:     "Batch hydrate authorized records by IDs (<= 200) for pointer-only SSE sync under full OSP/PSP/Sensitive checks",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *MGetTableRecordsInput) (*MGetTableRecordsOutput, error) {
		if h.Tables == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "tables service requires PostgreSQL backend")
		}
		if len(in.Body.RecordIDs) > maxMGetRecordIDs {
			return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", fmt.Sprintf("record_ids exceeds maximum batch size of %d", maxMGetRecordIDs))
		}
		tws, err := h.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, tws.Table.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}

		dedup := make([]string, 0, len(in.Body.RecordIDs))
		seen := make(map[string]struct{}, len(in.Body.RecordIDs))
		for _, raw := range in.Body.RecordIDs {
			id := strings.TrimSpace(raw)
			if id == "" {
				continue
			}
			u, uErr := uuid.Parse(id)
			if uErr != nil {
				return nil, httpx.NewCodedError(http.StatusBadRequest, "INVALID_INPUT", fmt.Sprintf("invalid record_id %q", raw))
			}
			norm := u.String()
			if _, ok := seen[norm]; !ok {
				seen[norm] = struct{}{}
				dedup = append(dedup, norm)
			}
		}

		out := &MGetTableRecordsOutput{}
		out.Body.Items = []coretables.Record{}
		out.Body.MissingIDs = []string{}
		if len(dedup) == 0 {
			return out, nil
		}

		canViewSensitive := httpx.CanViewSensitiveColumns(ctx, h.Auth)
		res, err := h.Tables.QueryRecords(ctx, in.ID, coretables.QueryRecordsInput{
			RecordIDs:        dedup,
			Limit:            len(dedup),
			CanViewSensitive: canViewSensitive,
			SkipTotal:        true,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}

		byID := make(map[string]coretables.Record, len(res.Items))
		for _, rec := range res.Items {
			byID[rec.ID] = rec
		}
		for _, id := range dedup {
			if rec, ok := byID[id]; ok {
				out.Body.Items = append(out.Body.Items, rec)
			} else {
				out.Body.MissingIDs = append(out.Body.MissingIDs, id)
			}
		}
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "search-table-records-hybrid",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/{id}/records:search",
		Summary:     "Unified hybrid search (FTS + trigram + optional vector) over Tier-1 and Tier-2 tables under OSP/PSP/Sensitive checks",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *SearchTableRecordsInput) (*SearchTableRecordsOutput, error) {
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
		limit := in.Body.Limit
		if limit <= 0 {
			limit = 20
		}
		if limit > maxMGetRecordIDs {
			limit = maxMGetRecordIDs
		}
		canViewSensitive := httpx.CanViewSensitiveColumns(ctx, h.Auth)
		hits, err := h.Tables.SearchTableRecordsHybrid(ctx, in.ID, coretables.HybridSearchOptions{
			Query:        in.Body.Query,
			Limit:        limit,
			CanSensitive: canViewSensitive,
			IndexOnly:    in.Body.IndexOnly,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if hits == nil {
			hits = []coretables.TableRecordHit{}
		}
		out := &SearchTableRecordsOutput{}
		out.Body.Items = hits
		out.Body.Total = len(hits)
		return out, nil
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
		sinceRev := parseSSESinceRev(r)
		pointerOnlyMode := parseSSEPointerMode(r)

		hub := h.Tables.EnsureRealtimeHub()
		ch, peers, missed, needsInvalidation, currentRev, unsub := hub.SubscribeSince(tableID, sinceRev)
		defer unsub()

		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		w.Header().Set("Connection", "keep-alive")
		w.Header().Set("X-Accel-Buffering", "no")
		w.WriteHeader(http.StatusOK)
		_, _ = fmt.Fprintf(w, ": connected table=%s\n\n", tableID)

		for _, peer := range peers {
			safePeer := h.Tables.FilterPresenceForSubscriber(r.Context(), tableID, peer)
			raw, _ := json.Marshal(safePeer)
			_, _ = fmt.Fprintf(w, "event: presence\ndata: %s\n\n", raw)
		}
		if needsInvalidation {
			invRev := currentRev
			if invRev <= sinceRev {
				invRev = sinceRev + 1
			}
			inv := coretables.RealtimeEnvelope{
				TableID:     tableID,
				Rev:         invRev,
				Op:          coretables.RealtimeOpBatchInvalidation,
				PointerOnly: true,
			}
			raw, _ := json.Marshal(inv)
			_, _ = fmt.Fprintf(w, "id: %d\nevent: %s\ndata: %s\n\n", inv.Rev, inv.Op, raw)
		} else {
			for _, env := range missed {
				safeEnv, visible := h.Tables.FilterRealtimeEnvelopeForSubscriberWithMode(r.Context(), tableID, canViewSensitive, env, pointerOnlyMode)
				if !visible {
					continue
				}
				writeSSEEnvelope(w, safeEnv)
			}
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
					safePeer := h.Tables.FilterPresenceForSubscriber(r.Context(), tableID, *env.Presence)
					raw, _ := json.Marshal(safePeer)
					_, _ = fmt.Fprintf(w, "event: presence\ndata: %s\n\n", raw)
					flusher.Flush()
					continue
				}
				safeEnv, visible := h.Tables.FilterRealtimeEnvelopeForSubscriberWithMode(r.Context(), tableID, canViewSensitive, env, pointerOnlyMode)
				if !visible {
					continue
				}
				writeSSEEnvelope(w, safeEnv)
				flusher.Flush()
			}
		}
	}
}

func parseSSEPointerMode(r *http.Request) bool {
	if r == nil {
		return false
	}
	q := r.URL.Query()
	if strings.EqualFold(strings.TrimSpace(q.Get("mode")), "pointer") {
		return true
	}
	switch strings.ToLower(strings.TrimSpace(q.Get("pointer_only"))) {
	case "1", "true", "yes", "on":
		return true
	}
	return false
}

func parseSSESinceRev(r *http.Request) int64 {
	if r == nil {
		return 0
	}
	raw := strings.TrimSpace(r.URL.Query().Get("since"))
	if raw == "" {
		raw = strings.TrimSpace(r.Header.Get("Last-Event-ID"))
	}
	if raw == "" {
		return 0
	}
	v, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || v < 0 {
		return 0
	}
	return v
}

func writeSSEEnvelope(w http.ResponseWriter, env coretables.RealtimeEnvelope) {
	raw, _ := json.Marshal(env)
	if env.Rev > 0 {
		_, _ = fmt.Fprintf(w, "id: %d\nevent: %s\ndata: %s\n\n", env.Rev, env.Op, raw)
	} else {
		_, _ = fmt.Fprintf(w, "event: %s\ndata: %s\n\n", env.Op, raw)
	}
}

func scrubSensitiveCellConflicts(fields []coretables.Field, conflictErr *coretables.CellConflictError) {
	if conflictErr == nil || len(conflictErr.Conflicts) == 0 {
		return
	}
	sens := make(map[string]struct{})
	for _, f := range fields {
		if f.Sensitive {
			sens[f.FieldKey] = struct{}{}
		}
	}
	if len(sens) == 0 {
		return
	}
	for i := range conflictErr.Conflicts {
		if _, blocked := sens[conflictErr.Conflicts[i].FieldKey]; blocked {
			conflictErr.Conflicts[i].CurrentValue = nil
			conflictErr.Conflicts[i].CurrentHash = ""
		}
	}
}

// writeRawTableMutationErr writes structured HTTP 202 APPROVAL_REQUIRED / 409 CELL_CONFLICT JSON
// for raw chi endpoints (such as POST /import/commit).
func writeRawTableMutationErr(w http.ResponseWriter, err error) {
	var appErr *coretables.ApprovalRequiredError
	if errors.As(err, &appErr) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusAccepted)
		_ = json.NewEncoder(w).Encode(map[string]any{
			"code":          "APPROVAL_REQUIRED",
			"status":        appErr.Status,
			"approval_id":   appErr.ApprovalID,
			"batch_id":      appErr.BatchID,
			"locked_fields": appErr.LockedFields,
			"message":       appErr.Message,
		})
		return
	}
	httpx.WriteRawErr(w, err)
}
