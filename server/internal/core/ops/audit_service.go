package ops

import (
	"context"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// AuditService encapsulates audit log writes/queries and control-plane health probing
// behind a domain service so HTTP adapter layers (`internal/server`, `internal/api`,
// `internal/compose`) never import or hold `*pgxpool.Pool` directly.
type AuditService struct {
	pool *pgxpool.Pool
}

// NewAuditService constructs an AuditService backed by pool (may be nil for local/minimal tests).
func NewAuditService(pool *pgxpool.Pool) *AuditService {
	return &AuditService{pool: pool}
}

// Record persists a sanitized audit entry into partitioned audit_logs (errors are logged and counted).
func (s *AuditService) Record(ctx context.Context, in AuditWriteInput) {
	if s == nil || s.pool == nil {
		return
	}
	_ = RecordAudit(ctx, s.pool, in)
}

// RecordStrict persists a sanitized audit entry and returns any validation or DB error for critical L1 writes.
func (s *AuditService) RecordStrict(ctx context.Context, in AuditWriteInput) error {
	if s == nil || s.pool == nil {
		return nil
	}
	return RecordAudit(ctx, s.pool, in)
}

// VerifyChain checks the tamper-evident SHA-256 hash chain for orgID.
func (s *AuditService) VerifyChain(ctx context.Context, orgID string) (AuditChainVerification, error) {
	if s == nil || s.pool == nil {
		return AuditChainVerification{OrgID: orgID, Valid: false}, ErrDatabaseRequired
	}
	return VerifyAuditChain(ctx, s.pool, orgID)
}

// AnchorMerkleEpoch checkpoints all 16 audit chain shard heads for orgID into audit_merkle_epochs.
func (s *AuditService) AnchorMerkleEpoch(ctx context.Context, orgID string) (AuditMerkleEpoch, error) {
	if s == nil || s.pool == nil {
		return AuditMerkleEpoch{OrgID: orgID}, ErrDatabaseRequired
	}
	return AnchorAuditMerkleEpoch(ctx, s.pool, orgID)
}

// VerifyMerkleEpochs verifies all persisted cross-shard Merkle epochs for orgID.
func (s *AuditService) VerifyMerkleEpochs(ctx context.Context, orgID string) (AuditMerkleEpochVerification, error) {
	if s == nil || s.pool == nil {
		return AuditMerkleEpochVerification{OrgID: orgID, Valid: false}, ErrDatabaseRequired
	}
	return VerifyAuditMerkleEpochs(ctx, s.pool, orgID)
}

// StartMerkleEpochLoop starts periodic cross-shard Merkle epoch checkpointing across orgs.
func (s *AuditService) StartMerkleEpochLoop(ctx context.Context, interval time.Duration) func() {
	if s == nil || s.pool == nil {
		return func() {}
	}
	return StartAuditMerkleEpochLoop(ctx, s.pool, interval)
}

// List queries paginated audit entries matching filter.
func (s *AuditService) List(ctx context.Context, filter AuditListFilter) (AuditListResult, error) {
	if s == nil || s.pool == nil {
		return AuditListResult{Items: []AuditLogEntry{}, ActionFacets: []string{}}, nil
	}
	return ListAuditLogs(ctx, s.pool, filter)
}

// BuildHealthOverview produces the control-plane health report using this service's pool.
func (s *AuditService) BuildHealthOverview(ctx context.Context, in HealthOverviewInput) HealthOverview {
	if s != nil && in.Pool == nil {
		in.Pool = s.pool
	}
	return BuildHealthOverview(ctx, in)
}
