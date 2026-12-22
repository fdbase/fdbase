package projects

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// Service implements project CRUD, space_grants ∩ project_members access control,
// loosely-coupled fdb:///https:// links, propose->approve->supersede memory governance,
// source-change auto-stale marking, and deterministic 7-section Context Pack assembly.
type Service struct {
	pool *pgxpool.Pool
	bus  drivers.EventBus
}

// NewService constructs a mod-projects Service backed by PG17 and an optional CloudEvents bus.
func NewService(pool *pgxpool.Pool, bus drivers.EventBus) *Service {
	return &Service{
		pool: pool,
		bus:  bus,
	}
}

type resolvedSpace struct {
	ID            string
	OrgID         string
	Slug          string
	AllowCrossRef bool
}

func (s *Service) requirePool() error {
	if s == nil || s.pool == nil {
		return fmt.Errorf("%w: database pool is nil", ErrInvalidInput)
	}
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

	updated, err := scanProject(s.pool.QueryRow(ctx, `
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

// UpsertMember inserts or updates a user's project membership role.
func (s *Service) UpsertMember(ctx context.Context, in UpsertMemberInput) (*ProjectMember, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(in.ProjectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}
	if _, err := uuid.Parse(strings.TrimSpace(in.UserID)); err != nil {
		return nil, fmt.Errorf("%w: invalid user_id", ErrInvalidInput)
	}
	role := strings.ToLower(strings.TrimSpace(in.Role))
	if role == "" {
		role = MemberRoleViewer
	}
	if !IsValidMemberRole(role) {
		return nil, fmt.Errorf("%w: invalid member role %q", ErrInvalidInput, in.Role)
	}

	var addedByArg any
	if addedBy := strings.TrimSpace(in.AddedBy); addedBy != "" {
		if _, err := uuid.Parse(addedBy); err != nil {
			return nil, fmt.Errorf("%w: invalid added_by", ErrInvalidInput)
		}
		addedByArg = addedBy
	}

	var m ProjectMember
	err := s.pool.QueryRow(ctx, `
		INSERT INTO project_members (project_id, user_id, role, added_by)
		VALUES ($1::uuid, $2::uuid, $3, $4::uuid)
		ON CONFLICT (project_id, user_id) DO UPDATE SET
			role = EXCLUDED.role,
			added_by = COALESCE(EXCLUDED.added_by, project_members.added_by),
			updated_at = now()
		RETURNING project_id::text, user_id::text, role, COALESCE(added_by::text, ''), created_at, updated_at
	`, in.ProjectID, in.UserID, role, addedByArg).Scan(
		&m.ProjectID, &m.UserID, &m.Role, &m.AddedBy, &m.CreatedAt, &m.UpdatedAt,
	)
	if err != nil {
		return nil, mapPGError("upsert project member", err)
	}
	m.CreatedAt = m.CreatedAt.UTC()
	m.UpdatedAt = m.UpdatedAt.UTC()
	return &m, nil
}

// RemoveMember removes a user from project_members.
func (s *Service) RemoveMember(ctx context.Context, projectID, userID string) error {
	if err := s.requirePool(); err != nil {
		return err
	}
	if _, err := uuid.Parse(strings.TrimSpace(projectID)); err != nil {
		return fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}
	if _, err := uuid.Parse(strings.TrimSpace(userID)); err != nil {
		return fmt.Errorf("%w: invalid user_id", ErrInvalidInput)
	}

	tag, err := s.pool.Exec(ctx, `
		DELETE FROM project_members
		WHERE project_id = $1::uuid AND user_id = $2::uuid
	`, projectID, userID)
	if err != nil {
		return fmt.Errorf("projects: remove member: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// RemoveMemberInOrg removes a user from project_members after verifying the project belongs to orgID.
func (s *Service) RemoveMemberInOrg(ctx context.Context, orgID, projectID, userID string) error {
	if err := s.requirePool(); err != nil {
		return err
	}
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}
	proj, err := s.GetProject(ctx, projectID)
	if err != nil {
		return err
	}
	if proj.OrgID != orgID {
		return ErrForbidden
	}
	return s.RemoveMember(ctx, projectID, userID)
}

// ListMembers lists all members of a project. Always returns a non-nil slice.
func (s *Service) ListMembers(ctx context.Context, projectID string) ([]ProjectMember, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(projectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}

	rows, err := s.pool.Query(ctx, `
		SELECT project_id::text, user_id::text, role, COALESCE(added_by::text, ''), created_at, updated_at
		FROM project_members
		WHERE project_id = $1::uuid
		ORDER BY created_at ASC, user_id ASC
	`, projectID)
	if err != nil {
		return nil, fmt.Errorf("projects: list members: %w", err)
	}
	defer rows.Close()

	out := make([]ProjectMember, 0)
	for rows.Next() {
		var m ProjectMember
		if err := rows.Scan(&m.ProjectID, &m.UserID, &m.Role, &m.AddedBy, &m.CreatedAt, &m.UpdatedAt); err != nil {
			return nil, fmt.Errorf("projects: scan member: %w", err)
		}
		m.CreatedAt = m.CreatedAt.UTC()
		m.UpdatedAt = m.UpdatedAt.UTC()
		out = append(out, m)
	}
	return out, rows.Err()
}

// CanReadProject evaluates effective read permission for projectID:
//   - For space-visible projects: requires a valid space read permission (read|write|admin) and valid userRole.
//   - For private projects: strictly enforces the intersection `space_grants ∩ project_members`.
//     A user without space read permission OR without membership in project_members is ALWAYS denied (zero privilege escalation).
func (s *Service) CanReadProject(ctx context.Context, userID, userRole, spacePerm, projectID string) (bool, error) {
	if err := s.requirePool(); err != nil {
		return false, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(projectID)); err != nil {
		return false, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}

	var visibility string
	if err := s.pool.QueryRow(ctx, `
		SELECT visibility FROM projects WHERE id = $1::uuid
	`, projectID).Scan(&visibility); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return false, ErrNotFound
		}
		return false, fmt.Errorf("projects: check project visibility: %w", err)
	}

	if !isRecognizedUserRole(userRole) {
		return false, nil
	}
	if !hasSpaceReadPerm(spacePerm) {
		return false, nil
	}

	if visibility == VisibilitySpace {
		return true, nil
	}

	// Private project: strict intersection space_grants ∩ project_members.
	uid := strings.TrimSpace(userID)
	if _, err := uuid.Parse(uid); err != nil {
		return false, nil
	}

	var isMember bool
	if err := s.pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM project_members
			WHERE project_id = $1::uuid
			  AND user_id = $2::uuid
			  AND role IN ('owner', 'editor', 'viewer')
		)
	`, projectID, uid).Scan(&isMember); err != nil {
		return false, fmt.Errorf("projects: check private project membership: %w", err)
	}
	return isMember, nil
}

// CanWriteProject evaluates effective write permission for projectID:
//   - Requires spacePerm in {write, admin} and a recognized userRole.
//   - For private projects, also requires project_members.role in {owner, editor}.
func (s *Service) CanWriteProject(ctx context.Context, userID, userRole, spacePerm, projectID string) (bool, error) {
	if err := s.requirePool(); err != nil {
		return false, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(projectID)); err != nil {
		return false, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}

	var visibility string
	if err := s.pool.QueryRow(ctx, `
		SELECT visibility FROM projects WHERE id = $1::uuid
	`, projectID).Scan(&visibility); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return false, ErrNotFound
		}
		return false, fmt.Errorf("projects: check project visibility: %w", err)
	}

	if !isRecognizedUserRole(userRole) || !hasSpaceWritePerm(spacePerm) {
		return false, nil
	}
	if visibility == VisibilitySpace {
		return true, nil
	}

	uid := strings.TrimSpace(userID)
	if _, err := uuid.Parse(uid); err != nil {
		return false, nil
	}
	var canEdit bool
	if err := s.pool.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM project_members
			WHERE project_id = $1::uuid
			  AND user_id = $2::uuid
			  AND role IN ('owner', 'editor')
		)
	`, projectID, uid).Scan(&canEdit); err != nil {
		return false, fmt.Errorf("projects: check private project write membership: %w", err)
	}
	return canEdit, nil
}

// AddLink mounts a validated fdb:// or https:// resource onto a project.
// Cross-space fdb:// references are blocked unless the project's space sets allow_cross_ref=true.
func (s *Service) AddLink(ctx context.Context, in AddLinkInput) (*ProjectLink, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(in.ProjectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}
	if err := ValidateTargetURI(in.TargetURI); err != nil {
		return nil, err
	}

	relation := strings.ToLower(strings.TrimSpace(in.Relation))
	if relation == "" {
		relation = RelationSource
	}
	if !IsValidLinkRelation(relation) {
		return nil, fmt.Errorf("%w: invalid link relation %q", ErrInvalidInput, in.Relation)
	}

	weight := float32(1.0)
	if in.Weight != nil {
		if *in.Weight < 0 {
			return nil, fmt.Errorf("%w: link weight must be >= 0", ErrInvalidInput)
		}
		weight = *in.Weight
	}

	var addedByArg any
	if addedBy := strings.TrimSpace(in.AddedBy); addedBy != "" {
		if _, err := uuid.Parse(addedBy); err != nil {
			return nil, fmt.Errorf("%w: invalid added_by", ErrInvalidInput)
		}
		addedByArg = addedBy
	}

	var orgID, spaceID, spaceSlug string
	var allowCrossRef bool
	if err := s.pool.QueryRow(ctx, `
		SELECT p.org_id::text, p.space_id::text, sp.slug, sp.allow_cross_ref
		FROM projects p
		JOIN spaces sp ON sp.id = p.space_id
		WHERE p.id = $1::uuid
	`, in.ProjectID).Scan(&orgID, &spaceID, &spaceSlug, &allowCrossRef); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("projects: lookup project for add link: %w", err)
	}

	if strings.HasPrefix(in.TargetURI, extsdk.URIScheme) {
		parsed, err := extsdk.ParseURI(in.TargetURI)
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
		}
		if parsed.Space != spaceSlug && !allowCrossRef {
			return nil, fmt.Errorf("%w: cross-space link from space %q to %q is disallowed", ErrForbidden, spaceSlug, parsed.Space)
		}
	}

	var link ProjectLink
	err := s.pool.QueryRow(ctx, `
		INSERT INTO project_links (
			org_id, space_id, project_id, target_uri, relation, pinned, weight, note, added_by
		)
		VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9::uuid)
		RETURNING id::text, org_id::text, space_id::text, project_id::text,
		          target_uri, relation, pinned, weight, note, COALESCE(added_by::text, ''), created_at
	`, orgID, spaceID, in.ProjectID, in.TargetURI, relation, in.Pinned, weight, strings.TrimSpace(in.Note), addedByArg).Scan(
		&link.ID, &link.OrgID, &link.SpaceID, &link.ProjectID,
		&link.TargetURI, &link.Relation, &link.Pinned, &link.Weight, &link.Note, &link.AddedBy, &link.CreatedAt,
	)
	if err != nil {
		return nil, mapPGError("add project link", err)
	}
	link.CreatedAt = link.CreatedAt.UTC()
	return &link, nil
}

// RemoveLink removes a mounted link by linkID scoped to projectID.
func (s *Service) RemoveLink(ctx context.Context, projectID, linkID string) error {
	if err := s.requirePool(); err != nil {
		return err
	}
	if _, err := uuid.Parse(strings.TrimSpace(projectID)); err != nil {
		return fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}
	if _, err := uuid.Parse(strings.TrimSpace(linkID)); err != nil {
		return fmt.Errorf("%w: invalid link_id", ErrInvalidInput)
	}

	tag, err := s.pool.Exec(ctx, `
		DELETE FROM project_links
		WHERE id = $1::uuid AND project_id = $2::uuid
	`, linkID, projectID)
	if err != nil {
		return fmt.Errorf("projects: remove link: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// ListLinks returns all links attached to projectID ordered deterministically by pinned, weight, created_at, target_uri.
// Always returns a non-nil slice.
func (s *Service) ListLinks(ctx context.Context, projectID string) ([]ProjectLink, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(projectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}

	rows, err := s.pool.Query(ctx, `
		SELECT id::text, org_id::text, space_id::text, project_id::text,
		       target_uri, relation, pinned, weight, note, COALESCE(added_by::text, ''), created_at
		FROM project_links
		WHERE project_id = $1::uuid
		ORDER BY pinned DESC, weight DESC, target_uri ASC, created_at ASC
	`, projectID)
	if err != nil {
		return nil, fmt.Errorf("projects: list links: %w", err)
	}
	defer rows.Close()

	out := make([]ProjectLink, 0)
	for rows.Next() {
		var l ProjectLink
		if err := rows.Scan(
			&l.ID, &l.OrgID, &l.SpaceID, &l.ProjectID,
			&l.TargetURI, &l.Relation, &l.Pinned, &l.Weight, &l.Note, &l.AddedBy, &l.CreatedAt,
		); err != nil {
			return nil, fmt.Errorf("projects: scan link: %w", err)
		}
		l.CreatedAt = l.CreatedAt.UTC()
		out = append(out, l)
	}
	return out, rows.Err()
}

// ProposeMemory creates a new structured memory proposal.
// Governance invariant: status is ALWAYS forced to 'proposed' and never auto-activated.
func (s *Service) ProposeMemory(ctx context.Context, in ProposeMemoryInput) (*ProjectMemory, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(in.ProjectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}
	kind := strings.ToLower(strings.TrimSpace(in.Kind))
	if !IsValidMemoryKind(kind) {
		return nil, fmt.Errorf("%w: invalid memory kind %q", ErrInvalidInput, in.Kind)
	}
	title := strings.TrimSpace(in.Title)
	if title == "" {
		return nil, fmt.Errorf("%w: title is required", ErrInvalidInput)
	}
	contentMD := strings.TrimSpace(in.ContentMD)
	if contentMD == "" {
		return nil, fmt.Errorf("%w: content_md is required", ErrInvalidInput)
	}

	authority := strings.ToLower(strings.TrimSpace(in.Authority))
	if authority == "" {
		authority = AuthorityAgent
	}
	if !IsValidAuthority(authority) {
		return nil, fmt.Errorf("%w: invalid authority %q", ErrInvalidInput, in.Authority)
	}

	confidence := float32(0.5)
	if in.Confidence != nil {
		if *in.Confidence < 0 || *in.Confidence > 1 {
			return nil, fmt.Errorf("%w: confidence must be in [0, 1]", ErrInvalidInput)
		}
		confidence = *in.Confidence
	}

	cleanSources := make([]string, 0, len(in.SourceLinks))
	seenSources := make(map[string]struct{}, len(in.SourceLinks))
	for _, rawURI := range in.SourceLinks {
		uri := strings.TrimSpace(rawURI)
		if uri == "" {
			continue
		}
		if err := ValidateTargetURI(uri); err != nil {
			return nil, fmt.Errorf("%w: source_links item %q: %v", ErrInvalidInput, rawURI, err)
		}
		if _, dup := seenSources[uri]; !dup {
			seenSources[uri] = struct{}{}
			cleanSources = append(cleanSources, uri)
		}
	}
	sourcesJSON, err := json.Marshal(cleanSources)
	if err != nil {
		return nil, fmt.Errorf("projects: marshal source_links: %w", err)
	}

	var proposedByArg any
	if pb := strings.TrimSpace(in.ProposedBy); pb != "" {
		if _, err := uuid.Parse(pb); err != nil {
			return nil, fmt.Errorf("%w: invalid proposed_by", ErrInvalidInput)
		}
		proposedByArg = pb
	}

	var orgID, spaceID, spaceSlug string
	if err := s.pool.QueryRow(ctx, `
		SELECT p.org_id::text, p.space_id::text, sp.slug
		FROM projects p
		JOIN spaces sp ON sp.id = p.space_id
		WHERE p.id = $1::uuid
	`, in.ProjectID).Scan(&orgID, &spaceID, &spaceSlug); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("projects: lookup project for propose memory: %w", err)
	}

	version := 1
	var supersedesArg any
	if sid := strings.TrimSpace(in.SupersedesID); sid != "" {
		if _, err := uuid.Parse(sid); err != nil {
			return nil, fmt.Errorf("%w: invalid supersedes_id", ErrInvalidInput)
		}
		var prevVersion int
		if err := s.pool.QueryRow(ctx, `
			SELECT version FROM project_memory
			WHERE id = $1::uuid AND project_id = $2::uuid
		`, sid, in.ProjectID).Scan(&prevVersion); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return nil, fmt.Errorf("%w: superseded memory %q not found in project", ErrNotFound, sid)
			}
			return nil, fmt.Errorf("projects: lookup superseded memory: %w", err)
		}
		supersedesArg = sid
		version = prevVersion + 1
	}

	parts := db.SplitSearchQuery(title + "\n" + contentMD)

	mem, err := scanMemory(s.pool.QueryRow(ctx, `
		INSERT INTO project_memory (
			org_id, project_id, kind, title, content_md,
			status, authority, confidence, source_links,
			supersedes_id, version, stale, stale_reason,
			search_tokens, proposed_by, expires_at
		)
		VALUES (
			$1::uuid, $2::uuid, $3, $4, $5,
			'proposed', $6, $7, $8::jsonb,
			$9::uuid, $10, false, '',
			to_tsvector('simple', $11) || to_tsvector('english', $12),
			$13::uuid, $14
		)
		RETURNING id::text, org_id::text, project_id::text, kind, title, content_md,
		          status, authority, confidence, source_links, COALESCE(supersedes_id::text, ''),
		          version, stale, stale_reason, COALESCE(proposed_by::text, ''),
		          COALESCE(approved_by::text, ''), approved_at, expires_at, created_at, updated_at
	`, orgID, in.ProjectID, kind, title, contentMD,
		authority, confidence, string(sourcesJSON),
		supersedesArg, version, parts.SimpleTerms, parts.EnglishTerms,
		proposedByArg, in.ExpiresAt))
	if err != nil {
		return nil, mapPGError("propose memory", err)
	}

	s.publishEvent(ctx, "ext.projects.memory.proposed", orgID, spaceID,
		memoryResourceURI(spaceSlug, mem.ID), map[string]any{
			"project_id": mem.ProjectID,
			"memory_id":  mem.ID,
			"kind":       mem.Kind,
			"status":     mem.Status,
		})

	return mem, nil
}

// ApproveMemory atomically approves a proposed memory inside a transaction with row locks:
//   - Sets status='active', approved_by, approved_at.
//   - If supersedes_id is set, marks the superseded active memory as 'superseded' and advances version.
//   - Increments projects.memory_version++.
func (s *Service) ApproveMemory(ctx context.Context, projectID, memoryID, approverID string) (*ProjectMemory, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(projectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}
	if _, err := uuid.Parse(strings.TrimSpace(memoryID)); err != nil {
		return nil, fmt.Errorf("%w: invalid memory_id", ErrInvalidInput)
	}

	var approverArg any
	if aid := strings.TrimSpace(approverID); aid != "" {
		if _, err := uuid.Parse(aid); err != nil {
			return nil, fmt.Errorf("%w: invalid approver_id", ErrInvalidInput)
		}
		approverArg = aid
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("projects: begin approve memory tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Lock project first to establish deterministic lock ordering and serialize memory_version bumps.
	var orgID, spaceID, spaceSlug string
	var memVersion int
	if err := tx.QueryRow(ctx, `
		SELECT p.org_id::text, p.space_id::text, sp.slug, p.memory_version
		FROM projects p
		JOIN spaces sp ON sp.id = p.space_id
		WHERE p.id = $1::uuid
		FOR UPDATE OF p
	`, projectID).Scan(&orgID, &spaceID, &spaceSlug, &memVersion); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("projects: lock project for approve: %w", err)
	}

	// Lock candidate memory row.
	var curStatus, supersedesID string
	var curVersion int
	if err := tx.QueryRow(ctx, `
		SELECT status, COALESCE(supersedes_id::text, ''), version
		FROM project_memory
		WHERE id = $1::uuid AND project_id = $2::uuid
		FOR UPDATE
	`, memoryID, projectID).Scan(&curStatus, &supersedesID, &curVersion); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("projects: lock memory for approve: %w", err)
	}

	if curStatus != MemoryStatusProposed {
		return nil, fmt.Errorf("%w: memory %q is in status %q, expected %q", ErrInvalidState, memoryID, curStatus, MemoryStatusProposed)
	}

	newVersion := curVersion
	if supersedesID != "" {
		var oldVersion int
		var oldStatus string
		if err := tx.QueryRow(ctx, `
			SELECT version, status
			FROM project_memory
			WHERE id = $1::uuid AND project_id = $2::uuid
			FOR UPDATE
		`, supersedesID, projectID).Scan(&oldVersion, &oldStatus); err == nil {
			if oldVersion+1 > newVersion {
				newVersion = oldVersion + 1
			}
			if oldStatus == MemoryStatusActive {
				if _, err := tx.Exec(ctx, `
					UPDATE project_memory
					SET status = 'superseded',
					    updated_at = now()
					WHERE id = $1::uuid AND project_id = $2::uuid
				`, supersedesID, projectID); err != nil {
					return nil, fmt.Errorf("projects: supersede old memory: %w", err)
				}
			}
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("projects: lock superseded memory: %w", err)
		}
	}

	now := time.Now().UTC()
	approved, err := scanMemory(tx.QueryRow(ctx, `
		UPDATE project_memory
		SET status = 'active',
		    version = $3,
		    approved_by = $4::uuid,
		    approved_at = $5,
		    updated_at = $5
		WHERE id = $1::uuid AND project_id = $2::uuid
		RETURNING id::text, org_id::text, project_id::text, kind, title, content_md,
		          status, authority, confidence, source_links, COALESCE(supersedes_id::text, ''),
		          version, stale, stale_reason, COALESCE(proposed_by::text, ''),
		          COALESCE(approved_by::text, ''), approved_at, expires_at, created_at, updated_at
	`, memoryID, projectID, newVersion, approverArg, now))
	if err != nil {
		return nil, fmt.Errorf("projects: activate memory: %w", err)
	}

	nextProjectVersion := memVersion + 1
	if _, err := tx.Exec(ctx, `
		UPDATE projects
		SET memory_version = $2,
		    updated_at = $3
		WHERE id = $1::uuid
	`, projectID, nextProjectVersion, now); err != nil {
		return nil, fmt.Errorf("projects: increment memory_version: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("projects: commit approve memory: %w", err)
	}

	s.publishEvent(ctx, "ext.projects.memory.approved", orgID, spaceID,
		memoryResourceURI(spaceSlug, approved.ID), map[string]any{
			"project_id":     projectID,
			"memory_id":      approved.ID,
			"memory_version": nextProjectVersion,
			"supersedes_id":  approved.SupersedesID,
		})

	return approved, nil
}

// RejectMemory transitions a proposed memory to 'rejected' without bumping projects.memory_version.
func (s *Service) RejectMemory(ctx context.Context, projectID, memoryID, reviewerID string) (*ProjectMemory, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(projectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}
	if _, err := uuid.Parse(strings.TrimSpace(memoryID)); err != nil {
		return nil, fmt.Errorf("%w: invalid memory_id", ErrInvalidInput)
	}

	var reviewerArg any
	if rid := strings.TrimSpace(reviewerID); rid != "" {
		if _, err := uuid.Parse(rid); err != nil {
			return nil, fmt.Errorf("%w: invalid reviewer_id", ErrInvalidInput)
		}
		reviewerArg = rid
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("projects: begin reject memory tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var curStatus string
	if err := tx.QueryRow(ctx, `
		SELECT status
		FROM project_memory
		WHERE id = $1::uuid AND project_id = $2::uuid
		FOR UPDATE
	`, memoryID, projectID).Scan(&curStatus); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("projects: lock memory for reject: %w", err)
	}
	if curStatus != MemoryStatusProposed {
		return nil, fmt.Errorf("%w: memory %q is in status %q, expected %q", ErrInvalidState, memoryID, curStatus, MemoryStatusProposed)
	}

	rejected, err := scanMemory(tx.QueryRow(ctx, `
		UPDATE project_memory
		SET status = 'rejected',
		    approved_by = COALESCE($3::uuid, approved_by),
		    updated_at = now()
		WHERE id = $1::uuid AND project_id = $2::uuid
		RETURNING id::text, org_id::text, project_id::text, kind, title, content_md,
		          status, authority, confidence, source_links, COALESCE(supersedes_id::text, ''),
		          version, stale, stale_reason, COALESCE(proposed_by::text, ''),
		          COALESCE(approved_by::text, ''), approved_at, expires_at, created_at, updated_at
	`, memoryID, projectID, reviewerArg))
	if err != nil {
		return nil, fmt.Errorf("projects: reject memory: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("projects: commit reject memory: %w", err)
	}
	return rejected, nil
}

// GetMemory fetches a single memory entry scoped to projectID.
func (s *Service) GetMemory(ctx context.Context, projectID, memoryID string) (*ProjectMemory, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(projectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}
	if _, err := uuid.Parse(strings.TrimSpace(memoryID)); err != nil {
		return nil, fmt.Errorf("%w: invalid memory_id", ErrInvalidInput)
	}

	mem, err := scanMemory(s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, project_id::text, kind, title, content_md,
		       status, authority, confidence, source_links, COALESCE(supersedes_id::text, ''),
		       version, stale, stale_reason, COALESCE(proposed_by::text, ''),
		       COALESCE(approved_by::text, ''), approved_at, expires_at, created_at, updated_at
		FROM project_memory
		WHERE id = $1::uuid AND project_id = $2::uuid
	`, memoryID, projectID))
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("projects: get memory: %w", err)
	}
	return mem, nil
}

// ListMemories lists project memories matching filter. Always returns a non-nil slice.
func (s *Service) ListMemories(ctx context.Context, filter ListMemoriesFilter) ([]ProjectMemory, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(filter.ProjectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}

	b := db.NewBuilder()
	queryParts := db.SplitSearchQuery(filter.Query)
	hasFTS := !queryParts.IsEmpty()

	if hasFTS {
		b.WriteString(`WITH lex_q AS (
			SELECT COALESCE(
				NULLIF(plainto_tsquery('simple', `)
		b.WriteArg(queryParts.SimpleTerms)
		b.WriteString(`), ''::tsquery) || NULLIF(plainto_tsquery('english', `)
		b.WriteArg(queryParts.EnglishTerms)
		b.WriteString(`), ''::tsquery),
				NULLIF(plainto_tsquery('simple', `)
		b.WriteArg(queryParts.SimpleTerms)
		b.WriteString(`), ''::tsquery),
				NULLIF(plainto_tsquery('english', `)
		b.WriteArg(queryParts.EnglishTerms)
		b.WriteString(`), ''::tsquery)
			) AS q
		) `)
	}

	b.WriteString(`
		SELECT m.id::text, m.org_id::text, m.project_id::text, m.kind, m.title, m.content_md,
		       m.status, m.authority, m.confidence, m.source_links, COALESCE(m.supersedes_id::text, ''),
		       m.version, m.stale, m.stale_reason, COALESCE(m.proposed_by::text, ''),
		       COALESCE(m.approved_by::text, ''), m.approved_at, m.expires_at, m.created_at, m.updated_at
		FROM project_memory m
	`)
	if hasFTS {
		b.WriteString(`, lex_q `)
	}
	b.WriteString(` WHERE m.project_id = `)
	b.WriteArg(filter.ProjectID)
	b.WriteString(`::uuid`)

	if status := strings.ToLower(strings.TrimSpace(filter.Status)); status != "" {
		if !IsValidMemoryStatus(status) {
			return nil, fmt.Errorf("%w: invalid memory status %q", ErrInvalidInput, filter.Status)
		}
		b.WriteString(` AND m.status = `)
		b.WriteArg(status)
	}
	if kind := strings.ToLower(strings.TrimSpace(filter.Kind)); kind != "" {
		if !IsValidMemoryKind(kind) {
			return nil, fmt.Errorf("%w: invalid memory kind %q", ErrInvalidInput, filter.Kind)
		}
		b.WriteString(` AND m.kind = `)
		b.WriteArg(kind)
	}
	if filter.StaleOnly {
		b.WriteString(` AND m.stale = true`)
	}
	if hasFTS {
		b.WriteString(` AND lex_q.q IS NOT NULL AND m.search_tokens @@ lex_q.q`)
		b.WriteString(` ORDER BY ts_rank_cd(m.search_tokens, lex_q.q) DESC, m.updated_at DESC, m.id ASC`)
	} else {
		b.WriteString(` ORDER BY m.created_at DESC, m.id ASC`)
	}

	querySQL, queryArgs := b.Build()
	rows, err := s.pool.Query(ctx, querySQL, queryArgs...)
	if err != nil {
		return nil, fmt.Errorf("projects: list memories: %w", err)
	}
	defer rows.Close()

	out := make([]ProjectMemory, 0)
	for rows.Next() {
		mem, err := scanMemory(rows)
		if err != nil {
			return nil, fmt.Errorf("projects: scan memory: %w", err)
		}
		out = append(out, *mem)
	}
	return out, rows.Err()
}

// MarkStaleBySourceURI marks all active project_memory entries that cite sourceURI (exact or anchored)
// as stale=true with stale_reason, without EVER modifying their title or content_md.
func (s *Service) MarkStaleBySourceURI(ctx context.Context, sourceURI, reason string) (int64, error) {
	if err := s.requirePool(); err != nil {
		return 0, err
	}
	sourceURI = strings.TrimSpace(sourceURI)
	if sourceURI == "" {
		return 0, fmt.Errorf("%w: source_uri is required", ErrInvalidInput)
	}
	baseURI := stripURIAnchor(sourceURI)
	reason = strings.TrimSpace(reason)
	if reason == "" {
		reason = "source updated: " + sourceURI
	}

	tag, err := s.pool.Exec(ctx, `
		UPDATE project_memory
		SET stale = true,
		    stale_reason = $3,
		    updated_at = now()
		WHERE status = 'active'
		  AND (
		      source_links @> jsonb_build_array($1::text)
		      OR source_links @> jsonb_build_array($2::text)
		      OR EXISTS (
		          SELECT 1
		          FROM jsonb_array_elements_text(source_links) AS elem
		          WHERE elem = $2 OR elem LIKE ($2 || '#%')
		      )
		  )
	`, sourceURI, baseURI, reason)
	if err != nil {
		return 0, fmt.Errorf("projects: mark stale by source uri: %w", err)
	}

	affected := tag.RowsAffected()
	if affected > 0 {
		s.publishEvent(ctx, "ext.projects.memory.stale", "", "", sourceURI, map[string]any{
			"source_uri":     sourceURI,
			"reason":         reason,
			"affected_count": affected,
		})
	}
	return affected, nil
}

// HandleDomainEvent processes subscribed CloudEvents (vfs.file.upserted, kb.source.indexed)
// and automatically marks referencing active project memories as stale without rewriting content.
func (s *Service) HandleDomainEvent(ctx context.Context, evt *extsdk.DomainEvent) error {
	if evt == nil || s == nil || s.pool == nil {
		return nil
	}
	switch evt.Type {
	case extsdk.EventVFSFileUpserted, extsdk.EventKBSourceIndexed:
		sourceURI := extractEventSourceURI(evt)
		if sourceURI == "" {
			return nil
		}
		reason := buildStaleReason(evt, sourceURI)
		_, err := s.MarkStaleBySourceURI(ctx, sourceURI, reason)
		return err
	default:
		return nil
	}
}

func extractEventSourceURI(evt *extsdk.DomainEvent) string {
	if u := strings.TrimSpace(evt.SubjectURI); u != "" {
		return u
	}
	if u := strings.TrimSpace(evt.Subject); u != "" {
		return u
	}
	if len(evt.Data) > 0 {
		var payload struct {
			SourceURI string `json:"source_uri"`
			TargetURI string `json:"target_uri"`
			URI       string `json:"uri"`
		}
		if json.Unmarshal(evt.Data, &payload) == nil {
			for _, candidate := range []string{payload.SourceURI, payload.TargetURI, payload.URI} {
				if u := strings.TrimSpace(candidate); u != "" {
					return u
				}
			}
		}
	}
	return ""
}

func buildStaleReason(evt *extsdk.DomainEvent, sourceURI string) string {
	var rev string
	if len(evt.Data) > 0 {
		var payload struct {
			SHA256    string `json:"sha256"`
			SourceRev string `json:"source_rev"`
			Rev       string `json:"rev"`
			VersionNo int    `json:"version_no"`
		}
		if json.Unmarshal(evt.Data, &payload) == nil {
			switch {
			case strings.TrimSpace(payload.SourceRev) != "":
				rev = strings.TrimSpace(payload.SourceRev)
			case strings.TrimSpace(payload.Rev) != "":
				rev = strings.TrimSpace(payload.Rev)
			case strings.TrimSpace(payload.SHA256) != "":
				rev = strings.TrimSpace(payload.SHA256)
				if len(rev) > 12 {
					rev = rev[:12]
				}
			case payload.VersionNo > 0:
				rev = fmt.Sprintf("v%d", payload.VersionNo)
			}
		}
	}
	if rev != "" {
		return fmt.Sprintf("source changed (%s, rev=%s): %s", evt.Type, rev, sourceURI)
	}
	return fmt.Sprintf("source changed (%s): %s", evt.Type, sourceURI)
}

func (s *Service) publishEvent(ctx context.Context, evtType, orgID, spaceID, subjectURI string, data any) {
	if s == nil || s.bus == nil {
		return
	}
	raw, err := json.Marshal(data)
	if err != nil {
		return
	}
	_ = s.bus.Publish(ctx, drivers.Event{
		Type:       evtType,
		Source:     "/modules/projects",
		OrgID:      orgID,
		SpaceID:    spaceID,
		SubjectURI: subjectURI,
		Data:       raw,
	})
}

func hasSpaceReadPerm(perm string) bool {
	switch strings.ToLower(strings.TrimSpace(perm)) {
	case "read", "write", "admin":
		return true
	default:
		return false
	}
}

func hasSpaceWritePerm(perm string) bool {
	switch strings.ToLower(strings.TrimSpace(perm)) {
	case "write", "admin":
		return true
	default:
		return false
	}
}

func isRecognizedUserRole(role string) bool {
	switch strings.ToLower(strings.TrimSpace(role)) {
	case "owner", "admin", "fde", "member", "viewer":
		return true
	default:
		return false
	}
}

func projectResourceURI(spaceSlug, projectID string) string {
	if spaceSlug == "" {
		spaceSlug = "default"
	}
	return fmt.Sprintf("fdb://%s/ext:projects/project/%s", spaceSlug, projectID)
}

func memoryResourceURI(spaceSlug, memoryID string) string {
	if spaceSlug == "" {
		spaceSlug = "default"
	}
	return fmt.Sprintf("fdb://%s/ext:projects/memory/%s", spaceSlug, memoryID)
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanProject(row rowScanner) (*Project, error) {
	var p Project
	var policyRaw []byte
	if err := row.Scan(
		&p.ID, &p.OrgID, &p.SpaceID, &p.SpaceSlug, &p.Slug, &p.Name, &p.BriefMD,
		&p.Status, &p.Visibility, &p.OwnerID, &policyRaw,
		&p.MemoryVersion, &p.CreatedAt, &p.UpdatedAt,
	); err != nil {
		return nil, err
	}
	var policy ContextPolicy
	if len(policyRaw) > 0 {
		_ = json.Unmarshal(policyRaw, &policy)
	}
	p.ContextPolicy = policy.Normalize()
	p.CreatedAt = p.CreatedAt.UTC()
	p.UpdatedAt = p.UpdatedAt.UTC()
	return &p, nil
}

func scanMemory(row rowScanner) (*ProjectMemory, error) {
	var m ProjectMemory
	var sourcesRaw []byte
	var approvedAt, expiresAt *time.Time
	if err := row.Scan(
		&m.ID, &m.OrgID, &m.ProjectID, &m.Kind, &m.Title, &m.ContentMD,
		&m.Status, &m.Authority, &m.Confidence, &sourcesRaw, &m.SupersedesID,
		&m.Version, &m.Stale, &m.StaleReason, &m.ProposedBy,
		&m.ApprovedBy, &approvedAt, &expiresAt, &m.CreatedAt, &m.UpdatedAt,
	); err != nil {
		return nil, err
	}
	m.SourceLinks = make([]string, 0)
	if len(sourcesRaw) > 0 {
		var parsed []string
		if json.Unmarshal(sourcesRaw, &parsed) == nil && parsed != nil {
			m.SourceLinks = parsed
		}
	}
	if approvedAt != nil {
		t := approvedAt.UTC()
		m.ApprovedAt = &t
	}
	if expiresAt != nil {
		t := expiresAt.UTC()
		m.ExpiresAt = &t
	}
	m.CreatedAt = m.CreatedAt.UTC()
	m.UpdatedAt = m.UpdatedAt.UTC()
	return &m, nil
}

func mapPGError(op string, err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505":
			return fmt.Errorf("%w: %s (%s)", ErrConflict, op, pgErr.ConstraintName)
		case "23503":
			return fmt.Errorf("%w: %s referenced resource missing (%s)", ErrNotFound, op, pgErr.ConstraintName)
		case "23514", "22P02":
			return fmt.Errorf("%w: %s (%s)", ErrInvalidInput, op, pgErr.Message)
		}
	}
	return fmt.Errorf("projects: %s: %w", op, err)
}
