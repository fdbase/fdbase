package auth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

// ListUsers lists all users in orgID ordered by creation time. Always returns a non-nil slice.
func (s *Service) ListUsers(ctx context.Context, orgID string) ([]User, error) {
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT `+userSelectCols+`
		FROM users
		WHERE org_id = $1
		ORDER BY created_at ASC
	`, orgID)
	if err != nil {
		return nil, fmt.Errorf("auth: list users: %w", err)
	}
	defer rows.Close()

	users := make([]User, 0)
	for rows.Next() {
		var (
			u       User
			rawABAC []byte
		)
		if err := rows.Scan(
			&u.ID, &u.OrgID, &u.DepartmentID, &u.Username, &u.Email, &u.DisplayName,
			&u.Role, &u.Locale, &u.Timezone, &u.Status, &u.AuthVersion,
			&u.MustChangePassword, &u.HasPassword, &u.Preferences, &rawABAC,
			&u.MonthlyBudgetCents, &u.CreatedAt, &u.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("auth: scan user: %w", err)
		}
		applyUserABACBytes(&u, rawABAC)
		users = append(users, u)
	}
	return users, rows.Err()
}

// GetUser fetches a single user by ID.
func (s *Service) GetUser(ctx context.Context, userID string) (User, error) {
	if _, err := uuid.Parse(userID); err != nil {
		return User{}, fmt.Errorf("%w: invalid user_id", ErrInvalidInput)
	}
	var u User
	err := scanUser(s.pool.QueryRow(ctx, `
		SELECT `+userSelectCols+`
		FROM users
		WHERE id = $1
	`, userID), &u)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return User{}, ErrNotFound
		}
		return User{}, fmt.Errorf("auth: get user: %w", err)
	}
	return u, nil
}

// CreateUser creates a new user account under actor's organization and provisions their personal space.
// Only owner and admin roles may create users; only owner may create another owner.
func (s *Service) CreateUser(ctx context.Context, actor User, in CreateUserInput) (User, error) {
	if actor.Status != StatusActive {
		return User{}, ErrUserDisabled
	}
	if actor.Role != RoleOwner && actor.Role != RoleAdmin {
		return User{}, fmt.Errorf("%w: only owner or admin may create users", ErrForbidden)
	}

	role := strings.ToLower(strings.TrimSpace(in.Role))
	if role == "" {
		role = RoleMember
	}
	if !ValidRole(role) {
		return User{}, fmt.Errorf("%w: invalid role %q", ErrInvalidInput, role)
	}
	if role == RoleOwner && actor.Role != RoleOwner {
		return User{}, fmt.Errorf("%w: only owner may assign owner role", ErrForbidden)
	}

	orgID := strings.TrimSpace(in.OrgID)
	if orgID == "" {
		orgID = actor.OrgID
	}
	if orgID != actor.OrgID {
		return User{}, fmt.Errorf("%w: cross-organization user creation is forbidden", ErrForbidden)
	}

	username, err := normalizeUsername(in.Username)
	if err != nil {
		return User{}, err
	}
	if len(in.Password) < MinPasswordLength {
		return User{}, fmt.Errorf("%w: password must be at least %d characters", ErrInvalidInput, MinPasswordLength)
	}

	displayName := strings.TrimSpace(in.DisplayName)
	if displayName == "" {
		displayName = username
	}
	email := nullableEmail(in.Email)

	locale := strings.TrimSpace(in.Locale)
	timezone := strings.TrimSpace(in.Timezone)
	if locale == "" || timezone == "" {
		var orgLocale, orgTZ string
		if err := s.pool.QueryRow(ctx, `SELECT default_locale, default_timezone FROM organizations WHERE id = $1`, orgID).Scan(&orgLocale, &orgTZ); err == nil {
			if locale == "" {
				locale = orgLocale
			}
			if timezone == "" {
				timezone = orgTZ
			}
		}
	}
	if locale == "" {
		locale = "en"
	}
	if timezone == "" {
		timezone = "UTC"
	}

	passwordHash, err := s.hashPassword(ctx, in.Password)
	if err != nil {
		return User{}, fmt.Errorf("auth: hash password: %w", err)
	}
	now := s.now()

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return User{}, fmt.Errorf("auth: begin create user tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var created User
	err = scanUser(tx.QueryRow(ctx, `
		INSERT INTO users (
			org_id, department_id, username, email, display_name, role,
			locale, timezone, password_hash, status, monthly_budget_cents, updated_at
		)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'active', $10, $11)
		RETURNING `+userSelectCols+`
	`, orgID, in.DepartmentID, username, email, displayName, role, locale, timezone, passwordHash, in.MonthlyBudgetCents, now), &created)
	if err != nil {
		return User{}, mapPGError("create user", err)
	}

	if _, _, err := provisionPersonalSpaceTx(ctx, tx, orgID, created, now); err != nil {
		return User{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return User{}, fmt.Errorf("auth: commit create user tx: %w", err)
	}
	return created, nil
}

// UpdateUserRole updates targetUserID's RBAC role within actor's organization.
// Enforces: actor must be active owner/admin, cannot change own role, admin cannot modify
// or promote to owner, and the organization must retain at least one active owner.
func (s *Service) UpdateUserRole(ctx context.Context, actor User, targetUserID, newRole string) (User, error) {
	if actor.Status != StatusActive {
		return User{}, ErrUserDisabled
	}
	if actor.Role != RoleOwner && actor.Role != RoleAdmin {
		return User{}, fmt.Errorf("%w: only owner or admin may update user roles", ErrForbidden)
	}
	if _, err := uuid.Parse(targetUserID); err != nil {
		return User{}, fmt.Errorf("%w: invalid target user_id", ErrInvalidInput)
	}
	if actor.ID == targetUserID {
		return User{}, fmt.Errorf("%w: cannot change own role", ErrForbidden)
	}
	role := strings.ToLower(strings.TrimSpace(newRole))
	if !ValidRole(role) {
		return User{}, fmt.Errorf("%w: invalid role %q", ErrInvalidInput, newRole)
	}
	if role == RoleOwner && actor.Role != RoleOwner {
		return User{}, fmt.Errorf("%w: only owner may assign owner role", ErrForbidden)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return User{}, fmt.Errorf("auth: begin update role tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var (
		targetOrgID string
		currentRole string
	)
	if err := tx.QueryRow(ctx, `
		SELECT org_id::text, role
		FROM users
		WHERE id = $1
		FOR UPDATE
	`, targetUserID).Scan(&targetOrgID, &currentRole); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return User{}, ErrNotFound
		}
		return User{}, fmt.Errorf("auth: lock target user for role update: %w", err)
	}
	if targetOrgID != actor.OrgID {
		return User{}, ErrForbidden
	}
	if currentRole == RoleOwner && actor.Role != RoleOwner {
		return User{}, fmt.Errorf("%w: admin cannot modify owner role", ErrForbidden)
	}
	if currentRole == RoleOwner && role != RoleOwner {
		var ownerCount int
		if err := tx.QueryRow(ctx, `
			SELECT COUNT(*) FROM users
			WHERE org_id = $1 AND role = 'owner' AND status = 'active'
		`, targetOrgID).Scan(&ownerCount); err != nil {
			return User{}, fmt.Errorf("auth: count org owners: %w", err)
		}
		if ownerCount <= 1 {
			return User{}, fmt.Errorf("%w: organization must retain at least one active owner", ErrForbidden)
		}
	}

	now := s.now()
	var updated User
	if err := scanUser(tx.QueryRow(ctx, `
		UPDATE users
		SET role = $2,
			auth_version = auth_version + 1,
			updated_at = $3
		WHERE id = $1
		RETURNING `+userSelectCols+`
	`, targetUserID, role, now), &updated); err != nil {
		return User{}, mapPGError("update user role", err)
	}
	if err := tx.Commit(ctx); err != nil {
		return User{}, fmt.Errorf("auth: commit update role tx: %w", err)
	}
	s.InvalidateUser(targetUserID)
	s.broadcastCacheInvalidation(authCacheInvalidationPayload{
		Kind:   "user",
		OrgID:  targetOrgID,
		UserID: targetUserID,
	})
	if s.bus != nil {
		payload, _ := json.Marshal(AuthRevokedPayload{
			UserID:      targetUserID,
			OrgID:       targetOrgID,
			AuthVersion: updated.AuthVersion,
			RevokedBy:   actor.ID,
			Reason:      "role_updated",
		})
		_ = s.bus.Publish(ctx, drivers.Event{
			Type:       EventTypeAuthRevoked,
			Source:     "fdbase/core/auth",
			OrgID:      targetOrgID,
			SubjectURI: "fdb://org/auth/user/" + targetUserID,
			Time:       now,
			Data:       payload,
		})
	}
	return updated, nil
}

// DisableUser immediately disables targetUserID, bumps auth_version, revokes all active
// auth_sessions and api_tokens in one transaction, and broadcasts an auth.revoked CloudEvent.
func (s *Service) DisableUser(ctx context.Context, actor User, targetUserID string) error {
	if actor.Status != StatusActive {
		return ErrUserDisabled
	}
	if actor.Role != RoleOwner && actor.Role != RoleAdmin {
		return fmt.Errorf("%w: only owner or admin may disable users", ErrForbidden)
	}
	if _, err := uuid.Parse(targetUserID); err != nil {
		return fmt.Errorf("%w: invalid target user_id", ErrInvalidInput)
	}
	if actor.ID == targetUserID {
		return fmt.Errorf("%w: cannot disable own account", ErrForbidden)
	}

	now := s.now()
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("auth: begin disable user tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var (
		targetOrgID string
		targetRole  string
	)
	if err := tx.QueryRow(ctx, `
		SELECT org_id::text, role
		FROM users
		WHERE id = $1
		FOR UPDATE
	`, targetUserID).Scan(&targetOrgID, &targetRole); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		return fmt.Errorf("auth: lock target user: %w", err)
	}
	if targetOrgID != actor.OrgID {
		return ErrForbidden
	}
	if targetRole == RoleOwner && actor.Role != RoleOwner {
		return fmt.Errorf("%w: admin cannot disable owner", ErrForbidden)
	}

	var newAuthVersion int
	if err := tx.QueryRow(ctx, `
		UPDATE users
		SET status = 'disabled',
			auth_version = auth_version + 1,
			updated_at = $2
		WHERE id = $1
		RETURNING auth_version
	`, targetUserID, now).Scan(&newAuthVersion); err != nil {
		return fmt.Errorf("auth: disable user record: %w", err)
	}

	if _, err := tx.Exec(ctx, `
		UPDATE auth_sessions
		SET revoked_at = $2
		WHERE user_id = $1 AND revoked_at IS NULL
	`, targetUserID, now); err != nil {
		return fmt.Errorf("auth: revoke user sessions: %w", err)
	}

	if _, err := tx.Exec(ctx, `
		UPDATE api_tokens
		SET revoked_at = $2
		WHERE user_id = $1 AND revoked_at IS NULL
	`, targetUserID, now); err != nil {
		return fmt.Errorf("auth: revoke user api tokens: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("auth: commit disable user tx: %w", err)
	}
	s.InvalidateUser(targetUserID)
	s.broadcastCacheInvalidation(authCacheInvalidationPayload{
		Kind:   "user",
		OrgID:  targetOrgID,
		UserID: targetUserID,
	})

	if s.bus != nil {
		payload, _ := json.Marshal(AuthRevokedPayload{
			UserID:      targetUserID,
			OrgID:       targetOrgID,
			AuthVersion: newAuthVersion,
			RevokedBy:   actor.ID,
			Reason:      "user_disabled",
		})
		_ = s.bus.Publish(ctx, drivers.Event{
			Type:       EventTypeAuthRevoked,
			Source:     "fdbase/core/auth",
			OrgID:      targetOrgID,
			SubjectURI: "fdb://org/auth/user/" + targetUserID,
			Time:       now,
			Data:       payload,
		})
	}

	return nil
}

// EffectiveSpacePerm resolves userID's highest effective space permission ("admin", "write",
// "read", or "none") on spaceID in a single SQL query (or 0 DB RTT on L1 cache hit), replacing
// repeated multi-RTT CanAccessSpace loops.
func (s *Service) EffectiveSpacePerm(ctx context.Context, userID, spaceID string) (string, error) {
	if _, err := uuid.Parse(userID); err != nil {
		return PermNone, fmt.Errorf("%w: invalid user_id", ErrInvalidInput)
	}
	if _, err := uuid.Parse(spaceID); err != nil {
		return PermNone, fmt.Errorf("%w: invalid space_id", ErrInvalidInput)
	}

	now := s.now()
	if s.cache != nil {
		if perm, ok := s.cache.GetSpacePerm(userID, spaceID, now); ok {
			return perm, nil
		}
	}
	if s.pool == nil {
		return PermNone, nil
	}

	var perm string
	err := s.pool.QueryRow(ctx, `
		SELECT CASE
			WHEN u.status <> 'active' OR s.org_id <> u.org_id THEN 'none'
			WHEN u.role IN ('owner', 'admin') THEN 'admin'
			ELSE COALESCE((
				SELECT CASE MAX(CASE g.permission
					WHEN 'admin' THEN 3
					WHEN 'write' THEN 2
					WHEN 'read' THEN 1
					ELSE 0
				END)
					WHEN 3 THEN 'admin'
					WHEN 2 THEN 'write'
					WHEN 1 THEN 'read'
					ELSE 'none'
				END
				FROM space_grants g
				WHERE g.space_id = s.id
				  AND (
					  (g.subject_type = 'user' AND g.subject_id = u.id)
					  OR (g.subject_type = 'org' AND g.subject_id = u.org_id)
					  OR (u.department_id IS NOT NULL AND g.subject_type = 'department' AND g.subject_id = u.department_id)
				  )
			), 'none')
		END AS effective_perm
		FROM users u
		JOIN spaces s ON s.id = $2::uuid
		WHERE u.id = $1::uuid
	`, userID, spaceID).Scan(&perm)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			if s.cache != nil {
				s.cache.PutSpacePerm(userID, "", "", "", spaceID, PermNone, true, now)
			}
			return PermNone, nil
		}
		return PermNone, fmt.Errorf("auth: effective space perm: %w", err)
	}

	if s.cache != nil {
		s.cache.PutSpacePerm(userID, "", "", "", spaceID, perm, true, now)
	}
	return perm, nil
}

// CanAccessSpace evaluates whether user satisfies requiredPerm (read < write < admin) on spaceID.
// Active owner and admin users have implicit access to all spaces within their organization;
// fde and member users are authorized via space_grants (matching user, department, or org subjects).
// Backed by the in-process L1 LRU cache (0 DB RTT on hit) and a single-SQL query on miss.
func (s *Service) CanAccessSpace(ctx context.Context, user User, spaceID, requiredPerm string) (bool, error) {
	requiredRank := PermissionRank(strings.ToLower(strings.TrimSpace(requiredPerm)))
	if requiredRank == 0 {
		return false, fmt.Errorf("%w: invalid permission %q", ErrInvalidInput, requiredPerm)
	}
	if user.Status != StatusActive || strings.EqualFold(strings.TrimSpace(user.Role), RoleChannelPublic) {
		return false, nil
	}
	if _, err := uuid.Parse(spaceID); err != nil {
		return false, fmt.Errorf("%w: invalid space_id", ErrInvalidInput)
	}

	now := s.now()
	if s.cache != nil {
		if perm, ok := s.cache.GetSpacePermForUser(user, spaceID, now); ok {
			return PermissionRank(perm) >= requiredRank, nil
		}
	}
	if s.pool == nil {
		return false, nil
	}

	var deptID any
	deptStr := ""
	if user.DepartmentID != nil && strings.TrimSpace(*user.DepartmentID) != "" {
		deptStr = strings.TrimSpace(*user.DepartmentID)
		deptID = deptStr
	}

	var effectivePerm string
	err := s.pool.QueryRow(ctx, `
		SELECT CASE
			WHEN s.org_id <> $2::uuid THEN 'none'
			WHEN $3 IN ('owner', 'admin') THEN 'admin'
			ELSE COALESCE((
				SELECT CASE MAX(CASE g.permission
					WHEN 'admin' THEN 3
					WHEN 'write' THEN 2
					WHEN 'read' THEN 1
					ELSE 0
				END)
					WHEN 3 THEN 'admin'
					WHEN 2 THEN 'write'
					WHEN 1 THEN 'read'
					ELSE 'none'
				END
				FROM space_grants g
				WHERE g.space_id = s.id
				  AND (
					  (g.subject_type = 'user' AND g.subject_id = $4::uuid)
					  OR (g.subject_type = 'org' AND g.subject_id = $2::uuid)
					  OR ($5::uuid IS NOT NULL AND g.subject_type = 'department' AND g.subject_id = $5::uuid)
				  )
			), 'none')
		END AS effective_perm
		FROM spaces s
		WHERE s.id = $1::uuid
	`, spaceID, user.OrgID, user.Role, user.ID, deptID).Scan(&effectivePerm)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			if s.cache != nil {
				s.cache.PutSpacePerm(user.ID, user.OrgID, deptStr, user.Role, spaceID, PermNone, false, now)
			}
			return false, nil
		}
		return false, fmt.Errorf("auth: query space access: %w", err)
	}

	if s.cache != nil {
		s.cache.PutSpacePerm(user.ID, user.OrgID, deptStr, user.Role, spaceID, effectivePerm, false, now)
	}
	return PermissionRank(effectivePerm) >= requiredRank, nil
}

// UpsertSpaceGrant creates or updates a space_grants record. Actor must have admin access to the space.
func (s *Service) UpsertSpaceGrant(ctx context.Context, actor User, in UpsertSpaceGrantInput) (SpaceGrant, error) {
	subjectType := strings.ToLower(strings.TrimSpace(in.SubjectType))
	permission := strings.ToLower(strings.TrimSpace(in.Permission))
	if !ValidSubjectType(subjectType) {
		return SpaceGrant{}, fmt.Errorf("%w: invalid subject_type %q", ErrInvalidInput, in.SubjectType)
	}
	if !ValidPermission(permission) {
		return SpaceGrant{}, fmt.Errorf("%w: invalid permission %q", ErrInvalidInput, in.Permission)
	}
	if _, err := uuid.Parse(in.SpaceID); err != nil {
		return SpaceGrant{}, fmt.Errorf("%w: invalid space_id", ErrInvalidInput)
	}
	if _, err := uuid.Parse(in.SubjectID); err != nil {
		return SpaceGrant{}, fmt.Errorf("%w: invalid subject_id", ErrInvalidInput)
	}

	allowed, err := s.CanAccessSpace(ctx, actor, in.SpaceID, PermAdmin)
	if err != nil {
		return SpaceGrant{}, err
	}
	if !allowed {
		return SpaceGrant{}, fmt.Errorf("%w: admin space permission required to manage grants", ErrForbidden)
	}

	// Enforce tenant isolation: subject must belong to the same organization as the space/actor.
	switch subjectType {
	case SubjectOrg:
		if strings.TrimSpace(in.SubjectID) != actor.OrgID {
			return SpaceGrant{}, fmt.Errorf("%w: subject org does not match space organization", ErrForbidden)
		}
	case SubjectUser:
		var subjectOrgID string
		if err := s.pool.QueryRow(ctx, `SELECT org_id::text FROM users WHERE id = $1::uuid`, in.SubjectID).Scan(&subjectOrgID); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return SpaceGrant{}, fmt.Errorf("%w: target user not found", ErrNotFound)
			}
			return SpaceGrant{}, fmt.Errorf("auth: verify grant user org: %w", err)
		}
		if subjectOrgID != actor.OrgID {
			return SpaceGrant{}, fmt.Errorf("%w: target user does not belong to space organization", ErrForbidden)
		}
	case SubjectDepartment:
		var subjectOrgID string
		if err := s.pool.QueryRow(ctx, `SELECT org_id::text FROM departments WHERE id = $1::uuid`, in.SubjectID).Scan(&subjectOrgID); err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				return SpaceGrant{}, fmt.Errorf("%w: target department not found", ErrNotFound)
			}
			return SpaceGrant{}, fmt.Errorf("auth: verify grant department org: %w", err)
		}
		if subjectOrgID != actor.OrgID {
			return SpaceGrant{}, fmt.Errorf("%w: target department does not belong to space organization", ErrForbidden)
		}
	}

	var g SpaceGrant
	if err := s.pool.QueryRow(ctx, `
		INSERT INTO space_grants (space_id, subject_type, subject_id, permission, updated_at)
		VALUES ($1, $2, $3, $4, $5)
		ON CONFLICT (space_id, subject_type, subject_id) DO UPDATE SET
			permission = EXCLUDED.permission,
			updated_at = EXCLUDED.updated_at
		RETURNING id::text, space_id::text, subject_type, subject_id::text, permission, created_at, updated_at
	`, in.SpaceID, subjectType, in.SubjectID, permission, s.now()).Scan(
		&g.ID, &g.SpaceID, &g.SubjectType, &g.SubjectID, &g.Permission, &g.CreatedAt, &g.UpdatedAt,
	); err != nil {
		return SpaceGrant{}, mapPGError("upsert space grant", err)
	}
	s.InvalidateSpace(in.SpaceID)
	s.broadcastCacheInvalidation(authCacheInvalidationPayload{
		Kind:    "space",
		OrgID:   actor.OrgID,
		SpaceID: in.SpaceID,
	})
	if s.bus != nil {
		payload, _ := json.Marshal(SpaceGrantsChangedPayload{
			SpaceID:     in.SpaceID,
			SubjectType: subjectType,
			SubjectID:   in.SubjectID,
			Permission:  permission,
			Action:      "upsert",
		})
		_ = s.bus.Publish(ctx, drivers.Event{
			Type:       EventTypeSpaceGrantsChanged,
			Source:     "fdbase/core/auth",
			OrgID:      actor.OrgID,
			SpaceID:    in.SpaceID,
			SubjectURI: "fdb://space/" + in.SpaceID + "/grants",
			Time:       s.now(),
			Data:       payload,
		})
	}
	return g, nil
}

// ListSpaceGrants returns all space_grants for spaceID. Always returns a non-nil slice.
func (s *Service) ListSpaceGrants(ctx context.Context, spaceID string) ([]SpaceGrant, error) {
	if _, err := uuid.Parse(spaceID); err != nil {
		return nil, fmt.Errorf("%w: invalid space_id", ErrInvalidInput)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, space_id::text, subject_type, subject_id::text, permission, created_at, updated_at
		FROM space_grants
		WHERE space_id = $1
		ORDER BY created_at ASC
	`, spaceID)
	if err != nil {
		return nil, fmt.Errorf("auth: list space grants: %w", err)
	}
	defer rows.Close()

	grants := make([]SpaceGrant, 0)
	for rows.Next() {
		var g SpaceGrant
		if err := rows.Scan(
			&g.ID, &g.SpaceID, &g.SubjectType, &g.SubjectID, &g.Permission, &g.CreatedAt, &g.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("auth: scan space grant: %w", err)
		}
		grants = append(grants, g)
	}
	return grants, rows.Err()
}

// DeleteSpaceGrant removes a grant from space_grants. Actor must have admin access to the space.
func (s *Service) DeleteSpaceGrant(ctx context.Context, actor User, spaceID, subjectType, subjectID string) error {
	subjectType = strings.ToLower(strings.TrimSpace(subjectType))
	if !ValidSubjectType(subjectType) {
		return fmt.Errorf("%w: invalid subject_type", ErrInvalidInput)
	}
	if _, err := uuid.Parse(spaceID); err != nil {
		return fmt.Errorf("%w: invalid space_id", ErrInvalidInput)
	}
	if _, err := uuid.Parse(subjectID); err != nil {
		return fmt.Errorf("%w: invalid subject_id", ErrInvalidInput)
	}

	allowed, err := s.CanAccessSpace(ctx, actor, spaceID, PermAdmin)
	if err != nil {
		return err
	}
	if !allowed {
		return fmt.Errorf("%w: admin space permission required to delete grants", ErrForbidden)
	}

	tag, err := s.pool.Exec(ctx, `
		DELETE FROM space_grants
		WHERE space_id = $1 AND subject_type = $2 AND subject_id = $3
	`, spaceID, subjectType, subjectID)
	if err != nil {
		return fmt.Errorf("auth: delete space grant: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	s.InvalidateSpace(spaceID)
	s.broadcastCacheInvalidation(authCacheInvalidationPayload{
		Kind:    "space",
		OrgID:   actor.OrgID,
		SpaceID: spaceID,
	})
	if s.bus != nil {
		payload, _ := json.Marshal(SpaceGrantsChangedPayload{
			SpaceID:     spaceID,
			SubjectType: subjectType,
			SubjectID:   subjectID,
			Action:      "delete",
		})
		_ = s.bus.Publish(ctx, drivers.Event{
			Type:       EventTypeSpaceGrantsChanged,
			Source:     "fdbase/core/auth",
			OrgID:      actor.OrgID,
			SpaceID:    spaceID,
			SubjectURI: "fdb://space/" + spaceID + "/grants",
			Time:       s.now(),
			Data:       payload,
		})
	}
	return nil
}
