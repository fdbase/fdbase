package server

import (
	"context"
	"fmt"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/tables"
	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
)

type stagedProposalCache struct {
	mu    sync.Mutex
	items map[string]stagedProposalEntry
}

type stagedProposalEntry struct {
	proposalID  string
	tableID     string
	rows        []tables.BatchRowInput
	proposal    *tables.BatchProposal
	summaryText string
	createdAt   time.Time
}

func newStagedProposalCache() *stagedProposalCache {
	return &stagedProposalCache{items: make(map[string]stagedProposalEntry)}
}

func (c *stagedProposalCache) pruneLocked(now time.Time) {
	if len(c.items) > 128 {
		for k, v := range c.items {
			if now.Sub(v.createdAt) > 30*time.Minute {
				delete(c.items, k)
			}
		}
	}
}

func (c *stagedProposalCache) put(proposalID, tableID string, rows []tables.BatchRowInput) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now().UTC()
	c.pruneLocked(now)
	copied := make([]tables.BatchRowInput, len(rows))
	copy(copied, rows)
	c.items[proposalID] = stagedProposalEntry{
		proposalID: proposalID,
		tableID:    tableID,
		rows:       copied,
		createdAt:  now,
	}
}

func (c *stagedProposalCache) putProposal(prop tables.BatchProposal, rows []tables.BatchRowInput, summaryText string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	now := time.Now().UTC()
	c.pruneLocked(now)
	copiedRows := make([]tables.BatchRowInput, len(rows))
	copy(copiedRows, rows)
	propCopy := prop
	if prop.Rows != nil {
		propCopy.Rows = make([]tables.ProposedRow, len(prop.Rows))
		copy(propCopy.Rows, prop.Rows)
	}
	c.items[prop.ProposalID] = stagedProposalEntry{
		proposalID:  prop.ProposalID,
		tableID:     prop.TableID,
		rows:        copiedRows,
		proposal:    &propCopy,
		summaryText: strings.TrimSpace(summaryText),
		createdAt:   now,
	}
}

func (c *stagedProposalCache) listForTable(tableID string) []stagedProposalEntry {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]stagedProposalEntry, 0)
	for _, entry := range c.items {
		if entry.tableID == tableID {
			out = append(out, entry)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].createdAt.Equal(out[j].createdAt) {
			return out[i].proposalID > out[j].proposalID
		}
		return out[i].createdAt.After(out[j].createdAt)
	})
	return out
}

func (c *stagedProposalCache) get(proposalID, tableID string) ([]tables.BatchRowInput, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.items[proposalID]
	if !ok || entry.tableID != tableID {
		return nil, false
	}
	return entry.rows, true
}

func (c *stagedProposalCache) delete(proposalID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.items, proposalID)
}

func (c *stagedProposalCache) deleteForTable(proposalID, tableID string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry, ok := c.items[proposalID]
	if !ok || entry.tableID != tableID {
		return false
	}
	delete(c.items, proposalID)
	return true
}

// --- M3: Multi-Dimensional Tables Schemas ---

type ListTablesQueryInput struct {
	Space string `query:"space"`
}

type ListTablesOutput struct {
	Body struct {
		Items []tables.Table `json:"items"`
	}
}

type CreateSpaceTableInput struct {
	Slug string `path:"slug"`
	Body struct {
		Slug               string                 `json:"slug,omitempty"`
		Name               string                 `json:"name" minLength:"1"`
		Description        string                 `json:"description,omitempty"`
		ApprovalLockFields []string               `json:"approval_lock_fields,omitempty"`
		Fields             []tables.AddFieldInput `json:"fields,omitempty"`
		DefaultViewName    string                 `json:"default_view_name,omitempty"`
	}
}

type TableWithSchemaOutput struct {
	Body tables.TableWithSchema
}

type AddTableFieldInput struct {
	ID   string `path:"id"`
	Body tables.AddFieldInput
}

type TableFieldOutput struct {
	Body tables.Field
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
		Limit   int                  `json:"limit,omitempty" default:"100"`
		Offset  int                  `json:"offset,omitempty" default:"0"`
		Cursor  string               `json:"cursor,omitempty"`
		Filters []tables.QueryFilter `json:"filters,omitempty"`
		Filter  map[string]any       `json:"filter,omitempty"`
		Sorts   []tables.QuerySort   `json:"sorts,omitempty"`
		Sort    []TableSortSpec      `json:"sort,omitempty"`
	}
}

type QueryTableRecordsGetInput struct {
	ID     string `path:"id"`
	Limit  int    `query:"limit" default:"50"`
	Offset int    `query:"offset" default:"0"`
}

type QueryTableRecordsOutput struct {
	Body tables.QueryRecordsResult
}

type CreateTableRecordInput struct {
	ID   string `path:"id"`
	Body struct {
		Data        map[string]any               `json:"data"`
		CellSources map[string]tables.CellSource `json:"cell_sources,omitempty"`
	}
}

type UpdateTableRecordInput struct {
	ID       string `path:"id"`
	RecordID string `path:"record_id"`
	Body     struct {
		Data                map[string]any               `json:"data"`
		CellSources         map[string]tables.CellSource `json:"cell_sources,omitempty"`
		ExpectedDataVersion int                          `json:"expected_data_version,omitempty"`
		ExpectedVersion     int                          `json:"expected_version,omitempty"`
		ReplaceData         bool                         `json:"replace_data,omitempty"`
		Locked              *bool                        `json:"locked,omitempty"`
	}
}

type TableRecordOutput struct {
	Body tables.Record
}

type BatchProposeInput struct {
	ID   string `path:"id"`
	Body struct {
		Rows       []tables.BatchRowInput `json:"rows,omitempty"`
		Operations []tables.BatchRowInput `json:"operations,omitempty"`
		Summary    string                 `json:"summary,omitempty"`
	}
}

type BatchProposeOutput struct {
	Body struct {
		BatchID        string                      `json:"batch_id"`
		ProposalID     string                      `json:"proposal_id"`
		TableID        string                      `json:"table_id"`
		SummaryText    string                      `json:"summary_text,omitempty"`
		Summary        tables.BatchProposalSummary `json:"summary"`
		Rows           []tables.ProposedRow        `json:"rows"`
		Items          []tables.ProposedRow        `json:"items"`
		ExceptionCount int                         `json:"exception_count"`
		TotalChanges   int                         `json:"total_changes"`
	}
}

type StagedBatchProposalItem struct {
	BatchID        string                      `json:"batch_id"`
	ProposalID     string                      `json:"proposal_id"`
	TableID        string                      `json:"table_id"`
	SummaryText    string                      `json:"summary_text,omitempty"`
	Summary        tables.BatchProposalSummary `json:"summary"`
	Rows           []tables.ProposedRow        `json:"rows"`
	Items          []tables.ProposedRow        `json:"items"`
	ExceptionCount int                         `json:"exception_count"`
	TotalChanges   int                         `json:"total_changes"`
	CreatedAt      time.Time                   `json:"created_at"`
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
		BatchID    string                 `json:"batch_id,omitempty"`
		ProposalID string                 `json:"proposal_id,omitempty"`
		Rows       []tables.BatchRowInput `json:"rows,omitempty"`
		Operations []tables.BatchRowInput `json:"operations,omitempty"`
		Summary    string                 `json:"summary,omitempty"`
	}
}

type BatchCommitOutput struct {
	Body struct {
		BatchID    string                 `json:"batch_id"`
		Inserted   int                    `json:"inserted"`
		Created    int                    `json:"created"`
		Updated    int                    `json:"updated"`
		Applied    int                    `json:"applied"`
		RecordIDs  []string               `json:"record_ids"`
		Exceptions []tables.CellException `json:"exceptions"`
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

func registerTableRoutes(api huma.API, deps Dependencies, proposals *stagedProposalCache) {
	huma.Register(api, huma.Operation{
		OperationID: "list-tables",
		Method:      http.MethodGet,
		Path:        "/api/v1/tables",
		Summary:     "List multi-dimensional tables across organization or space",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *ListTablesQueryInput) (*ListTablesOutput, error) {
		if deps.Tables == nil {
			out := &ListTablesOutput{}
			out.Body.Items = []tables.Table{}
			return out, nil
		}
		filter := tables.ListTablesFilter{
			OrgID:     currentOrgID(ctx),
			SpaceSlug: strings.TrimSpace(in.Space),
		}
		if filter.SpaceSlug != "" {
			sp, err := deps.Store.GetSpaceBySlug(ctx, filter.SpaceSlug)
			if err != nil {
				return nil, mapErr(err)
			}
			if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
				return nil, err
			}
			filter.SpaceID = sp.ID
		}
		items, err := deps.Tables.ListTables(ctx, filter)
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []tables.Table{}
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
		if deps.Tables == nil {
			out := &ListTablesOutput{}
			out.Body.Items = []tables.Table{}
			return out, nil
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := deps.Tables.ListTables(ctx, tables.ListTablesFilter{
			OrgID:   currentOrgID(ctx),
			SpaceID: sp.ID,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []tables.Table{}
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
		if deps.Tables == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "tables service requires PostgreSQL backend")
		}
		sp, err := deps.Store.GetSpaceBySlug(ctx, in.Slug)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, sp.ID, auth.PermWrite); err != nil {
			return nil, err
		}
		res, err := deps.Tables.CreateTable(ctx, tables.CreateTableInput{
			OrgID:              currentOrgID(ctx),
			SpaceID:            sp.ID,
			SpaceSlug:          sp.Slug,
			Slug:               in.Body.Slug,
			Name:               in.Body.Name,
			Description:        in.Body.Description,
			ApprovalLockFields: in.Body.ApprovalLockFields,
			CreatedBy:          currentUserID(ctx),
			Fields:             in.Body.Fields,
			DefaultViewName:    in.Body.DefaultViewName,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &TableWithSchemaOutput{Body: res}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "get-table-schema",
		Method:      http.MethodGet,
		Path:        "/api/v1/tables/{id}",
		Summary:     "Get table metadata, fields, and views",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *IDPathInput) (*TableWithSchemaOutput, error) {
		if deps.Tables == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "tables service requires PostgreSQL backend")
		}
		res, err := deps.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, res.Table.SpaceID, auth.PermRead); err != nil {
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
		f, err := deps.Tables.AddField(ctx, in.ID, in.Body)
		if err != nil {
			return nil, mapErr(err)
		}
		return &TableFieldOutput{Body: f}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-table-field",
		Method:      http.MethodDelete,
		Path:        "/api/v1/tables/{id}/fields/{field_id}",
		Summary:     "Delete a table field after dependency impact check",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *DeleteTableFieldInput) (*DeletedOutput, error) {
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
		if err := deps.Tables.DeleteField(ctx, in.ID, in.FieldID, in.Force); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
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
		if deps.Tables == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "tables service requires PostgreSQL backend")
		}
		if _, err := requireAdminOrOwner(ctx, deps); err != nil {
			return nil, err
		}
		idxName, err := deps.Tables.ToggleFieldIndex(ctx, nil, in.ID, in.FieldID, in.Body.Enable)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.Tables == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "tables service requires PostgreSQL backend")
		}
		tws, err := deps.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, tws.Table.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}

		filters := make([]tables.QueryFilter, 0, len(in.Body.Filters)+len(in.Body.Filter))
		filters = append(filters, in.Body.Filters...)
		for k, v := range in.Body.Filter {
			if strings.TrimSpace(k) != "" {
				filters = append(filters, tables.QueryFilter{Field: k, Op: "eq", Value: v})
			}
		}
		sorts := make([]tables.QuerySort, 0, len(in.Body.Sorts)+len(in.Body.Sort))
		sorts = append(sorts, in.Body.Sorts...)
		for _, s := range in.Body.Sort {
			if strings.TrimSpace(s.Field) != "" {
				sorts = append(sorts, tables.QuerySort{
					Field: s.Field,
					Desc:  s.Desc || strings.EqualFold(s.Dir, "desc"),
				})
			}
		}

		res, err := deps.Tables.QueryRecords(ctx, in.ID, tables.QueryRecordsInput{
			Limit:            in.Body.Limit,
			Offset:           in.Body.Offset,
			Cursor:           in.Body.Cursor,
			Filters:          filters,
			Sorts:            sorts,
			CanViewSensitive: canViewSensitiveColumns(ctx, deps),
		})
		if err != nil {
			return nil, mapErr(err)
		}
		if res.Items == nil {
			res.Items = []tables.Record{}
		}
		if res.Fields == nil {
			res.Fields = []tables.Field{}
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
		if deps.Tables == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "tables service requires PostgreSQL backend")
		}
		tws, err := deps.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, tws.Table.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		res, err := deps.Tables.QueryRecords(ctx, in.ID, tables.QueryRecordsInput{
			Limit:            in.Limit,
			Offset:           in.Offset,
			CanViewSensitive: canViewSensitiveColumns(ctx, deps),
		})
		if err != nil {
			return nil, mapErr(err)
		}
		if res.Items == nil {
			res.Items = []tables.Record{}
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
		rec, err := deps.Tables.UpsertRecord(ctx, in.ID, currentTableActor(ctx), tables.UpsertRecordInput{
			Data:        in.Body.Data,
			CellSources: in.Body.CellSources,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		tables.StripSensitiveRecord(tws.Fields, &rec, canViewSensitiveColumns(ctx, deps))
		return &TableRecordOutput{Body: rec}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "update-table-record",
		Method:      http.MethodPatch,
		Path:        "/api/v1/tables/{id}/records/{record_id}",
		Summary:     "Update a table record with optimistic data_version locking",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *UpdateTableRecordInput) (*TableRecordOutput, error) {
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
		expectedVer := in.Body.ExpectedDataVersion
		if expectedVer == 0 {
			expectedVer = in.Body.ExpectedVersion
		}
		rec, err := deps.Tables.UpsertRecord(ctx, in.ID, currentTableActor(ctx), tables.UpsertRecordInput{
			RecordID:            in.RecordID,
			Data:                in.Body.Data,
			CellSources:         in.Body.CellSources,
			ExpectedDataVersion: expectedVer,
			ReplaceData:         in.Body.ReplaceData,
			Locked:              in.Body.Locked,
		})
		if err != nil {
			return nil, mapErr(err)
		}
		tables.StripSensitiveRecord(tws.Fields, &rec, canViewSensitiveColumns(ctx, deps))
		return &TableRecordOutput{Body: rec}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "propose-table-batch",
		Method:      http.MethodPost,
		Path:        "/api/v1/tables/{id}/batches/propose",
		Summary:     "Stage an AI/bulk upsert batch with formula dry-run and exception detection",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *BatchProposeInput) (*BatchProposeOutput, error) {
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
		rows := in.Body.Rows
		if len(rows) == 0 {
			rows = in.Body.Operations
		}
		prop, err := deps.Tables.ProposeUpsertBatch(ctx, in.ID, currentTableActor(ctx), rows)
		if err != nil {
			return nil, mapErr(err)
		}
		proposals.putProposal(prop, rows, in.Body.Summary)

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
	}, func(ctx context.Context, in *IDPathInput) (*ListTableBatchesOutput, error) {
		if deps.Tables == nil {
			out := &ListTableBatchesOutput{}
			out.Body.Items = []StagedBatchProposalItem{}
			return out, nil
		}
		tws, err := deps.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, tws.Table.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		entries := proposals.listForTable(in.ID)
		items := make([]StagedBatchProposalItem, 0, len(entries))
		for _, entry := range entries {
			var prop tables.BatchProposal
			if entry.proposal != nil {
				prop = *entry.proposal
			} else if len(entry.rows) > 0 {
				rebuilt, pErr := deps.Tables.ProposeUpsertBatch(ctx, in.ID, currentTableActor(ctx), entry.rows)
				if pErr != nil {
					continue
				}
				rebuilt.ProposalID = entry.proposalID
				prop = rebuilt
			} else {
				continue
			}
			rowsOut := prop.Rows
			if rowsOut == nil {
				rowsOut = []tables.ProposedRow{}
			}
			items = append(items, StagedBatchProposalItem{
				BatchID:        entry.proposalID,
				ProposalID:     entry.proposalID,
				TableID:        entry.tableID,
				SummaryText:    entry.summaryText,
				Summary:        prop.Summary,
				Rows:           rowsOut,
				Items:          rowsOut,
				ExceptionCount: prop.ExceptionCount,
				TotalChanges:   len(rowsOut),
				CreatedAt:      entry.createdAt,
			})
		}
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
	}, func(ctx context.Context, in *DeleteTableBatchInput) (*DeletedOutput, error) {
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
		proposals.deleteForTable(strings.TrimSpace(in.BatchID), in.ID)
		out := &DeletedOutput{}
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
		batchID := strings.TrimSpace(in.Body.BatchID)
		if batchID == "" {
			batchID = strings.TrimSpace(in.Body.ProposalID)
		}
		rows := in.Body.Rows
		if len(rows) == 0 {
			rows = in.Body.Operations
		}
		if len(rows) == 0 && batchID != "" {
			if cached, ok := proposals.get(batchID, in.ID); ok {
				rows = cached
			}
		}
		res, err := deps.Tables.CommitBatch(ctx, in.ID, currentTableActor(ctx), batchID, rows)
		if err != nil {
			return nil, mapErr(err)
		}
		if batchID != "" {
			proposals.delete(batchID)
		}
		if res.RecordIDs == nil {
			res.RecordIDs = []string{}
		}
		if res.Exceptions == nil {
			res.Exceptions = []tables.CellException{}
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
		res, err := deps.Tables.UndoBatch(ctx, in.ID, currentTableActor(ctx), in.BatchID)
		if err != nil {
			return nil, mapErr(err)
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
		OperationID: "delete-table",
		Method:      http.MethodDelete,
		Path:        "/api/v1/tables/{id}",
		Summary:     "Delete a multi-dimensional table and its records",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *IDPathInput) (*DeletedOutput, error) {
		if deps.Tables == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "tables service requires PostgreSQL backend")
		}
		tws, err := deps.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, tws.Table.SpaceID, auth.PermAdmin); err != nil {
			return nil, err
		}
		if err := deps.Tables.DeleteTable(ctx, in.ID); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
		out.Body.Deleted = in.ID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID:   "create-table-view",
		Method:        http.MethodPost,
		Path:          "/api/v1/tables/{id}/views",
		Summary:       "Create a saved view (grid, kanban, calendar, form) on a table",
		Tags:          []string{"Tables"},
		DefaultStatus: http.StatusCreated,
	}, func(ctx context.Context, in *CreateTableViewInput) (*TableViewOutput, error) {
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
		view, err := deps.Tables.CreateView(ctx, in.ID, in.Body.Name, in.Body.Kind, in.Body.Config)
		if err != nil {
			return nil, mapErr(err)
		}
		return &TableViewOutput{Body: view}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "check-table-field-impact",
		Method:      http.MethodGet,
		Path:        "/api/v1/tables/{id}/fields/{field_id}/impact",
		Summary:     "Check dependent formulas, rollups, lookups, and views before modifying or deleting a field",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *TableFieldPathInput) (*FieldImpactOutput, error) {
		if deps.Tables == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "tables service requires PostgreSQL backend")
		}
		tws, err := deps.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, tws.Table.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		impact, err := deps.Tables.CheckFieldImpact(ctx, in.ID, in.FieldID)
		if err != nil {
			return nil, mapErr(err)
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
		field, err := deps.Tables.UpdateField(ctx, in.ID, in.FieldID, in.Body)
		if err != nil {
			return nil, mapErr(err)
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
		if deps.Tables == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "tables service requires PostgreSQL backend")
		}
		tws, err := deps.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, tws.Table.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		rec, err := deps.Tables.GetRecord(ctx, in.ID, in.RecordID, canViewSensitiveColumns(ctx, deps))
		if err != nil {
			return nil, mapErr(err)
		}
		return &TableRecordOutput{Body: rec}, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "delete-table-record",
		Method:      http.MethodDelete,
		Path:        "/api/v1/tables/{id}/records/{record_id}",
		Summary:     "Soft-delete a single table record and record a revision",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *TableRecordPathInput) (*DeletedOutput, error) {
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
		if err := deps.Tables.SoftDeleteRecord(ctx, in.ID, in.RecordID, currentTableActor(ctx)); err != nil {
			return nil, mapErr(err)
		}
		out := &DeletedOutput{}
		out.Body.Deleted = in.RecordID
		return out, nil
	})

	huma.Register(api, huma.Operation{
		OperationID: "list-table-revisions",
		Method:      http.MethodGet,
		Path:        "/api/v1/tables/{id}/revisions",
		Summary:     "List record change revisions for a table or specific record",
		Tags:        []string{"Tables"},
	}, func(ctx context.Context, in *ListTableRevisionsInput) (*ListTableRevisionsOutput, error) {
		if deps.Tables == nil {
			out := &ListTableRevisionsOutput{}
			out.Body.Items = []tables.RecordRevision{}
			return out, nil
		}
		tws, err := deps.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, tws.Table.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		items, err := deps.Tables.ListRevisions(ctx, in.ID, strings.TrimSpace(in.RecordID), in.Limit)
		if err != nil {
			return nil, mapErr(err)
		}
		if items == nil {
			items = []tables.RecordRevision{}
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
		actor := currentTableActor(ctx)
		actor.Type = tables.ActorImport
		res, err := deps.Tables.ImportCSV(ctx, in.ID, actor, strings.NewReader(in.Body.CSV))
		if err != nil {
			return nil, mapErr(err)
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
		if deps.Tables == nil {
			return nil, huma.NewError(http.StatusServiceUnavailable, "tables service requires PostgreSQL backend")
		}
		tws, err := deps.Tables.GetTableWithSchema(ctx, in.ID)
		if err != nil {
			return nil, mapErr(err)
		}
		if err := checkSpacePermission(ctx, deps, tws.Table.SpaceID, auth.PermRead); err != nil {
			return nil, err
		}
		res, err := deps.Tables.AggregateRecords(ctx, in.ID, tables.AggregateInput{
			GroupBy:          strings.TrimSpace(in.GroupBy),
			Metric:           strings.TrimSpace(in.Metric),
			MetricField:      strings.TrimSpace(in.MetricField),
			CanViewSensitive: canViewSensitiveColumns(ctx, deps),
		})
		if err != nil {
			return nil, mapErr(err)
		}
		return &AggregateTableOutput{Body: res}, nil
	})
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
	Body tables.View
}

type TableFieldPathInput struct {
	ID      string `path:"id"`
	FieldID string `path:"field_id"`
}

type FieldImpactOutput struct {
	Body tables.FieldImpact
}

type UpdateTableFieldInput struct {
	ID      string `path:"id"`
	FieldID string `path:"field_id"`
	Body    tables.UpdateFieldInput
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
		Items []tables.RecordRevision `json:"items"`
	}
}

type ImportTableCSVInput struct {
	ID   string `path:"id"`
	Body struct {
		CSV string `json:"csv" minLength:"1"`
	}
}

type ImportTableCSVOutput struct {
	Body tables.ImportCSVResult
}

type AggregateTableInput struct {
	ID          string `path:"id"`
	GroupBy     string `query:"group_by"`
	Metric      string `query:"metric" default:"count"`
	MetricField string `query:"metric_field"`
}

type AggregateTableOutput struct {
	Body tables.AggregateResult
}

func handleTableExportCSV(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.Tables == nil {
			http.Error(w, "tables service unavailable", http.StatusServiceUnavailable)
			return
		}
		tableID := chi.URLParam(r, "id")
		tws, err := deps.Tables.GetTableWithSchema(r.Context(), tableID)
		if err != nil {
			writeRawErr(w, err)
			return
		}
		if permErr := checkSpacePermission(r.Context(), deps, tws.Table.SpaceID, auth.PermRead); permErr != nil {
			writeHumaOrPlainErr(w, permErr)
			return
		}
		filename := tws.Table.Slug
		if filename == "" {
			filename = "table"
		}
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s.csv"`, filename))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if err := deps.Tables.ExportCSV(r.Context(), tableID, canViewSensitiveColumns(r.Context(), deps), w); err != nil {
			writeRawErr(w, err)
		}
	}
}

func handleTableExportXLSX(deps Dependencies) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if deps.Tables == nil {
			http.Error(w, "tables service unavailable", http.StatusServiceUnavailable)
			return
		}
		tableID := chi.URLParam(r, "id")
		tws, err := deps.Tables.GetTableWithSchema(r.Context(), tableID)
		if err != nil {
			writeRawErr(w, err)
			return
		}
		if permErr := checkSpacePermission(r.Context(), deps, tws.Table.SpaceID, auth.PermRead); permErr != nil {
			writeHumaOrPlainErr(w, permErr)
			return
		}
		filename := tws.Table.Slug
		if filename == "" {
			filename = "table"
		}
		w.Header().Set("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")
		w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s.xlsx"`, filename))
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if err := deps.Tables.ExportXLSX(r.Context(), tableID, canViewSensitiveColumns(r.Context(), deps), w); err != nil {
			writeRawErr(w, err)
		}
	}
}
