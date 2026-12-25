package projects

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// UpsertMember inserts or updates a user's project membership role.
// Enforces same-org membership and prevents demoting the last owner of a private project.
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

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("projects: begin upsert member tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var projOrgID, projVis string
	if err := tx.QueryRow(ctx, `
		SELECT org_id::text, visibility
		FROM projects
		WHERE id = $1::uuid
		FOR UPDATE
	`, in.ProjectID).Scan(&projOrgID, &projVis); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("projects: lock project for upsert member: %w", err)
	}

	var userOrgID, displayName, username, email string
	if err := tx.QueryRow(ctx, `
		SELECT org_id::text, COALESCE(display_name, ''), COALESCE(username, ''), COALESCE(email, '')
		FROM users
		WHERE id = $1::uuid
	`, in.UserID).Scan(&userOrgID, &displayName, &username, &email); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, fmt.Errorf("%w: user not found", ErrNotFound)
		}
		return nil, fmt.Errorf("projects: lookup target user: %w", err)
	}
	if userOrgID != projOrgID {
		return nil, fmt.Errorf("%w: user does not belong to project organization", ErrForbidden)
	}

	if projVis == VisibilityPrivate && role != MemberRoleOwner {
		var curRole string
		if err := tx.QueryRow(ctx, `
			SELECT role FROM project_members
			WHERE project_id = $1::uuid AND user_id = $2::uuid
		`, in.ProjectID, in.UserID).Scan(&curRole); err == nil && curRole == MemberRoleOwner {
			var otherOwners int
			if err := tx.QueryRow(ctx, `
				SELECT COUNT(*) FROM project_members
				WHERE project_id = $1::uuid AND role = 'owner' AND user_id <> $2::uuid
			`, in.ProjectID, in.UserID).Scan(&otherOwners); err != nil {
				return nil, fmt.Errorf("projects: count remaining owners: %w", err)
			}
			if otherOwners == 0 {
				return nil, fmt.Errorf("%w: cannot demote the last owner of a private project", ErrInvalidState)
			}
		}
	}

	var m ProjectMember
	err = tx.QueryRow(ctx, `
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

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("projects: commit upsert member: %w", err)
	}
	m.DisplayName = displayName
	m.Username = username
	m.Email = email
	m.CreatedAt = m.CreatedAt.UTC()
	m.UpdatedAt = m.UpdatedAt.UTC()
	return &m, nil
}

// RemoveMember removes a user from project_members while protecting the last owner of a private project.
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

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("projects: begin remove member tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var projVis string
	if err := tx.QueryRow(ctx, `
		SELECT visibility FROM projects WHERE id = $1::uuid FOR UPDATE
	`, projectID).Scan(&projVis); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		return fmt.Errorf("projects: lock project for remove member: %w", err)
	}

	var targetRole string
	if err := tx.QueryRow(ctx, `
		SELECT role FROM project_members
		WHERE project_id = $1::uuid AND user_id = $2::uuid
		FOR UPDATE
	`, projectID, userID).Scan(&targetRole); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		return fmt.Errorf("projects: lookup member for remove: %w", err)
	}

	if projVis == VisibilityPrivate && targetRole == MemberRoleOwner {
		var otherOwners int
		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*) FROM project_members
			WHERE project_id = $1::uuid AND role = 'owner' AND user_id <> $2::uuid
		`, projectID, userID).Scan(&otherOwners); err != nil {
			return fmt.Errorf("projects: count remaining owners: %w", err)
		}
		if otherOwners == 0 {
			return fmt.Errorf("%w: cannot remove the last owner of a private project", ErrInvalidState)
		}
	}

	tag, err := tx.Exec(ctx, `
		DELETE FROM project_members
		WHERE project_id = $1::uuid AND user_id = $2::uuid
	`, projectID, userID)
	if err != nil {
		return fmt.Errorf("projects: remove member: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("projects: commit remove member: %w", err)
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

// ListMembers lists all members of a project enriched with user display metadata. Always returns a non-nil slice.
func (s *Service) ListMembers(ctx context.Context, projectID string) ([]ProjectMember, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(projectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}

	rows, err := s.pool.Query(ctx, `
		SELECT pm.project_id::text, pm.user_id::text, pm.role,
		       COALESCE(u.display_name, ''), COALESCE(u.username, ''), COALESCE(u.email, ''),
		       COALESCE(pm.added_by::text, ''), pm.created_at, pm.updated_at
		FROM project_members pm
		LEFT JOIN users u ON u.id = pm.user_id
		WHERE pm.project_id = $1::uuid
		ORDER BY pm.created_at ASC, pm.user_id ASC
	`, projectID)
	if err != nil {
		return nil, fmt.Errorf("projects: list members: %w", err)
	}
	defer rows.Close()

	out := make([]ProjectMember, 0)
	for rows.Next() {
		var m ProjectMember
		if err := rows.Scan(
			&m.ProjectID, &m.UserID, &m.Role,
			&m.DisplayName, &m.Username, &m.Email,
			&m.AddedBy, &m.CreatedAt, &m.UpdatedAt,
		); err != nil {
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

// CanManageProject evaluates whether caller may manage project membership or visibility:
//   - Requires spacePerm in {write, admin} and a recognized userRole.
//   - For private projects: strictly requires project_members.role = 'owner'.
//   - For space projects: requires project_members.role = 'owner', projects.owner_id == userID,
//     spacePerm == 'admin', or org role in {'owner', 'admin'}.
func (s *Service) CanManageProject(ctx context.Context, userID, userRole, spacePerm, projectID string) (bool, error) {
	if err := s.requirePool(); err != nil {
		return false, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(projectID)); err != nil {
		return false, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}

	var visibility, ownerID string
	if err := s.pool.QueryRow(ctx, `
		SELECT visibility, COALESCE(owner_id::text, '') FROM projects WHERE id = $1::uuid
	`, projectID).Scan(&visibility, &ownerID); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return false, ErrNotFound
		}
		return false, fmt.Errorf("projects: check project manage permission: %w", err)
	}

	if !isRecognizedUserRole(userRole) || !hasSpaceWritePerm(spacePerm) {
		return false, nil
	}

	uid := strings.TrimSpace(userID)
	isMemberOwner := false
	if _, err := uuid.Parse(uid); err == nil {
		if err := s.pool.QueryRow(ctx, `
			SELECT EXISTS(
				SELECT 1 FROM project_members
				WHERE project_id = $1::uuid
				  AND user_id = $2::uuid
				  AND role = 'owner'
			)
		`, projectID, uid).Scan(&isMemberOwner); err != nil {
			return false, fmt.Errorf("projects: check project owner membership: %w", err)
		}
	}

	if visibility == VisibilityPrivate {
		return isMemberOwner, nil
	}
	if isMemberOwner || (uid != "" && ownerID == uid) {
		return true, nil
	}
	roleLower := strings.ToLower(strings.TrimSpace(userRole))
	if strings.EqualFold(strings.TrimSpace(spacePerm), "admin") || roleLower == "owner" || roleLower == "admin" {
		return true, nil
	}
	return false, nil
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

// UpdateLink patches relation, pinned, weight, or note on an existing project link.
func (s *Service) UpdateLink(ctx context.Context, in UpdateLinkInput) (*ProjectLink, error) {
	if err := s.requirePool(); err != nil {
		return nil, err
	}
	if _, err := uuid.Parse(strings.TrimSpace(in.ProjectID)); err != nil {
		return nil, fmt.Errorf("%w: invalid project_id", ErrInvalidInput)
	}
	if _, err := uuid.Parse(strings.TrimSpace(in.LinkID)); err != nil {
		return nil, fmt.Errorf("%w: invalid link_id", ErrInvalidInput)
	}

	var cur ProjectLink
	err := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, space_id::text, project_id::text,
		       target_uri, relation, pinned, weight, note, COALESCE(added_by::text, ''), created_at
		FROM project_links
		WHERE id = $1::uuid AND project_id = $2::uuid
	`, in.LinkID, in.ProjectID).Scan(
		&cur.ID, &cur.OrgID, &cur.SpaceID, &cur.ProjectID,
		&cur.TargetURI, &cur.Relation, &cur.Pinned, &cur.Weight, &cur.Note, &cur.AddedBy, &cur.CreatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("projects: lookup link for update: %w", err)
	}

	relation := cur.Relation
	if in.Relation != nil {
		relation = strings.ToLower(strings.TrimSpace(*in.Relation))
		if !IsValidLinkRelation(relation) {
			return nil, fmt.Errorf("%w: invalid link relation %q", ErrInvalidInput, *in.Relation)
		}
	}
	pinned := cur.Pinned
	if in.Pinned != nil {
		pinned = *in.Pinned
	}
	weight := cur.Weight
	if in.Weight != nil {
		if *in.Weight < 0 {
			return nil, fmt.Errorf("%w: link weight must be >= 0", ErrInvalidInput)
		}
		weight = *in.Weight
	}
	note := cur.Note
	if in.Note != nil {
		note = strings.TrimSpace(*in.Note)
	}

	var updated ProjectLink
	err = s.pool.QueryRow(ctx, `
		UPDATE project_links
		SET relation = $3,
		    pinned = $4,
		    weight = $5,
		    note = $6
		WHERE id = $1::uuid AND project_id = $2::uuid
		RETURNING id::text, org_id::text, space_id::text, project_id::text,
		          target_uri, relation, pinned, weight, note, COALESCE(added_by::text, ''), created_at
	`, in.LinkID, in.ProjectID, relation, pinned, weight, note).Scan(
		&updated.ID, &updated.OrgID, &updated.SpaceID, &updated.ProjectID,
		&updated.TargetURI, &updated.Relation, &updated.Pinned, &updated.Weight, &updated.Note, &updated.AddedBy, &updated.CreatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, mapPGError("update project link", err)
	}
	updated.CreatedAt = updated.CreatedAt.UTC()
	return &updated, nil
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
