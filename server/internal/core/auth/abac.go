package auth

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
	platformha "github.com/fdbase/fdbase/server/internal/platform/ha"
)

const (
	// EventAuthCacheInvalidated is the low-frequency platform/ha ControlSignal broadcast
	// whenever sessions, API tokens, space grants, or user ABAC attributes mutate.
	EventAuthCacheInvalidated = "auth.cache.invalidated"
)

var (
	businessRoleSlugRe = regexp.MustCompile(`^[a-z][a-z0-9_:-]{1,62}$`)
	extSlugScopeRe     = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,62}$`)

	// Standard workspace domains accepted in <domain>:read and <domain>:write PAT scopes.
	allowedMemberScopeDomains = map[string]struct{}{
		"spaces":     {},
		"kb":         {},
		"files":      {},
		"vfs":        {},
		"tables":     {},
		"ontology":   {},
		"workflows":  {},
		"approvals":  {},
		"gateway":    {},
		"channels":   {},
		"connectors": {},
		"gitkb":      {},
		"collab":     {},
		"devstudio":  {},
		"agent":      {},
		"compute":    {},
	}

	// Admin-only domains accepted in <domain>:read and <domain>:write PAT scopes.
	allowedAdminScopeDomains = map[string]struct{}{
		"ops":   {},
		"users": {},
	}
)

// AuthInvalidationBus is the minimal platform/ha.ControlBus contract for cross-replica
// auth L1 cache invalidation on session/PAT/grant/ABAC mutations.
type AuthInvalidationBus interface {
	Publish(ctx context.Context, sig platformha.ControlSignal) error
	Subscribe(eventType string, handler platformha.SignalHandler) func()
}

type authCacheInvalidationPayload struct {
	Kind      string `json:"kind"` // "user" | "session" | "token" | "space" | "all"
	OrgID     string `json:"org_id,omitempty"`
	UserID    string `json:"user_id,omitempty"`
	SessionID string `json:"session_id,omitempty"`
	TokenID   string `json:"token_id,omitempty"`
	SpaceID   string `json:"space_id,omitempty"`
}

// FitoutBusinessRole models a declarative business role registered in fitout_business_roles
// (e.g. "sales_director", "managing_partner", "customs_reviewer") for OSP and HITL approverRoles.
type FitoutBusinessRole struct {
	ID            string         `json:"id"`
	OrgID         string         `json:"org_id"`
	Slug          string         `json:"slug"`
	Name          string         `json:"name"`
	Description   string         `json:"description"`
	PackSlug      string         `json:"pack_slug,omitempty"`
	DefaultScopes []string       `json:"default_scopes"`
	ABACDefaults  map[string]any `json:"abac_defaults"`
	CreatedAt     time.Time      `json:"created_at"`
	UpdatedAt     time.Time      `json:"updated_at"`
}

// UpsertBusinessRoleInput holds parameters for creating or updating a Fit-Out business role.
type UpsertBusinessRoleInput struct {
	Slug          string         `json:"slug"`
	Name          string         `json:"name"`
	Description   string         `json:"description,omitempty"`
	PackSlug      string         `json:"pack_slug,omitempty"`
	DefaultScopes []string       `json:"default_scopes,omitempty"`
	ABACDefaults  map[string]any `json:"abac_defaults,omitempty"`
}

// UpdateUserABACInput holds Admin-controlled ABAC attributes and Fit-Out business role bindings.
type UpdateUserABACInput struct {
	ABACAttrs     map[string]any `json:"abac_attrs,omitempty"`
	BusinessRoles *[]string      `json:"business_roles,omitempty"`
}

// SetControlBus wires a platform/ha.ControlBus (or compatible AuthInvalidationBus) so
// session/PAT revocations, space_grants updates, user role/status changes, and ABAC updates
// immediately evict stale L1 auth caches across all HA control-plane replicas.
func (s *Service) SetControlBus(bus AuthInvalidationBus) {
	if s == nil {
		return
	}
	s.haMu.Lock()
	if s.haUnsub != nil {
		prev := s.haUnsub
		s.haUnsub = nil
		s.haBus = nil
		s.haMu.Unlock()
		prev()
		s.haMu.Lock()
	}
	if bus == nil {
		s.haMu.Unlock()
		return
	}
	s.haBus = bus
	unsubInv := bus.Subscribe(EventAuthCacheInvalidated, s.handleRemoteCacheInvalidation)
	unsubRev := bus.Subscribe(platformha.EventAuthRevoked, func(_ context.Context, sig platformha.ControlSignal) {
		if uid := strings.TrimSpace(sig.UserID); uid != "" {
			s.InvalidateUser(uid)
		} else {
			s.InvalidateAllCaches()
		}
	})
	s.haUnsub = func() {
		if unsubInv != nil {
			unsubInv()
		}
		if unsubRev != nil {
			unsubRev()
		}
	}
	s.haMu.Unlock()
}

func (s *Service) handleRemoteCacheInvalidation(_ context.Context, sig platformha.ControlSignal) {
	if s == nil || s.cache == nil {
		return
	}
	if len(sig.Data) == 0 {
		if uid := strings.TrimSpace(sig.UserID); uid != "" {
			s.InvalidateUser(uid)
			return
		}
		s.InvalidateAllCaches()
		return
	}
	var p authCacheInvalidationPayload
	if err := json.Unmarshal(sig.Data, &p); err != nil {
		s.InvalidateAllCaches()
		return
	}
	switch p.Kind {
	case "user":
		if strings.TrimSpace(p.UserID) != "" {
			s.cache.InvalidateUser(p.UserID)
		} else {
			s.cache.InvalidateAll()
		}
	case "session":
		if strings.TrimSpace(p.SessionID) != "" {
			s.cache.InvalidateSessionID(p.SessionID)
		} else if strings.TrimSpace(p.UserID) != "" {
			s.cache.InvalidateUser(p.UserID)
		} else {
			s.cache.InvalidateAll()
		}
	case "token":
		if strings.TrimSpace(p.TokenID) != "" {
			s.cache.InvalidateAPITokenID(p.TokenID)
		} else if strings.TrimSpace(p.UserID) != "" {
			s.cache.InvalidateUser(p.UserID)
		} else {
			s.cache.InvalidateAll()
		}
	case "space":
		if strings.TrimSpace(p.SpaceID) != "" {
			s.cache.InvalidateSpace(p.SpaceID)
		} else {
			s.cache.InvalidateAll()
		}
	default:
		s.cache.InvalidateAll()
	}
}

func (s *Service) broadcastCacheInvalidation(p authCacheInvalidationPayload) {
	if s == nil {
		return
	}
	s.haMu.RLock()
	bus := s.haBus
	s.haMu.RUnlock()
	if bus == nil {
		return
	}
	raw, err := json.Marshal(p)
	if err != nil {
		return
	}
	pubCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = bus.Publish(pubCtx, platformha.ControlSignal{
		Type:   EventAuthCacheInvalidated,
		OrgID:  strings.TrimSpace(p.OrgID),
		UserID: strings.TrimSpace(p.UserID),
		Data:   raw,
	})
}

// ValidateAPITokenScopes enforces non-empty PAT scopes and validates every requested scope
// against the caller's RBAC role allowlist so low-privilege members cannot mint privileged
// extension, CAS, or ops/admin scopes.
func ValidateAPITokenScopes(userRole string, scopes []string) ([]string, error) {
	if len(scopes) == 0 {
		return nil, fmt.Errorf("%w: at least one api token scope is required", ErrInvalidInput)
	}
	role := strings.ToLower(strings.TrimSpace(userRole))
	isAdmin := role == RoleOwner || role == RoleAdmin
	isFDEOrAbove := isAdmin || role == RoleFDE

	seen := make(map[string]struct{}, len(scopes))
	out := make([]string, 0, len(scopes))
	for _, raw := range scopes {
		sc := strings.TrimSpace(raw)
		if sc == "" {
			return nil, fmt.Errorf("%w: api token scope cannot be empty", ErrInvalidInput)
		}
		switch {
		case sc == "*", sc == "read", sc == "write", sc == "cli", sc == "mcp", sc == "desktop", sc == "compute_node":
			// Allowed for all active roles (wildcard "*" remains bounded by the user's own RBAC role and cookie-only guards).
		case sc == "ext:manage", sc == "blob:cas_read", sc == "blob:cas_write", sc == "blob:cas_gc":
			if !isFDEOrAbove {
				return nil, fmt.Errorf("%w: scope %q requires owner, admin, or fde role", ErrForbidden, sc)
			}
		case strings.HasPrefix(sc, "ext:manage:"):
			slug := strings.TrimPrefix(sc, "ext:manage:")
			if !extSlugScopeRe.MatchString(slug) {
				return nil, fmt.Errorf("%w: invalid extension slug in scope %q", ErrInvalidInput, sc)
			}
			if !isFDEOrAbove {
				return nil, fmt.Errorf("%w: scope %q requires owner, admin, or fde role", ErrForbidden, sc)
			}
		case sc == "system:gateway":
			if !isAdmin {
				return nil, fmt.Errorf("%w: scope %q requires owner or admin role", ErrForbidden, sc)
			}
		default:
			domain, action, ok := strings.Cut(sc, ":")
			if !ok || (action != "read" && action != "write") {
				return nil, fmt.Errorf("%w: unsupported api token scope %q", ErrInvalidInput, sc)
			}
			if _, memberOK := allowedMemberScopeDomains[domain]; memberOK {
				// Valid domain-scoped PAT for all active workspace users.
			} else if _, adminOK := allowedAdminScopeDomains[domain]; adminOK {
				if !isAdmin {
					return nil, fmt.Errorf("%w: scope %q requires owner or admin role", ErrForbidden, sc)
				}
			} else {
				return nil, fmt.Errorf("%w: unsupported api token scope %q", ErrInvalidInput, sc)
			}
		}
		if _, dup := seen[sc]; !dup {
			seen[sc] = struct{}{}
			out = append(out, sc)
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("%w: at least one api token scope is required", ErrInvalidInput)
	}
	return out, nil
}

var reservedIdentityABACKeys = map[string]struct{}{
	"org_id":            {},
	"org_slug":          {},
	"user_id":           {},
	"username":          {},
	"role":              {},
	"email":             {},
	"department_id":     {},
	"department_name":   {},
	"external_dept_id":  {},
	"visibility":        {},
	"public_space_id":   {},
	"caller_principals": {},
}

func applyUserABACBytes(u *User, raw []byte) {
	if u == nil {
		return
	}
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "{}" || trimmed == "null" {
		u.ABACAttrs = nil
		u.BusinessRoles = nil
		return
	}
	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil || len(parsed) == 0 {
		u.ABACAttrs = nil
		u.BusinessRoles = nil
		return
	}
	roles := extractStringSliceAttr(parsed["roles"])
	if len(roles) > 0 {
		u.BusinessRoles = roles
		parsed["roles"] = append([]string(nil), roles...)
	} else {
		u.BusinessRoles = nil
	}
	// Mirror department <-> dept if either is configured on abac_attrs.
	dept := firstNonEmptyAttrString(parsed, "department", "dept")
	if dept != "" {
		parsed["department"] = dept
		parsed["dept"] = dept
	}
	u.ABACAttrs = parsed
}

func extractStringSliceAttr(v any) []string {
	var rawList []string
	switch x := v.(type) {
	case []string:
		rawList = x
	case []any:
		rawList = make([]string, 0, len(x))
		for _, item := range x {
			if s, ok := item.(string); ok {
				rawList = append(rawList, s)
			}
		}
	case string:
		if strings.TrimSpace(x) != "" {
			rawList = []string{x}
		}
	}
	if len(rawList) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(rawList))
	out := make([]string, 0, len(rawList))
	for _, item := range rawList {
		norm := strings.ToLower(strings.TrimSpace(item))
		if norm == "" {
			continue
		}
		if _, dup := seen[norm]; !dup {
			seen[norm] = struct{}{}
			out = append(out, norm)
		}
	}
	sort.Strings(out)
	return out
}

func firstNonEmptyAttrString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if raw, ok := m[k]; ok {
			if s, ok := raw.(string); ok && strings.TrimSpace(s) != "" {
				return strings.TrimSpace(s)
			}
		}
	}
	return ""
}

func sanitizeAdminABACAttrs(in map[string]any, explicitRoles *[]string, prev map[string]any) (map[string]any, []string, error) {
	merged := make(map[string]any)
	if in == nil && prev != nil {
		for k, v := range cloneAttrMap(prev, 0) {
			merged[k] = v
		}
	} else {
		for k, v := range cloneAttrMap(in, 0) {
			key := strings.TrimSpace(k)
			if key == "" {
				continue
			}
			if _, reserved := reservedIdentityABACKeys[strings.ToLower(key)]; reserved {
				return nil, nil, fmt.Errorf("%w: abac_attrs cannot override reserved kernel claim %q", ErrInvalidInput, key)
			}
			merged[key] = v
		}
	}

	var roleCandidates []string
	if explicitRoles != nil {
		roleCandidates = *explicitRoles
	} else if rawRoles, hasRoles := merged["roles"]; hasRoles {
		roleCandidates = extractStringSliceAttr(rawRoles)
	}
	roles := make([]string, 0, len(roleCandidates))
	seen := make(map[string]struct{}, len(roleCandidates))
	for _, raw := range roleCandidates {
		slug := strings.ToLower(strings.TrimSpace(raw))
		if slug == "" {
			continue
		}
		if !businessRoleSlugRe.MatchString(slug) {
			return nil, nil, fmt.Errorf("%w: invalid business role slug %q", ErrInvalidInput, raw)
		}
		if _, dup := seen[slug]; !dup {
			seen[slug] = struct{}{}
			roles = append(roles, slug)
		}
	}
	sort.Strings(roles)
	if len(roles) > 0 {
		merged["roles"] = roles
	} else {
		delete(merged, "roles")
	}

	// Unify department / dept compatibility keys when provided.
	dept := firstNonEmptyAttrString(merged, "department", "dept")
	if dept != "" {
		merged["department"] = dept
		merged["dept"] = dept
	}
	return merged, roles, nil
}

// GetUserABAC returns targetUserID's controlled ABAC attributes and bound Fit-Out business roles within orgID.
func (s *Service) GetUserABAC(ctx context.Context, orgID, targetUserID string) (User, error) {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return User{}, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}
	u, err := s.GetUser(ctx, targetUserID)
	if err != nil {
		return User{}, err
	}
	if u.OrgID != strings.TrimSpace(orgID) {
		return User{}, ErrForbidden
	}
	return u, nil
}

// UpdateUserABAC updates targetUserID's controlled users.abac_attrs column and synchronizes
// user_business_roles bindings in a single transaction, bumping auth_version and invalidating L1 caches.
func (s *Service) UpdateUserABAC(ctx context.Context, actor User, targetUserID string, in UpdateUserABACInput) (User, error) {
	if actor.Status != StatusActive {
		return User{}, ErrUserDisabled
	}
	if actor.Role != RoleOwner && actor.Role != RoleAdmin {
		return User{}, fmt.Errorf("%w: only owner or admin may update user ABAC attributes", ErrForbidden)
	}
	if _, err := uuid.Parse(strings.TrimSpace(targetUserID)); err != nil {
		return User{}, fmt.Errorf("%w: invalid target user_id", ErrInvalidInput)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return User{}, fmt.Errorf("auth: begin update user abac tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	var (
		targetOrgID string
		targetRole  string
		prevRaw     []byte
	)
	if err := tx.QueryRow(ctx, `
		SELECT org_id::text, role, COALESCE(abac_attrs, '{}'::jsonb)
		FROM users
		WHERE id = $1::uuid
		FOR UPDATE
	`, targetUserID).Scan(&targetOrgID, &targetRole, &prevRaw); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return User{}, ErrNotFound
		}
		return User{}, fmt.Errorf("auth: lock user for abac update: %w", err)
	}
	if targetOrgID != actor.OrgID {
		return User{}, ErrForbidden
	}
	if targetRole == RoleOwner && actor.Role != RoleOwner {
		return User{}, fmt.Errorf("%w: admin cannot modify owner ABAC attributes", ErrForbidden)
	}

	var prevMap map[string]any
	if len(prevRaw) > 0 {
		_ = json.Unmarshal(prevRaw, &prevMap)
	}
	mergedAttrs, roles, err := sanitizeAdminABACAttrs(in.ABACAttrs, in.BusinessRoles, prevMap)
	if err != nil {
		return User{}, err
	}

	// Ensure any referenced business roles exist in fitout_business_roles for relational integrity
	// (auto-seeding declarative ad-hoc business roles if not yet imported by a Fit-Out pack).
	now := s.now()
	for _, roleSlug := range roles {
		if _, err := tx.Exec(ctx, `
			INSERT INTO fitout_business_roles (org_id, slug, name, updated_at)
			VALUES ($1::uuid, $2, $2, $3)
			ON CONFLICT (org_id, slug) DO NOTHING
		`, targetOrgID, roleSlug, now); err != nil {
			return User{}, fmt.Errorf("auth: ensure fitout_business_role %q: %w", roleSlug, err)
		}
	}

	if _, err := tx.Exec(ctx, `
		DELETE FROM user_business_roles
		WHERE org_id = $1::uuid AND user_id = $2::uuid
	`, targetOrgID, targetUserID); err != nil {
		return User{}, fmt.Errorf("auth: clear user_business_roles: %w", err)
	}
	for _, roleSlug := range roles {
		if _, err := tx.Exec(ctx, `
			INSERT INTO user_business_roles (org_id, user_id, role_slug, granted_by, created_at)
			VALUES ($1::uuid, $2::uuid, $3, $4::uuid, $5)
			ON CONFLICT (org_id, user_id, role_slug) DO NOTHING
		`, targetOrgID, targetUserID, roleSlug, actor.ID, now); err != nil {
			return User{}, fmt.Errorf("auth: bind user_business_role %q: %w", roleSlug, err)
		}
	}

	abacJSON, err := json.Marshal(mergedAttrs)
	if err != nil {
		return User{}, fmt.Errorf("auth: marshal abac_attrs: %w", err)
	}

	var updated User
	if err := scanUser(tx.QueryRow(ctx, `
		UPDATE users
		SET abac_attrs = $2::jsonb,
			auth_version = auth_version + 1,
			updated_at = $3
		WHERE id = $1::uuid
		RETURNING `+userSelectCols+`
	`, targetUserID, string(abacJSON), now), &updated); err != nil {
		return User{}, mapPGError("update user abac_attrs", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return User{}, fmt.Errorf("auth: commit update user abac tx: %w", err)
	}

	s.InvalidateUser(targetUserID)
	s.broadcastCacheInvalidation(authCacheInvalidationPayload{
		Kind:   "user",
		OrgID:  targetOrgID,
		UserID: targetUserID,
	})
	if s.bus != nil {
		payload, _ := json.Marshal(map[string]any{
			"user_id":        targetUserID,
			"org_id":         targetOrgID,
			"business_roles": updated.BusinessRoles,
			"updated_by":     actor.ID,
		})
		_ = s.bus.Publish(ctx, drivers.Event{
			Type:       "auth.abac_updated",
			Source:     "fdbase/core/auth",
			OrgID:      targetOrgID,
			SubjectURI: "fdb://org/auth/user/" + targetUserID,
			Time:       now,
			Data:       payload,
		})
	}
	return updated, nil
}

// ListBusinessRoles returns all declarative Fit-Out business roles registered in orgID.
func (s *Service) ListBusinessRoles(ctx context.Context, orgID string) ([]FitoutBusinessRole, error) {
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}
	rows, err := s.pool.Query(ctx, `
		SELECT id::text, org_id::text, slug, name, description, COALESCE(pack_slug, ''),
		       default_scopes, COALESCE(abac_defaults, '{}'::jsonb), created_at, updated_at
		FROM fitout_business_roles
		WHERE org_id = $1::uuid
		ORDER BY slug ASC
	`, orgID)
	if err != nil {
		return nil, fmt.Errorf("auth: list business roles: %w", err)
	}
	defer rows.Close()

	items := make([]FitoutBusinessRole, 0)
	for rows.Next() {
		var (
			r           FitoutBusinessRole
			rawDefaults []byte
		)
		if err := rows.Scan(
			&r.ID, &r.OrgID, &r.Slug, &r.Name, &r.Description, &r.PackSlug,
			&r.DefaultScopes, &rawDefaults, &r.CreatedAt, &r.UpdatedAt,
		); err != nil {
			return nil, fmt.Errorf("auth: scan business role: %w", err)
		}
		if r.DefaultScopes == nil {
			r.DefaultScopes = []string{}
		}
		r.ABACDefaults = map[string]any{}
		if len(rawDefaults) > 0 {
			_ = json.Unmarshal(rawDefaults, &r.ABACDefaults)
		}
		items = append(items, r)
	}
	return items, rows.Err()
}

// UpsertBusinessRole registers or updates a declarative Fit-Out business role in actor's organization.
func (s *Service) UpsertBusinessRole(ctx context.Context, actor User, in UpsertBusinessRoleInput) (FitoutBusinessRole, error) {
	if actor.Status != StatusActive {
		return FitoutBusinessRole{}, ErrUserDisabled
	}
	if actor.Role != RoleOwner && actor.Role != RoleAdmin && actor.Role != RoleFDE {
		return FitoutBusinessRole{}, fmt.Errorf("%w: owner, admin, or fde role required to register business roles", ErrForbidden)
	}
	slug := strings.ToLower(strings.TrimSpace(in.Slug))
	if !businessRoleSlugRe.MatchString(slug) {
		return FitoutBusinessRole{}, fmt.Errorf("%w: invalid business role slug %q", ErrInvalidInput, in.Slug)
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = slug
	}
	scopes := in.DefaultScopes
	if scopes == nil {
		scopes = []string{}
	}
	if len(scopes) > 0 {
		validated, err := ValidateAPITokenScopes(RoleOwner, scopes)
		if err != nil {
			return FitoutBusinessRole{}, err
		}
		scopes = validated
	}
	defaultsMap := make(map[string]any)
	for k, v := range cloneAttrMap(in.ABACDefaults, 0) {
		if _, reserved := reservedIdentityABACKeys[strings.ToLower(strings.TrimSpace(k))]; reserved {
			return FitoutBusinessRole{}, fmt.Errorf("%w: abac_defaults cannot set reserved kernel claim %q", ErrInvalidInput, k)
		}
		defaultsMap[k] = v
	}
	defaultsJSON, err := json.Marshal(defaultsMap)
	if err != nil {
		return FitoutBusinessRole{}, fmt.Errorf("auth: marshal abac_defaults: %w", err)
	}

	var packSlug any
	if ps := strings.TrimSpace(in.PackSlug); ps != "" {
		packSlug = ps
	}
	now := s.now()
	var out FitoutBusinessRole
	var rawDefaults []byte
	if err := s.pool.QueryRow(ctx, `
		INSERT INTO fitout_business_roles (
			org_id, slug, name, description, pack_slug, default_scopes, abac_defaults, updated_at
		) VALUES (
			$1::uuid, $2, $3, $4, $5, $6, $7::jsonb, $8
		)
		ON CONFLICT (org_id, slug) DO UPDATE SET
			name = EXCLUDED.name,
			description = EXCLUDED.description,
			pack_slug = COALESCE(EXCLUDED.pack_slug, fitout_business_roles.pack_slug),
			default_scopes = EXCLUDED.default_scopes,
			abac_defaults = EXCLUDED.abac_defaults,
			updated_at = EXCLUDED.updated_at
		RETURNING id::text, org_id::text, slug, name, description, COALESCE(pack_slug, ''),
		          default_scopes, COALESCE(abac_defaults, '{}'::jsonb), created_at, updated_at
	`, actor.OrgID, slug, name, strings.TrimSpace(in.Description), packSlug, scopes, string(defaultsJSON), now).Scan(
		&out.ID, &out.OrgID, &out.Slug, &out.Name, &out.Description, &out.PackSlug,
		&out.DefaultScopes, &rawDefaults, &out.CreatedAt, &out.UpdatedAt,
	); err != nil {
		return FitoutBusinessRole{}, mapPGError("upsert business role", err)
	}
	if out.DefaultScopes == nil {
		out.DefaultScopes = []string{}
	}
	out.ABACDefaults = map[string]any{}
	if len(rawDefaults) > 0 {
		_ = json.Unmarshal(rawDefaults, &out.ABACDefaults)
	}
	return out, nil
}

// DeleteBusinessRole removes a Fit-Out business role and strips it from any bound users' abac_attrs.
func (s *Service) DeleteBusinessRole(ctx context.Context, actor User, slug string) error {
	if actor.Status != StatusActive {
		return ErrUserDisabled
	}
	if actor.Role != RoleOwner && actor.Role != RoleAdmin {
		return fmt.Errorf("%w: only owner or admin may delete business roles", ErrForbidden)
	}
	normSlug := strings.ToLower(strings.TrimSpace(slug))
	if !businessRoleSlugRe.MatchString(normSlug) {
		return fmt.Errorf("%w: invalid business role slug %q", ErrInvalidInput, slug)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("auth: begin delete business role tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	tag, err := tx.Exec(ctx, `
		DELETE FROM fitout_business_roles
		WHERE org_id = $1::uuid AND slug = $2
	`, actor.OrgID, normSlug)
	if err != nil {
		return fmt.Errorf("auth: delete business role: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}

	if _, err := tx.Exec(ctx, `
		UPDATE users
		SET abac_attrs = CASE
			WHEN jsonb_typeof(abac_attrs->'roles') = 'array' THEN
				jsonb_set(
					abac_attrs,
					'{roles}',
					COALESCE((
						SELECT jsonb_agg(elem)
						FROM jsonb_array_elements_text(abac_attrs->'roles') AS elem
						WHERE lower(elem) <> $2
					), '[]'::jsonb),
					true
				)
			ELSE abac_attrs
		END,
		auth_version = auth_version + 1,
		updated_at = $3
		WHERE org_id = $1::uuid
		  AND abac_attrs->'roles' ? $2
	`, actor.OrgID, normSlug, s.now()); err != nil {
		return fmt.Errorf("auth: scrub deleted business role from users.abac_attrs: %w", err)
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("auth: commit delete business role tx: %w", err)
	}
	s.InvalidateAllCaches()
	s.broadcastCacheInvalidation(authCacheInvalidationPayload{Kind: "all", OrgID: actor.OrgID})
	return nil
}

// ResolveActiveActor resolves an actor identifier (UUID, username, or email) to an active User
// strictly scoped to orgID (or across organizations only when orgID is empty and unique).
func (s *Service) ResolveActiveActor(ctx context.Context, orgID, actorRef string) (User, error) {
	if s == nil || s.pool == nil {
		return User{}, ErrUnauthorized
	}
	ref := strings.TrimSpace(actorRef)
	if ref == "" {
		return User{}, ErrUnauthorized
	}
	scopedOrg := strings.TrimSpace(orgID)
	if scopedOrg != "" {
		if _, err := uuid.Parse(scopedOrg); err != nil {
			return User{}, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
		}
	}

	var u User
	if _, err := uuid.Parse(ref); err == nil {
		var qErr error
		if scopedOrg != "" {
			qErr = scanUser(s.pool.QueryRow(ctx, `
				SELECT `+userSelectCols+`
				FROM users
				WHERE id = $1::uuid AND org_id = $2::uuid
			`, ref, scopedOrg), &u)
		} else {
			qErr = scanUser(s.pool.QueryRow(ctx, `
				SELECT `+userSelectCols+`
				FROM users
				WHERE id = $1::uuid
			`, ref), &u)
		}
		if qErr != nil {
			if errors.Is(qErr, pgx.ErrNoRows) {
				return User{}, ErrForbidden
			}
			return User{}, fmt.Errorf("auth: resolve actor uuid: %w", qErr)
		}
	} else {
		lowerRef := strings.ToLower(ref)
		if scopedOrg == "" {
			return User{}, ErrForbidden
		}
		qErr := scanUser(s.pool.QueryRow(ctx, `
			SELECT `+userSelectCols+`
			FROM users
			WHERE org_id = $1::uuid
			  AND (lower(username) = $2 OR lower(email) = $2)
			ORDER BY (lower(username) = $2) DESC
			LIMIT 1
		`, scopedOrg, lowerRef), &u)
		if qErr != nil {
			if errors.Is(qErr, pgx.ErrNoRows) {
				return User{}, ErrForbidden
			}
			return User{}, fmt.Errorf("auth: resolve actor handle: %w", qErr)
		}
	}
	if u.Status != StatusActive {
		return User{}, ErrUserDisabled
	}
	return u, nil
}

// ResolveUsersByBusinessRoles resolves all active user IDs in orgID that hold any of the
// requested roles (matching either L1 RBAC roles owner/admin/fde/member or Fit-Out business
// roles bound via user_business_roles / users.abac_attrs->'roles').
func (s *Service) ResolveUsersByBusinessRoles(ctx context.Context, orgID string, roleSlugs []string) ([]string, error) {
	if s == nil || s.pool == nil {
		return nil, nil
	}
	if _, err := uuid.Parse(strings.TrimSpace(orgID)); err != nil {
		return nil, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}
	normalized := make([]string, 0, len(roleSlugs))
	seen := make(map[string]struct{}, len(roleSlugs))
	for _, r := range roleSlugs {
		norm := strings.ToLower(strings.TrimSpace(r))
		if norm == "" {
			continue
		}
		if _, dup := seen[norm]; !dup {
			seen[norm] = struct{}{}
			normalized = append(normalized, norm)
		}
	}
	if len(normalized) == 0 {
		return []string{}, nil
	}

	rows, err := s.pool.Query(ctx, `
		SELECT DISTINCT u.id::text
		FROM users u
		LEFT JOIN user_business_roles ubr
		  ON ubr.org_id = u.org_id AND ubr.user_id = u.id
		WHERE u.org_id = $1::uuid
		  AND u.status = 'active'
		  AND (
		      lower(u.role) = ANY($2::text[])
		      OR lower(COALESCE(ubr.role_slug, '')) = ANY($2::text[])
		      OR (
		          jsonb_typeof(u.abac_attrs->'roles') = 'array'
		          AND EXISTS (
		              SELECT 1
		              FROM jsonb_array_elements_text(u.abac_attrs->'roles') AS r(val)
		              WHERE lower(r.val) = ANY($2::text[])
		          )
		      )
		  )
		ORDER BY u.id::text ASC
	`, orgID, normalized)
	if err != nil {
		return nil, fmt.Errorf("auth: resolve users by business roles: %w", err)
	}
	defer rows.Close()

	userIDs := make([]string, 0)
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		userIDs = append(userIDs, id)
	}
	return userIDs, rows.Err()
}
