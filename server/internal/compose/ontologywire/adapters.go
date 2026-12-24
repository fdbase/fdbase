// Package ontologywire provides zero-SQL composition adapters wiring L1/L2/L3 services
// into modules/ontology's narrow interfaces without creating any cross-module Go imports.
package ontologywire

import (
	"context"
	"fmt"
	"path"
	"strings"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	extwire "github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/internal/modules/collab"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/ontology"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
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
	// Paginate across cursor pages so tables with >500 rows never silently drop OSP-authorized rows.
	const (
		pageSize = 500
		maxScan  = 5000
	)
	var (
		out    []ontology.BackingRecord
		cursor string
	)
	for len(out) < maxScan {
		res, err := a.Store.QueryRecords(ctx, tws.Table.ID, tables.QueryRecordsInput{
			Limit:            pageSize,
			Cursor:           cursor,
			CanViewSensitive: true, // PSP enforcement happens deterministically inside modules/ontology
			SkipTotal:        true,
		})
		if err != nil {
			return nil, err
		}
		for _, r := range res.Items {
			out = append(out, tableRecordToBacking(spaceSeg, tws.Table.ID, r))
			if len(out) >= maxScan {
				break
			}
		}
		if res.NextCursor == "" || len(res.Items) < pageSize {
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

func (a *SpaceStoreAdapter) ResolveSpaceSlug(ctx context.Context, spaceID string) (string, string, error) {
	if a == nil || a.Store == nil {
		return "", "", ontology.ErrBackingUnavailable
	}
	spaces, err := a.Store.ListSpaces(ctx)
	if err != nil {
		return "", "", err
	}
	for _, sp := range spaces {
		if sp.ID == spaceID {
			return sp.Slug, sp.OrgID, nil
		}
	}
	return "", "", ontology.ErrNotFound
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

// BindScopeBackends wires optional L3 backing adapters into svc inside Cordis Scope s
// with automatic LIFO disposal on child scope teardown.
func BindScopeBackends(
	s *extruntime.Scope,
	svc *ontology.Service,
	capTables extruntime.Token[*tables.Store],
	capKBVFS extruntime.Token[*kb.VFSService],
	capCollab extruntime.Token[*collab.Service],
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
