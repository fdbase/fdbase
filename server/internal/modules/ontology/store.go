package ontology

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/ext/overlay"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// ServiceConfig configures the Ontology Core Engine Service.
type ServiceConfig struct {
	Pool               *pgxpool.Pool
	DirectPool         *pgxpool.Pool
	EventBus           drivers.EventBus
	NativeTables       NativeTableBackend
	VFSAssets          VFSAssetBackend
	ExternalProjection ExternalProjectionBackend
	CollabLinks        CollabLinkBackend
	WireActions        WireActionExecutor
	WireObjects        WireObjectBackend
	Approvals          ApprovalBridge
	Audit              AuditBridge
	Spaces             SpaceResolver
	Resolvers          *extruntime.ResolverRegistry
	HABus              SchemaInvalidationBus
}

// Service implements the L3 Open Enterprise Ontology Engine:
// Registry & L5 Overlay Persistence, Semantic Query & Multi-Backing Resolution,
// Dynamic OSP/PSP Security, Kinetic ActionType + HITL Pipeline, and Ontology-as-MCP.
type Service struct {
	pool        *pgxpool.Pool
	directPool  *pgxpool.Pool
	eventBus    drivers.EventBus
	schemaCache *compiledSchemaCache

	mu                 sync.RWMutex
	nativeTables       NativeTableBackend
	vfsAssets          VFSAssetBackend
	externalProjection ExternalProjectionBackend
	collabLinks        CollabLinkBackend
	wireActions        WireActionExecutor
	wireObjects        WireObjectBackend
	approvals          ApprovalBridge
	audit              AuditBridge
	spaces             SpaceResolver
	resolvers          *extruntime.ResolverRegistry

	// Cordis parent Scope for dynamically forked Ontology-as-MCP namespace child scopes.
	pluginScope *extruntime.Scope
	nsScopes    map[string]*extruntime.Scope // key: spaceID + ":" + namespace
}

// NewService constructs a new Ontology Service.
func NewService(cfg ServiceConfig) *Service {
	dp := cfg.DirectPool
	if dp == nil {
		dp = cfg.Pool
	}
	sc := newCompiledSchemaCache(DefaultSchemaCacheTTL, DefaultSchemaCacheCapacity, DefaultSchemaCacheMaxBytes)
	if cfg.HABus != nil {
		sc.AttachHABroadcaster(cfg.HABus)
	}
	return &Service{
		pool:               cfg.Pool,
		directPool:         dp,
		eventBus:           cfg.EventBus,
		schemaCache:        sc,
		nativeTables:       cfg.NativeTables,
		vfsAssets:          cfg.VFSAssets,
		externalProjection: cfg.ExternalProjection,
		collabLinks:        cfg.CollabLinks,
		wireActions:        cfg.WireActions,
		wireObjects:        cfg.WireObjects,
		approvals:          cfg.Approvals,
		audit:              cfg.Audit,
		spaces:             cfg.Spaces,
		resolvers:          cfg.Resolvers,
		nsScopes:           make(map[string]*extruntime.Scope),
	}
}

// AttachHABroadcaster wires a platform/ha ControlBus for cross-replica CompiledOntology cache invalidation.
func (s *Service) AttachHABroadcaster(bus SchemaInvalidationBus) func() {
	if s == nil || s.schemaCache == nil {
		return func() {}
	}
	return s.schemaCache.AttachHABroadcaster(bus)
}

// InvalidateSchemaCache evicts the cached CompiledOntology for (spaceID, namespace).
// When namespace is empty, all cached namespaces for spaceID are evicted.
func (s *Service) InvalidateSchemaCache(spaceID, namespace string) {
	if s == nil || s.schemaCache == nil {
		return
	}
	if strings.TrimSpace(namespace) == "" {
		s.schemaCache.InvalidateSpace(spaceID)
		return
	}
	s.schemaCache.Invalidate(spaceID, namespace)
}

// Pool returns the pooled PG17 connection pool.
func (s *Service) Pool() *pgxpool.Pool {
	if s == nil {
		return nil
	}
	return s.pool
}

// SetNativeTableBackend binds/unbinds the decoupled NativeTableBackend adapter.
func (s *Service) SetNativeTableBackend(b NativeTableBackend) {
	s.mu.Lock()
	s.nativeTables = b
	s.mu.Unlock()
}

// SetVFSAssetBackend binds/unbinds the decoupled VFSAssetBackend adapter.
func (s *Service) SetVFSAssetBackend(b VFSAssetBackend) {
	s.mu.Lock()
	s.vfsAssets = b
	s.mu.Unlock()
}

// SetExternalProjectionBackend binds/unbinds the decoupled ExternalProjectionBackend adapter.
func (s *Service) SetExternalProjectionBackend(b ExternalProjectionBackend) {
	s.mu.Lock()
	s.externalProjection = b
	s.mu.Unlock()
}

// SetCollabLinkBackend binds/unbinds the optional CollabLinkBackend adapter.
func (s *Service) SetCollabLinkBackend(b CollabLinkBackend) {
	s.mu.Lock()
	s.collabLinks = b
	s.mu.Unlock()
}

// SetWireActionExecutor binds/unbinds the ext/wire v2 action/writeback executor.
func (s *Service) SetWireActionExecutor(w WireActionExecutor) {
	s.mu.Lock()
	s.wireActions = w
	s.mu.Unlock()
}

// SetWireObjectBackend binds/unbinds the ext/wire v2 `wire_provider` object backend.
func (s *Service) SetWireObjectBackend(b WireObjectBackend) {
	s.mu.Lock()
	s.wireObjects = b
	s.mu.Unlock()
}

func (s *Service) getWireObjectBackend() WireObjectBackend {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.wireObjects
}

// SetApprovalBridge binds/unbinds the L1 core/approvals bridge.
func (s *Service) SetApprovalBridge(a ApprovalBridge) {
	s.mu.Lock()
	s.approvals = a
	s.mu.Unlock()
}

// SetAuditBridge binds/unbinds the L1 audit_logs recorder bridge.
func (s *Service) SetAuditBridge(a AuditBridge) {
	s.mu.Lock()
	s.audit = a
	s.mu.Unlock()
}

// SetResolverRegistry binds/unbinds the Cordis ResolverRegistry.
func (s *Service) SetResolverRegistry(r *extruntime.ResolverRegistry) {
	s.mu.Lock()
	s.resolvers = r
	s.mu.Unlock()
}

func (s *Service) getBackends() (NativeTableBackend, VFSAssetBackend, ExternalProjectionBackend, CollabLinkBackend, WireActionExecutor) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.nativeTables, s.vfsAssets, s.externalProjection, s.collabLinks, s.wireActions
}

func (s *Service) getGovBridges() (ApprovalBridge, AuditBridge, SpaceResolver, *extruntime.ResolverRegistry) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.approvals, s.audit, s.spaces, s.resolvers
}

// --- Ontology Schema Registry & L5 Overlay Persistence ---

// UpsertSchema validates and registers (or upgrades) an `fdbase.ontology/v1` schema in a Space.
// Any existing L5 Tenant Overlay for (spaceID, namespace) is automatically preserved and merged!
func (s *Service) UpsertSchema(
	ctx context.Context,
	orgID, spaceID, spaceSlug, actorID string,
	baseSchema *extsdk.OntologySchema,
) (*OntologyRecord, *OntologySchemaDiff, error) {
	if s == nil || s.pool == nil {
		return nil, nil, ErrDatabaseRequired
	}
	if baseSchema == nil {
		return nil, nil, fmt.Errorf("%w: schema is required", ErrInvalidInput)
	}
	if err := baseSchema.Validate(); err != nil {
		return nil, nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	if strings.TrimSpace(spaceID) == "" || strings.TrimSpace(orgID) == "" {
		return nil, nil, fmt.Errorf("%w: org_id and space_id are required", ErrInvalidInput)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, nil, fmt.Errorf("ontology: begin upsert tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var (
		existingID       string
		existingVersion  int
		existingEffRaw   []byte
		existingOvRaw    []byte
		hasExisting      bool
		tenantOverlayMap = map[string]any{}
	)
	err = tx.QueryRow(ctx, `
		SELECT id::text, version, effective_schema_json, tenant_overlay_json
		FROM ontology_schemas
		WHERE space_id = $1::uuid AND namespace = $2
		FOR UPDATE
	`, spaceID, baseSchema.Namespace).Scan(&existingID, &existingVersion, &existingEffRaw, &existingOvRaw)
	if err == nil {
		hasExisting = true
		if len(existingOvRaw) > 0 {
			_ = json.Unmarshal(existingOvRaw, &tenantOverlayMap)
		}
	} else if !errors.Is(err, pgx.ErrNoRows) {
		return nil, nil, fmt.Errorf("ontology: lookup existing schema: %w", err)
	}

	effective, overriddenKeys, err := MergeOntologyWithOverlay(baseSchema, tenantOverlayMap)
	if err != nil {
		return nil, nil, err
	}

	var prevEffective *extsdk.OntologySchema
	if hasExisting && len(existingEffRaw) > 0 {
		prevEffective, _ = extsdk.DecodeOntologyRaw(existingEffRaw)
	}

	nextVersion := 1
	if hasExisting {
		nextVersion = existingVersion + 1
	}
	diff := DiffOntologySchemas(prevEffective, effective, existingVersion, nextVersion, overriddenKeys)

	baseJSON, err := json.Marshal(baseSchema)
	if err != nil {
		return nil, nil, err
	}
	ovJSON, err := json.Marshal(tenantOverlayMap)
	if err != nil {
		return nil, nil, err
	}
	effJSON, err := json.Marshal(effective)
	if err != nil {
		return nil, nil, err
	}
	diffJSON, err := json.Marshal(diff)
	if err != nil {
		return nil, nil, err
	}
	checksum := computeOntologyChecksum(effective)

	var rec OntologyRecord
	var createdByStr string
	if hasExisting {
		err = tx.QueryRow(ctx, `
			UPDATE ontology_schemas
			SET version = $1,
			    schema_version = $2,
			    base_schema_json = $3::jsonb,
			    effective_schema_json = $4::jsonb,
			    status = 'active',
			    checksum = $5,
			    updated_at = now()
			WHERE id = $6::uuid
			RETURNING id::text, org_id::text, space_id::text, namespace, version, schema_version,
			          status, checksum, COALESCE(created_by::text, ''), created_at, updated_at
		`, nextVersion, baseSchema.SchemaVersion, string(baseJSON), string(effJSON), checksum, existingID).Scan(
			&rec.ID, &rec.OrgID, &rec.SpaceID, &rec.Namespace, &rec.Version, &rec.SchemaVersion,
			&rec.Status, &rec.Checksum, &createdByStr, &rec.CreatedAt, &rec.UpdatedAt,
		)
	} else {
		err = tx.QueryRow(ctx, `
			INSERT INTO ontology_schemas (
				org_id, space_id, namespace, version, schema_version,
				base_schema_json, tenant_overlay_json, effective_schema_json,
				status, checksum, created_by
			) VALUES (
				$1::uuid, $2::uuid, $3, 1, $4,
				$5::jsonb, $6::jsonb, $7::jsonb,
				'active', $8, NULLIF($9, '')::uuid
			)
			RETURNING id::text, org_id::text, space_id::text, namespace, version, schema_version,
			          status, checksum, COALESCE(created_by::text, ''), created_at, updated_at
		`, orgID, spaceID, baseSchema.Namespace, baseSchema.SchemaVersion,
			string(baseJSON), string(ovJSON), string(effJSON), checksum, optionalUUID(actorID)).Scan(
			&rec.ID, &rec.OrgID, &rec.SpaceID, &rec.Namespace, &rec.Version, &rec.SchemaVersion,
			&rec.Status, &rec.Checksum, &createdByStr, &rec.CreatedAt, &rec.UpdatedAt,
		)
	}
	if err != nil {
		return nil, nil, fmt.Errorf("ontology: persist schema: %w", err)
	}

	_, err = tx.Exec(ctx, `
		INSERT INTO ontology_deployments (
			schema_id, space_id, namespace, version,
			base_schema_json, tenant_overlay_json, effective_schema_json,
			diff_summary_json, deployed_by
		) VALUES (
			$1::uuid, $2::uuid, $3, $4,
			$5::jsonb, $6::jsonb, $7::jsonb,
			$8::jsonb, NULLIF($9, '')::uuid
		)
	`, rec.ID, spaceID, rec.Namespace, rec.Version,
		string(baseJSON), string(ovJSON), string(effJSON), string(diffJSON), optionalUUID(actorID))
	if err != nil {
		return nil, nil, fmt.Errorf("ontology: persist deployment snapshot: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, nil, fmt.Errorf("ontology: commit upsert: %w", err)
	}

	rec.SpaceSlug = spaceSlug
	rec.BaseSchema = *baseSchema
	rec.TenantOverlay = tenantOverlayMap
	rec.Effective = *effective
	rec.OverriddenKeys = overriddenKeys
	rec.CreatedBy = createdByStr

	// Synchronously publish freshly AOT-compiled schema to local LRU cache and notify HA replicas.
	compiled := CompileOntologyRecord(&rec, int64(len(baseJSON)+len(ovJSON)+len(effJSON)))
	if s.schemaCache != nil {
		s.schemaCache.PutAndBroadcast(spaceID, rec.Namespace, compiled)
	}
	// Best-effort provision partial B-Tree expression indexes for OSP/Join/PK properties on native_table.
	s.ensureSchemaBackingIndexes(ctx, spaceID, compiled)

	// Synchronize Ontology-as-MCP dynamic tools in Cordis child Scope.
	s.syncNamespaceTools(spaceID, spaceSlug, &rec.Effective)

	// Emit CloudEvent + immutable L1 audit log.
	s.publishDomainEvent(ctx, EventOntologySchemaDeployed, orgID, spaceID, FormatObjectURI(spaceSlug, rec.Namespace, "schema", rec.Namespace), map[string]any{
		"namespace":       rec.Namespace,
		"version":         rec.Version,
		"checksum":        rec.Checksum,
		"diff":            diff,
		"overridden_keys": overriddenKeys,
	})
	s.recordAudit(ctx, AuditRecordParams{
		OrgID:      orgID,
		SpaceID:    spaceID,
		ActorType:  "user",
		ActorID:    actorID,
		Action:     "ontology.schema.deployed",
		TargetType: "ontology_schema",
		TargetID:   rec.ID,
		Detail: map[string]any{
			"namespace": rec.Namespace,
			"version":   rec.Version,
			"checksum":  rec.Checksum,
		},
	})

	return &rec, &diff, nil
}

// PlanSchemaUpgrade computes a dry-run diff showing how applying candidateBase would change
// the space's ontology while preserving any existing L5 Tenant Overlay. Zero DB writes.
func (s *Service) PlanSchemaUpgrade(ctx context.Context, spaceID string, candidateBase *extsdk.OntologySchema) (*OntologySchemaDiff, *extsdk.OntologySchema, error) {
	if s == nil || s.pool == nil {
		return nil, nil, ErrDatabaseRequired
	}
	if candidateBase == nil {
		return nil, nil, fmt.Errorf("%w: schema is required", ErrInvalidInput)
	}
	if err := candidateBase.Validate(); err != nil {
		return nil, nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}

	var (
		prevVer       int
		prevEffective *extsdk.OntologySchema
		tenantOv      = map[string]any{}
	)
	existing, err := s.GetSchema(ctx, spaceID, candidateBase.Namespace)
	if err == nil && existing != nil {
		prevVer = existing.Version
		prevEffective = &existing.Effective
		tenantOv = existing.TenantOverlay
	} else if err != nil && !errors.Is(err, ErrNotFound) {
		return nil, nil, err
	}

	effective, overriddenKeys, err := MergeOntologyWithOverlay(candidateBase, tenantOv)
	if err != nil {
		return nil, nil, err
	}
	diff := DiffOntologySchemas(prevEffective, effective, prevVer, prevVer+1, overriddenKeys)
	return &diff, effective, nil
}

// UpsertTenantOverlay updates the L5 Tenant Overlay patch for (spaceID, namespace),
// atomically recomputing and validating `effective_schema_json` and refreshing MCP tools.
func (s *Service) UpsertTenantOverlay(
	ctx context.Context,
	orgID, spaceID, spaceSlug, namespace, actorID string,
	patch map[string]any,
) (*OntologyRecord, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	normPatch, err := overlay.NormalizeJSONMap(patch)
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var (
		schemaID string
		version  int
		baseRaw  []byte
		effRaw   []byte
	)
	err = tx.QueryRow(ctx, `
		SELECT id::text, version, base_schema_json, effective_schema_json
		FROM ontology_schemas
		WHERE space_id = $1::uuid AND namespace = $2 AND status = 'active'
		FOR UPDATE
	`, spaceID, namespace).Scan(&schemaID, &version, &baseRaw, &effRaw)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, fmt.Errorf("%w: ontology namespace %q not found", ErrNotFound, namespace)
	}
	if err != nil {
		return nil, err
	}

	baseSchema, err := extsdk.DecodeOntologyRaw(baseRaw)
	if err != nil {
		return nil, err
	}
	prevEffective, _ := extsdk.DecodeOntologyRaw(effRaw)

	effective, overriddenKeys, err := MergeOntologyWithOverlay(baseSchema, normPatch)
	if err != nil {
		return nil, err
	}

	nextVersion := version + 1
	diff := DiffOntologySchemas(prevEffective, effective, version, nextVersion, overriddenKeys)
	ovJSON, _ := json.Marshal(normPatch)
	effJSON, _ := json.Marshal(effective)
	diffJSON, _ := json.Marshal(diff)
	checksum := computeOntologyChecksum(effective)

	var rec OntologyRecord
	var createdByStr string
	err = tx.QueryRow(ctx, `
		UPDATE ontology_schemas
		SET version = $1,
		    tenant_overlay_json = $2::jsonb,
		    effective_schema_json = $3::jsonb,
		    checksum = $4,
		    updated_at = now()
		WHERE id = $5::uuid
		RETURNING id::text, org_id::text, space_id::text, namespace, version, schema_version,
		          status, checksum, COALESCE(created_by::text, ''), created_at, updated_at
	`, nextVersion, string(ovJSON), string(effJSON), checksum, schemaID).Scan(
		&rec.ID, &rec.OrgID, &rec.SpaceID, &rec.Namespace, &rec.Version, &rec.SchemaVersion,
		&rec.Status, &rec.Checksum, &createdByStr, &rec.CreatedAt, &rec.UpdatedAt,
	)
	if err != nil {
		return nil, err
	}
	_, err = tx.Exec(ctx, `
		INSERT INTO ontology_deployments (
			schema_id, space_id, namespace, version,
			base_schema_json, tenant_overlay_json, effective_schema_json,
			diff_summary_json, deployed_by
		) VALUES (
			$1::uuid, $2::uuid, $3, $4,
			$5::jsonb, $6::jsonb, $7::jsonb,
			$8::jsonb, NULLIF($9, '')::uuid
		)
	`, schemaID, spaceID, namespace, nextVersion, string(baseRaw), string(ovJSON), string(effJSON), string(diffJSON), optionalUUID(actorID))
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(ctx); err != nil {
		return nil, err
	}

	rec.SpaceSlug = spaceSlug
	rec.BaseSchema = *baseSchema
	rec.TenantOverlay = normPatch
	rec.Effective = *effective
	rec.OverriddenKeys = overriddenKeys
	rec.CreatedBy = createdByStr

	if s.schemaCache != nil {
		compiled := CompileOntologyRecord(&rec, int64(len(baseRaw)+len(ovJSON)+len(effJSON)))
		s.schemaCache.PutAndBroadcast(spaceID, namespace, compiled)
	}

	s.syncNamespaceTools(spaceID, spaceSlug, &rec.Effective)
	s.recordAudit(ctx, AuditRecordParams{
		OrgID:      orgID,
		SpaceID:    spaceID,
		ActorType:  "user",
		ActorID:    actorID,
		Action:     "ontology.overlay.updated",
		TargetType: "ontology_schema",
		TargetID:   rec.ID,
		Detail:     map[string]any{"namespace": namespace, "version": nextVersion, "overridden_keys": overriddenKeys},
	})
	return &rec, nil
}

// RollbackSchema restores the base schema of `targetVersion` while strictly preserving the current L5 Tenant Overlay.
func (s *Service) RollbackSchema(
	ctx context.Context,
	orgID, spaceID, spaceSlug, namespace string,
	targetVersion int,
	actorID string,
) (*OntologyRecord, *OntologySchemaDiff, error) {
	if s == nil || s.pool == nil {
		return nil, nil, ErrDatabaseRequired
	}
	if targetVersion < 1 {
		return nil, nil, fmt.Errorf("%w: target_version must be >= 1", ErrInvalidInput)
	}
	var baseRaw []byte
	err := s.pool.QueryRow(ctx, `
		SELECT base_schema_json
		FROM ontology_deployments
		WHERE space_id = $1::uuid AND namespace = $2 AND version = $3
	`, spaceID, namespace, targetVersion).Scan(&baseRaw)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil, fmt.Errorf("%w: deployment version %d for namespace %q not found", ErrNotFound, targetVersion, namespace)
	}
	if err != nil {
		return nil, nil, err
	}
	baseSchema, err := extsdk.DecodeOntologyRaw(baseRaw)
	if err != nil {
		return nil, nil, err
	}
	return s.UpsertSchema(ctx, orgID, spaceID, spaceSlug, actorID, baseSchema)
}

// GetSchema loads an active ontology record for (spaceID, namespace), backed by the AOT LRU cache.
func (s *Service) GetSchema(ctx context.Context, spaceID, namespace string) (*OntologyRecord, error) {
	compiled, err := s.getCompiledSchema(ctx, spaceID, namespace)
	if err != nil {
		return nil, err
	}
	return cloneOntologyRecordShallow(compiled.Record), nil
}

// getCompiledSchema returns the immutable AOT-compiled ontology for (spaceID, namespace)
// from the bounded LRU cache, hydrating and compiling from PostgreSQL on cache miss.
func (s *Service) getCompiledSchema(ctx context.Context, spaceID, namespace string) (*CompiledOntology, error) {
	if s == nil {
		return nil, ErrDatabaseRequired
	}
	if s.schemaCache != nil {
		if cached, ok := s.schemaCache.Get(spaceID, namespace); ok && cached != nil {
			return cached, nil
		}
	}
	if s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	var (
		rec        OntologyRecord
		baseRaw    []byte
		overlayRaw []byte
		effRaw     []byte
		createdBy  string
	)
	err := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, space_id::text, namespace, version, schema_version,
		       base_schema_json, tenant_overlay_json, effective_schema_json,
		       status, checksum, COALESCE(created_by::text, ''), created_at, updated_at
		FROM ontology_schemas
		WHERE space_id = $1::uuid AND namespace = $2 AND status = 'active'
	`, spaceID, namespace).Scan(
		&rec.ID, &rec.OrgID, &rec.SpaceID, &rec.Namespace, &rec.Version, &rec.SchemaVersion,
		&baseRaw, &overlayRaw, &effRaw,
		&rec.Status, &rec.Checksum, &createdBy, &rec.CreatedAt, &rec.UpdatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, fmt.Errorf("%w: ontology namespace %q not found", ErrNotFound, namespace)
	}
	if err != nil {
		return nil, err
	}
	hydrated, err := hydrateOntologyRecord(rec, baseRaw, overlayRaw, effRaw, createdBy)
	if err != nil {
		return nil, err
	}
	compiled := CompileOntologyRecord(hydrated, int64(len(baseRaw)+len(overlayRaw)+len(effRaw)))
	if s.schemaCache != nil {
		s.schemaCache.Put(spaceID, namespace, compiled)
	}
	return compiled, nil
}

// ListSchemas returns all active ontology schemas in spaceID.
func (s *Service) ListSchemas(ctx context.Context, spaceID string) ([]OntologyRecord, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, org_id::text, space_id::text, namespace, version, schema_version,
		       base_schema_json, tenant_overlay_json, effective_schema_json,
		       status, checksum, COALESCE(created_by::text, ''), created_at, updated_at
		FROM ontology_schemas
		WHERE space_id = $1::uuid AND status = 'active'
		ORDER BY namespace ASC
	`, spaceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []OntologyRecord{}
	for rows.Next() {
		var (
			rec        OntologyRecord
			baseRaw    []byte
			overlayRaw []byte
			effRaw     []byte
			createdBy  string
		)
		if err := rows.Scan(
			&rec.ID, &rec.OrgID, &rec.SpaceID, &rec.Namespace, &rec.Version, &rec.SchemaVersion,
			&baseRaw, &overlayRaw, &effRaw,
			&rec.Status, &rec.Checksum, &createdBy, &rec.CreatedAt, &rec.UpdatedAt,
		); err != nil {
			return nil, err
		}
		hydrated, err := hydrateOntologyRecord(rec, baseRaw, overlayRaw, effRaw, createdBy)
		if err != nil {
			return nil, err
		}
		out = append(out, *hydrated)
	}
	return out, rows.Err()
}

// ArchiveSchema archives an ontology namespace and LIFO-disposes its dynamically registered MCP tools.
func (s *Service) ArchiveSchema(ctx context.Context, orgID, spaceID, namespace, actorID string) error {
	if s == nil || s.pool == nil {
		return ErrDatabaseRequired
	}
	tag, err := s.pool.Exec(ctx, `
		UPDATE ontology_schemas
		SET status = 'archived', updated_at = now()
		WHERE space_id = $1::uuid AND namespace = $2 AND status = 'active'
	`, spaceID, namespace)
	if err != nil {
		return err
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("%w: ontology namespace %q not found", ErrNotFound, namespace)
	}
	if s.schemaCache != nil {
		s.schemaCache.Invalidate(spaceID, namespace)
	}
	s.disposeNamespaceTools(spaceID, namespace)
	s.recordAudit(ctx, AuditRecordParams{
		OrgID:      orgID,
		SpaceID:    spaceID,
		ActorType:  "user",
		ActorID:    actorID,
		Action:     "ontology.schema.archived",
		TargetType: "ontology_schema",
		TargetID:   namespace,
		Detail:     map[string]any{"namespace": namespace},
	})
	return nil
}

// ListDeployments returns version history for (spaceID, namespace), newest first.
func (s *Service) ListDeployments(ctx context.Context, spaceID, namespace string, limit int) ([]OntologyDeployment, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if limit <= 0 || limit > 100 {
		limit = 20
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, schema_id::text, space_id::text, namespace, version,
		       base_schema_json, tenant_overlay_json, effective_schema_json,
		       diff_summary_json, COALESCE(deployed_by::text, ''), deployed_at
		FROM ontology_deployments
		WHERE space_id = $1::uuid AND namespace = $2
		ORDER BY version DESC
		LIMIT $3
	`, spaceID, namespace, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []OntologyDeployment{}
	for rows.Next() {
		var (
			d          OntologyDeployment
			baseRaw    []byte
			overlayRaw []byte
			effRaw     []byte
			diffRaw    []byte
		)
		if err := rows.Scan(
			&d.ID, &d.SchemaID, &d.SpaceID, &d.Namespace, &d.Version,
			&baseRaw, &overlayRaw, &effRaw, &diffRaw,
			&d.DeployedBy, &d.DeployedAt,
		); err != nil {
			return nil, err
		}
		if b, err := extsdk.DecodeOntologyRaw(baseRaw); err == nil {
			d.BaseSchema = *b
		}
		if e, err := extsdk.DecodeOntologyRaw(effRaw); err == nil {
			d.Effective = *e
		}
		_ = json.Unmarshal(overlayRaw, &d.TenantOverlay)
		_ = json.Unmarshal(diffRaw, &d.DiffSummary)
		out = append(out, d)
	}
	return out, rows.Err()
}

// --- Explicit Link Table (`storage: link_table`) ---

// CreateLink inserts an explicit typed edge into `ontology_links` (and optionally mirrors to CollabLinkBackend).
func (s *Service) CreateLink(
	ctx context.Context,
	spaceID, spaceSlug, namespace, linkType, fromID, toID, actorID string,
	metadata map[string]any,
) (*OntologyLink, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	compiled, err := s.getCompiledSchema(ctx, spaceID, namespace)
	if err != nil {
		return nil, err
	}
	lt, ok := compiled.Links[linkType]
	if !ok {
		return nil, fmt.Errorf("%w: linkType %q not found in namespace %q", ErrNotFound, linkType, namespace)
	}
	if strings.TrimSpace(fromID) == "" || strings.TrimSpace(toID) == "" {
		return nil, fmt.Errorf("%w: from_id and to_id are required", ErrInvalidInput)
	}
	if metadata == nil {
		metadata = map[string]any{}
	}
	metaJSON, _ := json.Marshal(metadata)

	var link OntologyLink
	var metaOut []byte
	err = s.pool.QueryRow(ctx, `
		INSERT INTO ontology_links (
			space_id, namespace, link_type, from_object_type, from_object_id,
			to_object_type, to_object_id, metadata_json
		) VALUES ($1::uuid, $2, $3, $4, $5, $6, $7, $8::jsonb)
		ON CONFLICT (space_id, namespace, link_type, from_object_id, to_object_id)
		DO UPDATE SET metadata_json = EXCLUDED.metadata_json
		RETURNING id::text, space_id::text, namespace, link_type, from_object_type, from_object_id,
		          to_object_type, to_object_id, metadata_json, created_at
	`, spaceID, namespace, linkType, lt.From, fromID, lt.To, toID, string(metaJSON)).Scan(
		&link.ID, &link.SpaceID, &link.Namespace, &link.LinkType,
		&link.FromObjectType, &link.FromObjectID, &link.ToObjectType, &link.ToObjectID,
		&metaOut, &link.CreatedAt,
	)
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal(metaOut, &link.Metadata)

	// Optionally mirror edge to collab backlinks graph via decoupled adapter.
	_, _, _, collabLinks, _ := s.getBackends()
	if collabLinks != nil {
		fromURI := FormatObjectURI(spaceSlug, namespace, lt.From, fromID)
		toURI := FormatObjectURI(spaceSlug, namespace, lt.To, toID)
		_ = collabLinks.AddBacklink(ctx, spaceID, fromURI, toURI, linkType, actorID)
	}
	return &link, nil
}

// DeleteLink removes an explicit typed edge from `ontology_links`.
func (s *Service) DeleteLink(ctx context.Context, spaceID, spaceSlug, namespace, linkType, fromID, toID string) error {
	if s == nil || s.pool == nil {
		return ErrDatabaseRequired
	}
	compiled, err := s.getCompiledSchema(ctx, spaceID, namespace)
	if err != nil {
		return err
	}
	lt, ok := compiled.Links[linkType]
	if !ok {
		return fmt.Errorf("%w: linkType %q not found", ErrNotFound, linkType)
	}
	_, err = s.pool.Exec(ctx, `
		DELETE FROM ontology_links
		WHERE space_id = $1::uuid AND namespace = $2 AND link_type = $3
		  AND from_object_id = $4 AND to_object_id = $5
	`, spaceID, namespace, linkType, fromID, toID)
	if err != nil {
		return err
	}
	_, _, _, collabLinks, _ := s.getBackends()
	if collabLinks != nil {
		fromURI := FormatObjectURI(spaceSlug, namespace, lt.From, fromID)
		toURI := FormatObjectURI(spaceSlug, namespace, lt.To, toID)
		_ = collabLinks.DeleteBacklinkByURIs(ctx, spaceID, fromURI, toURI, linkType)
	}
	return nil
}

func (s *Service) getLinkByEndpoints(ctx context.Context, spaceID, namespace, linkType, fromID, toID string) (*OntologyLink, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	var l OntologyLink
	var metaRaw []byte
	err := s.pool.QueryRow(ctx, `
		SELECT id::text, space_id::text, namespace, link_type,
		       from_object_type, from_object_id, to_object_type, to_object_id,
		       metadata_json, created_at
		FROM ontology_links
		WHERE space_id = $1::uuid AND namespace = $2 AND link_type = $3
		  AND from_object_id = $4 AND to_object_id = $5
	`, spaceID, namespace, linkType, fromID, toID).Scan(
		&l.ID, &l.SpaceID, &l.Namespace, &l.LinkType,
		&l.FromObjectType, &l.FromObjectID, &l.ToObjectType, &l.ToObjectID,
		&metaRaw, &l.CreatedAt,
	)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal(metaRaw, &l.Metadata)
	return &l, nil
}

type linkTablePair struct {
	fromID string
	toID   string
}

// listLinkTableTargetPairs queries only indexed/included columns on ontology_links so PG17 can
// satisfy TraverseLinks with an Index-Only Scan via idx_ontology_links_from_covering.
func (s *Service) listLinkTableTargetPairs(ctx context.Context, spaceID, namespace, linkType string, fromIDs []string) ([]linkTablePair, error) {
	if s == nil || s.pool == nil || len(fromIDs) == 0 {
		return nil, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT from_object_id, to_object_id
		FROM ontology_links
		WHERE space_id = $1::uuid AND namespace = $2 AND link_type = $3
		  AND from_object_id = ANY($4::text[])
		ORDER BY from_object_id ASC, to_object_id ASC
	`, spaceID, namespace, linkType, fromIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []linkTablePair
	for rows.Next() {
		var p linkTablePair
		if err := rows.Scan(&p.fromID, &p.toID); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *Service) listLinkTableTargets(ctx context.Context, spaceID, namespace, linkType string, fromIDs []string) ([]OntologyLink, error) {
	if s == nil || s.pool == nil || len(fromIDs) == 0 {
		return nil, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, space_id::text, namespace, link_type,
		       from_object_type, from_object_id, to_object_type, to_object_id,
		       metadata_json, created_at
		FROM ontology_links
		WHERE space_id = $1::uuid AND namespace = $2 AND link_type = $3
		  AND from_object_id = ANY($4::text[])
		ORDER BY created_at ASC
	`, spaceID, namespace, linkType, fromIDs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	var out []OntologyLink
	for rows.Next() {
		var l OntologyLink
		var metaRaw []byte
		if err := rows.Scan(
			&l.ID, &l.SpaceID, &l.Namespace, &l.LinkType,
			&l.FromObjectType, &l.FromObjectID, &l.ToObjectType, &l.ToObjectID,
			&metaRaw, &l.CreatedAt,
		); err != nil {
			return nil, err
		}
		_ = json.Unmarshal(metaRaw, &l.Metadata)
		out = append(out, l)
	}
	return out, rows.Err()
}

// --- Action Execution Ledger ---

// ListActionExecutions returns recent Kinetic ActionType executions for a space.
func (s *Service) ListActionExecutions(ctx context.Context, spaceID, namespace string, limit int) ([]ActionExecutionRecord, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if limit <= 0 || limit > 200 {
		limit = 50
	}
	var (
		rows pgx.Rows
		err  error
	)
	if strings.TrimSpace(namespace) != "" {
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, org_id::text, space_id::text, namespace, action_type, status,
			       actor_id, actor_role, parameters_json, staging_diff_json,
			       snapshot_before_json, effects_result_json, approval_id, error_message,
			       created_at, completed_at
			FROM ontology_action_executions
			WHERE space_id = $1::uuid AND namespace = $2
			ORDER BY created_at DESC
			LIMIT $3
		`, spaceID, namespace, limit)
	} else {
		rows, err = s.pool.Query(ctx, `
			SELECT id::text, org_id::text, space_id::text, namespace, action_type, status,
			       actor_id, actor_role, parameters_json, staging_diff_json,
			       snapshot_before_json, effects_result_json, approval_id, error_message,
			       created_at, completed_at
			FROM ontology_action_executions
			WHERE space_id = $1::uuid
			ORDER BY created_at DESC
			LIMIT $2
		`, spaceID, limit)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := []ActionExecutionRecord{}
	for rows.Next() {
		rec, err := scanActionExecution(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, rec)
	}
	return out, rows.Err()
}

// GetActionExecution loads a single ActionType execution record scoped to spaceID.
func (s *Service) GetActionExecution(ctx context.Context, spaceID, executionID string) (*ActionExecutionRecord, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	row := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, space_id::text, namespace, action_type, status,
		       actor_id, actor_role, parameters_json, staging_diff_json,
		       snapshot_before_json, effects_result_json, approval_id, error_message,
		       created_at, completed_at
		FROM ontology_action_executions
		WHERE space_id = $1::uuid AND id = $2::uuid
	`, spaceID, executionID)
	rec, err := scanActionExecution(row)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, fmt.Errorf("%w: action execution %q not found", ErrNotFound, executionID)
	}
	if err != nil {
		return nil, err
	}
	return &rec, nil
}

// OnSpaceDelete implements SpaceDeleteHook cleanup: evicts cached schemas and disposes namespace MCP scopes for deleted space.
func (s *Service) OnSpaceDelete(_ context.Context, spaceID, _ string) error {
	if s.schemaCache != nil {
		s.schemaCache.InvalidateSpace(spaceID)
	}
	s.disposeSpaceTools(spaceID)
	return nil
}

// SpaceDeleteHookName returns the canonical hook name for Cordis SpaceDeleteHookRegistry.
func (s *Service) SpaceDeleteHookName() string {
	return "ontology.space_cleanup"
}

// HasSpaceSchemas checks whether spaceID contains active ontology schemas (SpaceInUseGuard).
func (s *Service) HasSpaceSchemas(ctx context.Context, spaceID string) (bool, error) {
	if s == nil || s.pool == nil {
		return false, nil
	}
	var exists bool
	err := s.pool.QueryRow(ctx, `
		SELECT EXISTS(SELECT 1 FROM ontology_schemas WHERE space_id = $1::uuid AND status = 'active')
	`, spaceID).Scan(&exists)
	return exists, err
}

// claimPreApprovedExecutionRow atomically enforces single-use replay protection on an upstream
// L1 pre-approved approval_id before executing any Ontology Action effects.
func (s *Service) claimPreApprovedExecutionRow(
	ctx context.Context,
	execID, orgID, spaceID, namespace, actionType string,
	principal extsdk.Principal,
	params map[string]any,
	stagingDiff, snapshotBefore []StagingDiffItem,
	preApprovedID string,
) error {
	if s == nil || s.pool == nil {
		return ErrDatabaseRequired
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("ontology: begin pre-approval claim tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext($1))`, "fdbase_ont_preapv:"+preApprovedID); err != nil {
		return fmt.Errorf("ontology: lock pre-approval %s: %w", preApprovedID, err)
	}

	var exists int
	err = tx.QueryRow(ctx, `
		SELECT 1
		FROM ontology_action_executions
		WHERE approval_id = $1
		  AND status IN ('executing', 'succeeded')
		LIMIT 1
	`, preApprovedID).Scan(&exists)
	if err == nil {
		return fmt.Errorf("%w: pre-approved approval_id %s has already been consumed", ErrConflict, preApprovedID)
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("ontology: check pre-approval replay %s: %w", preApprovedID, err)
	}

	pJSON, _ := json.Marshal(principal)
	paramsJSON, _ := json.Marshal(params)
	if stagingDiff == nil {
		stagingDiff = []StagingDiffItem{}
	}
	if snapshotBefore == nil {
		snapshotBefore = []StagingDiffItem{}
	}
	stagingJSON, _ := json.Marshal(stagingDiff)
	snapJSON, _ := json.Marshal(snapshotBefore)

	if _, err := tx.Exec(ctx, `
		INSERT INTO ontology_action_executions (
			id, org_id, space_id, namespace, action_type, status,
			actor_id, actor_role, principal_json, parameters_json,
			staging_diff_json, snapshot_before_json, effects_result_json,
			approval_id, error_message, completed_at
		) VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6,
			$7, $8, $9::jsonb, $10::jsonb,
			$11::jsonb, $12::jsonb, '[]'::jsonb,
			$13, '', NULL
		)
	`, execID, orgID, spaceID, namespace, actionType, ActionStatusExecuting,
		principal.UserID, principal.Role, string(pJSON), string(paramsJSON),
		string(stagingJSON), string(snapJSON), preApprovedID); err != nil {
		return fmt.Errorf("ontology: insert pre-approved execution row: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("ontology: commit pre-approval claim tx: %w", err)
	}
	return nil
}

// --- Internal Helpers ---

func hydrateOntologyRecord(rec OntologyRecord, baseRaw, overlayRaw, effRaw []byte, createdBy string) (*OntologyRecord, error) {
	baseSchema, err := extsdk.DecodeOntologyRaw(baseRaw)
	if err != nil {
		return nil, err
	}
	effSchema, err := extsdk.DecodeOntologyRaw(effRaw)
	if err != nil {
		return nil, err
	}
	var ov map[string]any
	if len(overlayRaw) > 0 {
		_ = json.Unmarshal(overlayRaw, &ov)
	}
	rec.BaseSchema = *baseSchema
	rec.TenantOverlay = ov
	rec.Effective = *effSchema
	rec.OverriddenKeys = overlay.ComputeOverriddenKeys(ov)
	rec.CreatedBy = createdBy
	return &rec, nil
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanActionExecution(r rowScanner) (ActionExecutionRecord, error) {
	var (
		rec         ActionExecutionRecord
		paramsRaw   []byte
		stagingRaw  []byte
		snapRaw     []byte
		effectsRaw  []byte
	)
	err := r.Scan(
		&rec.ID, &rec.OrgID, &rec.SpaceID, &rec.Namespace, &rec.ActionType, &rec.Status,
		&rec.ActorID, &rec.ActorRole, &paramsRaw, &stagingRaw,
		&snapRaw, &effectsRaw, &rec.ApprovalID, &rec.ErrorMessage,
		&rec.CreatedAt, &rec.CompletedAt,
	)
	if err != nil {
		return ActionExecutionRecord{}, err
	}
	_ = json.Unmarshal(paramsRaw, &rec.Parameters)
	_ = json.Unmarshal(stagingRaw, &rec.StagingDiff)
	_ = json.Unmarshal(snapRaw, &rec.SnapshotBefore)
	_ = json.Unmarshal(effectsRaw, &rec.EffectsResult)
	return rec, nil
}

func optionalUUID(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return ""
	}
	if _, err := uuid.Parse(raw); err != nil {
		return ""
	}
	return raw
}

func (s *Service) publishDomainEvent(ctx context.Context, eventType, orgID, spaceID, subjectURI string, data map[string]any) {
	if s == nil {
		return
	}
	raw, _ := json.Marshal(data)
	if s.eventBus != nil {
		_ = s.eventBus.Publish(ctx, drivers.Event{
			SpecVersion: drivers.CloudEventsSpecVersion,
			ID:          uuid.NewString(),
			Type:        eventType,
			Source:      "fdbase/modules/ontology",
			OrgID:       orgID,
			SpaceID:     spaceID,
			SubjectURI:  subjectURI,
			Time:        time.Now().UTC(),
			Data:        raw,
		})
	}
	s.mu.RLock()
	ps := s.pluginScope
	s.mu.RUnlock()
	if ps != nil {
		if evt, err := extsdk.NewDomainEvent(uuid.NewString(), eventType, "fdbase/modules/ontology", orgID, spaceID, subjectURI, data); err == nil {
			_ = ps.PublishEvent(ctx, evt)
		}
	}
}

func (s *Service) recordAudit(ctx context.Context, params AuditRecordParams) {
	_, auditBridge, _, _ := s.getGovBridges()
	if auditBridge == nil {
		return
	}
	_ = auditBridge.RecordAudit(ctx, params)
}

func findObjectType(schema *extsdk.OntologySchema, id string) (extsdk.ObjectTypeDef, bool) {
	if schema == nil {
		return extsdk.ObjectTypeDef{}, false
	}
	for _, o := range schema.ObjectTypes {
		if o.ID == id {
			return o, true
		}
	}
	return extsdk.ObjectTypeDef{}, false
}

func findLinkType(schema *extsdk.OntologySchema, id string) (extsdk.LinkTypeDef, bool) {
	if schema == nil {
		return extsdk.LinkTypeDef{}, false
	}
	for _, l := range schema.LinkTypes {
		if l.ID == id {
			return l, true
		}
	}
	return extsdk.LinkTypeDef{}, false
}

func findActionType(schema *extsdk.OntologySchema, id string) (extsdk.ActionTypeDef, bool) {
	if schema == nil {
		return extsdk.ActionTypeDef{}, false
	}
	for _, a := range schema.ActionTypes {
		if a.ID == id {
			return a, true
		}
	}
	return extsdk.ActionTypeDef{}, false
}
