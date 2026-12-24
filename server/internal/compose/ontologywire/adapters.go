// Package ontologywire provides zero-SQL composition adapters wiring L1/L2/L3 services
// into modules/ontology's narrow interfaces without creating any cross-module Go imports.
package ontologywire

import (
	"context"
	"errors"
	"fmt"
	"path"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/modules/collab"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// TablesAdapter adapts *tables.Store to ontology.NativeTableBackend.
type TablesAdapter struct {
	Store *tables.Store
}

func (a *TablesAdapter) QueryTableRows(ctx context.Context, spaceID, tableSlug string, req ontology.TableQueryRequest) ([]ontology.BackingRecord, error) {
	if a == nil || a.Store == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	tws, err := a.Store.GetTableBySlug(ctx, spaceID, tableSlug)
	if err != nil {
		return nil, err
	}
	spaceSeg := strings.TrimSpace(req.SpaceSlug)
	if spaceSeg == "" {
		spaceSeg = spaceID
	}
	// Push OSP rowFilter down to PostgreSQL 17 via strictly validated ExtraWhereSQL/ExtraWhereArgs
	// so tables with >5,000 raw rows never silently drop authorized rows or scan unauthorized pages.
	const (
		pageSize = 500
		maxScan  = 50000
	)
	scanCap := maxScan
	if req.Limit > 0 {
		want := req.Offset + req.Limit
		if want > 0 && want < scanCap {
			scanCap = want
		}
	}
	var (
		out    []ontology.BackingRecord
		cursor string
	)
	for len(out) < scanCap {
		batchLimit := pageSize
		if rem := scanCap - len(out); rem < batchLimit {
			batchLimit = rem
		}
		res, err := a.Store.QueryRecords(ctx, tws.Table.ID, tables.QueryRecordsInput{
			Limit:            batchLimit,
			Cursor:           cursor,
			CanViewSensitive: true, // PSP enforcement happens deterministically inside modules/ontology
			SkipTotal:        true,
			ExtraWhereSQL:    req.OSPWhereSQL,
			ExtraWhereArgs:   req.OSPWhereArgs,
		})
		if err != nil {
			return nil, err
		}
		for _, r := range res.Items {
			out = append(out, tableRecordToBacking(spaceSeg, tws.Table.ID, r))
			if len(out) >= scanCap {
				break
			}
		}
		if res.NextCursor == "" || len(res.Items) < batchLimit {
			break
		}
		cursor = res.NextCursor
	}
	return out, nil
}

func (a *TablesAdapter) GetTableRow(ctx context.Context, spaceID, tableSlug, recordID string) (*ontology.BackingRecord, error) {
	if a == nil || a.Store == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	tws, err := a.Store.GetTableBySlug(ctx, spaceID, tableSlug)
	if err != nil {
		return nil, err
	}
	rec, err := a.Store.GetRecord(ctx, tws.Table.ID, recordID, true)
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
	tws, err := a.Store.GetTableBySlug(ctx, spaceID, tableSlug)
	if err != nil {
		return nil, err
	}
	rec, err := a.Store.UpsertRecord(ctx, tws.Table.ID, tables.Actor{
		Type: "user",
		ID:   actor.UserID,
	}, tables.UpsertRecordInput{
		RecordID: recordID,
		Data:     patch,
	})
	if err != nil {
		return nil, err
	}
	br := tableRecordToBacking(spaceID, tws.Table.ID, rec)
	return &br, nil
}

func (a *TablesAdapter) DeleteTableRow(ctx context.Context, spaceID, tableSlug, recordID string, actor extsdk.Principal) error {
	if a == nil || a.Store == nil {
		return ontology.ErrBackingUnavailable
	}
	tws, err := a.Store.GetTableBySlug(ctx, spaceID, tableSlug)
	if err != nil {
		return err
	}
	return a.Store.SoftDeleteRecord(ctx, tws.Table.ID, recordID, tables.Actor{
		Type: "user",
		ID:   actor.UserID,
	})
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

// VFSAdapter adapts *kb.VFSService to ontology.VFSAssetBackend.
type VFSAdapter struct {
	VFS *kb.VFSService
}

func (a *VFSAdapter) ListAssets(ctx context.Context, _, spaceSlug, pathGlob string) ([]ontology.BackingRecord, error) {
	if a == nil || a.VFS == nil {
		return nil, ontology.ErrBackingUnavailable
	}
	// Walk directories recursively starting from base prefix before first wildcard.
	rootDir := globBaseDir(pathGlob)
	var out []ontology.BackingRecord
	if err := a.walkDir(ctx, spaceSlug, rootDir, pathGlob, 0, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (a *VFSAdapter) walkDir(ctx context.Context, spaceSlug, relDir, pathGlob string, depth int, out *[]ontology.BackingRecord) error {
	if depth > 8 {
		return nil
	}
	entries, err := a.VFS.ListFiles(ctx, spaceSlug, relDir)
	if err != nil {
		return nil
	}
	for _, e := range entries {
		if e.IsDir {
			_ = a.walkDir(ctx, spaceSlug, e.RelPath, pathGlob, depth+1, out)
			continue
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

	const (
		pageSize = 200
		maxScan  = 50000
	)
	scanCap := maxScan
	if req.Limit > 0 {
		want := req.Offset + req.Limit
		if want > 0 && want < scanCap {
			scanCap = want
		}
	}

	var out []ontology.BackingRecord
	offset := 0
	for len(out) < scanCap {
		limit := pageSize
		if rem := scanCap - len(out); rem < limit {
			limit = rem
		}
		rows, _, err := reader.QueryProjections(ctx, extsdk.ProjectionQueryFilter{
			OrgID:         orgID,
			SpaceID:       spaceID,
			ConnectorSlug: connectorSlug,
			SourceTable:   sourceTable,
			Limit:         limit,
			Offset:        offset,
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
	var orgID, spaceID string
	if a.approvals != nil && strings.TrimSpace(req.ApprovalID) != "" {
		if appReq, err := a.approvals.Get(ctx, strings.TrimSpace(req.ApprovalID)); err == nil && appReq.ID != "" {
			orgID = appReq.OrgID
			spaceID = appReq.SpaceID
		}
	}
	if (orgID == "" || spaceID == "") && a.store != nil && strings.TrimSpace(req.SpaceSlug) != "" {
		if spaces, err := a.store.ListSpaces(ctx); err == nil {
			for _, sp := range spaces {
				if strings.EqualFold(sp.Slug, strings.TrimSpace(req.SpaceSlug)) {
					orgID = sp.OrgID
					spaceID = sp.ID
					break
				}
			}
		}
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
