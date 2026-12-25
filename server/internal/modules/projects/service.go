package projects

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/internal/platform/db"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

// CapOntologyInterfaceQuerier is the Cordis Token[T] injecting a generic polymorphic
// Ontology Interface querier into mod-projects with zero cross-module Go imports.
var CapOntologyInterfaceQuerier = extruntime.CapOntologyInterfaceQuerier

// Service implements project CRUD, space_grants ∩ project_members access control,
// loosely-coupled fdb:///https:// links, propose->approve->supersede memory governance,
// source-change auto-stale marking, and deterministic 7-section Context Pack assembly.
type Service struct {
	pool *pgxpool.Pool
	bus  drivers.EventBus

	chunkMu         sync.RWMutex
	chunkIndex      contracts.ChunkIndexStore
	chunkIndexSet   bool
	vfsBridge       contracts.ProjectVFSBridge
	convBridge      contracts.ProjectConversationBridge
	approvalBridge  contracts.ProjectApprovalBridge
	ontologyQuerier contracts.OntologyInterfaceQuerier
	resolvers       *extruntime.ResolverRegistry
}

// NewService constructs a mod-projects Service backed by PG17 and an optional CloudEvents bus.
func NewService(pool *pgxpool.Pool, bus drivers.EventBus) *Service {
	return &Service{
		pool: pool,
		bus:  bus,
	}
}

// SetChunkIndex attaches (or detaches when nil) an optional ChunkIndexStore backend.
func (s *Service) SetChunkIndex(store contracts.ChunkIndexStore) {
	if s == nil {
		return
	}
	s.chunkMu.Lock()
	s.chunkIndex = store
	s.chunkIndexSet = true
	s.chunkMu.Unlock()
}

func (s *Service) resolveChunkIndex() contracts.ChunkIndexStore {
	if s == nil {
		return nil
	}
	s.chunkMu.RLock()
	ci := s.chunkIndex
	s.chunkMu.RUnlock()
	return ci
}

// SetVFSBridge attaches (or detaches when nil) an optional ProjectVFSBridge (ext-vfs).
func (s *Service) SetVFSBridge(b contracts.ProjectVFSBridge) {
	if s == nil {
		return
	}
	s.chunkMu.Lock()
	s.vfsBridge = b
	s.chunkMu.Unlock()
}

// HasVFSBridge reports whether a non-nil ProjectVFSBridge is currently wired.
func (s *Service) HasVFSBridge() bool {
	return s.resolveVFSBridge() != nil
}

func (s *Service) resolveVFSBridge() contracts.ProjectVFSBridge {
	if s == nil {
		return nil
	}
	s.chunkMu.RLock()
	b := s.vfsBridge
	s.chunkMu.RUnlock()
	return b
}

// SetConversationBridge attaches (or detaches when nil) an optional ProjectConversationBridge.
func (s *Service) SetConversationBridge(b contracts.ProjectConversationBridge) {
	if s == nil {
		return
	}
	s.chunkMu.Lock()
	s.convBridge = b
	s.chunkMu.Unlock()
}

// HasConversationBridge reports whether a non-nil ProjectConversationBridge is currently wired.
func (s *Service) HasConversationBridge() bool {
	return s.resolveConversationBridge() != nil
}

func (s *Service) resolveConversationBridge() contracts.ProjectConversationBridge {
	if s == nil {
		return nil
	}
	s.chunkMu.RLock()
	b := s.convBridge
	s.chunkMu.RUnlock()
	return b
}

// SetApprovalBridge attaches (or detaches when nil) an optional ProjectApprovalBridge.
func (s *Service) SetApprovalBridge(b contracts.ProjectApprovalBridge) {
	if s == nil {
		return
	}
	s.chunkMu.Lock()
	s.approvalBridge = b
	s.chunkMu.Unlock()
}

// HasApprovalBridge reports whether a non-nil ProjectApprovalBridge is currently wired.
func (s *Service) HasApprovalBridge() bool {
	return s.resolveApprovalBridge() != nil
}

func (s *Service) resolveApprovalBridge() contracts.ProjectApprovalBridge {
	if s == nil {
		return nil
	}
	s.chunkMu.RLock()
	b := s.approvalBridge
	s.chunkMu.RUnlock()
	return b
}

// SetResolverRegistry attaches (or detaches when nil) an optional Cordis ResolverRegistry fallback.
func (s *Service) SetResolverRegistry(r *extruntime.ResolverRegistry) {
	if s == nil {
		return
	}
	s.chunkMu.Lock()
	s.resolvers = r
	s.chunkMu.Unlock()
}

func (s *Service) resolveResolverRegistry() *extruntime.ResolverRegistry {
	if s == nil {
		return nil
	}
	s.chunkMu.RLock()
	r := s.resolvers
	s.chunkMu.RUnlock()
	return r
}

// SetOntologyInterfaceQuerier attaches (or detaches when nil) a generic OntologyInterfaceQuerier
// used by Context Pack Section 7 ("tasks") to aggregate linked polymorphic work items.
func (s *Service) SetOntologyInterfaceQuerier(q contracts.OntologyInterfaceQuerier) {
	if s == nil {
		return
	}
	s.chunkMu.Lock()
	s.ontologyQuerier = q
	s.chunkMu.Unlock()
}

func (s *Service) resolveOntologyInterfaceQuerier() contracts.OntologyInterfaceQuerier {
	if s == nil {
		return nil
	}
	s.chunkMu.RLock()
	q := s.ontologyQuerier
	s.chunkMu.RUnlock()
	return q
}

// BindScope attaches Cordis runtime capabilities (ResolverRegistry and reactive
// CapOntologyInterfaceQuerier DI) to s with automatic LIFO cleanup on scope disposal.
func (s *Service) BindScope(sc *extruntime.Scope) {
	if s == nil || sc == nil {
		return
	}
	if c := sc.Container(); c != nil {
		s.SetResolverRegistry(c.Resolvers())
		sc.Defer(func(context.Context) error { s.SetResolverRegistry(nil); return nil })
	}
	extruntime.Inject(sc, CapOntologyInterfaceQuerier, func(child *extruntime.Scope, q contracts.OntologyInterfaceQuerier) error {
		s.SetOntologyInterfaceQuerier(q)
		child.Defer(func(context.Context) error { s.SetOntologyInterfaceQuerier(nil); return nil })
		return nil
	})
}

type resolvedSpace struct {
	ID            string
	OrgID         string
	Slug          string
	AllowCrossRef bool
}

func (s *Service) requirePool() error {
	return nil
}

func (s *Service) resolveSpace(ctx context.Context, orgID, spaceID, spaceSlug string) (resolvedSpace, error) {
	spaceID = strings.TrimSpace(spaceID)
	spaceSlug = strings.TrimSpace(spaceSlug)
	orgID = strings.TrimSpace(orgID)

	if spaceID == "" && spaceSlug == "" {
		return resolvedSpace{}, fmt.Errorf("%w: space_id or space_slug is required", ErrInvalidInput)
	}

	var sp resolvedSpace
	if spaceID != "" {
		if _, err := uuid.Parse(spaceID); err != nil {
			return resolvedSpace{}, fmt.Errorf("%w: invalid space_id", ErrInvalidInput)
		}
		err := s.pool.QueryRow(ctx, `
			SELECT id::text, org_id::text, slug, allow_cross_ref
			FROM spaces
			WHERE id = $1::uuid
		`, spaceID).Scan(&sp.ID, &sp.OrgID, &sp.Slug, &sp.AllowCrossRef)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return resolvedSpace{}, fmt.Errorf("%w: space %q", ErrNotFound, spaceID)
			}
			return resolvedSpace{}, fmt.Errorf("projects: lookup space by id: %w", err)
		}
		if spaceSlug != "" && sp.Slug != spaceSlug {
			return resolvedSpace{}, fmt.Errorf("%w: space_id and space_slug mismatch", ErrInvalidInput)
		}
		if orgID != "" && sp.OrgID != orgID {
			return resolvedSpace{}, fmt.Errorf("%w: org_id does not match space org", ErrForbidden)
		}
		return sp, nil
	}

	if orgID != "" {
		if _, err := uuid.Parse(orgID); err != nil {
			return resolvedSpace{}, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
		}
		err := s.pool.QueryRow(ctx, `
			SELECT id::text, org_id::text, slug, allow_cross_ref
			FROM spaces
			WHERE org_id = $1::uuid AND slug = $2
		`, orgID, spaceSlug).Scan(&sp.ID, &sp.OrgID, &sp.Slug, &sp.AllowCrossRef)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return resolvedSpace{}, fmt.Errorf("%w: space %q", ErrNotFound, spaceSlug)
			}
			return resolvedSpace{}, fmt.Errorf("projects: lookup space by org+slug: %w", err)
		}
		return sp, nil
	}

	err := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, slug, allow_cross_ref
		FROM spaces
		WHERE slug = $1
		ORDER BY created_at ASC
		LIMIT 1
	`, spaceSlug).Scan(&sp.ID, &sp.OrgID, &sp.Slug, &sp.AllowCrossRef)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return resolvedSpace{}, fmt.Errorf("%w: space %q", ErrNotFound, spaceSlug)
		}
		return resolvedSpace{}, fmt.Errorf("projects: lookup space by slug: %w", err)
	}
	return sp, nil
}

// CreateProject creates a new space-scoped project and adds owner_id (when provided) to project_members.
func (s *Service) CreateProject(ctx context.Context, in CreateProjectInput) (*Project, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}

	name := strings.TrimSpace(in.Name)
	if name == "" {
		return nil, fmt.Errorf("%w: name is required", ErrInvalidInput)
	}

	sp, err := s.resolveSpace(ctx, in.OrgID, in.SpaceID, in.SpaceSlug)
	if err != nil {
		return nil, err
	}

	slug := strings.ToLower(strings.TrimSpace(in.Slug))
	if slug == "" {
		base := slugifyProjectName(name)
		if base == "project" {
			slug = "project-" + strings.ReplaceAll(uuid.NewString(), "-", "")[:6]
		} else {
			slug = base
		}
	}
	if !reProjectSlug.MatchString(slug) {
		return nil, fmt.Errorf("%w: invalid project slug %q", ErrInvalidInput, slug)
	}

	visibility := strings.ToLower(strings.TrimSpace(in.Visibility))
	if visibility == "" {
		visibility = VisibilitySpace
	}
	if !IsValidVisibility(visibility) {
		return nil, fmt.Errorf("%w: invalid visibility %q", ErrInvalidInput, in.Visibility)
	}

	policy := DefaultContextPolicy()
	if in.ContextPolicy != nil {
		policy = in.ContextPolicy.Normalize()
	}
	policyBytes, err := json.Marshal(policy)
	if err != nil {
		return nil, fmt.Errorf("projects: marshal context_policy: %w", err)
	}

	var ownerArg any
	ownerID := strings.TrimSpace(in.OwnerID)
	if ownerID != "" {
		if _, err := uuid.Parse(ownerID); err != nil {
			return nil, fmt.Errorf("%w: invalid owner_id", ErrInvalidInput)
		}
		ownerArg = ownerID
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("projects: begin create project tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	p, err := scanProject(tx.QueryRow(ctx, `
		INSERT INTO projects (
			org_id, space_id, slug, name, brief_md, status, visibility, owner_id, context_policy
		)
		VALUES ($1::uuid, $2::uuid, $3, $4, $5, 'active', $6, $7::uuid, $8::jsonb)
		RETURNING id::text, org_id::text, space_id::text, $9::text, slug, name, brief_md,
		          status, visibility, COALESCE(owner_id::text, ''), context_policy,
		          memory_version, created_at, updated_at
	`, sp.OrgID, sp.ID, slug, name, in.BriefMD, visibility, ownerArg, string(policyBytes), sp.Slug))
	if err != nil {
		return nil, mapPGError("create project", err)
	}

	if ownerID != "" {
		if _, err := tx.Exec(ctx, `
			INSERT INTO project_members (project_id, user_id, role, added_by)
			VALUES ($1::uuid, $2::uuid, 'owner', $2::uuid)
			ON CONFLICT (project_id, user_id) DO NOTHING
		`, p.ID, ownerID); err != nil {
			return nil, mapPGError("seed project owner member", err)
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("projects: commit create project: %w", err)
	}

	s.publishEvent(ctx, "ext.projects.project.created", p.OrgID, p.SpaceID,
		projectResourceURI(p.SpaceSlug, p.ID), map[string]any{
			"project_id": p.ID,
			"slug":       p.Slug,
			"visibility": p.Visibility,
		})

	return p, nil
}

// GetProject fetches a project by ID.
func (s *Service) GetProject(ctx context.Context, projectID string) (*Project, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(projectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}

	p, err := scanProject(s.pool.QueryRow(ctx, `
		SELECT p.id::text, p.org_id::text, p.space_id::text, sp.slug, p.slug, p.name, p.brief_md,
		       p.status, p.visibility, COALESCE(p.owner_id::text, ''), p.context_policy,
		       p.memory_version, p.created_at, p.updated_at
		FROM projects p
		JOIN spaces sp ON sp.id = p.space_id
		WHERE p.id = $1::uuid
	`, projectID))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("projects: get project: %w", err)
	}
	return p, nil
}

// GetProjectBySlug fetches a project by space (ID or slug) and project slug.
func (s *Service) GetProjectBySlug(ctx context.Context, spaceIDOrSlug, projectSlug string) (*Project, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	projectSlug = strings.ToLower(strings.TrimSpace(projectSlug))
	if projectSlug == "" {
		return nil, fmt.Errorf("%w: project slug is required", ErrInvalidInput)
	}

	var sp resolvedSpace
	var err error
	if _, parseErr := uuid.Parse(strings.TrimSpace(spaceIDOrSlug)); parseErr == nil {
		sp, err = s.resolveSpace(ctx, "", spaceIDOrSlug, "")
	} else {
		sp, err = s.resolveSpace(ctx, "", "", spaceIDOrSlug)
	}
	if err != nil {
		return nil, err
	}

	p, err := scanProject(s.pool.QueryRow(ctx, `
		SELECT p.id::text, p.org_id::text, p.space_id::text, sp.slug, p.slug, p.name, p.brief_md,
		       p.status, p.visibility, COALESCE(p.owner_id::text, ''), p.context_policy,
		       p.memory_version, p.created_at, p.updated_at
		FROM projects p
		JOIN spaces sp ON sp.id = p.space_id
		WHERE p.space_id = $1::uuid AND p.slug = $2
	`, sp.ID, projectSlug))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("projects: get project by slug: %w", err)
	}
	return p, nil
}

// ListProjects lists projects matching filter. Always returns a non-nil slice.
// When filter.UserID is set, private projects are filtered via strict space_grants ∩ project_members.
func (s *Service) ListProjects(ctx context.Context, filter ListProjectsFilter) ([]Project, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}

	if filter.UserID != "" && filter.SpacePerm != "" && !hasSpaceReadPerm(filter.SpacePerm) {
		return []Project{}, nil
	}

	spaceID := strings.TrimSpace(filter.SpaceID)
	if spaceID == "" && strings.TrimSpace(filter.SpaceSlug) != "" {
		sp, err := s.resolveSpace(ctx, filter.OrgID, "", filter.SpaceSlug)
		if err != nil {
			if errors.Is(err, ErrNotFound) {
				return []Project{}, nil
			}
			return nil, err
		}
		spaceID = sp.ID
	}

	b := db.NewBuilder()
	b.WriteString(`
		SELECT p.id::text, p.org_id::text, p.space_id::text, sp.slug, p.slug, p.name, p.brief_md,
		       p.status, p.visibility, COALESCE(p.owner_id::text, ''), p.context_policy,
		       p.memory_version, p.created_at, p.updated_at
		FROM projects p
		JOIN spaces sp ON sp.id = p.space_id
		WHERE 1=1
	`)

	if orgID := strings.TrimSpace(filter.OrgID); orgID != "" {
		if _, err := uuid.Parse(orgID); err != nil {
			return nil, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
		}
		b.WriteString(` AND p.org_id = `)
		b.WriteArg(orgID)
		b.WriteString(`::uuid`)
	}
	if spaceID != "" {
		if _, err := uuid.Parse(spaceID); err != nil {
			return nil, fmt.Errorf("%w: invalid space_id", ErrInvalidInput)
		}
		b.WriteString(` AND p.space_id = `)
		b.WriteArg(spaceID)
		b.WriteString(`::uuid`)
	}
	if status := strings.ToLower(strings.TrimSpace(filter.Status)); status != "" {
		if !IsValidStatus(status) {
			return nil, fmt.Errorf("%w: invalid status %q", ErrInvalidInput, filter.Status)
		}
		b.WriteString(` AND p.status = `)
		b.WriteArg(status)
	}
	if vis := strings.ToLower(strings.TrimSpace(filter.Visibility)); vis != "" {
		if !IsValidVisibility(vis) {
			return nil, fmt.Errorf("%w: invalid visibility %q", ErrInvalidInput, filter.Visibility)
		}
		b.WriteString(` AND p.visibility = `)
		b.WriteArg(vis)
	}
	if q := strings.TrimSpace(filter.Query); q != "" {
		pat := "%" + q + "%"
		b.WriteString(` AND (p.name ILIKE `)
		b.WriteArg(pat)
		b.WriteString(` OR p.slug ILIKE `)
		b.WriteArg(pat)
		b.WriteString(` OR p.brief_md ILIKE `)
		b.WriteArg(pat)
		b.WriteString(`)`)
	}
	if uid := strings.TrimSpace(filter.UserID); uid != "" {
		if filter.UserRole != "" && !isRecognizedUserRole(filter.UserRole) {
			return []Project{}, nil
		}
		if _, err := uuid.Parse(uid); err == nil {
			b.WriteString(` AND (p.visibility = 'space' OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = p.id AND pm.user_id = `)
			b.WriteArg(uid)
			b.WriteString(`::uuid))`)
		} else {
			b.WriteString(` AND p.visibility = 'space'`)
		}
	}

	b.WriteString(` ORDER BY p.updated_at DESC, p.created_at DESC`)

	querySQL, queryArgs := b.Build()
	rows, err := s.pool.Query(ctx, querySQL, queryArgs...)
	if err != nil {
		return nil, fmt.Errorf("projects: list projects: %w", err)
	}
	defer rows.Close()

	out := make([]Project, 0)
	for rows.Next() {
		p, err := scanProject(rows)
		if err != nil {
			return nil, fmt.Errorf("projects: scan project: %w", err)
		}
		out = append(out, *p)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("projects: iterate projects: %w", err)
	}
	return out, nil
}

// UpdateProject patches mutable fields on an existing project.
func (s *Service) UpdateProject(ctx context.Context, projectID string, in UpdateProjectInput) (*Project, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(projectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}

	cur, err := s.GetProject(ctx, projectID)
	if err != nil {
		return nil, err
	}

	name := cur.Name
	if in.Name != nil {
		name = strings.TrimSpace(*in.Name)
		if name == "" {
			return nil, fmt.Errorf("%w: name cannot be empty", ErrInvalidInput)
		}
	}
	briefMD := cur.BriefMD
	if in.BriefMD != nil {
		briefMD = *in.BriefMD
	}
	status := cur.Status
	if in.Status != nil {
		status = strings.ToLower(strings.TrimSpace(*in.Status))
		if !IsValidStatus(status) {
			return nil, fmt.Errorf("%w: invalid status %q", ErrInvalidInput, *in.Status)
		}
	}
	visibility := cur.Visibility
	if in.Visibility != nil {
		visibility = strings.ToLower(strings.TrimSpace(*in.Visibility))
		if !IsValidVisibility(visibility) {
			return nil, fmt.Errorf("%w: invalid visibility %q", ErrInvalidInput, *in.Visibility)
		}
	}
	policy := cur.ContextPolicy.Normalize()
	if in.ContextPolicy != nil {
		policy = in.ContextPolicy.Normalize()
	}
	policyBytes, err := json.Marshal(policy)
	if err != nil {
		return nil, fmt.Errorf("projects: marshal context_policy: %w", err)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("projects: begin update project tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	updated, err := scanProject(tx.QueryRow(ctx, `
		UPDATE projects
		SET name = $2,
		    brief_md = $3,
		    status = $4,
		    visibility = $5,
		    context_policy = $6::jsonb,
		    updated_at = now()
		WHERE id = $1::uuid
		RETURNING id::text, org_id::text, space_id::text, $7::text, slug, name, brief_md,
		          status, visibility, COALESCE(owner_id::text, ''), context_policy,
		          memory_version, created_at, updated_at
	`, projectID, name, briefMD, status, visibility, string(policyBytes), cur.SpaceSlug))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, mapPGError("update project", err)
	}

	// Guard against locking everyone out when switching a project to private:
	// ensure at least one owner exists in project_members (preferring actor/owner_id).
	if visibility == VisibilityPrivate {
		var ownerCount int
		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*) FROM project_members
			WHERE project_id = $1::uuid AND role = 'owner'
		`, projectID).Scan(&ownerCount); err != nil {
			return nil, fmt.Errorf("projects: check private project owners: %w", err)
		}
		if ownerCount == 0 {
			seedOwner := strings.TrimSpace(in.ActorID)
			if _, parseErr := uuid.Parse(seedOwner); parseErr != nil {
				seedOwner = strings.TrimSpace(cur.OwnerID)
			}
			if _, parseErr := uuid.Parse(seedOwner); parseErr == nil {
				if _, err := tx.Exec(ctx, `
					INSERT INTO project_members (project_id, user_id, role, added_by)
					VALUES ($1::uuid, $2::uuid, 'owner', $2::uuid)
					ON CONFLICT (project_id, user_id) DO UPDATE SET
						role = 'owner',
						updated_at = now()
				`, projectID, seedOwner); err != nil {
					return nil, mapPGError("ensure private project owner", err)
				}
			}
		}
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("projects: commit update project: %w", err)
	}
	return updated, nil
}

// DeleteProject deletes a project (cascading members, links, and memories) while enforcing
// organization ownership when orgID is provided.
func (s *Service) DeleteProject(ctx context.Context, orgID, projectID string) error {
	if err := s.requirePool(); err != nil {
		return err
	}
	projectID = strings.TrimSpace(projectID)
	if _, err := uuid.Parse(projectID); err != nil {
		return fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}
	orgID = strings.TrimSpace(orgID)
	if orgID != "" {
		if _, err := uuid.Parse(orgID); err != nil {
			return fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
		}
	}

	cur, err := s.GetProject(ctx, projectID)
	if err != nil {
		return err
	}
	if orgID != "" && cur.OrgID != orgID {
		return ErrForbidden
	}

	var tag pgconn.CommandTag
	if orgID != "" {
		tag, err = s.pool.Exec(ctx, `DELETE FROM projects WHERE id = $1::uuid AND org_id = $2::uuid`, projectID, orgID)
	} else {
		tag, err = s.pool.Exec(ctx, `DELETE FROM projects WHERE id = $1::uuid`, projectID)
	}
	if err != nil {
		return fmt.Errorf("projects: delete project: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}

	s.publishEvent(ctx, "ext.projects.project.deleted", cur.OrgID, cur.SpaceID,
		projectResourceURI(cur.SpaceSlug, cur.ID), map[string]any{
			"project_id": cur.ID,
			"slug":       cur.Slug,
		})
	return nil
}
