package apibridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	modworkflows "github.com/fdbase/fdbase/server/internal/modules/workflows"
)

// --- KB VFS Bridge ---

type kbVFSAdapter struct {
	vfs *kb.VFSService
}

// NewKBVFS wraps a concrete kb.VFSService into contracts.KBVFSBridge (returns nil when vfs is nil).
func NewKBVFS(vfs *kb.VFSService) contracts.KBVFSBridge {
	if vfs == nil {
		return nil
	}
	return &kbVFSAdapter{vfs: vfs}
}

func toKBFileRef(sf *kb.SpaceFile) *contracts.KBFileRef {
	if sf == nil {
		return nil
	}
	return &contracts.KBFileRef{
		ID:        sf.ID,
		RelPath:   sf.RelPath,
		SHA256:    sf.SHA256,
		MimeType:  sf.MimeType,
		SizeBytes: sf.SizeBytes,
	}
}

func (a *kbVFSAdapter) ReadFile(ctx context.Context, spaceSlug, relPath string) ([]byte, *contracts.KBFileRef, error) {
	raw, sf, err := a.vfs.ReadFile(ctx, spaceSlug, relPath)
	return raw, toKBFileRef(sf), err
}

func (a *kbVFSAdapter) WriteFile(ctx context.Context, spaceSlug, relPath string, content []byte, mimeType, actorID string) (*contracts.KBFileRef, error) {
	sf, err := a.vfs.WriteFile(ctx, spaceSlug, relPath, content, mimeType, actorID)
	return toKBFileRef(sf), err
}

func (a *kbVFSAdapter) EnsureSpaceRootForMount(mountPath, orgID, spaceID, spaceSlug, name, description string) (string, error) {
	return a.vfs.EnsureSpaceRootForMount(mountPath, orgID, spaceID, spaceSlug, name, description)
}

func (a *kbVFSAdapter) CreateFolder(ctx context.Context, spaceSlug, relPath string) error {
	_, err := a.vfs.CreateFolder(ctx, spaceSlug, relPath)
	return err
}

func (a *kbVFSAdapter) ResolveSpaceFilePathByID(ctx context.Context, spaceID, candidate string) (string, bool) {
	return a.vfs.ResolveSpaceFilePathByID(ctx, spaceID, candidate)
}

func (a *kbVFSAdapter) ServeDownload(w http.ResponseWriter, r *http.Request, spaceSlug, relPath string) error {
	return a.vfs.ServeDownload(w, r, spaceSlug, relPath)
}

func (a *kbVFSAdapter) BuildFileSourceURI(spaceSlug, fileID string) string {
	return kb.BuildFileSourceURI(spaceSlug, fileID)
}

// --- KB Search Bridge ---

type kbSearchAdapter struct {
	search *kb.SearchService
}

// NewKBSearch wraps a concrete kb.SearchService into contracts.KBSearchBridge (returns nil when search is nil).
func NewKBSearch(search *kb.SearchService) contracts.KBSearchBridge {
	if search == nil {
		return nil
	}
	return &kbSearchAdapter{search: search}
}

func (a *kbSearchAdapter) Search(ctx context.Context, in contracts.KBSearchBridgeInput) ([]contracts.KBSearchBridgeHit, error) {
	hits, err := a.search.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs: in.AllowedSpaceIDs,
		Query:           in.Query,
		QueryEmbedding:  in.QueryEmbedding,
		EmbeddingModel:  in.EmbeddingModel,
		EmbeddingDim:    in.EmbeddingDim,
		TopK:            in.TopK,
	})
	if err != nil {
		return nil, err
	}
	out := make([]contracts.KBSearchBridgeHit, 0, len(hits))
	for _, h := range hits {
		out = append(out, contracts.KBSearchBridgeHit{
			ChunkID:     h.ChunkID,
			SourceKind:  h.SourceKind,
			SourceURI:   h.SourceURI,
			SourceRev:   h.SourceRev,
			HeadingPath: h.HeadingPath,
			Snippet:     h.Snippet,
			Score:       h.Score,
			AnchorMeta:  h.AnchorMeta,
		})
	}
	return out, nil
}

// --- Tables Bridge ---

type tablesAdapter struct {
	store *tables.Store
}

// NewTables wraps a concrete tables.Store into contracts.TablesBridge (returns nil when store is nil).
func NewTables(store *tables.Store) contracts.TablesBridge {
	if store == nil {
		return nil
	}
	return &tablesAdapter{store: store}
}

func toTableBridgeWithSchema(tws *tables.TableWithSchema) *contracts.TableBridgeWithSchema {
	if tws == nil {
		return nil
	}
	fields := make([]contracts.TableBridgeField, 0, len(tws.Fields))
	for _, f := range tws.Fields {
		fields = append(fields, contracts.TableBridgeField{
			FieldKey:      f.FieldKey,
			Name:          f.Name,
			Type:          f.Type,
			AIBlockPreset: f.AIBlockPreset,
			Sensitive:     f.Sensitive,
			Options:       f.Options,
		})
	}
	return &contracts.TableBridgeWithSchema{
		Table: contracts.TableBridgeSummary{
			ID:          tws.Table.ID,
			SpaceID:     tws.Table.SpaceID,
			Slug:        tws.Table.Slug,
			Name:        tws.Table.Name,
			Description: tws.Table.Description,
		},
		Fields: fields,
	}
}

func wrapTableErr(err error) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, tables.ErrNotFound) {
		return fmt.Errorf("%w: %w", contracts.ErrSynergyNotFound, err)
	}
	return err
}

func (a *tablesAdapter) ListTables(ctx context.Context, orgID, spaceID string) ([]contracts.TableBridgeSummary, error) {
	items, err := a.store.ListTables(ctx, tables.ListTablesFilter{OrgID: orgID, SpaceID: spaceID})
	if err != nil {
		return nil, wrapTableErr(err)
	}
	out := make([]contracts.TableBridgeSummary, 0, len(items))
	for _, t := range items {
		out = append(out, contracts.TableBridgeSummary{
			ID:          t.ID,
			SpaceID:     t.SpaceID,
			Slug:        t.Slug,
			Name:        t.Name,
			Description: t.Description,
		})
	}
	return out, nil
}

func (a *tablesAdapter) GetTableBySlug(ctx context.Context, spaceKey, slug string) (*contracts.TableBridgeWithSchema, error) {
	tws, err := a.store.GetTableBySlug(ctx, spaceKey, slug)
	if err != nil {
		return nil, wrapTableErr(err)
	}
	return toTableBridgeWithSchema(&tws), nil
}

func (a *tablesAdapter) GetTableWithSchema(ctx context.Context, tableID string) (*contracts.TableBridgeWithSchema, error) {
	tws, err := a.store.GetTableWithSchema(ctx, tableID)
	if err != nil {
		return nil, wrapTableErr(err)
	}
	return toTableBridgeWithSchema(&tws), nil
}

func (a *tablesAdapter) CreateTable(ctx context.Context, in contracts.TableBridgeCreateInput) (*contracts.TableBridgeWithSchema, error) {
	fields := make([]tables.AddFieldInput, 0, len(in.Fields))
	for _, f := range in.Fields {
		fields = append(fields, tables.AddFieldInput{
			FieldKey:      f.FieldKey,
			Name:          f.Name,
			Type:          f.Type,
			AIBlockPreset: f.AIBlockPreset,
			Options:       f.Options,
			Position:      f.Position,
			Sensitive:     f.Sensitive,
		})
	}
	created, err := a.store.CreateTable(ctx, tables.CreateTableInput{
		OrgID:              in.OrgID,
		SpaceID:            in.SpaceID,
		SpaceSlug:          in.SpaceSlug,
		Slug:               in.Slug,
		Name:               in.Name,
		Description:        in.Description,
		ApprovalLockFields: in.ApprovalLockFields,
		CreatedBy:          in.CreatedBy,
		Fields:             fields,
		DefaultViewName:    in.DefaultViewName,
	})
	if err != nil {
		return nil, wrapTableErr(err)
	}
	return toTableBridgeWithSchema(&created), nil
}

func (a *tablesAdapter) UpsertRecord(ctx context.Context, tableID, actorType, actorID string, in contracts.TableBridgeUpsertRecordInput) (*contracts.TableBridgeRecordResult, error) {
	var csMap map[string]tables.CellSource
	if len(in.CellSources) > 0 {
		csMap = make(map[string]tables.CellSource, len(in.CellSources))
		for k, v := range in.CellSources {
			csMap[k] = tables.CellSource{
				URI:         v.URI,
				SourceURI:   v.SourceURI,
				FileID:      v.FileID,
				SourceTitle: v.SourceTitle,
				Page:        v.Page,
				BBox:        v.BBox,
				Confidence:  v.Confidence,
				Anchor:      v.Anchor,
				Snippet:     v.Snippet,
			}
		}
	}
	callCtx := ctx
	if in.TrustedBootstrapSeed {
		callCtx = tables.WithApprovedExecution(ctx, "trusted_bootstrap_seed")
	}
	rec, err := a.store.UpsertRecord(callCtx, tableID, tables.Actor{Type: actorType, ID: actorID}, tables.UpsertRecordInput{
		Data:        in.Data,
		CellSources: csMap,
	})
	if err != nil {
		return nil, wrapTableErr(err)
	}
	return &contracts.TableBridgeRecordResult{
		ID:       rec.ID,
		Computed: rec.Computed,
	}, nil
}

func (a *tablesAdapter) DefaultMinMarginPct() float64 {
	return tables.DefaultMinMarginPct
}

// --- Workflow Export Bridge ---

type workflowExportAdapter struct {
	svc *modworkflows.Service
}

// NewWorkflowExport wraps a concrete workflows.Service into contracts.WorkflowExportBridge (returns nil when svc is nil).
func NewWorkflowExport(svc *modworkflows.Service) contracts.WorkflowExportBridge {
	if svc == nil {
		return nil
	}
	return &workflowExportAdapter{svc: svc}
}

func (a *workflowExportAdapter) ListSpaceWorkflowsForExport(ctx context.Context, orgID, spaceID string) ([]contracts.WorkflowExportRecord, error) {
	wfs, err := a.svc.ListWorkflows(ctx, modworkflows.ListWorkflowsFilter{
		OrgID:   orgID,
		SpaceID: spaceID,
	})
	if err != nil {
		return nil, err
	}
	out := make([]contracts.WorkflowExportRecord, 0, len(wfs))
	for _, wf := range wfs {
		rec := contracts.WorkflowExportRecord{
			Name:                  wf.Name,
			Description:           wf.Description,
			RunAsServicePrincipal: wf.RunAsServicePrincipal,
			TriggerType:           wf.TriggerType,
			TriggerConfig:         wf.TriggerConfig,
			Steps:                 wf.Steps,
			SchemaVersion:         wf.SchemaVersion,
			PublishedAsTool:       wf.PublishedAsTool,
			Enabled:               wf.Enabled,
			Schedule:              wf.Schedule,
		}
		if wf.Graph != nil && len(wf.Graph.Nodes) > 0 {
			rec.Graph = wf.Graph
		}
		if len(wf.ToolSchema) > 0 {
			rec.ToolSchema = wf.ToolSchema
		}
		out = append(out, rec)
	}
	return out, nil
}

// ValidateWorkflowGraphJSON validates a raw Workflow v2 DAG JSON document via modworkflows.ValidateWorkflowGraph.
func (a *workflowExportAdapter) ValidateWorkflowGraphJSON(raw json.RawMessage) error {
	var g modworkflows.WorkflowGraph
	if err := json.Unmarshal(raw, &g); err != nil {
		return fmt.Errorf("invalid workflow v2 graph JSON: %w", err)
	}
	return modworkflows.ValidateWorkflowGraph(modworkflows.NormalizeWorkflowGraph(g))
}

