package approvals

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"

	"github.com/fdbase/fdbase/server/internal/core/auth"
)

// BusinessRoleResolver resolves active user UUIDs in orgID matching any of the given
// L1 RBAC roles or declarative Fit-Out business role slugs.
type BusinessRoleResolver func(ctx context.Context, orgID string, roleSlugs []string) ([]string, error)

// SetBusinessRoleResolver registers an optional auth.Service-backed BusinessRoleResolver
// used to evaluate declarative HITL approverRoles / approver_roles.
func (s *Service) SetBusinessRoleResolver(fn BusinessRoleResolver) {
	if s == nil {
		return
	}
	s.riskClassifiersMu.Lock()
	s.roleResolver = fn
	s.riskClassifiersMu.Unlock()
}

// ExtractApproverRoles parses any declarative approver_roles / approverRoles array
// from req.Payload or req.ContextSummary (normalized to lowercase slugs).
func ExtractApproverRoles(req ApprovalRequest) []string {
	seen := make(map[string]struct{})
	var out []string
	collectFromRaw := func(raw json.RawMessage) {
		if len(raw) == 0 {
			return
		}
		var m map[string]any
		if json.Unmarshal(raw, &m) != nil || len(m) == 0 {
			return
		}
		for _, key := range []string{"approver_roles", "approverRoles"} {
			v, ok := m[key]
			if !ok {
				continue
			}
			switch arr := v.(type) {
			case []string:
				for _, item := range arr {
					if norm := strings.ToLower(strings.TrimSpace(item)); norm != "" {
						if _, dup := seen[norm]; !dup {
							seen[norm] = struct{}{}
							out = append(out, norm)
						}
					}
				}
			case []any:
				for _, item := range arr {
					if s, ok := item.(string); ok {
						if norm := strings.ToLower(strings.TrimSpace(s)); norm != "" {
							if _, dup := seen[norm]; !dup {
								seen[norm] = struct{}{}
								out = append(out, norm)
							}
						}
					}
				}
			case string:
				if norm := strings.ToLower(strings.TrimSpace(arr)); norm != "" {
					if _, dup := seen[norm]; !dup {
						seen[norm] = struct{}{}
						out = append(out, norm)
					}
				}
			}
		}
	}
	collectFromRaw(req.Payload)
	collectFromRaw(req.ContextSummary)
	sort.Strings(out)
	return out
}

// ResolveApproverUserIDs returns active user UUIDs in req.OrgID holding any of req's
// declared approverRoles (matching L1 roles or Fit-Out business roles).
func (s *Service) ResolveApproverUserIDs(ctx context.Context, req ApprovalRequest) ([]string, error) {
	roles := ExtractApproverRoles(req)
	if len(roles) == 0 {
		return []string{}, nil
	}
	if s == nil {
		return nil, ErrInvalidInput
	}
	s.riskClassifiersMu.RLock()
	resolver := s.roleResolver
	s.riskClassifiersMu.RUnlock()
	if resolver != nil {
		return resolver(ctx, req.OrgID, roles)
	}
	if s.pool == nil {
		return []string{}, nil
	}
	rows, err := s.pool.Query(ctx, `
		SELECT DISTINCT u.id::text
		FROM users u
		WHERE u.org_id = $1::uuid
		  AND u.status = 'active'
		  AND (
		      lower(u.role) = ANY($2::text[])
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
	`, req.OrgID, roles)
	if err != nil {
		return nil, fmt.Errorf("approvals: resolve approver roles: %w", err)
	}
	defer rows.Close()

	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

// CanActorDecide reports whether actorUserID is authorized to decide req under org/role
// and declarative Fit-Out approverRoles constraints. Active organization owner/admin
// accounts always retain break-glass decision authority (subject to SoD self-approval guards).
func (s *Service) CanActorDecide(ctx context.Context, req ApprovalRequest, actorUserID string) (bool, error) {
	if s == nil || s.pool == nil {
		return false, nil
	}
	return s.canActorDecideQuery(ctx, s.pool, req, actorUserID)
}

func (s *Service) canActorDecideQuery(ctx context.Context, q queryExecer, req ApprovalRequest, actorUserID string) (bool, error) {
	uid := strings.TrimSpace(actorUserID)
	if _, err := uuid.Parse(uid); err != nil {
		return false, nil
	}
	if _, err := uuid.Parse(strings.TrimSpace(req.OrgID)); err != nil {
		return false, nil
	}

	var (
		userRole string
		rawABAC  []byte
	)
	err := q.QueryRow(ctx, `
		SELECT lower(u.role), COALESCE(u.abac_attrs, '{}'::jsonb)
		FROM users u
		WHERE u.id = $1::uuid
		  AND u.org_id = $2::uuid
		  AND u.status = 'active'
	`, uid, req.OrgID).Scan(&userRole, &rawABAC)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return false, nil
		}
		return false, fmt.Errorf("approvals: lookup actor role: %w", err)
	}

	if userRole == auth.RoleOwner || userRole == auth.RoleAdmin {
		return true, nil
	}

	requiredRoles := ExtractApproverRoles(req)
	if len(requiredRoles) == 0 {
		return true, nil
	}

	heldRoles := map[string]struct{}{
		userRole: {},
	}
	if len(rawABAC) > 0 {
		var parsed map[string]any
		if json.Unmarshal(rawABAC, &parsed) == nil {
			switch rv := parsed["roles"].(type) {
			case []any:
				for _, item := range rv {
					if str, ok := item.(string); ok {
						if norm := strings.ToLower(strings.TrimSpace(str)); norm != "" {
							heldRoles[norm] = struct{}{}
						}
					}
				}
			case []string:
				for _, str := range rv {
					if norm := strings.ToLower(strings.TrimSpace(str)); norm != "" {
						heldRoles[norm] = struct{}{}
					}
				}
			}
		}
	}

	for _, reqRole := range requiredRoles {
		if _, ok := heldRoles[reqRole]; ok {
			return true, nil
		}
	}

	// Also consult pluggable BusinessRoleResolver when wired (e.g. relational user_business_roles).
	if s != nil {
		s.riskClassifiersMu.RLock()
		resolver := s.roleResolver
		s.riskClassifiersMu.RUnlock()
		if resolver != nil {
			allowedIDs, rErr := resolver(ctx, req.OrgID, requiredRoles)
			if rErr == nil {
				for _, id := range allowedIDs {
					if strings.EqualFold(strings.TrimSpace(id), uid) {
						return true, nil
					}
				}
			}
		}
	}
	return false, nil
}

func (s *Service) verifyApproverRolesTx(ctx context.Context, tx pgx.Tx, req ApprovalRequest, actorUUID string) error {
	if actorUUID == "" || len(ExtractApproverRoles(req)) == 0 {
		return nil
	}
	allowed, err := s.canActorDecideQuery(ctx, tx, req, actorUUID)
	if err != nil {
		return err
	}
	if !allowed {
		return ErrUnauthorizedApprover
	}
	return nil
}
