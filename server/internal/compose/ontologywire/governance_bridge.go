package ontologywire

import (
	"context"
	"encoding/json"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/modules/ontology"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

const defaultGovernanceCacheTTL = 5 * time.Second

type govCacheEntry struct {
	policy    *contracts.TableGovernancePolicy
	expiresAt time.Time
}

// TableGovernanceBridge implements Layer 2 contracts.TableGovernanceProvider over *ontology.Service
// with zero pgx imports and zero cross-module SQL, wired via Cordis Token[T] into modules/tables.
type TableGovernanceBridge struct {
	svc      *ontology.Service
	cacheTTL time.Duration

	mu    sync.RWMutex
	cache map[string]govCacheEntry
}

var _ contracts.TableGovernanceProvider = (*TableGovernanceBridge)(nil)

// NewTableGovernanceBridge constructs a cached Layer 2 TableGovernanceProvider backed by svc.
func NewTableGovernanceBridge(svc *ontology.Service, cacheTTL time.Duration) *TableGovernanceBridge {
	if cacheTTL <= 0 {
		cacheTTL = defaultGovernanceCacheTTL
	}
	return &TableGovernanceBridge{
		svc:      svc,
		cacheTTL: cacheTTL,
		cache:    make(map[string]govCacheEntry),
	}
}

// InvalidateSpace evicts all cached governance policies for spaceID.
func (b *TableGovernanceBridge) InvalidateSpace(spaceID string) {
	if b == nil {
		return
	}
	prefix := strings.TrimSpace(spaceID) + "\x00"
	b.mu.Lock()
	defer b.mu.Unlock()
	if strings.TrimSpace(spaceID) == "" {
		b.cache = make(map[string]govCacheEntry)
		return
	}
	for k := range b.cache {
		if strings.HasPrefix(k, prefix) {
			delete(b.cache, k)
		}
	}
}

// InvalidateAll clears the entire in-memory governance policy cache.
func (b *TableGovernanceBridge) InvalidateAll() {
	if b == nil {
		return
	}
	b.mu.Lock()
	b.cache = make(map[string]govCacheEntry)
	b.mu.Unlock()
}

// GetTableGovernancePolicy resolves the effective OSP rowFilter, PSP propertyMasks, and HITL
// approval rules bound to (spaceID, tableSlug) across all active Ontology schemas in spaceID.
func (b *TableGovernanceBridge) GetTableGovernancePolicy(
	ctx context.Context,
	spaceID, tableSlug string,
) (*contracts.TableGovernancePolicy, error) {
	if b == nil || b.svc == nil {
		return nil, nil
	}
	sp := strings.TrimSpace(spaceID)
	slug := strings.TrimSpace(tableSlug)
	if sp == "" || slug == "" {
		return nil, nil
	}

	cacheKey := sp + "\x00" + slug
	now := time.Now().UTC()
	b.mu.RLock()
	if ent, ok := b.cache[cacheKey]; ok && now.Before(ent.expiresAt) {
		pol := ent.policy.Clone()
		b.mu.RUnlock()
		return pol, nil
	}
	b.mu.RUnlock()

	schemas, err := b.svc.ListSchemas(ctx, sp)
	if err != nil {
		return nil, err
	}

	resolved := compileTableGovernancePolicy(sp, slug, schemas)

	b.mu.Lock()
	if len(b.cache) > 2048 {
		b.cache = make(map[string]govCacheEntry)
	}
	b.cache[cacheKey] = govCacheEntry{
		policy:    resolved.Clone(),
		expiresAt: now.Add(b.cacheTTL),
	}
	b.mu.Unlock()

	return resolved, nil
}

func compileTableGovernancePolicy(spaceID, tableSlug string, schemas []ontology.OntologyRecord) *contracts.TableGovernancePolicy {
	var (
		orgID          string
		ns             string
		objTypeID      string
		rowFilters     []string
		masks          []extsdk.PropertyMaskDef
		approvalRules  []contracts.TableApprovalRule
		versions       []string
		latestUpdated  time.Time
		matchedAnyType bool
	)

	for _, rec := range schemas {
		matchedObjIDs := make(map[string]struct{})
		for _, obj := range rec.Effective.ObjectTypes {
			if obj.Backing.Kind != extsdk.BackingKindNativeTable {
				continue
			}
			if strings.TrimSpace(obj.Backing.TableSlug) != tableSlug {
				continue
			}
			matchedAnyType = true
			matchedObjIDs[obj.ID] = struct{}{}
			if orgID == "" {
				orgID = rec.OrgID
			}
			if ns == "" {
				ns = rec.Namespace
			}
			if objTypeID == "" {
				objTypeID = obj.ID
			}
			if rec.UpdatedAt.After(latestUpdated) {
				latestUpdated = rec.UpdatedAt
			}
			versions = append(versions, rec.Namespace+"@"+rec.Checksum)

			if obj.Policies != nil {
				if rf := strings.TrimSpace(obj.Policies.RowFilter); rf != "" {
					rowFilters = append(rowFilters, rf)
				}
				if len(obj.Policies.PropertyMasks) > 0 {
					masks = append(masks, obj.Policies.PropertyMasks...)
				}
			}
		}

		if len(matchedObjIDs) == 0 {
			continue
		}

		for _, act := range rec.Effective.ActionTypes {
			if act.HITL == nil || (!act.HITL.AlwaysRequire && strings.TrimSpace(act.HITL.RequireApprovalWhen) == "") {
				continue
			}
			var targeted bool
			fieldSet := make(map[string]struct{})
			for _, eff := range act.Effects {
				if eff.Kind != extsdk.EffectMutateObject && eff.Kind != extsdk.EffectCreateObject {
					continue
				}
				if eff.ObjectType != "" {
					if _, ok := matchedObjIDs[eff.ObjectType]; !ok {
						continue
					}
					targeted = true
				} else if len(matchedObjIDs) > 0 {
					// When effect targets a param referencing a matched ObjectType, inspect action params.
					if actionTargetsMatchedObject(act, matchedObjIDs) {
						targeted = true
					}
				}
				for k := range eff.Patch {
					if fk := strings.TrimSpace(k); fk != "" {
						fieldSet[fk] = struct{}{}
					}
				}
			}
			if !targeted {
				continue
			}
			fields := make([]string, 0, len(fieldSet))
			for k := range fieldSet {
				fields = append(fields, k)
			}
			sort.Strings(fields)
			approvalRules = append(approvalRules, contracts.TableApprovalRule{
				ActionID:            act.ID,
				Fields:              fields,
				AlwaysRequire:       act.HITL.AlwaysRequire,
				RequireApprovalWhen: strings.TrimSpace(act.HITL.RequireApprovalWhen),
				ApproverRoles:       append([]string(nil), act.HITL.ApproverRoles...),
			})
		}
	}

	if !matchedAnyType {
		return nil
	}

	combinedRowFilter := ""
	switch len(rowFilters) {
	case 0:
	case 1:
		combinedRowFilter = rowFilters[0]
	default:
		wrapped := make([]string, len(rowFilters))
		for i, rf := range rowFilters {
			wrapped[i] = "(" + rf + ")"
		}
		combinedRowFilter = strings.Join(wrapped, " && ")
	}

	pol := &contracts.TableGovernancePolicy{
		OrgID:             orgID,
		SpaceID:           spaceID,
		TableSlug:         tableSlug,
		OntologyNamespace: ns,
		ObjectTypeID:      objTypeID,
		RowFilter:         combinedRowFilter,
		PropertyMasks:     masks,
		ApprovalRules:     approvalRules,
		PolicyVersion:     strings.Join(versions, ","),
		UpdatedAt:         latestUpdated,
	}
	if pol.IsEmpty() {
		return nil
	}
	return pol
}

func actionTargetsMatchedObject(act extsdk.ActionTypeDef, matchedObjIDs map[string]struct{}) bool {
	for _, p := range act.Parameters {
		if p.Type == extsdk.ActionParamObjectRef && p.ObjectType != "" {
			if _, ok := matchedObjIDs[p.ObjectType]; ok {
				return true
			}
		}
	}
	return false
}

// ProvideTableGovernanceInScope constructs a TableGovernanceBridge, subscribes to Ontology schema
// change events for immediate cache invalidation, and publishes it onto Cordis Token[T] with LIFO disposal.
func ProvideTableGovernanceInScope(
	s *extruntime.Scope,
	svc *ontology.Service,
	bus drivers.EventBus,
) *TableGovernanceBridge {
	if s == nil || svc == nil {
		return nil
	}
	bridge := NewTableGovernanceBridge(svc, defaultGovernanceCacheTTL)
	if bus != nil {
		if sub, err := bus.Subscribe(ontology.EventOntologySchemaDeployed, func(_ context.Context, evt drivers.Event) {
			bridge.InvalidateSpace(evt.SpaceID)
		}); err == nil && sub != nil {
			s.Defer(func(context.Context) error {
				sub.Unsubscribe()
				return nil
			})
		}
	}
	extruntime.Provide(s, tables.CapTableGovernanceProvider, contracts.TableGovernanceProvider(bridge))
	return bridge
}

// BindTableGovernanceInScope wires Layer 2 TableGovernanceProvider, WritebackEnqueuer,
// and L1 core/approvals HITL hooks into tblStore inside its Cordis plugin Scope with LIFO disposal.
func BindTableGovernanceInScope(
	s *extruntime.Scope,
	tblStore *tables.Store,
	appSvc *approvals.Service,
	bus drivers.EventBus,
) {
	if s == nil || tblStore == nil {
		return
	}
	extruntime.Inject(s, tables.CapTableGovernanceProvider, func(child *extruntime.Scope, gov contracts.TableGovernanceProvider) error {
		tblStore.SetGovernanceProvider(gov)
		child.Defer(func(context.Context) error { tblStore.SetGovernanceProvider(nil); return nil })
		return nil
	})
	extruntime.Inject(s, extruntime.CapConnectorWritebackEnqueuer, func(child *extruntime.Scope, enq extsdk.WritebackEnqueuer) error {
		tblStore.SetWritebackEnqueuer(enq)
		child.Defer(func(context.Context) error { tblStore.SetWritebackEnqueuer(nil); return nil })
		return nil
	})
	if appSvc == nil {
		return
	}
	tblStore.SetApprovalRequester(&TablesApprovalRequester{Approvals: appSvc})
	s.Defer(func(context.Context) error { tblStore.SetApprovalRequester(nil); return nil })
	tblHook := tblStore.ApprovalHook()
	s.RegisterApprovalHook(tblHook)
	if bus == nil {
		return
	}
	if sub, err := bus.Subscribe(extsdk.EventApprovalDecided, func(evtCtx context.Context, evt drivers.Event) {
		var p struct {
			ApprovalID string          `json:"approval_id"`
			Kind       string          `json:"kind"`
			SpaceID    string          `json:"space_id"`
			Status     string          `json:"status"`
			DecidedBy  string          `json:"decided_by"`
			Payload    json.RawMessage `json:"payload"`
		}
		if json.Unmarshal(evt.Data, &p) != nil || !tblHook.HandlesApprovalKind(p.Kind) {
			return
		}
		payload := p.Payload
		if len(payload) == 0 && p.ApprovalID != "" {
			if req, gErr := appSvc.Get(evtCtx, p.ApprovalID); gErr == nil {
				payload = req.Payload
			}
		}
		_ = tblHook.OnApprovalDecided(evtCtx, extsdk.ApprovalEvent{
			ApprovalID: p.ApprovalID,
			Kind:       p.Kind,
			SpaceID:    p.SpaceID,
			SubjectURI: evt.SubjectURI,
			Status:     p.Status,
			ActorID:    p.DecidedBy,
			Payload:    payload,
		})
	}); err == nil && sub != nil {
		s.Defer(func(context.Context) error { sub.Unsubscribe(); return nil })
	}
}

// TablesApprovalRequester adapts L1 *approvals.Service into tables.ApprovalRequester so
// modules/tables can stage HITL tickets without importing internal/core/approvals.
type TablesApprovalRequester struct {
	Approvals *approvals.Service
}

var _ tables.ApprovalRequester = (*TablesApprovalRequester)(nil)

func (a *TablesApprovalRequester) CreateTableApproval(ctx context.Context, req tables.TableApprovalRequest) (string, string, error) {
	if a == nil || a.Approvals == nil {
		return "", "", ontology.ErrBackingUnavailable
	}
	actorType := strings.TrimSpace(req.Actor.Type)
	if actorType == "" {
		actorType = "user"
	}
	created, err := a.Approvals.Create(ctx, approvals.CreateInput{
		OrgID:          req.OrgID,
		SpaceID:        req.SpaceID,
		SpaceSlug:      req.SpaceSlug,
		Kind:           req.Kind,
		ContextSummary: req.ContextSummary,
		Payload:        req.Payload,
		RequestedBy:    req.Actor.ID,
		ActorType:      actorType,
		ActorID:        req.Actor.ID,
	})
	if err != nil {
		return "", "", err
	}
	return created.ID, created.Status, nil
}
