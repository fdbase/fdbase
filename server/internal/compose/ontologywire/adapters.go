// Package ontologywire provides zero-SQL composition adapters wiring L1/L2/L3 services
// into modules/ontology's narrow interfaces without creating any cross-module Go imports.
package ontologywire

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/modules/collab"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// DefaultMaxTableScanRows bounds unbounded TablesAdapter.QueryTableRows scans to protect
// memory on huge tables while failing explicitly instead of silently truncating rows.
const DefaultMaxTableScanRows = 50000

// ErrTableScanLimitExceeded is returned when TablesAdapter.QueryTableRows encounters more
// rows than MaxScanRows without an explicit caller page limit (never silently truncates).
var ErrTableScanLimitExceeded = errors.New("ontology/tables: table scan exceeded maximum row limit")

type tablePrincipalContextKey struct{}

// WithTablePrincipal attaches an extsdk.Principal to ctx for TablesAdapter read-path
// sensitive-column authorization. When absent (and no auth.Principal is in ctx),
// TablesAdapter fails closed and strips sensitive columns.
func WithTablePrincipal(ctx context.Context, p extsdk.Principal) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	return context.WithValue(ctx, tablePrincipalContextKey{}, p)
}

func isSensitiveAuthorizedRole(role string) bool {
	r := strings.ToLower(strings.TrimSpace(role))
	return r == auth.RoleOwner || r == auth.RoleAdmin
}

func normalizeOntologyActorType(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case tables.ActorUser:
		return tables.ActorUser
	case tables.ActorAgent, "ai", "bot", "service_agent":
		return tables.ActorAgent
	case tables.ActorWorkflow, "automation", "cron":
		return tables.ActorWorkflow
	case tables.ActorImport:
		return tables.ActorImport
	case tables.ActorSystem, "service":
		return tables.ActorSystem
	default:
		return ""
	}
}

func resolveTableActor(ctx context.Context, principal extsdk.Principal) tables.Actor {
	actorType := ""
	runID := ""

	if raw, ok := principal.Attr("actor_type"); ok {
		if s, ok := raw.(string); ok {
			actorType = normalizeOntologyActorType(s)
		}
	}
	if raw, ok := principal.Attr("run_id"); ok {
		if s, ok := raw.(string); ok {
			runID = strings.TrimSpace(s)
		}
	}
	if runID == "" {
		if raw, ok := principal.Attr("agent_run_id"); ok {
			if s, ok := raw.(string); ok {
				runID = strings.TrimSpace(s)
			}
		}
	}
	if actorType == "" {
		actorType = normalizeOntologyActorType(principal.Role)
	}
	if actorType == "" {
		uid := strings.ToLower(strings.TrimSpace(principal.UserID))
		switch {
		case strings.HasPrefix(uid, "agent:") || strings.HasPrefix(uid, "ai-") || uid == "agent" || uid == "ai-hub":
			actorType = tables.ActorAgent
		case strings.HasPrefix(uid, "workflow:") || strings.HasPrefix(uid, "wf:") || uid == "workflow":
			actorType = tables.ActorWorkflow
		case strings.HasPrefix(uid, "import:") || uid == "import":
			actorType = tables.ActorImport
		case strings.HasPrefix(uid, "system:") || uid == "system":
			actorType = tables.ActorSystem
		}
	}
	if p, ok := auth.PrincipalFromContext(ctx); ok {
		if actorType == "" {
			if raw, ok := p.Attr("actor_type"); ok {
				if s, ok := raw.(string); ok {
					actorType = normalizeOntologyActorType(s)
				}
			}
		}
		if runID == "" {
			if raw, ok := p.Attr("run_id"); ok {
				if s, ok := raw.(string); ok {
					runID = strings.TrimSpace(s)
				}
			}
		}
	}
	if actorType == "" {
		actorType = tables.ActorUser
	}
	return tables.Actor{
		Type:  actorType,
		ID:    strings.TrimSpace(principal.UserID),
		RunID: runID,
	}
}

// TablesAdapter adapts *tables.Store to ontology.NativeTableBackend, PagedNativeTableBackend,
// and NativeTableStorageInspector.
type TablesAdapter struct {
	Store       *tables.Store
	MaxScanRows int // defaults to DefaultMaxTableScanRows when <= 0
}

var _ ontology.NativeTableStorageInspector = (*TablesAdapter)(nil)

func (a *TablesAdapter) InspectTableStorage(ctx context.Context, spaceID, tableSlug string) (*ontology.TableStorageInfo, error) {
	if a == nil || a.Store == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	tws, err := a.Store.GetTableBySlug(ctx, spaceID, tableSlug)
	if err != nil {
		return nil, err
	}
	colMap := make(map[string]string, len(tws.Fields))
	fieldTypes := make(map[string]string, len(tws.Fields))
	for _, f := range tws.Fields {
		if strings.TrimSpace(f.PhysicalCol) != "" {
			colMap[f.FieldKey] = f.PhysicalCol
		}
		fieldTypes[f.FieldKey] = tables.NormalizeFieldType(f.Type)
	}
	return &ontology.TableStorageInfo{
		StorageTier: tws.Table.StorageTier,
		ColumnMap:   colMap,
		FieldTypes:  fieldTypes,
	}, nil
}

func (a *TablesAdapter) maxScanRows() int {
	if a != nil && a.MaxScanRows > 0 {
		return a.MaxScanRows
	}
	return DefaultMaxTableScanRows
}

// canViewSensitive checks the caller's Principal in ctx for sensitive-column access.
// Strict fail-closed: returns true ONLY for owner/admin principals; absent or non-admin -> false.
func (a *TablesAdapter) canViewSensitive(ctx context.Context) bool {
	if ctx == nil {
		return false
	}
	if p, ok := ctx.Value(tablePrincipalContextKey{}).(extsdk.Principal); ok {
		return isSensitiveAuthorizedRole(p.Role)
	}
	if p, ok := auth.PrincipalFromContext(ctx); ok {
		return isSensitiveAuthorizedRole(p.User.Role)
	}
	return false
}

func (a *TablesAdapter) canViewSensitiveForPrincipal(ctx context.Context, p extsdk.Principal) bool {
	if strings.TrimSpace(p.Role) != "" {
		return isSensitiveAuthorizedRole(p.Role)
	}
	return a.canViewSensitive(ctx)
}

func buildTableSorts(fields []tables.Field, reqSorts []ontology.SortSpec) ([]tables.QuerySort, bool) {
	if len(reqSorts) == 0 {
		return nil, true
	}
	fieldSet := make(map[string]struct{}, len(fields)+3)
	for _, f := range fields {
		fieldSet[f.FieldKey] = struct{}{}
	}
	fieldSet["auto_number"] = struct{}{}
	fieldSet["created_at"] = struct{}{}
	fieldSet["updated_at"] = struct{}{}

	out := make([]tables.QuerySort, 0, len(reqSorts))
	for _, sp := range reqSorts {
		key := strings.TrimSpace(sp.Property)
		if _, ok := fieldSet[key]; !ok {
			return nil, false
		}
		out = append(out, tables.QuerySort{Field: key, Desc: sp.Desc})
	}
	return out, true
}

func (a *TablesAdapter) withPrincipalCtx(ctx context.Context) context.Context {
	if ctx == nil {
		return context.Background()
	}
	if p, ok := ctx.Value(tablePrincipalContextKey{}).(extsdk.Principal); ok {
		return tables.WithPrincipal(ctx, p)
	}
	return ctx
}

// DescribeTableSchema implements ontology.TableSchemaDescriber so modules/ontology can
// automatically maintain implicit `ontology://<space>/<table_slug>` ObjectTypes on schema changes.
func (a *TablesAdapter) DescribeTableSchema(ctx context.Context, spaceID, tableSlug string) (*ontology.TableSchemaDescriptor, error) {
	if a == nil || a.Store == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	tws, err := a.Store.GetTableBySlug(ctx, spaceID, tableSlug)
	if err != nil {
		return nil, err
	}
	fields := make([]ontology.TableFieldDescriptor, 0, len(tws.Fields))
	for _, f := range tws.Fields {
		fields = append(fields, ontology.TableFieldDescriptor{
			FieldKey:  f.FieldKey,
			Name:      f.Name,
			Type:      f.Type,
			Indexed:   f.Indexed,
			Sensitive: f.Sensitive,
			Options:   f.Options,
		})
	}
	return &ontology.TableSchemaDescriptor{
		TableID:     tws.Table.ID,
		TableSlug:   tws.Table.Slug,
		TableName:   tws.Table.Name,
		Description: tws.Table.Description,
		SpaceID:     tws.Table.SpaceID,
		OrgID:       tws.Table.OrgID,
		Fields:      fields,
	}, nil
}

// QueryTablePage executes a single SQL-pushed query with Filter/Sort/Limit/Offset and exact COUNT(*)
// when all sort fields are backed by table columns and req.Limit is within tables.MaxQueryLimit.
func (a *TablesAdapter) QueryTablePage(ctx context.Context, spaceID, tableSlug string, req ontology.TableQueryRequest) (*ontology.BackingQueryPage, error) {
	if a == nil || a.Store == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	ctx = a.withPrincipalCtx(ctx)
	if req.Limit <= 0 || req.Limit > tables.MaxQueryLimit {
		return &ontology.BackingQueryPage{Pushed: false}, nil
	}
	tws, err := a.Store.GetTableBySlug(ctx, spaceID, tableSlug)
	if err != nil {
		return nil, err
	}
	sorts, allSortable := buildTableSorts(tws.Fields, req.Sort)
	if !allSortable {
		return &ontology.BackingQueryPage{Pushed: false}, nil
	}
	spaceSeg := strings.TrimSpace(req.SpaceSlug)
	if spaceSeg == "" {
		spaceSeg = spaceID
	}
	extraSQL, extraArgs := ontology.CombineParameterizedWhereSQL(req.OSPWhereSQL, req.OSPWhereArgs, req.FilterWhereSQL, req.FilterWhereArgs)
	res, err := a.Store.QueryRecords(ctx, tws.Table.ID, tables.QueryRecordsInput{
		Limit:            req.Limit,
		Offset:           max(0, req.Offset),
		Sorts:            sorts,
		CanViewSensitive: a.canViewSensitive(ctx),
		SkipTotal:        req.SkipTotal,
		ExtraWhereSQL:    extraSQL,
		ExtraWhereArgs:   extraArgs,
	})
	if err != nil {
		return nil, err
	}
	out := make([]ontology.BackingRecord, 0, len(res.Items))
	for _, r := range res.Items {
		out = append(out, tableRecordToBacking(spaceSeg, tws.Table.ID, r))
	}
	return &ontology.BackingQueryPage{
		Records: out,
		Total:   int(res.Total),
		Pushed:  true,
	}, nil
}

func (a *TablesAdapter) QueryTableRows(ctx context.Context, spaceID, tableSlug string, req ontology.TableQueryRequest) ([]ontology.BackingRecord, error) {
	if a == nil || a.Store == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	ctx = a.withPrincipalCtx(ctx)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	maxScan := a.maxScanRows()
	if req.Limit > maxScan {
		return nil, fmt.Errorf("%w: requested limit %d exceeds max %d", ErrTableScanLimitExceeded, req.Limit, maxScan)
	}
	tws, err := a.Store.GetTableBySlug(ctx, spaceID, tableSlug)
	if err != nil {
		return nil, err
	}
	spaceSeg := strings.TrimSpace(req.SpaceSlug)
	if spaceSeg == "" {
		spaceSeg = spaceID
	}
	canViewSensitive := a.canViewSensitive(ctx)
	extraSQL, extraArgs := ontology.CombineParameterizedWhereSQL(req.OSPWhereSQL, req.OSPWhereArgs, req.FilterWhereSQL, req.FilterWhereArgs)
	sorts, allSortable := buildTableSorts(tws.Fields, req.Sort)
	if !allSortable {
		sorts = nil
	}

	// Single-query fast path when caller requests a bounded page with Limit <= tables.MaxQueryLimit.
	if req.Limit > 0 && req.Limit <= tables.MaxQueryLimit {
		res, err := a.Store.QueryRecords(ctx, tws.Table.ID, tables.QueryRecordsInput{
			Limit:            req.Limit,
			Offset:           max(0, req.Offset),
			Sorts:            sorts,
			CanViewSensitive: canViewSensitive,
			SkipTotal:        true,
			ExtraWhereSQL:    extraSQL,
			ExtraWhereArgs:   extraArgs,
		})
		if err != nil {
			return nil, err
		}
		out := make([]ontology.BackingRecord, 0, len(res.Items))
		for _, r := range res.Items {
			out = append(out, tableRecordToBacking(spaceSeg, tws.Table.ID, r))
		}
		return out, nil
	}

	// Push OSP/Filter predicates down to PostgreSQL 17 via strictly validated ExtraWhereSQL/ExtraWhereArgs
	// and stream in bounded batches. If an unbounded scan exceeds maxScan, fail explicitly with
	// ErrTableScanLimitExceeded instead of silently truncating rows.
	const pageSize = 500
	scanCap := maxScan
	if req.Limit > 0 && req.Limit < scanCap {
		scanCap = req.Limit
	}
	var (
		out    []ontology.BackingRecord
		cursor string
		offset = max(0, req.Offset)
	)
	for len(out) < scanCap {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		batchLimit := pageSize
		if rem := scanCap - len(out); rem < batchLimit {
			batchLimit = rem
		}
		qIn := tables.QueryRecordsInput{
			Limit:            batchLimit,
			Sorts:            sorts,
			CanViewSensitive: canViewSensitive,
			SkipTotal:        true,
			ExtraWhereSQL:    extraSQL,
			ExtraWhereArgs:   extraArgs,
		}
		if len(sorts) == 0 && offset == 0 {
			qIn.Cursor = cursor
		} else {
			qIn.Offset = offset + len(out)
		}
		res, err := a.Store.QueryRecords(ctx, tws.Table.ID, qIn)
		if err != nil {
			return nil, err
		}
		for _, r := range res.Items {
			out = append(out, tableRecordToBacking(spaceSeg, tws.Table.ID, r))
			if len(out) >= scanCap {
				break
			}
		}
		if len(res.Items) == 0 || res.NextCursor == "" {
			break
		}
		if len(out) >= scanCap {
			if req.Limit > 0 && len(out) >= req.Limit {
				break
			}
			return nil, fmt.Errorf("%w (%d)", ErrTableScanLimitExceeded, maxScan)
		}
		if len(sorts) == 0 && offset == 0 {
			cursor = res.NextCursor
		}
	}
	return out, nil
}

func (a *TablesAdapter) GetTableRow(ctx context.Context, spaceID, tableSlug, recordID string) (*ontology.BackingRecord, error) {
	if a == nil || a.Store == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	ctx = a.withPrincipalCtx(ctx)
	tws, err := a.Store.GetTableBySlug(ctx, spaceID, tableSlug)
	if err != nil {
		return nil, err
	}
	rec, err := a.Store.GetRecord(ctx, tws.Table.ID, recordID, a.canViewSensitive(ctx))
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ontology.ErrNotFound, err)
	}
	br := tableRecordToBacking(spaceID, tws.Table.ID, rec)
	return &br, nil
}

func (a *TablesAdapter) UpsertTableRow(ctx context.Context, spaceID, tableSlug string, actor extsdk.Principal, recordID string, patch map[string]any) (*ontology.BackingRecord, error) {
	if a == nil || a.Store == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	if strings.TrimSpace(actor.UserID) != "" || strings.TrimSpace(actor.Role) != "" || len(actor.Attrs) > 0 {
		ctx = tables.WithPrincipal(ctx, actor)
	} else {
		ctx = a.withPrincipalCtx(ctx)
	}
	tws, err := a.Store.GetTableBySlug(ctx, spaceID, tableSlug)
	if err != nil {
		return nil, err
	}
	rec, err := a.Store.UpsertRecord(ctx, tws.Table.ID, resolveTableActor(ctx, actor), tables.UpsertRecordInput{
		RecordID: recordID,
		Data:     patch,
	})
	if err != nil {
		if errors.Is(err, tables.ErrNotFound) {
			return nil, fmt.Errorf("%w: %v", ontology.ErrNotFound, err)
		}
		return nil, err
	}
	tables.StripSensitiveRecord(tws.Fields, &rec, a.canViewSensitiveForPrincipal(ctx, actor))
	br := tableRecordToBacking(spaceID, tws.Table.ID, rec)
	return &br, nil
}

func (a *TablesAdapter) DeleteTableRow(ctx context.Context, spaceID, tableSlug, recordID string, actor extsdk.Principal) error {
	if a == nil || a.Store == nil {
		return ontology.ErrBackingUnavailable
	}
	if strings.TrimSpace(actor.UserID) != "" || strings.TrimSpace(actor.Role) != "" || len(actor.Attrs) > 0 {
		ctx = tables.WithPrincipal(ctx, actor)
	} else {
		ctx = a.withPrincipalCtx(ctx)
	}
	tws, err := a.Store.GetTableBySlug(ctx, spaceID, tableSlug)
	if err != nil {
		return err
	}
	return a.Store.SoftDeleteRecord(ctx, tws.Table.ID, recordID, resolveTableActor(ctx, actor))
}

func tableRecordToBacking(spaceSlugOrID, tableID string, r tables.Record) ontology.BackingRecord {
	props := make(map[string]any, len(r.Data)+len(r.Computed)+1)
	for k, v := range r.Data {
		props[k] = v
	}
	for k, v := range r.Computed {
		props[k] = v
	}
	props["_record_id"] = r.ID
	t := r.UpdatedAt
	return ontology.BackingRecord{
		ID:         r.ID,
		BackingURI: fmt.Sprintf("fdb://%s/tables/record/%s:%s", spaceSlugOrID, tableID, r.ID),
		Properties: props,
		UpdatedAt:  &t,
	}
}

// DefaultMaxVFSWalkFiles bounds VFSAdapter.walkDir to protect memory on huge directories.
const DefaultMaxVFSWalkFiles = 5000

// ErrVFSWalkLimitExceeded is returned when VFSAdapter.walkDir exceeds MaxFiles.
var ErrVFSWalkLimitExceeded = errors.New("ontology/vfs: directory walk exceeded maximum file limit")

// VFSAdapter adapts *kb.VFSService to ontology.VFSAssetBackend.
type VFSAdapter struct {
	VFS      *kb.VFSService
	MaxFiles int // defaults to DefaultMaxVFSWalkFiles when <= 0
}

func (a *VFSAdapter) maxWalkFiles() int {
	if a != nil && a.MaxFiles > 0 {
		return a.MaxFiles
	}
	return DefaultMaxVFSWalkFiles
}

func (a *VFSAdapter) ListAssets(ctx context.Context, _, spaceSlug, pathGlob string) ([]ontology.BackingRecord, error) {
	if a == nil || a.VFS == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	// Walk directories recursively starting from base prefix before first wildcard.
	rootDir := globBaseDir(pathGlob)
	var (
		out          []ontology.BackingRecord
		scannedFiles int
	)
	if err := a.walkDir(ctx, spaceSlug, rootDir, pathGlob, 0, &scannedFiles, a.maxWalkFiles(), &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (a *VFSAdapter) walkDir(
	ctx context.Context,
	spaceSlug, relDir, pathGlob string,
	depth int,
	scannedFiles *int,
	maxFiles int,
	out *[]ontology.BackingRecord,
) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if depth > 8 {
		return nil
	}
	entries, err := a.VFS.ListFiles(ctx, spaceSlug, relDir)
	if err != nil {
		// A non-existent glob base subdirectory (e.g. "contracts/*.pdf" before first upload) is simply empty.
		if depth == 0 && relDir != "" && errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("ontology/vfs: list %q: %w", relDir, err)
	}
	for _, e := range entries {
		if err := ctx.Err(); err != nil {
			return err
		}
		if e.IsDir {
			if err := a.walkDir(ctx, spaceSlug, e.RelPath, pathGlob, depth+1, scannedFiles, maxFiles, out); err != nil {
				return err
			}
			continue
		}
		*scannedFiles++
		if *scannedFiles > maxFiles {
			return fmt.Errorf("%w (%d)", ErrVFSWalkLimitExceeded, maxFiles)
		}
		if matchVFSGlob(pathGlob, e.RelPath) {
			t := e.UpdatedAt
			*out = append(*out, ontology.BackingRecord{
				ID:         e.RelPath,
				BackingURI: extsdk.ResourceURI{Space: spaceSlug, Provider: "vfs", Kind: "file", ResourceID: e.RelPath}.Format(),
				Properties: map[string]any{
					"path":       e.RelPath,
					"name":       e.Name,
					"mime_type":  e.MimeType,
					"size_bytes": e.SizeBytes,
				},
				UpdatedAt: &t,
			})
		}
	}
	return nil
}

func (a *VFSAdapter) GetAsset(ctx context.Context, _, spaceSlug, assetIDOrPath string) (*ontology.BackingRecord, error) {
	if a == nil || a.VFS == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	_, meta, err := a.VFS.ReadFile(ctx, spaceSlug, assetIDOrPath)
	if err != nil || meta == nil {
		return nil, fmt.Errorf("%w: vfs asset %q", ontology.ErrNotFound, assetIDOrPath)
	}
	t := meta.UpdatedAt
	return &ontology.BackingRecord{
		ID:         meta.RelPath,
		BackingURI: extsdk.ResourceURI{Space: spaceSlug, Provider: "vfs", Kind: "file", ResourceID: meta.RelPath}.Format(),
		Properties: map[string]any{
			"path":       meta.RelPath,
			"name":       path.Base(meta.RelPath),
			"mime_type":  meta.MimeType,
			"size_bytes": meta.SizeBytes,
			"sha256":     meta.SHA256,
		},
		UpdatedAt: &t,
	}, nil
}

func globBaseDir(glob string) string {
	idx := strings.IndexAny(glob, "*?[")
	if idx < 0 {
		dir := path.Dir(glob)
		if dir == "." {
			return ""
		}
		return dir
	}
	prefix := glob[:idx]
	slash := strings.LastIndexByte(prefix, '/')
	if slash <= 0 {
		return ""
	}
	return prefix[:slash]
}

func matchVFSGlob(glob, relPath string) bool {
	if glob == "" || glob == "*" || glob == "**" {
		return true
	}
	if strings.Contains(glob, "**") {
		parts := strings.Split(glob, "**")
		prefix := strings.TrimSuffix(parts[0], "/")
		suffix := strings.TrimPrefix(parts[len(parts)-1], "/")
		if prefix != "" && !strings.HasPrefix(relPath, prefix+"/") && relPath != prefix {
			return false
		}
		if suffix != "" {
			matched, _ := path.Match(suffix, path.Base(relPath))
			return matched
		}
		return true
	}
	matched, err := path.Match(glob, relPath)
	return err == nil && matched
}

// CollabAdapter adapts *collab.Service to ontology.CollabLinkBackend.
type CollabAdapter struct {
	Collab *collab.Service
}

func (a *CollabAdapter) AddBacklink(ctx context.Context, spaceID, fromURI, toURI, relation, _ string) error {
	if a == nil || a.Collab == nil {
		return nil
	}
	_, err := a.Collab.AddBacklink(ctx, collab.AddBacklinkInput{
		SpaceID:  spaceID,
		FromURI:  fromURI,
		ToURI:    toURI,
		Relation: relation,
	})
	return err
}

func (a *CollabAdapter) DeleteBacklinkByURIs(ctx context.Context, spaceID, fromURI, toURI, relation string) error {
	if a == nil || a.Collab == nil {
		return nil
	}
	graph, err := a.Collab.ListBacklinks(ctx, spaceID, fromURI)
	if err != nil {
		return err
	}
	for _, bl := range graph.Outbound {
		if bl.ToURI == toURI && (relation == "" || bl.Relation == relation) {
			_ = a.Collab.DeleteBacklink(ctx, spaceID, bl.ID)
		}
	}
	return nil
}

func (a *CollabAdapter) ListLinkedURIs(ctx context.Context, spaceID, fromURI, relation string) ([]string, error) {
	if a == nil || a.Collab == nil {
		return nil, nil
	}
	graph, err := a.Collab.ListBacklinks(ctx, spaceID, fromURI)
	if err != nil {
		return nil, err
	}
	var out []string
	for _, bl := range graph.Outbound {
		if relation == "" || bl.Relation == relation {
			out = append(out, bl.ToURI)
		}
	}
	return out, nil
}

// ListLinkedURIsBatch implements ontology.BatchCollabLinkBackend to eliminate N+1 queries during link traversal.
func (a *CollabAdapter) ListLinkedURIsBatch(ctx context.Context, spaceID string, fromURIs []string, relation string) (map[string][]string, error) {
	if a == nil || a.Collab == nil || len(fromURIs) == 0 {
		return map[string][]string{}, nil
	}
	return a.Collab.ListOutboundBacklinksBatch(ctx, spaceID, fromURIs, relation)
}

// ApprovalsAdapter adapts L1 *approvals.Service to ontology.ApprovalBridge.
type ApprovalsAdapter struct {
	Approvals *approvals.Service
}

func (a *ApprovalsAdapter) CreateApproval(ctx context.Context, params ontology.ApprovalCreateParams) (string, string, error) {
	if a == nil || a.Approvals == nil {
		return "", "", ontology.ErrBackingUnavailable
	}
	req, err := a.Approvals.Create(ctx, approvals.CreateInput{
		OrgID:          params.OrgID,
		SpaceID:        params.SpaceID,
		SpaceSlug:      params.SpaceSlug,
		Kind:           params.Kind,
		ContextSummary: params.ContextSummary,
		Payload:        params.Payload,
		RequestedBy:    params.ActorID,
		ActorType:      "user",
		ActorID:        params.ActorID,
	})
	if err != nil {
		return "", "", err
	}
	return req.ID, req.Status, nil
}

// VerifyPreApproval implements ontology.PreApprovalVerifier by live-reading Layer 1
// core/approvals to confirm the approval is real, approved, tenant/space-scoped,
// decided by a non-empty human actor, and bound to the target action_uri.
func (a *ApprovalsAdapter) VerifyPreApproval(ctx context.Context, params ontology.PreApprovalVerifyParams) (string, error) {
	if a == nil || a.Approvals == nil {
		return "", ontology.ErrBackingUnavailable
	}
	apvID := strings.TrimSpace(params.ApprovalID)
	if apvID == "" {
		return "", fmt.Errorf("%w: pre-approval id is required", ontology.ErrForbidden)
	}
	apv, err := a.Approvals.Get(ctx, apvID)
	if err != nil {
		return "", fmt.Errorf("%w: load pre-approval %s: %v", ontology.ErrForbidden, apvID, err)
	}
	if apv.Status != approvals.StatusApproved {
		return "", fmt.Errorf("%w: approval %s is not approved (status=%s)", ontology.ErrForbidden, apvID, apv.Status)
	}
	if strings.TrimSpace(params.OrgID) == "" || apv.OrgID != strings.TrimSpace(params.OrgID) {
		return "", fmt.Errorf("%w: approval %s org mismatch", ontology.ErrForbidden, apvID)
	}
	if strings.TrimSpace(params.SpaceID) == "" || apv.SpaceID != strings.TrimSpace(params.SpaceID) {
		return "", fmt.Errorf("%w: approval %s space mismatch", ontology.ErrForbidden, apvID)
	}
	decidedBy := strings.TrimSpace(apv.DecidedBy)
	if decidedBy == "" {
		return "", fmt.Errorf("%w: approval %s has no decided_by actor", ontology.ErrForbidden, apvID)
	}
	if apv.Kind == "meetings.action_proposal" && strings.TrimSpace(params.ActionURI) != "" {
		var payload map[string]any
		if err := json.Unmarshal(apv.Payload, &payload); err != nil {
			return "", fmt.Errorf("%w: invalid approval %s payload", ontology.ErrForbidden, apvID)
		}
		boundURI, _ := payload["action_uri"].(string)
		if strings.TrimSpace(boundURI) != strings.TrimSpace(params.ActionURI) {
			return "", fmt.Errorf("%w: approval %s action_uri mismatch (%q != %q)", ontology.ErrForbidden, apvID, boundURI, params.ActionURI)
		}
	}
	return decidedBy, nil
}

// AuditAdapter adapts L1 *coreops.AuditService to ontology.AuditBridge.
type AuditAdapter struct {
	Audit *coreops.AuditService
}

func (a *AuditAdapter) RecordAudit(ctx context.Context, params ontology.AuditRecordParams) error {
	if a == nil || a.Audit == nil {
		return nil
	}
	a.Audit.Record(ctx, coreops.AuditWriteInput{
		OrgID:      params.OrgID,
		SpaceID:    params.SpaceID,
		ActorType:  params.ActorType,
		ActorID:    params.ActorID,
		Action:     params.Action,
		TargetType: params.TargetType,
		TargetID:   params.TargetID,
		Detail:     params.Detail,
	})
	return nil
}

// SpaceStoreAdapter adapts L1 storage.Store + auth.Service to ontology.SpaceResolver.
type SpaceStoreAdapter struct {
	Store storage.Store
	Auth  *auth.Service
}

type spaceByIDGetter interface {
	GetSpaceByID(ctx context.Context, spaceID string) (storage.Space, error)
}

func lookupSpaceByID(ctx context.Context, store storage.Store, spaceID string) (slug, orgID string, err error) {
	if store == nil {
		return "", "", ontology.ErrBackingUnavailable
	}
	sid := strings.TrimSpace(spaceID)
	if sid == "" {
		return "", "", ontology.ErrNotFound
	}
	if getter, ok := store.(spaceByIDGetter); ok {
		sp, gErr := getter.GetSpaceByID(ctx, sid)
		if gErr != nil {
			if errors.Is(gErr, storage.ErrNotFound) {
				return "", "", ontology.ErrNotFound
			}
			return "", "", gErr
		}
		return sp.Slug, sp.OrgID, nil
	}
	spaces, lErr := store.ListSpaces(ctx)
	if lErr != nil {
		return "", "", lErr
	}
	for _, sp := range spaces {
		if sp.ID == sid {
			return sp.Slug, sp.OrgID, nil
		}
	}
	return "", "", ontology.ErrNotFound
}

func (a *SpaceStoreAdapter) ResolveSpaceSlug(ctx context.Context, spaceID string) (string, string, error) {
	if a == nil || a.Store == nil {
		return "", "", ontology.ErrBackingUnavailable
	}
	return lookupSpaceByID(ctx, a.Store, spaceID)
}

func (a *SpaceStoreAdapter) ResolveSpaceBySlug(ctx context.Context, orgID, spaceSlug string) (string, error) {
	if a == nil || a.Store == nil {
		return "", ontology.ErrBackingUnavailable
	}
	sp, err := a.Store.GetSpaceBySlug(ctx, orgID, spaceSlug)
	if err != nil {
		return "", err
	}
	return sp.ID, nil
}

func (a *SpaceStoreAdapter) CheckSpacePermission(ctx context.Context, principal extsdk.Principal, spaceID, perm string) error {
	if principal.IsPublicChannelPrincipal() {
		// L2-06 / DECISIONS #20: a downgraded channel_public principal is strictly read-only
		// and bound solely to its single originating public space within the same organization.
		if !strings.EqualFold(strings.TrimSpace(perm), auth.PermRead) {
			return fmt.Errorf("%w: public channel principal is read-only", ontology.ErrForbidden)
		}
		sid := strings.TrimSpace(spaceID)
		orgID := strings.TrimSpace(principal.OrgID)
		pubSpaceID, _ := principal.Attr("public_space_id")
		pubSpaceStr, _ := pubSpaceID.(string)
		if sid == "" || orgID == "" || pubSpaceStr != sid || principal.SpaceRoles[sid] != auth.PermRead {
			return fmt.Errorf("%w: public channel principal is not authorized for space %q", ontology.ErrForbidden, sid)
		}
		if a != nil && a.Store != nil {
			_, spOrgID, err := lookupSpaceByID(ctx, a.Store, sid)
			if err != nil {
				return fmt.Errorf("%w: space lookup failed for public channel principal", ontology.ErrForbidden)
			}
			if spOrgID != "" && spOrgID != orgID {
				return fmt.Errorf("%w: cross-organization space access forbidden", ontology.ErrForbidden)
			}
		}
		return nil
	}
	if strings.TrimSpace(principal.UserID) == "" {
		return fmt.Errorf("%w: authentication required for space access", ontology.ErrForbidden)
	}
	if a == nil || a.Auth == nil {
		return fmt.Errorf("%w: auth service unavailable for space ACL verification", ontology.ErrForbidden)
	}
	u := auth.User{
		ID:     principal.UserID,
		OrgID:  principal.OrgID,
		Role:   principal.Role,
		Status: auth.StatusActive,
	}
	allowed, err := a.Auth.CanAccessSpace(ctx, u, spaceID, perm)
	if err != nil {
		return err
	}
	if !allowed {
		return fmt.Errorf("%w: principal lacks %q permission on space", ontology.ErrForbidden, perm)
	}
	return nil
}

// ConnectorsAdapter bridges L2 Cordis tokens (CapConnectorProjectionReader &
// CapConnectorWritebackEnqueuer) into ontology.ExternalProjectionBackend with zero
// direct import of internal/modules/connectors.
type ConnectorsAdapter struct {
	mu        sync.RWMutex
	reader    extsdk.ProjectionReader
	enqueuer  extsdk.WritebackEnqueuer
	store     storage.Store
	approvals *approvals.Service
}

// NewConnectorsAdapter constructs an ExternalProjectionBackend adapter backed by L2 connector tokens.
func NewConnectorsAdapter(store storage.Store, appSvc *approvals.Service) *ConnectorsAdapter {
	return &ConnectorsAdapter{store: store, approvals: appSvc}
}

// SetReader updates the L2 ProjectionReader capability dynamically (LIFO-safe).
func (a *ConnectorsAdapter) SetReader(r extsdk.ProjectionReader) {
	a.mu.Lock()
	a.reader = r
	a.mu.Unlock()
}

// SetEnqueuer updates the L2 WritebackEnqueuer capability dynamically (LIFO-safe).
func (a *ConnectorsAdapter) SetEnqueuer(e extsdk.WritebackEnqueuer) {
	a.mu.Lock()
	a.enqueuer = e
	a.mu.Unlock()
}

func (a *ConnectorsAdapter) hasAnyBackend() bool {
	a.mu.RLock()
	defer a.mu.RUnlock()
	return a.reader != nil || a.enqueuer != nil
}

func buildProjectionSorts(req ontology.ProjectionQueryRequest) []extsdk.ProjectionSort {
	if len(req.Sort) == 0 {
		return []extsdk.ProjectionSort{{Property: "source_pk", Desc: false}}
	}
	out := make([]extsdk.ProjectionSort, 0, len(req.Sort))
	for _, sp := range req.Sort {
		out = append(out, extsdk.ProjectionSort{
			Property: sp.Property,
			Desc:     sp.Desc,
			Numeric:  req.NumericProps[sp.Property],
		})
	}
	return out
}

// QueryProjectionsPage executes a single SQL-pushed query with OSP/Filter/Sort/Limit/Offset and exact COUNT(*).
func (a *ConnectorsAdapter) QueryProjectionsPage(
	ctx context.Context,
	spaceID, connectorSlug, sourceTable string,
	req ontology.ProjectionQueryRequest,
) (*ontology.BackingQueryPage, error) {
	a.mu.RLock()
	reader := a.reader
	a.mu.RUnlock()
	if reader == nil {
		return nil, fmt.Errorf("%w: connectors projection reader is not active", ontology.ErrBackingUnavailable)
	}
	if req.Limit <= 0 || req.Limit > 500 {
		return &ontology.BackingQueryPage{Pushed: false}, nil
	}
	var orgID, spaceSlug string
	if a.store != nil && strings.TrimSpace(spaceID) != "" {
		if sl, oid, lErr := lookupSpaceByID(ctx, a.store, spaceID); lErr == nil {
			orgID = oid
			spaceSlug = sl
		}
	}
	spaceSeg := spaceSlug
	if spaceSeg == "" {
		spaceSeg = spaceID
	}

	extraSQL, extraArgs := ontology.CombineParameterizedWhereSQL(req.OSPWhereSQL, req.OSPWhereArgs, req.FilterWhereSQL, req.FilterWhereArgs)
	rows, total, err := reader.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
		OrgID:          orgID,
		SpaceID:        spaceID,
		ConnectorSlug:  connectorSlug,
		SourceTable:    sourceTable,
		Limit:          req.Limit,
		Offset:         max(0, req.Offset),
		ExtraWhereSQL:  extraSQL,
		ExtraWhereArgs: extraArgs,
		Sorts:          buildProjectionSorts(req),
	})
	if err != nil {
		return nil, err
	}
	out := make([]ontology.BackingRecord, 0, len(rows))
	for _, r := range rows {
		out = append(out, projectionRowToBacking(spaceSeg, r))
	}
	return &ontology.BackingQueryPage{
		Records: out,
		Total:   int(total),
		Pushed:  true,
	}, nil
}

func (a *ConnectorsAdapter) QueryProjections(
	ctx context.Context,
	spaceID, connectorSlug, sourceTable string,
	req ontology.ProjectionQueryRequest,
) ([]ontology.BackingRecord, error) {
	a.mu.RLock()
	reader := a.reader
	a.mu.RUnlock()
	if reader == nil {
		return nil, fmt.Errorf("%w: connectors projection reader is not active", ontology.ErrBackingUnavailable)
	}
	var orgID, spaceSlug string
	if a.store != nil && strings.TrimSpace(spaceID) != "" {
		if sl, oid, lErr := lookupSpaceByID(ctx, a.store, spaceID); lErr == nil {
			orgID = oid
			spaceSlug = sl
		}
	}
	spaceSeg := spaceSlug
	if spaceSeg == "" {
		spaceSeg = spaceID
	}

	extraSQL, extraArgs := ontology.CombineParameterizedWhereSQL(req.OSPWhereSQL, req.OSPWhereArgs, req.FilterWhereSQL, req.FilterWhereArgs)
	sorts := buildProjectionSorts(req)

	// Single-query fast path when caller asks for a bounded page.
	if req.Limit > 0 && req.Limit <= 500 {
		rows, _, err := reader.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
			OrgID:          orgID,
			SpaceID:        spaceID,
			ConnectorSlug:  connectorSlug,
			SourceTable:    sourceTable,
			Limit:          req.Limit,
			Offset:         max(0, req.Offset),
			ExtraWhereSQL:  extraSQL,
			ExtraWhereArgs: extraArgs,
			Sorts:          sorts,
		})
		if err != nil {
			return nil, err
		}
		out := make([]ontology.BackingRecord, 0, len(rows))
		for _, r := range rows {
			out = append(out, projectionRowToBacking(spaceSeg, r))
		}
		return out, nil
	}

	const (
		pageSize = 200
		maxScan  = 50000
	)
	scanCap := maxScan
	if req.Limit > 0 && req.Limit < scanCap {
		scanCap = req.Limit
	}

	var out []ontology.BackingRecord
	offset := max(0, req.Offset)
	for len(out) < scanCap {
		limit := pageSize
		if rem := scanCap - len(out); rem < limit {
			limit = rem
		}
		rows, _, err := reader.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
			OrgID:          orgID,
			SpaceID:        spaceID,
			ConnectorSlug:  connectorSlug,
			SourceTable:    sourceTable,
			Limit:          limit,
			Offset:         offset,
			ExtraWhereSQL:  extraSQL,
			ExtraWhereArgs: extraArgs,
			Sorts:          sorts,
		})
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			out = append(out, projectionRowToBacking(spaceSeg, r))
			if len(out) >= scanCap {
				break
			}
		}
		if len(rows) < limit {
			break
		}
		offset += len(rows)
	}
	return out, nil
}

func (a *ConnectorsAdapter) GetProjection(
	ctx context.Context,
	spaceID, connectorSlug, sourceTable, sourcePK string,
) (*ontology.BackingRecord, error) {
	a.mu.RLock()
	reader := a.reader
	a.mu.RUnlock()
	if reader == nil {
		return nil, fmt.Errorf("%w: connectors projection reader is not active", ontology.ErrBackingUnavailable)
	}
	var orgID, spaceSlug string
	if a.store != nil && strings.TrimSpace(spaceID) != "" {
		if sl, oid, lErr := lookupSpaceByID(ctx, a.store, spaceID); lErr == nil {
			orgID = oid
			spaceSlug = sl
		}
	}
	row, err := reader.GetProjection(ctx, orgID, spaceID, connectorSlug, sourceTable, sourcePK)
	if err != nil {
		if strings.Contains(strings.ToLower(err.Error()), "not found") {
			return nil, fmt.Errorf("%w: %v", ontology.ErrNotFound, err)
		}
		return nil, err
	}
	if row == nil {
		return nil, ontology.ErrNotFound
	}
	spaceSeg := spaceSlug
	if spaceSeg == "" {
		spaceSeg = spaceID
	}
	br := projectionRowToBacking(spaceSeg, *row)
	return &br, nil
}

func (a *ConnectorsAdapter) EnqueueWriteback(ctx context.Context, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
	a.mu.RLock()
	enqueuer := a.enqueuer
	a.mu.RUnlock()
	if enqueuer == nil {
		return nil, fmt.Errorf("%w: connectors writeback enqueuer is not active", ontology.ErrBackingUnavailable)
	}
	ctxOrgID, ctxSpaceID, _ := ontology.WritebackTenantFromContext(ctx)
	orgID := strings.TrimSpace(ctxOrgID)
	spaceID := strings.TrimSpace(ctxSpaceID)

	if a.approvals != nil && strings.TrimSpace(req.ApprovalID) != "" {
		appReq, err := a.approvals.Get(ctx, strings.TrimSpace(req.ApprovalID))
		if err == nil && appReq.ID != "" {
			if orgID != "" && appReq.OrgID != "" && appReq.OrgID != orgID {
				return nil, fmt.Errorf("%w: approval org_id does not match caller org", ontology.ErrForbidden)
			}
			if spaceID != "" && appReq.SpaceID != "" && appReq.SpaceID != spaceID {
				return nil, fmt.Errorf("%w: approval space_id does not match caller space", ontology.ErrForbidden)
			}
			if appReq.OrgID != "" {
				orgID = appReq.OrgID
			}
			if appReq.SpaceID != "" {
				spaceID = appReq.SpaceID
			}
		}
	}
	if orgID == "" && spaceID != "" && a.store != nil {
		if _, oid, err := lookupSpaceByID(ctx, a.store, spaceID); err == nil && oid != "" {
			orgID = oid
		}
	}
	if orgID != "" && spaceID == "" && a.store != nil && strings.TrimSpace(req.SpaceSlug) != "" {
		sp, err := a.store.GetSpaceBySlug(ctx, orgID, strings.TrimSpace(req.SpaceSlug))
		if err != nil {
			if errors.Is(err, storage.ErrNotFound) {
				return nil, fmt.Errorf("%w: space %q not found in org", ontology.ErrNotFound, req.SpaceSlug)
			}
			return nil, err
		}
		spaceID = sp.ID
	}
	if orgID == "" || spaceID == "" {
		return nil, fmt.Errorf("%w: connectors writeback requires tenant org_id and space_id", ontology.ErrForbidden)
	}

	in := extsdk.WritebackEnqueueInput{
		OrgID:          orgID,
		SpaceID:        spaceID,
		SpaceSlug:      req.SpaceSlug,
		IdempotencyKey: req.RequestID,
		Operation:      req.Operation,
		ApprovalID:     req.ApprovalID,
		ActionID:       req.ActionID,
		ActorID:        req.ActorID,
		Payload:        req.Payload,
	}
	if _, err := uuid.Parse(strings.TrimSpace(req.ConnectorID)); err == nil {
		in.ConnectorID = strings.TrimSpace(req.ConnectorID)
	} else {
		in.ConnectorSlug = strings.TrimSpace(req.ConnectorID)
	}

	item, err := enqueuer.EnqueueWriteback(ctx, in)
	if err != nil {
		return nil, err
	}
	resp := &extsdk.WritebackResponse{
		RequestID:   req.RequestID,
		Status:      extsdk.WritebackStatus(item.Status),
		ExternalRef: item.ExternalRef,
		Result:      item.Result,
	}
	if item.CompletedAt != nil {
		resp.CompletedAt = *item.CompletedAt
	}
	return resp, nil
}

func projectionRowToBacking(spaceSlugOrID string, r extsdk.ProjectionRow) ontology.BackingRecord {
	props := make(map[string]any, len(r.Payload)+1)
	for k, v := range r.Payload {
		props[k] = v
	}
	if _, exists := props["source_pk"]; !exists && r.SourcePK != "" {
		props["source_pk"] = r.SourcePK
	}
	slug := r.ConnectorSlug
	if slug == "" {
		slug = r.ConnectorID
	}
	t := r.SyncedAt
	if t.IsZero() {
		t = time.Now().UTC()
	}
	return ontology.BackingRecord{
		ID:         r.SourcePK,
		BackingURI: fmt.Sprintf("fdb://%s/connectors/projection/%s:%s:%s", spaceSlugOrID, slug, r.SourceTable, r.SourcePK),
		Properties: props,
		Lineage: &extsdk.RecordLineage{
			SourceSystem:   r.SourceSystem,
			SourceTable:    r.SourceTable,
			SourcePK:       r.SourcePK,
			SyncedAt:       t,
			SourceChecksum: r.SourceChecksum,
			SyncRunID:      r.SyncRunID,
		},
		UpdatedAt: &t,
	}
}

// BindScopeBackends wires optional L3 backing adapters into svc inside Cordis Scope s
// with automatic LIFO disposal on child scope teardown.
func BindScopeBackends(
	s *extruntime.Scope,
	svc *ontology.Service,
	capTables extruntime.Token[*tables.Store],
	capKBVFS extruntime.Token[*kb.VFSService],
	capCollab extruntime.Token[*collab.Service],
	store storage.Store,
	appSvc *approvals.Service,
) {
	extruntime.Inject(s, capTables, func(c *extruntime.Scope, ts *tables.Store) error {
		svc.SetNativeTableBackend(&TablesAdapter{Store: ts})
		c.Defer(func(context.Context) error { svc.SetNativeTableBackend(nil); return nil })
		return nil
	})
	ProvideTableGovernanceInScope(s, svc, svc.EventBus())
	extruntime.Inject(s, capKBVFS, func(c *extruntime.Scope, vfs *kb.VFSService) error {
		svc.SetVFSAssetBackend(&VFSAdapter{VFS: vfs})
		c.Defer(func(context.Context) error { svc.SetVFSAssetBackend(nil); return nil })
		return nil
	})
	extruntime.Inject(s, capCollab, func(c *extruntime.Scope, cs *collab.Service) error {
		svc.SetCollabLinkBackend(&CollabAdapter{Collab: cs})
		c.Defer(func(context.Context) error { svc.SetCollabLinkBackend(nil); return nil })
		return nil
	})

	connAdapter := NewConnectorsAdapter(store, appSvc)
	syncConnBackend := func() {
		if connAdapter.hasAnyBackend() {
			svc.SetExternalProjectionBackend(connAdapter)
		} else {
			svc.SetExternalProjectionBackend(nil)
		}
	}
	extruntime.Inject(s, extruntime.CapConnectorProjectionReader, func(c *extruntime.Scope, reader extsdk.ProjectionReader) error {
		connAdapter.SetReader(reader)
		syncConnBackend()
		c.Defer(func(context.Context) error {
			connAdapter.SetReader(nil)
			syncConnBackend()
			return nil
		})
		return nil
	})
	extruntime.Inject(s, extruntime.CapConnectorWritebackEnqueuer, func(c *extruntime.Scope, enq extsdk.WritebackEnqueuer) error {
		connAdapter.SetEnqueuer(enq)
		syncConnBackend()
		c.Defer(func(context.Context) error {
			connAdapter.SetEnqueuer(nil)
			syncConnBackend()
			return nil
		})
		return nil
	})
	if svc != nil {
		extruntime.Provide(s, extruntime.CapOntologyInterfaceQuerier, contracts.OntologyInterfaceQuerier(&InterfaceQuerierAdapter{Ontology: svc}))
	}
}

// WireAdapter adapts *extwire.Hub to ontology.WireActionExecutor.
type WireAdapter struct {
	Hub *extwire.Hub
}

func (a *WireAdapter) ExecuteAction(ctx context.Context, slug string, req extsdk.ActionExecuteRequest) (*extsdk.ActionExecuteResponse, error) {
	if a == nil || a.Hub == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	return a.Hub.ExecuteAction(ctx, slug, req)
}

func (a *WireAdapter) ExecuteConnectorWriteback(ctx context.Context, slug string, principal extsdk.Principal, req extsdk.WritebackRequest) (*extsdk.WritebackResponse, error) {
	if a == nil || a.Hub == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	return a.Hub.ExecuteConnectorWriteback(ctx, slug, principal, req)
}
