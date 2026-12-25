package kb

import (
	"context"
	"fmt"
	"path"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
)

const (
	aclPolicyCacheTTL       = 15 * time.Second
	aclReprojectTxBatchSize = 1000
)

type aclPolicyCacheEntry struct {
	policies  []ACLPolicy
	expiresAt time.Time
}

// aclPolicyCache is an event-invalidated short-TTL in-process cache of restricted ACL policies
// per space, eliminating redundant PG queries on read-heavy tree/health/list paths.
type aclPolicyCache struct {
	mu      sync.RWMutex
	entries map[string]aclPolicyCacheEntry
}

func newACLPolicyCache() *aclPolicyCache {
	return &aclPolicyCache{
		entries: make(map[string]aclPolicyCacheEntry),
	}
}

func (c *aclPolicyCache) Get(spaceID string, now time.Time) ([]ACLPolicy, bool) {
	if c == nil || spaceID == "" {
		return nil, false
	}
	c.mu.RLock()
	ent, ok := c.entries[spaceID]
	c.mu.RUnlock()
	if !ok || now.After(ent.expiresAt) {
		return nil, false
	}
	return ent.policies, true
}

func (c *aclPolicyCache) Set(spaceID string, policies []ACLPolicy, now time.Time) {
	if c == nil || spaceID == "" {
		return
	}
	cp := make([]ACLPolicy, len(policies))
	for i, p := range policies {
		pCopy := p
		if len(p.Entries) > 0 {
			pCopy.Entries = append([]ACLEntry(nil), p.Entries...)
		}
		cp[i] = pCopy
	}
	c.mu.Lock()
	c.entries[spaceID] = aclPolicyCacheEntry{
		policies:  cp,
		expiresAt: now.Add(aclPolicyCacheTTL),
	}
	c.mu.Unlock()
}

func (c *aclPolicyCache) Invalidate(spaceID string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	if spaceID == "" {
		clear(c.entries)
	} else {
		delete(c.entries, spaceID)
	}
	c.mu.Unlock()
}

func (s *VFSService) invalidateACLPolicyCache(spaceID string) {
	if s == nil || s.aclCache == nil {
		return
	}
	s.aclCache.Invalidate(strings.TrimSpace(spaceID))
}

// loadSpaceRestrictedPoliciesFresh bypasses the in-process cache and loads authoritative
// restricted ACL policies directly from PostgreSQL (also refreshing the cache).
// Used by security-critical write/approval gates (CheckACLDominance, OnACLPolicyTightened, ReprojectACL).
func (s *VFSService) loadSpaceRestrictedPoliciesFresh(ctx context.Context, spaceID string) ([]ACLPolicy, error) {
	if s == nil || s.pool == nil || !s.hasGovernanceTables(ctx) {
		return nil, nil
	}
	policies, err := s.querySpaceRestrictedPolicies(ctx, spaceID)
	if err != nil {
		return nil, err
	}
	if s.aclCache != nil {
		s.aclCache.Set(spaceID, policies, s.now())
	}
	return policies, nil
}

// evaluatePathACLWithPolicies evaluates relPath against an already-loaded slice of restricted
// ACL policies with fail-closed normalization matching EvaluatePathACL.
func evaluatePathACLWithPolicies(policies []ACLPolicy, relPath string, isDir bool, caller CallerIdentity, l1SpacePerm string) (string, string, error) {
	if aclPermRank(l1SpacePerm) == 0 {
		return "", "", ErrACLForbidden
	}
	kind := ACLTargetFile
	if isDir {
		kind = ACLTargetFolder
	}
	normPath, normErr := normalizeACLTargetPath(kind, relPath)
	if normErr != nil {
		probe := strings.ReplaceAll(strings.TrimSpace(relPath), "\\", "/")
		probe = strings.TrimLeft(probe, "/")
		probe = path.Clean(probe)
		if probe == "." {
			probe = ""
		}
		if probe != ".." && !strings.HasPrefix(probe, "../") && len(policies) > 0 {
			if eff, scopeID := evaluatePathWithPolicies(policies, probe, isDir, caller, l1SpacePerm); eff == "" {
				return "", scopeID, ErrACLForbidden
			}
		}
		return "", "", normErr
	}
	eff, scopeID := evaluatePathWithPolicies(policies, normPath, isDir, caller, l1SpacePerm)
	if eff == "" {
		return "", scopeID, ErrACLForbidden
	}
	return eff, scopeID, nil
}

type aclFileProjection struct {
	id         string
	relPath    string
	scopeID    string
	principals []string
}

// commitACLReprojectionsBatched writes ACL reprojections in short transactions of at most
// aclReprojectTxBatchSize (1,000) files each using set-based UNNEST updates on kb_doc_governance
// and batched upserts on space_file_fts, preventing 100k-row single-transaction lock storms.
func (s *VFSService) commitACLReprojectionsBatched(ctx context.Context, spaceID string, projections []aclFileProjection) error {
	if len(projections) == 0 {
		return nil
	}
	for start := 0; start < len(projections); start += aclReprojectTxBatchSize {
		if err := ctx.Err(); err != nil {
			return err
		}
		end := start + aclReprojectTxBatchSize
		if end > len(projections) {
			end = len(projections)
		}
		chunk := projections[start:end]

		tx, err := s.pool.Begin(ctx)
		if err != nil {
			return fmt.Errorf("kb: begin acl reproject batch tx: %w", err)
		}

		fileIDs := make([]string, len(chunk))
		scopeIDs := make([]*string, len(chunk))
		for i, pr := range chunk {
			fileIDs[i] = pr.id
			if strings.TrimSpace(pr.scopeID) != "" {
				v := pr.scopeID
				scopeIDs[i] = &v
			}
		}

		// Set-based bulk update for kb_doc_governance (1 SQL round-trip per 1,000 files).
		if _, err := tx.Exec(ctx, `
			UPDATE kb_doc_governance g
			SET acl_scope_id = u.scope_id, updated_at = now()
			FROM unnest($1::uuid[], $2::uuid[]) AS u(file_id, scope_id)
			WHERE g.file_id = u.file_id
		`, fileIDs, scopeIDs); err != nil {
			_ = tx.Rollback(ctx)
			return fmt.Errorf("kb: bulk update kb_doc_governance acl_scope_id: %w", err)
		}

		// Pipelined batch upsert for space_file_fts inside the same short transaction.
		batch := &pgx.Batch{}
		for _, pr := range chunk {
			batch.Queue(`
				INSERT INTO space_file_fts (file_id, space_id, rel_path, title, lifecycle_status, acl_scope_id, allowed_principals, updated_at)
				VALUES (
					$1::uuid, $2::uuid, $3, $3,
					COALESCE((SELECT lifecycle_status FROM kb_doc_governance WHERE file_id = $1::uuid), 'draft'),
					$4::uuid, $5::text[], now()
				)
				ON CONFLICT (file_id) DO UPDATE SET
					rel_path = EXCLUDED.rel_path,
					acl_scope_id = EXCLUDED.acl_scope_id,
					allowed_principals = EXCLUDED.allowed_principals,
					updated_at = now()
			`, pr.id, spaceID, pr.relPath, nullableUUID(pr.scopeID), pr.principals)
		}
		br := tx.SendBatch(ctx, batch)
		for i := 0; i < batch.Len(); i++ {
			if _, execErr := br.Exec(); execErr != nil {
				_ = br.Close()
				_ = tx.Rollback(ctx)
				return fmt.Errorf("kb: batch reproject acl fts: %w", execErr)
			}
		}
		if closeErr := br.Close(); closeErr != nil {
			_ = tx.Rollback(ctx)
			return fmt.Errorf("kb: close acl reproject batch: %w", closeErr)
		}
		if err := tx.Commit(ctx); err != nil {
			return fmt.Errorf("kb: commit acl reproject batch tx: %w", err)
		}
	}
	return nil
}
