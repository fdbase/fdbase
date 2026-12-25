package apibridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	modagentrooms "github.com/fdbase/fdbase/server/internal/modules/agentrooms"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	modprojects "github.com/fdbase/fdbase/server/internal/modules/projects"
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

// --- Projects Bridge ---

type projectsAdapter struct {
	svc *modprojects.Service
}

// NewProjects wraps a concrete projects.Service into contracts.ProjectsBridge (returns nil when svc is nil).
func NewProjects(svc *modprojects.Service) contracts.ProjectsBridge {
	if svc == nil {
		return nil
	}
	return &projectsAdapter{svc: svc}
}

func (a *projectsAdapter) GetProject(ctx context.Context, projectID string) (*contracts.ProjectBridgeSummary, error) {
	proj, err := a.svc.GetProject(ctx, projectID)
	if err != nil {
		if errors.Is(err, modprojects.ErrNotFound) {
			return nil, fmt.Errorf("%w: %w", contracts.ErrSynergyNotFound, err)
		}
		return nil, err
	}
	return &contracts.ProjectBridgeSummary{
		ID:      proj.ID,
		OrgID:   proj.OrgID,
		SpaceID: proj.SpaceID,
		Name:    proj.Name,
	}, nil
}

func (a *projectsAdapter) AddLink(ctx context.Context, in contracts.ProjectBridgeAddLinkInput) (*contracts.ProjectBridgeLinkResult, error) {
	link, err := a.svc.AddLink(ctx, modprojects.AddLinkInput{
		ProjectID: in.ProjectID,
		TargetURI: in.TargetURI,
		Relation:  in.Relation,
		Note:      in.Note,
		AddedBy:   in.AddedBy,
	})
	if err != nil {
		return nil, err
	}
	return &contracts.ProjectBridgeLinkResult{ID: link.ID}, nil
}

func (a *projectsAdapter) CanReadProject(ctx context.Context, userID, userRole, spacePerm, projectID string) (bool, error) {
	return a.svc.CanReadProject(ctx, userID, userRole, spacePerm, projectID)
}

func (a *projectsAdapter) CanWriteProject(ctx context.Context, userID, userRole, spacePerm, projectID string) (bool, error) {
	return a.svc.CanWriteProject(ctx, userID, userRole, spacePerm, projectID)
}

// --- Room Conversation Lookup Bridge ---

type roomConvAdapter struct {
	svc contracts.ConversationReadStore
}

// NewRoomConversations wraps a contracts.ConversationReadStore into contracts.RoomConversationLookupBridge.
func NewRoomConversations(svc contracts.ConversationReadStore) contracts.RoomConversationLookupBridge {
	if svc == nil {
		return nil
	}
	return &roomConvAdapter{svc: svc}
}

func (a *roomConvAdapter) GetConversation(ctx context.Context, convID string) (*contracts.RoomConversationSummary, error) {
	conv, err := a.svc.GetConversation(ctx, convID)
	if err != nil {
		return nil, err
	}
	return &contracts.RoomConversationSummary{
		ID:      conv.ID,
		OrgID:   conv.OrgID,
		SpaceID: conv.SpaceID,
	}, nil
}

func (a *roomConvAdapter) ListMessageSeqs(ctx context.Context, convID string, limit int) ([]int64, error) {
	msgs, err := a.svc.ListMessages(ctx, convID, 0, limit)
	if err != nil {
		return nil, err
	}
	seqs := make([]int64, 0, len(msgs))
	for _, m := range msgs {
		seqs = append(seqs, m.Seq)
	}
	return seqs, nil
}

// --- Agent Profile Lookup Bridge ---

type agentProfilesAdapter struct {
	svc *modagentrooms.Service
}

// NewAgentProfiles wraps a concrete agentrooms.Service into contracts.AgentProfileLookupBridge.
func NewAgentProfiles(svc *modagentrooms.Service) contracts.AgentProfileLookupBridge {
	if svc == nil {
		return nil
	}
	return &agentProfilesAdapter{svc: svc}
}

func (a *agentProfilesAdapter) GetProfile(ctx context.Context, orgID, profileID string) (*contracts.AgentProfileBridgeSnapshot, error) {
	prof, err := a.svc.GetProfile(ctx, orgID, profileID)
	if err != nil {
		if errors.Is(err, modagentrooms.ErrNotFound) {
			return nil, fmt.Errorf("%w: %w", contracts.ErrSynergyNotFound, err)
		}
		return nil, err
	}
	return &contracts.AgentProfileBridgeSnapshot{
		ID:             prof.ID,
		OrgID:          prof.OrgID,
		SpaceID:        prof.SpaceID,
		Slug:           prof.Slug,
		Name:           prof.Name,
		Kind:           prof.Kind,
		Engine:         prof.Engine,
		ModelAlias:     prof.ModelAlias,
		BillingMode:    prof.BillingMode,
		AvatarRef:      prof.AvatarRef,
		PersonaMD:      prof.PersonaMD,
		TargetNodeSlug: modagentrooms.ExtractTargetNodeSlug(prof.NodeSelector),
		ToolScope:      prof.ToolScope,
		DefaultPolicy:  prof.DefaultPolicy,
		NodeSelector:   prof.NodeSelector,
	}, nil
}

func (a *agentProfilesAdapter) ValidateProfileForSpace(prof contracts.AgentProfileBridgeSnapshot, spacePolicy string) error {
	err := modagentrooms.ValidateProfileForSpace(modagentrooms.AgentProfile{
		ID:           prof.ID,
		OrgID:        prof.OrgID,
		SpaceID:      prof.SpaceID,
		Slug:         prof.Slug,
		Name:         prof.Name,
		Kind:         prof.Kind,
		Engine:       prof.Engine,
		ModelAlias:   prof.ModelAlias,
		BillingMode:  prof.BillingMode,
		NodeSelector: prof.NodeSelector,
	}, spacePolicy)
	if err != nil {
		if errors.Is(err, modagentrooms.ErrExternalAgentBlocked) {
			return fmt.Errorf("%w: %w", contracts.ErrSynergyForbidden, err)
		}
		return fmt.Errorf("%w: %w", contracts.ErrSynergyInvalid, err)
	}
	return nil
}
