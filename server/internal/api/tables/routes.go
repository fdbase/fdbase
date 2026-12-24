package tables

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/api/httpx"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	coretables "github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

func init() {
	httpx.RegisterCodedErrorMapper(func(err error) (int, string) {
		switch {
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

func currentTableActor(ctx context.Context) coretables.Actor {
	a := httpx.CurrentActor(ctx)
	return coretables.Actor{
		Type: a.Type,
		ID:   a.ID,
	}
}

type SpaceSlugPathInput struct {
	Slug string `path:"slug"`
}

// Handler exposes Multi-Dimensional Tables & AI Extract HTTP endpoints.
type Handler struct {
	Auth     *auth.Service
	Store    storage.Store
	Tables   *coretables.Store
	Gateway  *gateway.Store
	KBVFS    *kb.VFSService
	KBSearch *kb.SearchService
}

var _ httpx.RouteRegistrar = (*Handler)(nil)

func (h *Handler) RegisterHuma(api huma.API) {
	h.registerTableRoutes(api)
	h.registerAIRoutes(api)
}

func (h *Handler) RegisterRaw(_ chi.Router, mountStreaming httpx.StreamingMounter) {
	mountStreaming(http.MethodGet, "/api/v1/tables/{id}/export.xlsx", h.handleTableExportXLSX())
	mountStreaming(http.MethodGet, "/api/v1/tables/{id}/export/csv", h.handleTableExportCSV())
	mountStreaming(http.MethodPost, "/api/v1/tables/{id}/import/preview", h.handleTableImportPreview())
	mountStreaming(http.MethodPost, "/api/v1/tables/{id}/import/commit", h.handleTableImportCommit())
}

func (h *Handler) persistStagedProposal(
	ctx context.Context,
	tbl coretables.Table,
	prop coretables.BatchProposal,
	rows []coretables.BatchRowInput,
	summaryText, extractMode, createdBy string,
) {
	if h.Tables != nil && h.Tables.Pool() != nil {
		_ = h.Tables.SaveStagedBatch(ctx, coretables.StagedBatchRecord{
			ID:          prop.ProposalID,
			TableID:     tbl.ID,
			SpaceID:     tbl.SpaceID,
			SummaryText: strings.TrimSpace(summaryText),
			ExtractMode: strings.TrimSpace(extractMode),
			Rows:        rows,
			Proposal:    prop,
			CreatedBy:   createdBy,
			CreatedAt:   time.Now().UTC(),
			ExpiresAt:   time.Now().UTC().Add(24 * time.Hour),
		})
	}
}

// --- M3: Multi-Dimensional Tables Schemas ---

type ListTablesQueryInput struct {
	Space  string `query:"space"`
	Limit  int    `query:"limit" default:"200"`
	Offset int    `query:"offset" default:"0"`
}

type ListTablesOutput struct {
	Body struct {
		Items []coretables.Table `json:"items"`
	}
}

type CreateSpaceTableInput struct {
	Slug string `path:"slug"`
	Body struct {
		Slug               string                     `json:"slug,omitempty"`
		Name               string                     `json:"name" minLength:"1"`
		Description        string                     `json:"description,omitempty"`
		ApprovalLockFields []string                   `json:"approval_lock_fields,omitempty"`
		Fields             []coretables.AddFieldInput `json:"fields,omitempty"`
		DefaultViewName    string                     `json:"default_view_name,omitempty"`
	}
}

type TableWithSchemaOutput struct {
	Body coretables.TableWithSchema
}

type AddTableFieldInput struct {
	ID   string `path:"id"`
	Body coretables.AddFieldInput
}

type TableFieldOutput struct {
	Body coretables.Field
}

type DeleteTableFieldInput struct {
	ID      string `path:"id"`
	FieldID string `path:"field_id"`
	Force   bool   `query:"force" default:"false"`
}

type ToggleFieldIndexInput struct {
	ID      string `path:"id"`
	FieldID string `path:"field_id"`
	Body    struct {
		Enable bool `json:"enable"`
	}
}

type ToggleFieldIndexOutput struct {
	Body struct {
		FieldID   string `json:"field_id"`
		Indexed   bool   `json:"indexed"`
		IndexName string `json:"index_name,omitempty"`
	}
}

type TableSortSpec struct {
	Field string `json:"field"`
	Dir   string `json:"dir,omitempty"`
	Desc  bool   `json:"desc,omitempty"`
}

type QueryTableRecordsInput struct {
	ID   string `path:"id"`
	Body struct {
		Limit             int                      `json:"limit,omitempty" default:"100"`
		Offset            int                      `json:"offset,omitempty" default:"0"`
		Cursor            string                   `json:"cursor,omitempty"`
		Search            string                   `json:"search,omitempty"`
		FilterConjunction string                   `json:"filter_conjunction,omitempty"`
		Filters           []coretables.QueryFilter `json:"filters,omitempty"`
		Filter            map[string]any           `json:"filter,omitempty"`
		Sorts             []coretables.QuerySort   `json:"sorts,omitempty"`
		Sort              []TableSortSpec          `json:"sort,omitempty"`
		RecordIDs         []string                 `json:"record_ids,omitempty"`
	}
}

type QueryTableRecordsGetInput struct {
	ID     string `path:"id"`
	Limit  int    `query:"limit" default:"50"`
	Offset int    `query:"offset" default:"0"`
}

type QueryTableRecordsOutput struct {
	Body coretables.QueryRecordsResult
}

type CreateTableRecordInput struct {
	ID   string `path:"id"`
	Body struct {
		Data        map[string]any                   `json:"data,omitempty"`
		CellSources map[string]coretables.CellSource `json:"cell_sources,omitempty"`
	}
}

type UpdateTableRecordInput struct {
	ID       string `path:"id"`
	RecordID string `path:"record_id"`
	Body     struct {
		Data                map[string]any                   `json:"data"`
		CellSources         map[string]coretables.CellSource `json:"cell_sources,omitempty"`
		ExpectedDataVersion int                              `json:"expected_data_version,omitempty"`
		ExpectedVersion     int                              `json:"expected_version,omitempty"`
		ReplaceData         bool                             `json:"replace_data,omitempty"`
		Locked              *bool                            `json:"locked,omitempty"`
	}
}

type TableRecordOutput struct {
	Body coretables.Record
}

type BatchProposeInput struct {
	ID   string `path:"id"`
	Body struct {
		Rows       []coretables.BatchRowInput `json:"rows,omitempty"`
		Operations []coretables.BatchRowInput `json:"operations,omitempty"`
		Summary    string                     `json:"summary,omitempty"`
	}
}

type BatchProposeOutput struct {
	Body struct {
		BatchID        string                          `json:"batch_id"`
		ProposalID     string                          `json:"proposal_id"`
		TableID        string                          `json:"table_id"`
		SummaryText    string                          `json:"summary_text,omitempty"`
		Summary        coretables.BatchProposalSummary `json:"summary"`
		Rows           []coretables.ProposedRow        `json:"rows"`
		Items          []coretables.ProposedRow        `json:"items"`
		ExceptionCount int                             `json:"exception_count"`
		TotalChanges   int                             `json:"total_changes"`
	}
}

type StagedBatchProposalItem struct {
	BatchID        string                          `json:"batch_id"`
	ProposalID     string                          `json:"proposal_id"`
	TableID        string                          `json:"table_id"`
	SummaryText    string                          `json:"summary_text,omitempty"`
	Summary        coretables.BatchProposalSummary `json:"summary"`
	Rows           []coretables.ProposedRow        `json:"rows"`
	Items          []coretables.ProposedRow        `json:"items"`
	ExceptionCount int                             `json:"exception_count"`
	TotalChanges   int                             `json:"total_changes"`
	CreatedAt      time.Time                       `json:"created_at"`
}

type ListTableBatchesOutput struct {
	Body struct {
		Items []StagedBatchProposalItem `json:"items"`
	}
}

type DeleteTableBatchInput struct {
	ID      string `path:"id"`
	BatchID string `path:"batch_id"`
}

type BatchCommitInput struct {
	ID   string `path:"id"`
	Body struct {
		BatchID    string                     `json:"batch_id,omitempty"`
		ProposalID string                     `json:"proposal_id,omitempty"`
		Rows       []coretables.BatchRowInput `json:"rows,omitempty"`
		Operations []coretables.BatchRowInput `json:"operations,omitempty"`
		Summary    string                     `json:"summary,omitempty"`
	}
}

type BatchCommitOutput struct {
	Body struct {
		BatchID    string                     `json:"batch_id"`
		Inserted   int                        `json:"inserted"`
		Created    int                        `json:"created"`
		Updated    int                        `json:"updated"`
		Applied    int                        `json:"applied"`
		RecordIDs  []string                   `json:"record_ids"`
		Exceptions []coretables.CellException `json:"exceptions"`
	}
}

type BatchUndoInput struct {
	ID      string `path:"id"`
	BatchID string `path:"batch_id"`
}

type BatchUndoOutput struct {
	Body struct {
		BatchID          string `json:"batch_id"`
		UndoBatchID      string `json:"undo_batch_id"`
		Deleted          int    `json:"deleted"`
		Restored         int    `json:"restored"`
		Undone           int    `json:"undone"`
		RevisionsCreated int    `json:"revisions_created"`
	}
}

func (h *Handler) registerTableRoutes(api huma.API) {
	huma.Register(api, huma.Operation{
		OperationID: "list-tables",
		Method:      http.MethodGet,
		Path:        "/api/v1/tables",
		Summary:     "List multi-dimensional tables across organization or space",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *ListTablesQueryInput) (*ListTablesOutput, error) {
		if h.Tables == nil {
			out := &ListTablesOutput{}
			out.Body.Items = []coretables.Table{}
			return out, nil
		}
		filter := coretables.ListTablesFilter{
			OrgID:     httpx.CurrentOrgID(ctx),
			SpaceSlug: strings.TrimSpace(in.Space),
			Limit:     in.Limit,
			Offset:    in.Offset,
		}
		if filter.SpaceSlug != "" {
			sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), filter.SpaceSlug)
			if err != nil {
				return nil, httpx.MapErr(err)
			}
			if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
				return nil, err
			}
			filter.SpaceID = sp.ID
		} else {
			restrictSpaces, allowedSpaceIDs, err := h.resolveSpaceAccessFilter(ctx)
			if err != nil {
				return nil, err
			}
			filter.RestrictSpaceAccess = restrictSpaces
			filter.AllowedSpaceIDs = allowedSpaceIDs
		}
		items, err := h.Tables.ListTables(ctx, filter)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []coretables.Table{}
		}
		out := &ListTablesOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-space-tables",
		Method:      http.MethodGet,
		Path:        "/api/v1/spaces/{slug}/tables",
		Summary:     "List multi-dimensional tables inside a space",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *SpaceSlugPathInput) (*ListTablesOutput, error) {
		if h.Tables == nil {
			out := &ListTablesOutput{}
			out.Body.Items = []coretables.Table{}
			return out, nil
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := h.Tables.ListTables(ctx, coretables.ListTablesFilter{
			OrgID:   httpx.CurrentOrgID(ctx),
			SpaceID: sp.ID,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []coretables.Table{}
		}
		out := &ListTablesOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-space-table",
		Method:        http.MethodPost,
		Path:          "/api/v1/spaces/{slug}/tables",
		Summary:       "Create a multi-dimensional table with default grid view",
		Tags:          []string{"Tables"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateSpaceTableInput) (*TableWithSchemaOutput, error) {
		if h.Tables == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "tables service requires PostgreSQL backend")
		}
		sp, err := h.Store.GetSpaceBySlug(ctx, httpx.CurrentOrgID(ctx), in.Slug)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		res, err := h.Tables.CreateTable(ctx, coretables.CreateTableInput{
			OrgID:              httpx.CurrentOrgID(ctx),
			SpaceID:            sp.ID,
			SpaceSlug:          sp.Slug,
			Slug:               in.Body.Slug,
			Name:               in.Body.Name,
			Description:        in.Body.Description,
			ApprovalLockFields: in.Body.ApprovalLockFields,
			CreatedBy:          httpx.CurrentUserID(ctx),
			Fields:             in.Body.Fields,
			DefaultViewName:    in.Body.DefaultViewName,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &TableWithSchemaOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-table-schema",
		Method:      http.MethodGet,
		Path:        "/api/v1/tables/{id}",
		Summary:     "Get table metadata, fields, and views",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*TableWithSchemaOutput, error) {
		if h.Tables == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "tables service requires PostgreSQL backend")
		}
		res, err := h.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, res.Table.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		return &TableWithSchemaOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "add-table-field",
		Method:        http.MethodPost,
		Path:          "/api/v1/tables/{id}/fields",
		Summary:       "Add a typed field column to a table",
		Tags:          []string{"Tables"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *AddTableFieldInput) (*TableFieldOutput, error) {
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
		f, err := h.Tables.AddField(ctx, in.ID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &TableFieldOutput{Body: f}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-table-field",
		Method:      http.MethodDelete,
		Path:        "/api/v1/tables/{id}/fields/{field_id}",
		Summary:     "Delete a table field after dependency impact check",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *DeleteTableFieldInput) (*httpx.DeletedOutput, error) {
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
		if err := h.Tables.DeleteField(ctx, in.ID, in.FieldID, in.Force); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.FieldID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "toggle-table-field-index",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/{id}/fields/{field_id}/index",
		Summary:     "Create or drop a CONCURRENTLY partial B-Tree expression index on a field",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *ToggleFieldIndexInput) (*ToggleFieldIndexOutput, error) {
		if h.Tables == nil {
			return nil, httpx.NewCodedError(http.StatusServiceUnavailable, "DATABASE_REQUIRED", "tables service requires PostgreSQL backend")
		}
		if _, err := httpx.RequireAdminOrOwner(ctx, h.Auth); err != nil {
			return nil, err
		}
		idxName, err := h.Tables.ToggleFieldIndex(ctx, nil, in.ID, in.FieldID, in.Body.Enable)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ToggleFieldIndexOutput{}
		out.Body.FieldID = in.FieldID
		out.Body.Indexed = in.Body.Enable
		out.Body.IndexName = idxName
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "query-table-records",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/{id}/records/query",
		Summary:     "Query table records with server-side sensitive column stripping",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *QueryTableRecordsInput) (*QueryTableRecordsOutput, error) {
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

		filters := make([]coretables.QueryFilter, 0, len(in.Body.Filters)+len(in.Body.Filter))
		filters = append(filters, in.Body.Filters...)
		for k, v := range in.Body.Filter {
			if strings.TrimSpace(k) != "" {
				filters = append(filters, coretables.QueryFilter{Field: k, Op: "eq", Value: v})
			}
		}
		sorts := make([]coretables.QuerySort, 0, len(in.Body.Sorts)+len(in.Body.Sort))
		sorts = append(sorts, in.Body.Sorts...)
		for _, s := range in.Body.Sort {
			if strings.TrimSpace(s.Field) != "" {
				sorts = append(sorts, coretables.QuerySort{
					Field: s.Field,
					Desc:  s.Desc || strings.EqualFold(s.Dir, "desc"),
				})
			}
		}

		res, err := h.Tables.QueryRecords(ctx, in.ID, coretables.QueryRecordsInput{
			Limit:             in.Body.Limit,
			Offset:            in.Body.Offset,
			Cursor:            in.Body.Cursor,
			Search:            in.Body.Search,
			FilterConjunction: in.Body.FilterConjunction,
			Filters:           filters,
			Sorts:             sorts,
			RecordIDs:         in.Body.RecordIDs,
			CanViewSensitive:  httpx.CanViewSensitiveColumns(ctx, h.Auth),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if res.Items == nil {
			res.Items = []coretables.Record{}
		}
		if res.Fields == nil {
			res.Fields = []coretables.Field{}
		}
		return &QueryTableRecordsOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-table-records",
		Method:      http.MethodGet,
		Path:        "/api/v1/tables/{id}/records",
		Summary:     "List table records (GET convenience route with sensitive column stripping)",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *QueryTableRecordsGetInput) (*QueryTableRecordsOutput, error) {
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
		res, err := h.Tables.QueryRecords(ctx, in.ID, coretables.QueryRecordsInput{
			Limit:            in.Limit,
			Offset:           in.Offset,
			CanViewSensitive: httpx.CanViewSensitiveColumns(ctx, h.Auth),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if res.Items == nil {
			res.Items = []coretables.Record{}
		}
		return &QueryTableRecordsOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-table-record",
		Method:        http.MethodPost,
		Path:          "/api/v1/tables/{id}/records",
		Summary:       "Create a new record with atomic auto_number and formula recalculation",
		Tags:          []string{"Tables"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateTableRecordInput) (*TableRecordOutput, error) {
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
		rec, err := h.Tables.UpsertRecord(ctx, in.ID, currentTableActor(ctx), coretables.UpsertRecordInput{
			Data:        in.Body.Data,
			CellSources: in.Body.CellSources,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		coretables.StripSensitiveRecord(tws.Fields, &rec, httpx.CanViewSensitiveColumns(ctx, h.Auth))
		return &TableRecordOutput{Body: rec}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-table-record",
		Method:      http.MethodPatch,
		Path:        "/api/v1/tables/{id}/records/{record_id}",
		Summary:     "Update a table record with optimistic data_version locking",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *UpdateTableRecordInput) (*TableRecordOutput, error) {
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
		expectedVer := in.Body.ExpectedDataVersion
		if expectedVer == 0 {
			expectedVer = in.Body.ExpectedVersion
		}
		rec, err := h.Tables.UpsertRecord(ctx, in.ID, currentTableActor(ctx), coretables.UpsertRecordInput{
			RecordID:            in.RecordID,
			Data:                in.Body.Data,
			CellSources:         in.Body.CellSources,
			ExpectedDataVersion: expectedVer,
			ReplaceData:         in.Body.ReplaceData,
			Locked:              in.Body.Locked,
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		coretables.StripSensitiveRecord(tws.Fields, &rec, httpx.CanViewSensitiveColumns(ctx, h.Auth))
		return &TableRecordOutput{Body: rec}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "propose-table-batch",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/{id}/batches/propose",
		Summary:     "Stage an AI/bulk upsert batch with formula dry-run and exception detection",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *BatchProposeInput) (*BatchProposeOutput, error) {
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
		rows := in.Body.Rows
		if len(rows) == 0 {
			rows = in.Body.Operations
		}
		prop, err := h.Tables.ProposeUpsertBatch(ctx, in.ID, currentTableActor(ctx), rows)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		h.persistStagedProposal(ctx, tws.Table, prop, rows, in.Body.Summary, "", httpx.CurrentUserID(ctx))
		coretables.StripSensitiveProposal(tws.Fields, &prop, httpx.CanViewSensitiveColumns(ctx, h.Auth))

		out := &BatchProposeOutput{}
		out.Body.BatchID = prop.ProposalID
		out.Body.ProposalID = prop.ProposalID
		out.Body.TableID = prop.TableID
		out.Body.SummaryText = strings.TrimSpace(in.Body.Summary)
		out.Body.Summary = prop.Summary
		out.Body.Rows = prop.Rows
		out.Body.Items = prop.Rows
		out.Body.ExceptionCount = prop.ExceptionCount
		out.Body.TotalChanges = len(prop.Rows)
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-table-batches",
		Method:      http.MethodGet,
		Path:        "/api/v1/tables/{id}/batches",
		Summary:     "List pending staged AI/bulk diff proposals awaiting review for a table",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*ListTableBatchesOutput, error) {
		if h.Tables == nil {
			out := &ListTableBatchesOutput{}
			out.Body.Items = []StagedBatchProposalItem{}
			return out, nil
		}
		tws, err := h.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, tws.Table.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		canSensitive := httpx.CanViewSensitiveColumns(ctx, h.Auth)
		items := make([]StagedBatchProposalItem, 0)
		seenIDs := make(map[string]struct{})

		// 1. Load durable staged proposals from PostgreSQL (survives restarts & HA).
		if dbBatches, dbErr := h.Tables.ListStagedBatches(ctx, in.ID); dbErr == nil {
			for _, rec := range dbBatches {
				prop := rec.Proposal
				if len(prop.Rows) == 0 && len(rec.Rows) > 0 {
					if rebuilt, pErr := h.Tables.ProposeUpsertBatch(ctx, in.ID, currentTableActor(ctx), rec.Rows); pErr == nil {
						rebuilt.ProposalID = rec.ID
						prop = rebuilt
					}
				}
				coretables.StripSensitiveProposal(tws.Fields, &prop, canSensitive)
				rowsOut := prop.Rows
				if rowsOut == nil {
					rowsOut = []coretables.ProposedRow{}
				}
				seenIDs[rec.ID] = struct{}{}
				items = append(items, StagedBatchProposalItem{
					BatchID:        rec.ID,
					ProposalID:     rec.ID,
					TableID:        rec.TableID,
					SummaryText:    rec.SummaryText,
					Summary:        prop.Summary,
					Rows:           rowsOut,
					Items:          rowsOut,
					ExceptionCount: prop.ExceptionCount,
					TotalChanges:   len(rowsOut),
					CreatedAt:      rec.CreatedAt,
				})
			}
		}

		sort.Slice(items, func(i, j int) bool {
			if items[i].CreatedAt.Equal(items[j].CreatedAt) {
				return items[i].ProposalID > items[j].ProposalID
			}
			return items[i].CreatedAt.After(items[j].CreatedAt)
		})
		out := &ListTableBatchesOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-table-batch",
		Method:      http.MethodDelete,
		Path:        "/api/v1/tables/{id}/batches/{batch_id}",
		Summary:     "Discard a pending staged AI/bulk diff proposal without committing",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *DeleteTableBatchInput) (*httpx.DeletedOutput, error) {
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
		bid := strings.TrimSpace(in.BatchID)
		_, _ = h.Tables.DeleteStagedBatch(ctx, in.ID, bid)
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.BatchID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "commit-table-batch",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/{id}/batches/commit",
		Summary:     "Atomically commit a staged batch with batch_id revision tracking for 1-click undo",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *BatchCommitInput) (*BatchCommitOutput, error) {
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
		batchID := strings.TrimSpace(in.Body.BatchID)
		if batchID == "" {
			batchID = strings.TrimSpace(in.Body.ProposalID)
		}
		rows := in.Body.Rows
		if len(rows) == 0 {
			rows = in.Body.Operations
		}
		if len(rows) == 0 && batchID != "" {
			if dbRec, found, dbErr := h.Tables.GetStagedBatch(ctx, in.ID, batchID); dbErr == nil && found && len(dbRec.Rows) > 0 {
				rows = dbRec.Rows
			}
		}
		res, err := h.Tables.CommitBatch(ctx, in.ID, currentTableActor(ctx), batchID, rows)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if batchID != "" {
			_, _ = h.Tables.DeleteStagedBatch(ctx, in.ID, batchID)
		}
		if res.RecordIDs == nil {
			res.RecordIDs = []string{}
		}
		if res.Exceptions == nil {
			res.Exceptions = []coretables.CellException{}
		}
		out := &BatchCommitOutput{}
		out.Body.BatchID = res.BatchID
		out.Body.Inserted = res.Inserted
		out.Body.Created = res.Inserted
		out.Body.Updated = res.Updated
		out.Body.Applied = res.Inserted + res.Updated
		out.Body.RecordIDs = res.RecordIDs
		out.Body.Exceptions = res.Exceptions
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "undo-table-batch",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/{id}/batches/{batch_id}/undo",
		Summary:     "Atomically undo an entire committed batch in reverse order",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *BatchUndoInput) (*BatchUndoOutput, error) {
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
		res, err := h.Tables.UndoBatch(ctx, in.ID, currentTableActor(ctx), in.BatchID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &BatchUndoOutput{}
		out.Body.BatchID = res.BatchID
		out.Body.UndoBatchID = res.UndoBatchID
		out.Body.Deleted = res.Deleted
		out.Body.Restored = res.Restored
		out.Body.Undone = res.Deleted + res.Restored
		out.Body.RevisionsCreated = res.RevisionsCreated
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-table",
		Method:      http.MethodPatch,
		Path:        "/api/v1/tables/{id}",
		Summary:     "Update table name, description, primary field, or approval lock fields",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *UpdateTableRouteInput) (*TableOutput, error) {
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
		tbl, err := h.Tables.UpdateTable(ctx, in.ID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &TableOutput{Body: tbl}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-table",
		Method:      http.MethodDelete,
		Path:        "/api/v1/tables/{id}",
		Summary:     "Delete a multi-dimensional table and its records",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *httpx.IDPathInput) (*httpx.DeletedOutput, error) {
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
		if err := h.Tables.DeleteTable(ctx, in.ID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-table-view",
		Method:        http.MethodPost,
		Path:          "/api/v1/tables/{id}/views",
		Summary:       "Create a saved view (grid, kanban, calendar, gallery, form) on a table",
		Tags:          []string{"Tables"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateTableViewInput) (*TableViewOutput, error) {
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
		view, err := h.Tables.CreateView(ctx, in.ID, in.Body.Name, in.Body.Kind, in.Body.Config)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &TableViewOutput{Body: view}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-table-view",
		Method:      http.MethodPatch,
		Path:        "/api/v1/tables/{id}/views/{view_id}",
		Summary:     "Update a saved view's name, kind, configuration, or position",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *UpdateTableViewRouteInput) (*TableViewOutput, error) {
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
		view, err := h.Tables.UpdateView(ctx, in.ID, in.ViewID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &TableViewOutput{Body: view}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-table-view",
		Method:      http.MethodDelete,
		Path:        "/api/v1/tables/{id}/views/{view_id}",
		Summary:     "Delete a saved view (protected when it is the last remaining view)",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *TableViewPathInput) (*httpx.DeletedOutput, error) {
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
		if err := h.Tables.DeleteView(ctx, in.ID, in.ViewID); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.ViewID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "reorder-table-fields",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/{id}/fields/reorder",
		Summary:     "Atomically reorder field column positions on a table",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *ReorderTableFieldsInput) (*ReorderTableFieldsOutput, error) {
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
		fields, err := h.Tables.ReorderFields(ctx, in.ID, in.Body.FieldIDs)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &ReorderTableFieldsOutput{}
		out.Body.Items = fields
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "preview-table-formula",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/{id}/fields/preview-formula",
		Summary:     "Validate a formula expression in the sandbox and dry-run against real sample records",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *PreviewTableFormulaInput) (*PreviewTableFormulaOutput, error) {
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
		res, err := h.Tables.PreviewFormula(ctx, in.ID, in.Body.Expression, in.Body.FieldKey, in.Body.SampleLimit, httpx.CanViewSensitiveColumns(ctx, h.Auth))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &PreviewTableFormulaOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "check-table-field-impact",
		Method:      http.MethodGet,
		Path:        "/api/v1/tables/{id}/fields/{field_id}/impact",
		Summary:     "Check dependent formulas, rollups, lookups, and views before modifying or deleting a field",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *TableFieldPathInput) (*FieldImpactOutput, error) {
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
		impact, err := h.Tables.CheckFieldImpact(ctx, in.ID, in.FieldID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &FieldImpactOutput{Body: impact}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-table-field",
		Method:      http.MethodPatch,
		Path:        "/api/v1/tables/{id}/fields/{field_id}",
		Summary:     "Update a table field's name, type, options, position, or sensitivity",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *UpdateTableFieldInput) (*TableFieldOutput, error) {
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
		field, err := h.Tables.UpdateField(ctx, in.ID, in.FieldID, in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &TableFieldOutput{Body: field}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-table-record",
		Method:      http.MethodGet,
		Path:        "/api/v1/tables/{id}/records/{record_id}",
		Summary:     "Get a single table record with sensitive column enforcement",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *TableRecordPathInput) (*TableRecordOutput, error) {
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
		rec, err := h.Tables.GetRecord(ctx, in.ID, in.RecordID, httpx.CanViewSensitiveColumns(ctx, h.Auth))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &TableRecordOutput{Body: rec}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-table-record",
		Method:      http.MethodDelete,
		Path:        "/api/v1/tables/{id}/records/{record_id}",
		Summary:     "Soft-delete a single table record and record a revision",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *TableRecordPathInput) (*httpx.DeletedOutput, error) {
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
		if err := h.Tables.SoftDeleteRecord(ctx, in.ID, in.RecordID, currentTableActor(ctx)); err != nil {
			return nil, httpx.MapErr(err)
		}
		out := &httpx.DeletedOutput{}
		out.Body.Deleted = in.RecordID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "bulk-table-records",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/{id}/records/bulk",
		Summary:     "Atomically update, soft-delete, or duplicate multiple records under one undoable batch_id",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *BulkTableRecordsRouteInput) (*BulkTableRecordsOutput, error) {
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
		res, err := h.Tables.BulkRecords(ctx, in.ID, currentTableActor(ctx), in.Body)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		res.Records = coretables.StripSensitive(tws.Fields, res.Records, httpx.CanViewSensitiveColumns(ctx, h.Auth))
		return &BulkTableRecordsOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "duplicate-table-record",
		Method:        http.MethodPost,
		Path:          "/api/v1/tables/{id}/records/{record_id}/duplicate",
		Summary:       "Duplicate an active table record with a fresh auto_number and recalculated formulas",
		Tags:          []string{"Tables"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *TableRecordPathInput) (*TableRecordOutput, error) {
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
		rec, err := h.Tables.DuplicateRecord(ctx, in.ID, in.RecordID, currentTableActor(ctx))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		coretables.StripSensitiveRecord(tws.Fields, &rec, httpx.CanViewSensitiveColumns(ctx, h.Auth))
		return &TableRecordOutput{Body: rec}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "search-table-link-candidates",
		Method:      http.MethodGet,
		Path:        "/api/v1/tables/{id}/link-candidates",
		Summary:     "Search human-readable candidate target records for a link/relation column",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *SearchLinkCandidatesInput) (*SearchLinkCandidatesOutput, error) {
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
		res, err := h.Tables.SearchLinkCandidates(ctx, in.ID, in.FieldID, in.Q, in.Limit, httpx.CanViewSensitiveColumns(ctx, h.Auth))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &SearchLinkCandidatesOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-table-revisions",
		Method:      http.MethodGet,
		Path:        "/api/v1/tables/{id}/revisions",
		Summary:     "List record change revisions with actor display names and server-side sensitive stripping",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *ListTableRevisionsInput) (*ListTableRevisionsOutput, error) {
		if h.Tables == nil {
			out := &ListTableRevisionsOutput{}
			out.Body.Items = []coretables.RecordRevision{}
			return out, nil
		}
		tws, err := h.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if err := httpx.CheckSpacePermission(ctx, h.Auth, tws.Table.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := h.Tables.ListRevisionsFiltered(ctx, in.ID, strings.TrimSpace(in.RecordID), in.Limit, httpx.CanViewSensitiveColumns(ctx, h.Auth))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		if items == nil {
			items = []coretables.RecordRevision{}
		}
		out := &ListTableRevisionsOutput{}
		out.Body.Items = items
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "import-table-csv",
		Method:        http.MethodPost,
		Path:          "/api/v1/tables/{id}/import/csv",
		Summary:       "Import CSV rows into a table with header-to-field mapping and formula recalculation",
		Tags:          []string{"Tables"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *ImportTableCSVInput) (*ImportTableCSVOutput, error) {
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
		actor.Type = coretables.ActorImport
		res, err := h.Tables.ImportCSV(ctx, in.ID, actor, strings.NewReader(in.Body.CSV))
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &ImportTableCSVOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "aggregate-table-records",
		Method:      http.MethodGet,
		Path:        "/api/v1/tables/{id}/aggregate",
		Summary:     "Compute server-side group-by counts and numeric metrics (sum/avg/min/max) for Kanban, KPI, and charts",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *AggregateTableInput) (*AggregateTableOutput, error) {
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
		res, err := h.Tables.AggregateRecords(ctx, in.ID, coretables.AggregateInput{
			GroupBy:                strings.TrimSpace(in.GroupBy),
			Metric:                 strings.TrimSpace(in.Metric),
			MetricField:            strings.TrimSpace(in.MetricField),
			IncludeColumnSummaries: in.IncludeColumnSummaries,
			CanViewSensitive:       httpx.CanViewSensitiveColumns(ctx, h.Auth),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &AggregateTableOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "aggregate-table-records-advanced",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/{id}/aggregate",
		Summary:     "Compute filtered group-by buckets and multi-column footer summaries in one pass",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *AggregateTablePostInput) (*AggregateTableOutput, error) {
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
		metric := strings.TrimSpace(in.Body.Metric)
		if metric == "" {
			metric = strings.TrimSpace(in.Body.AggFn)
		}
		res, err := h.Tables.AggregateRecords(ctx, in.ID, coretables.AggregateInput{
			GroupBy:                strings.TrimSpace(in.Body.GroupBy),
			Metric:                 metric,
			MetricField:            strings.TrimSpace(in.Body.MetricField),
			Filters:                in.Body.Filters,
			FilterConjunction:      in.Body.FilterConjunction,
			Search:                 in.Body.Search,
			IncludeColumnSummaries: in.Body.IncludeColumnSummaries,
			CanViewSensitive:       httpx.CanViewSensitiveColumns(ctx, h.Auth),
		})
		if err != nil {
			return nil, httpx.MapErr(err)
		}
		return &AggregateTableOutput{Body: res}, nil
	})

	// AI routes registered via RegisterHuma
}

type CreateTableViewInput struct {
	ID   string `path:"id"`
	Body struct {
		Name   string         `json:"name" minLength:"1"`
		Kind   string         `json:"kind" default:"grid"`
		Config map[string]any `json:"config,omitempty"`
	}
}

type TableViewOutput struct {
	Body coretables.View
}

type TableFieldPathInput struct {
	ID      string `path:"id"`
	FieldID string `path:"field_id"`
}

type FieldImpactOutput struct {
	Body coretables.FieldImpact
}

type UpdateTableFieldInput struct {
	ID      string `path:"id"`
	FieldID string `path:"field_id"`
	Body    coretables.UpdateFieldInput
}

type TableRecordPathInput struct {
	ID       string `path:"id"`
	RecordID string `path:"record_id"`
}

type ListTableRevisionsInput struct {
	ID       string `path:"id"`
	RecordID string `query:"record_id"`
	Limit    int    `query:"limit" default:"50"`
}

type ListTableRevisionsOutput struct {
	Body struct {
		Items []coretables.RecordRevision `json:"items"`
	}
}

type ImportTableCSVInput struct {
	ID   string `path:"id"`
	Body struct {
		CSV string `json:"csv" minLength:"1"`
	}
}

type ImportTableCSVOutput struct {
	Body coretables.ImportCSVResult
}

type UpdateTableRouteInput struct {
	ID   string `path:"id"`
	Body coretables.UpdateTableInput
}

type TableOutput struct {
	Body coretables.Table
}

type TableViewPathInput struct {
	ID     string `path:"id"`
	ViewID string `path:"view_id"`
}

type UpdateTableViewRouteInput struct {
	ID     string `path:"id"`
	ViewID string `path:"view_id"`
	Body   coretables.UpdateViewInput
}

type ReorderTableFieldsInput struct {
	ID   string `path:"id"`
	Body struct {
		FieldIDs []string `json:"field_ids" minItems:"1"`
	}
}

type ReorderTableFieldsOutput struct {
	Body struct {
		Items []coretables.Field `json:"items"`
	}
}

type PreviewTableFormulaInput struct {
	ID   string `path:"id"`
	Body struct {
		Expression  string `json:"expression"`
		FieldKey    string `json:"field_key,omitempty"`
		SampleLimit int    `json:"sample_limit,omitempty"`
	}
}

type PreviewTableFormulaOutput struct {
	Body coretables.FormulaPreviewResult
}

type BulkTableRecordsRouteInput struct {
	ID   string `path:"id"`
	Body coretables.BulkRecordsInput
}

type BulkTableRecordsOutput struct {
	Body coretables.BulkRecordsResult
}

type SearchLinkCandidatesInput struct {
	ID      string `path:"id"`
	FieldID string `query:"field_id"`
	Q       string `query:"q"`
	Limit   int    `query:"limit" default:"25"`
}

type SearchLinkCandidatesOutput struct {
	Body coretables.LinkCandidatesResult
}

type AggregateTableInput struct {
	ID                     string `path:"id"`
	GroupBy                string `query:"group_by"`
	Metric                 string `query:"metric" default:"count"`
	MetricField            string `query:"metric_field"`
	IncludeColumnSummaries bool   `query:"include_column_summaries" default:"false"`
}

type AggregateTablePostInput struct {
	ID   string `path:"id"`
	Body struct {
		Filters                []coretables.QueryFilter `json:"filters,omitempty"`
		FilterConjunction      string                   `json:"filter_conjunction,omitempty"`
		Search                 string                   `json:"search,omitempty"`
		GroupBy                string                   `json:"group_by,omitempty"`
		Metric                 string                   `json:"metric,omitempty"`
		AggFn                  string                   `json:"agg_fn,omitempty"`
		MetricField            string                   `json:"metric_field,omitempty"`
		IncludeColumnSummaries bool                     `json:"include_column_summaries,omitempty"`
	}
}

type AggregateTableOutput struct {
	Body coretables.AggregateResult
}

func (h *Handler) resolveSpaceAccessFilter(ctx context.Context) (bool, []string, error) {
	if h.Auth == nil {
		return false, nil, nil
	}
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return true, nil, httpx.NewCodedError(http.StatusUnauthorized, "AUTH_UNAUTHORIZED", "authentication required")
	}
	if p.User.Status != auth.StatusActive {
		return true, []string{}, nil
	}
	if httpx.IsAdminRole(p.User.Role) {
		return false, nil, nil
	}
	if h.Store == nil {
		return true, []string{}, nil
	}
	accessible, err := httpx.ListAccessibleSpaces(ctx, h.Auth, h.Store, auth.PermRead)
	if err != nil {
		return true, nil, err
	}
	ids := make([]string, 0, len(accessible))
	for _, sp := range accessible {
		if sp.ID != "" {
			ids = append(ids, sp.ID)
		}
	}
	return true, ids, nil
}

func (h *Handler) handleTableExportCSV() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if h.Tables == nil {
			httpx.WriteRawErr(w, httpx.ErrServiceUnavailable("tables service"))
			return
		}
		tableID := chi.URLParam(r, "id")
		tws, err := h.Tables.GetTableWithSchema(r.Context(), tableID)
		if err != nil {
			httpx.WriteRawErr(w, err)
			return
		}
		if permErr := httpx.CheckSpacePermission(r.Context(), h.Auth, tws.Table.SpaceID, auth.PermRead); permErr != nil {
			httpx.WriteHumaOrPlainErr(w, permErr)
			return
		}
		filename := tws.Table.Slug
		if filename == "" {
			filename = "table"
		}
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s.csv"`, filename))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if err := h.Tables.ExportCSV(r.Context(), tableID, httpx.CanViewSensitiveColumns(r.Context(), h.Auth), w); err != nil {
			httpx.WriteRawErr(w, err)
		}
	}
}

func (h *Handler) handleTableExportXLSX() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if h.Tables == nil {
			httpx.WriteRawErr(w, httpx.ErrServiceUnavailable("tables service"))
			return
		}
		tableID := chi.URLParam(r, "id")
		tws, err := h.Tables.GetTableWithSchema(r.Context(), tableID)
		if err != nil {
			httpx.WriteRawErr(w, err)
			return
		}
		if permErr := httpx.CheckSpacePermission(r.Context(), h.Auth, tws.Table.SpaceID, auth.PermRead); permErr != nil {
			httpx.WriteHumaOrPlainErr(w, permErr)
			return
		}
		filename := tws.Table.Slug
		if filename == "" {
			filename = "table"
		}
		w.Header().Set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s.xlsx"`, filename))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if err := h.Tables.ExportXLSX(r.Context(), tableID, httpx.CanViewSensitiveColumns(r.Context(), h.Auth), w); err != nil {
			httpx.WriteRawErr(w, err)
		}
	}
}

func (h *Handler) handleTableImportPreview() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if h.Tables == nil {
			httpx.WriteRawErr(w, httpx.ErrServiceUnavailable("tables service"))
			return
		}
		tableID := chi.URLParam(r, "id")
		tws, err := h.Tables.GetTableWithSchema(r.Context(), tableID)
		if err != nil {
			httpx.WriteRawErr(w, err)
			return
		}
		if permErr := httpx.CheckSpacePermission(r.Context(), h.Auth, tws.Table.SpaceID, auth.PermWrite); permErr != nil {
			httpx.WriteHumaOrPlainErr(w, permErr)
			return
		}

		format, rawBytes, sheetName, parseErr := readImportPayloadFromRequest(r)
		if parseErr != nil {
			httpx.WriteRawErr(w, fmt.Errorf("%w: %v", coretables.ErrInvalid, parseErr))
			return
		}

		res, err := h.Tables.PreviewImport(r.Context(), tableID, format, rawBytes, sheetName)
		if err != nil {
			httpx.WriteRawErr(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(res)
	}
}

func (h *Handler) handleTableImportCommit() http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if h.Tables == nil {
			httpx.WriteRawErr(w, httpx.ErrServiceUnavailable("tables service"))
			return
		}
		tableID := chi.URLParam(r, "id")
		tws, err := h.Tables.GetTableWithSchema(r.Context(), tableID)
		if err != nil {
			httpx.WriteRawErr(w, err)
			return
		}
		if permErr := httpx.CheckSpacePermission(r.Context(), h.Auth, tws.Table.SpaceID, auth.PermWrite); permErr != nil {
			httpx.WriteHumaOrPlainErr(w, permErr)
			return
		}

		commitIn, parseErr := readImportCommitFromRequest(r)
		if parseErr != nil {
			httpx.WriteRawErr(w, fmt.Errorf("%w: %v", coretables.ErrInvalid, parseErr))
			return
		}

		actor := currentTableActor(r.Context())
		actor.Type = coretables.ActorImport
		res, err := h.Tables.CommitImport(r.Context(), tableID, actor, commitIn)
		if err != nil {
			httpx.WriteRawErr(w, err)
			return
		}

		if commitIn.StageOnly && res.StagedProposal != nil {
			prop := *res.StagedProposal
			stagedRows := make([]coretables.BatchRowInput, 0, len(prop.Rows))
			for _, pr := range prop.Rows {
				stagedRows = append(stagedRows, coretables.BatchRowInput{
					RecordID:    pr.RecordID,
					Data:        pr.AfterData,
					CellSources: pr.CellSources,
				})
			}
			h.persistStagedProposal(r.Context(), tws.Table, prop, stagedRows, "智能导入预审批次", "import_wizard", httpx.CurrentUserID(r.Context()))
			coretables.StripSensitiveProposal(tws.Fields, res.StagedProposal, httpx.CanViewSensitiveColumns(r.Context(), h.Auth))
		}

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(res)
	}
}

func readImportPayloadFromRequest(r *http.Request) (format string, rawBytes []byte, sheetName string, err error) {
	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	if strings.HasPrefix(ct, "multipart/form-data") {
		if err := r.ParseMultipartForm(12 << 20); err != nil {
			return "", nil, "", fmt.Errorf("parse multipart form: %w", err)
		}
		sheetName = strings.TrimSpace(r.FormValue("sheet_name"))
		format = strings.TrimSpace(r.FormValue("format"))
		if file, hdr, fErr := r.FormFile("file"); fErr == nil {
			defer func() { _ = file.Close() }()
			if format == "" && strings.HasSuffix(strings.ToLower(hdr.Filename), ".xlsx") {
				format = "xlsx"
			}
			rawBytes, err = io.ReadAll(io.LimitReader(file, (10<<20)+1))
			if err != nil {
				return "", nil, "", fmt.Errorf("read uploaded file: %w", err)
			}
			return format, rawBytes, sheetName, nil
		}
		if csvStr := r.FormValue("csv"); strings.TrimSpace(csvStr) != "" {
			return "csv", []byte(csvStr), sheetName, nil
		}
		return "", nil, "", fmt.Errorf("missing file or csv field in multipart payload")
	}

	var body struct {
		CSV       string `json:"csv"`
		Format    string `json:"format"`
		SheetName string `json:"sheet_name"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 11<<20)).Decode(&body); err != nil {
		return "", nil, "", fmt.Errorf("invalid json payload: %w", err)
	}
	if strings.TrimSpace(body.CSV) == "" {
		return "", nil, "", fmt.Errorf("csv content is required")
	}
	if body.Format == "" {
		body.Format = "csv"
	}
	return body.Format, []byte(body.CSV), strings.TrimSpace(body.SheetName), nil
}

func readImportCommitFromRequest(r *http.Request) (coretables.ImportCommitInput, error) {
	ct := strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Type")))
	if strings.HasPrefix(ct, "multipart/form-data") {
		if err := r.ParseMultipartForm(12 << 20); err != nil {
			return coretables.ImportCommitInput{}, fmt.Errorf("parse multipart form: %w", err)
		}
		in := coretables.ImportCommitInput{
			Format:          strings.TrimSpace(r.FormValue("format")),
			SheetName:       strings.TrimSpace(r.FormValue("sheet_name")),
			UpsertKeyField:  strings.TrimSpace(r.FormValue("upsert_key_field")),
			SkipInvalidRows: strings.EqualFold(strings.TrimSpace(r.FormValue("skip_invalid_rows")), "true"),
			StageOnly:       strings.EqualFold(strings.TrimSpace(r.FormValue("stage_only")), "true"),
		}
		if rawMap := strings.TrimSpace(r.FormValue("column_mapping")); rawMap != "" {
			var cm map[string]string
			if err := json.Unmarshal([]byte(rawMap), &cm); err != nil {
				return coretables.ImportCommitInput{}, fmt.Errorf("invalid column_mapping json: %w", err)
			}
			in.ColumnMapping = cm
		}
		if file, hdr, fErr := r.FormFile("file"); fErr == nil {
			defer func() { _ = file.Close() }()
			if in.Format == "" && strings.HasSuffix(strings.ToLower(hdr.Filename), ".xlsx") {
				in.Format = "xlsx"
			}
			data, err := io.ReadAll(io.LimitReader(file, (10<<20)+1))
			if err != nil {
				return coretables.ImportCommitInput{}, fmt.Errorf("read uploaded file: %w", err)
			}
			in.RawBytes = data
			return in, nil
		}
		if csvStr := r.FormValue("csv"); strings.TrimSpace(csvStr) != "" {
			in.Format = "csv"
			in.RawBytes = []byte(csvStr)
			return in, nil
		}
		return coretables.ImportCommitInput{}, fmt.Errorf("missing file or csv in multipart payload")
	}

	var body struct {
		CSV             string            `json:"csv"`
		Format          string            `json:"format"`
		SheetName       string            `json:"sheet_name"`
		ColumnMapping   map[string]string `json:"column_mapping"`
		UpsertKeyField  string            `json:"upsert_key_field"`
		SkipInvalidRows bool              `json:"skip_invalid_rows"`
		StageOnly       bool              `json:"stage_only"`
	}
	if err := json.NewDecoder(io.LimitReader(r.Body, 11<<20)).Decode(&body); err != nil {
		return coretables.ImportCommitInput{}, fmt.Errorf("invalid json payload: %w", err)
	}
	if strings.TrimSpace(body.CSV) == "" {
		return coretables.ImportCommitInput{}, fmt.Errorf("csv content is required")
	}
	if body.Format == "" {
		body.Format = "csv"
	}
	return coretables.ImportCommitInput{
		Format:          body.Format,
		RawBytes:        []byte(body.CSV),
		SheetName:       strings.TrimSpace(body.SheetName),
		ColumnMapping:   body.ColumnMapping,
		UpsertKeyField:  strings.TrimSpace(body.UpsertKeyField),
		SkipInvalidRows: body.SkipInvalidRows,
		StageOnly:       body.StageOnly,
	}, nil
}
