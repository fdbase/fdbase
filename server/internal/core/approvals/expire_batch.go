package approvals

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/netip"
	"strings"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

// lookupSpaceSlugsBatch resolves slugs for a deduplicated set of space IDs in a single query.
func lookupSpaceSlugsBatch(ctx context.Context, tx pgx.Tx, spaceIDs []string) (map[string]string, error) {
	if len(spaceIDs) == 0 {
		return map[string]string{}, nil
	}
	seen := make(map[string]struct{}, len(spaceIDs))
	unique := make([]string, 0, len(spaceIDs))
	for _, id := range spaceIDs {
		id = strings.TrimSpace(id)
		if id == "" {
			continue
		}
		if _, dup := seen[id]; dup {
			continue
		}
		seen[id] = struct{}{}
		unique = append(unique, id)
	}
	if len(unique) == 0 {
		return map[string]string{}, nil
	}
	rows, err := tx.Query(ctx, `SELECT id::text, slug FROM spaces WHERE id = ANY($1::uuid[])`, unique)
	if err != nil {
		return nil, fmt.Errorf("approvals: batch lookup space slugs: %w", err)
	}
	defer rows.Close()

	out := make(map[string]string, len(unique))
	for rows.Next() {
		var id, slug string
		if err := rows.Scan(&id, &slug); err != nil {
			return nil, fmt.Errorf("approvals: scan batch space slug: %w", err)
		}
		out[id] = slug
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("approvals: iterate batch space slugs: %w", err)
	}
	return out, nil
}

// insertAuditLogsBatch inserts a batch of audit_logs entries in a single set-based UNNEST
// statement. Call as the final statement before COMMIT so per-shard advisory locks in
// fdbase_audit_logs_chain_hash are held for minimal duration.
func insertAuditLogsBatch(ctx context.Context, q queryExecer, entries []AuditEntry) error {
	if len(entries) == 0 {
		return nil
	}
	if len(entries) == 1 {
		return insertAuditLog(ctx, q, entries[0])
	}

	n := len(entries)
	orgIDs := make([]string, n)
	spaceIDs := make([]string, n)
	actorTypes := make([]string, n)
	actorIDs := make([]string, n)
	actions := make([]string, n)
	targetTypes := make([]string, n)
	targetIDs := make([]string, n)
	impactJSONs := make([]string, n)
	detailJSONs := make([]string, n)
	ipParams := make([]string, n)

	for i, entry := range entries {
		orgID := strings.TrimSpace(entry.OrgID)
		if _, err := uuid.Parse(orgID); err != nil {
			return fmt.Errorf("%w: audit entry requires valid org_id", ErrInvalidInput)
		}
		spaceID, err := validateOptionalUUID("space_id", entry.SpaceID)
		if err != nil {
			return err
		}
		actorType := strings.TrimSpace(entry.ActorType)
		actorID := strings.TrimSpace(entry.ActorID)
		action := strings.TrimSpace(entry.Action)
		if actorType == "" || actorID == "" || action == "" {
			return fmt.Errorf("%w: audit entry requires actor_type, actor_id, and action", ErrInvalidInput)
		}

		var impactStr string
		if len(entry.ImpactMetrics) > 0 {
			raw, err := json.Marshal(entry.ImpactMetrics)
			if err != nil {
				return fmt.Errorf("%w: marshal impact_metrics: %v", ErrInvalidInput, err)
			}
			impactStr = string(raw)
		}
		var detailStr string
		if len(entry.Detail) > 0 {
			raw, err := json.Marshal(entry.Detail)
			if err != nil {
				return fmt.Errorf("%w: marshal detail: %v", ErrInvalidInput, err)
			}
			detailStr = string(raw)
		}

		orgIDs[i] = orgID
		spaceIDs[i] = spaceID
		actorTypes[i] = actorType
		actorIDs[i] = actorID
		actions[i] = action
		targetTypes[i] = strings.TrimSpace(entry.TargetType)
		targetIDs[i] = strings.TrimSpace(entry.TargetID)
		impactJSONs[i] = impactStr
		detailJSONs[i] = detailStr
		ipParams[i] = normalizeApprovalAuditIP(entry.IPAddr)
	}

	_, err := q.Exec(ctx, `
		INSERT INTO audit_logs (
			org_id, space_id, actor_type, actor_id, action,
			target_type, target_id, impact_metrics, detail, ip_addr
		)
		SELECT
			t.org_id, NULLIF(t.space_id, '')::uuid, t.actor_type, t.actor_id, t.action,
			NULLIF(t.target_type, ''), NULLIF(t.target_id, ''),
			NULLIF(t.impact_metrics, '')::jsonb, NULLIF(t.detail, '')::jsonb,
			NULLIF(t.ip_addr, '')::inet
		FROM UNNEST(
			$1::uuid[], $2::text[], $3::text[], $4::text[], $5::text[],
			$6::text[], $7::text[], $8::text[], $9::text[], $10::text[]
		) AS t(org_id, space_id, actor_type, actor_id, action, target_type, target_id, impact_metrics, detail, ip_addr)
	`, orgIDs, spaceIDs, actorTypes, actorIDs, actions,
		targetTypes, targetIDs, impactJSONs, detailJSONs, ipParams,
	)
	if err != nil {
		return fmt.Errorf("approvals: batch insert audit_logs: %w", err)
	}
	return nil
}

func normalizeApprovalAuditIP(raw string) string {
	rawIP := strings.TrimSpace(raw)
	if rawIP == "" {
		return ""
	}
	if comma := strings.IndexByte(rawIP, ','); comma >= 0 {
		rawIP = strings.TrimSpace(rawIP[:comma])
	}
	if ap, err := netip.ParseAddrPort(rawIP); err == nil {
		return ap.Addr().Unmap().String()
	}
	if addr, err := netip.ParseAddr(rawIP); err == nil {
		return addr.Unmap().String()
	}
	if host, _, err := net.SplitHostPort(rawIP); err == nil {
		if addr, parseErr := netip.ParseAddr(strings.TrimSpace(host)); parseErr == nil {
			return addr.Unmap().String()
		}
	}
	return ""
}

// finalizeExpiredApprovalsTx resolves space slugs in a single batch query, enqueues HITL
// resume jobs, and finishes with a single set-based UNNEST audit_logs insert as the final
// statement before COMMIT.
func finalizeExpiredApprovalsTx(ctx context.Context, tx pgx.Tx, expired []ApprovalRequest) error {
	if len(expired) == 0 {
		return nil
	}

	spaceIDs := make([]string, len(expired))
	for i := range expired {
		spaceIDs[i] = expired[i].SpaceID
	}
	slugMap, err := lookupSpaceSlugsBatch(ctx, tx, spaceIDs)
	if err != nil {
		return err
	}

	auditEntries := make([]AuditEntry, len(expired))
	for i := range expired {
		expired[i].SpaceSlug = slugMap[expired[i].SpaceID]
		if err := enqueueHITLResumeTx(ctx, tx, expired[i], StatusExpired); err != nil {
			return err
		}
		auditEntries[i] = AuditEntry{
			OrgID:      expired[i].OrgID,
			SpaceID:    expired[i].SpaceID,
			ActorType:  "system",
			ActorID:    "expiry_sweeper",
			Action:     "approval.expired",
			TargetType: "approval_request",
			TargetID:   expired[i].ID,
			Detail: map[string]any{
				"kind":       expired[i].Kind,
				"space_slug": expired[i].SpaceSlug,
			},
		}
	}

	// Final statement before COMMIT: batch audit insert minimizes audit shard lock hold time.
	return insertAuditLogsBatch(ctx, tx, auditEntries)
}
