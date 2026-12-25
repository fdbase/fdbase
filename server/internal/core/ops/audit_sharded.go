package ops

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	// AuditChainShardCount is the fixed number of deterministic synchronous audit hash-chain shards per org.
	AuditChainShardCount = 16

	// DefaultAuditMerkleEpochInterval is the default cadence for periodic cross-shard Merkle epoch anchoring.
	DefaultAuditMerkleEpochInterval = 5 * time.Second
)

// AuditChainShardStatus summarizes the verified tip of a single (org_id, chain_shard) hash chain.
type AuditChainShardStatus struct {
	ChainShard    int16  `json:"chain_shard"`
	LastChainSeq  int64  `json:"last_chain_seq"`
	LastEntryHash string `json:"last_entry_hash"`
	V1Entries     int64  `json:"v1_entries,omitempty"`
	V2Entries     int64  `json:"v2_entries,omitempty"`
}

// AuditMerkleEpoch represents a persisted cross-shard Merkle root checkpoint in audit_merkle_epochs.
type AuditMerkleEpoch struct {
	ID           int64                            `json:"id"`
	OrgID        string                           `json:"org_id"`
	EpochSeq     int64                            `json:"epoch_seq"`
	MerkleRoot   string                           `json:"merkle_root"`
	ShardHeads   map[string]AuditChainShardStatus `json:"shard_heads"`
	TotalEntries int64                            `json:"total_entries"`
	CreatedAt    time.Time                        `json:"created_at"`
}

// AuditMerkleEpochVerification reports integrity checks over persisted audit_merkle_epochs rows.
type AuditMerkleEpochVerification struct {
	OrgID          string `json:"org_id"`
	Valid          bool   `json:"valid"`
	CheckedEpochs  int64  `json:"checked_epochs"`
	LastEpochSeq   int64  `json:"last_epoch_seq"`
	LastMerkleRoot string `json:"last_merkle_root,omitempty"`
	BrokenEpochSeq int64  `json:"broken_epoch_seq,omitempty"`
	BrokenReason   string `json:"broken_reason,omitempty"`
}

func computeAuditEntryHashV1(
	chainSeq int64,
	prevHash string,
	id int64,
	createdAtUTC string,
	orgID string,
	spaceID string,
	actorType string,
	actorID string,
	action string,
	targetType string,
	targetID string,
	impactMetricsText string,
	detailText string,
	ipAddrHost string,
) string {
	payload := fmt.Sprintf(
		"v1|%d|%s|%d|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s",
		chainSeq,
		prevHash,
		id,
		createdAtUTC,
		orgID,
		spaceID,
		sha256Hex(actorType),
		sha256Hex(actorID),
		sha256Hex(action),
		sha256Hex(targetType),
		sha256Hex(targetID),
		sha256Hex(impactMetricsText),
		sha256Hex(detailText),
		ipAddrHost,
	)
	return sha256Hex(payload)
}

func computeAuditEntryHashV2(
	chainShard int16,
	chainSeq int64,
	prevHash string,
	id int64,
	createdAtUTC string,
	orgID string,
	spaceID string,
	actorType string,
	actorID string,
	action string,
	targetType string,
	targetID string,
	impactMetricsText string,
	detailText string,
	ipAddrHost string,
) string {
	payload := fmt.Sprintf(
		"v2|%d|%d|%s|%d|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s",
		chainShard,
		chainSeq,
		prevHash,
		id,
		createdAtUTC,
		orgID,
		spaceID,
		sha256Hex(actorType),
		sha256Hex(actorID),
		sha256Hex(action),
		sha256Hex(targetType),
		sha256Hex(targetID),
		sha256Hex(impactMetricsText),
		sha256Hex(detailText),
		ipAddrHost,
	)
	return sha256Hex(payload)
}

// ComputeAuditMerkleRoot computes a canonical 16-leaf binary SHA-256 Merkle root
// anchoring all shard heads (0..15) for an organization.
func ComputeAuditMerkleRoot(heads map[int16]AuditChainShardStatus) string {
	level := make([]string, AuditChainShardCount)
	for i := 0; i < AuditChainShardCount; i++ {
		shard := int16(i)
		seq := int64(0)
		hash := AuditChainGenesisHash
		if st, ok := heads[shard]; ok && st.LastChainSeq > 0 {
			seq = st.LastChainSeq
			hash = st.LastEntryHash
		}
		level[i] = sha256Hex(fmt.Sprintf("shard|%d|%d|%s", shard, seq, hash))
	}
	for len(level) > 1 {
		next := make([]string, len(level)/2)
		for i := 0; i < len(level); i += 2 {
			next[i/2] = sha256Hex("node|" + level[i] + "|" + level[i+1])
		}
		level = next
	}
	return level[0]
}

// VerifyAuditChain walks every chained audit_logs entry for orgID in (chain_shard, chain_seq)
// order, verifying gapless 1..N sequence continuity per shard, prev_hash linkage, per-row
// SHA-256 integrity for both legacy v1 rows on shard 0 and v2 rows on shards 0..15, and
// 1:1 alignment with audit_log_chain_heads (detecting tail truncation or in-place tampering).
func VerifyAuditChain(ctx context.Context, pool *pgxpool.Pool, orgID string) (AuditChainVerification, error) {
	orgID = strings.TrimSpace(orgID)
	res := AuditChainVerification{
		OrgID: orgID,
		Valid: true,
	}
	if pool == nil {
		res.Valid = false
		return res, ErrDatabaseRequired
	}
	if _, err := uuid.Parse(orgID); err != nil {
		res.Valid = false
		return res, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}

	if err := pool.QueryRow(ctx, `
		SELECT COUNT(*)::bigint
		FROM audit_logs
		WHERE org_id = $1::uuid AND chain_seq = 0
	`, orgID).Scan(&res.LegacyUnchained); err != nil {
		res.Valid = false
		return res, fmt.Errorf("ops: count legacy unchained audit rows: %w", err)
	}

	rows, err := pool.Query(ctx, `
		SELECT
			id,
			to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
			org_id::text,
			COALESCE(space_id::text, ''),
			actor_type,
			actor_id,
			action,
			COALESCE(target_type, ''),
			COALESCE(target_id, ''),
			COALESCE(impact_metrics::text, ''),
			COALESCE(detail::text, ''),
			COALESCE(host(ip_addr), ''),
			chain_shard,
			chain_seq,
			prev_hash,
			entry_hash
		FROM audit_logs
		WHERE org_id = $1::uuid AND chain_seq > 0
		ORDER BY chain_shard ASC, chain_seq ASC, id ASC
	`, orgID)
	if err != nil {
		res.Valid = false
		return res, fmt.Errorf("ops: query audit chain: %w", err)
	}
	defer rows.Close()

	type shardCursor struct {
		expectedSeq  int64
		expectedPrev string
		sawV2        bool
		status       AuditChainShardStatus
	}
	cursors := make(map[int16]*shardCursor)

	for rows.Next() {
		var (
			id           int64
			createdAtUTC string
			rowOrgID     string
			spaceID      string
			actorType    string
			actorID      string
			action       string
			targetType   string
			targetID     string
			impactText   string
			detailText   string
			ipHost       string
			chainShard   int16
			chainSeq     int64
			prevHash     string
			entryHash    string
		)
		if err := rows.Scan(
			&id, &createdAtUTC, &rowOrgID, &spaceID,
			&actorType, &actorID, &action,
			&targetType, &targetID, &impactText, &detailText, &ipHost,
			&chainShard, &chainSeq, &prevHash, &entryHash,
		); err != nil {
			res.Valid = false
			return res, fmt.Errorf("ops: scan audit chain row: %w", err)
		}

		res.CheckedEntries++
		if chainShard < 0 || int(chainShard) >= AuditChainShardCount {
			res.Valid = false
			res.BrokenEntryID = id
			res.BrokenChainShard = chainShard
			res.BrokenChainSeq = chainSeq
			res.BrokenReason = fmt.Sprintf("invalid chain_shard=%d at id=%d", chainShard, id)
			return res, nil
		}

		cur, ok := cursors[chainShard]
		if !ok {
			cur = &shardCursor{
				expectedSeq:  1,
				expectedPrev: AuditChainGenesisHash,
				status:       AuditChainShardStatus{ChainShard: chainShard},
			}
			cursors[chainShard] = cur
		}

		if chainSeq != cur.expectedSeq {
			res.Valid = false
			res.BrokenEntryID = id
			res.BrokenChainShard = chainShard
			res.BrokenChainSeq = chainSeq
			res.BrokenReason = fmt.Sprintf("sequence gap or duplicate on shard %d: got chain_seq=%d, want %d", chainShard, chainSeq, cur.expectedSeq)
			return res, nil
		}
		if prevHash != cur.expectedPrev {
			res.Valid = false
			res.BrokenEntryID = id
			res.BrokenChainShard = chainShard
			res.BrokenChainSeq = chainSeq
			res.BrokenReason = fmt.Sprintf("prev_hash mismatch on shard %d at chain_seq=%d", chainShard, chainSeq)
			return res, nil
		}

		wantV2 := computeAuditEntryHashV2(
			chainShard, chainSeq, prevHash, id, createdAtUTC, rowOrgID, spaceID,
			actorType, actorID, action, targetType, targetID, impactText, detailText, ipHost,
		)
		switch {
		case entryHash == wantV2:
			cur.sawV2 = true
			cur.status.V2Entries++
		case chainShard == 0 && !cur.sawV2:
			wantV1 := computeAuditEntryHashV1(
				chainSeq, prevHash, id, createdAtUTC, rowOrgID, spaceID,
				actorType, actorID, action, targetType, targetID, impactText, detailText, ipHost,
			)
			if entryHash != wantV1 {
				res.Valid = false
				res.BrokenEntryID = id
				res.BrokenChainShard = chainShard
				res.BrokenChainSeq = chainSeq
				res.BrokenReason = fmt.Sprintf("entry_hash mismatch (row payload tampered) at id=%d shard=%d chain_seq=%d", id, chainShard, chainSeq)
				return res, nil
			}
			cur.status.V1Entries++
		default:
			res.Valid = false
			res.BrokenEntryID = id
			res.BrokenChainShard = chainShard
			res.BrokenChainSeq = chainSeq
			res.BrokenReason = fmt.Sprintf("entry_hash mismatch (row payload tampered) at id=%d shard=%d chain_seq=%d", id, chainShard, chainSeq)
			return res, nil
		}

		cur.status.LastChainSeq = chainSeq
		cur.status.LastEntryHash = entryHash
		cur.expectedSeq = chainSeq + 1
		cur.expectedPrev = entryHash
	}
	if err := rows.Err(); err != nil {
		res.Valid = false
		return res, fmt.Errorf("ops: iterate audit chain: %w", err)
	}

	// Verify 1:1 parity against audit_log_chain_heads across all shards.
	headRows, err := pool.Query(ctx, `
		SELECT chain_shard, last_seq, last_entry_hash
		FROM audit_log_chain_heads
		WHERE org_id = $1::uuid
		ORDER BY chain_shard ASC
	`, orgID)
	if err != nil {
		res.Valid = false
		return res, fmt.Errorf("ops: query audit chain heads: %w", err)
	}
	defer headRows.Close()

	type headRow struct {
		seq  int64
		hash string
	}
	dbHeads := make(map[int16]headRow)
	for headRows.Next() {
		var (
			shard int16
			seq   int64
			hash  string
		)
		if err := headRows.Scan(&shard, &seq, &hash); err != nil {
			res.Valid = false
			return res, fmt.Errorf("ops: scan audit chain head: %w", err)
		}
		dbHeads[shard] = headRow{seq: seq, hash: hash}
	}
	if err := headRows.Err(); err != nil {
		res.Valid = false
		return res, fmt.Errorf("ops: iterate audit chain heads: %w", err)
	}

	// Check every DB head matches observed audit_logs tip (detects tail truncation / total deletion).
	headShards := make([]int16, 0, len(dbHeads))
	for s := range dbHeads {
		headShards = append(headShards, s)
	}
	sort.Slice(headShards, func(i, j int) bool { return headShards[i] < headShards[j] })
	for _, shard := range headShards {
		h := dbHeads[shard]
		cur, ok := cursors[shard]
		actualSeq := int64(0)
		actualHash := ""
		if ok {
			actualSeq = cur.status.LastChainSeq
			actualHash = cur.status.LastEntryHash
		}
		if h.seq != actualSeq || h.hash != actualHash {
			res.Valid = false
			res.BrokenChainShard = shard
			res.BrokenChainSeq = h.seq
			res.BrokenReason = fmt.Sprintf("chain head mismatch (tail truncated) on shard %d: head_seq=%d actual_seq=%d", shard, h.seq, actualSeq)
			return res, nil
		}
	}

	// Check every non-empty observed shard has a persisted chain head.
	observedShards := make([]int16, 0, len(cursors))
	for s := range cursors {
		observedShards = append(observedShards, s)
	}
	sort.Slice(observedShards, func(i, j int) bool { return observedShards[i] < observedShards[j] })

	shardMap := make(map[int16]AuditChainShardStatus, len(observedShards))
	shardList := make([]AuditChainShardStatus, 0, len(observedShards))
	for _, shard := range observedShards {
		if _, ok := dbHeads[shard]; !ok {
			res.Valid = false
			res.BrokenChainShard = shard
			res.BrokenChainSeq = cursors[shard].status.LastChainSeq
			res.BrokenReason = fmt.Sprintf("missing audit_log_chain_heads record for non-empty chain on shard %d", shard)
			return res, nil
		}
		st := cursors[shard].status
		shardMap[shard] = st
		shardList = append(shardList, st)
	}

	res.ActiveShards = len(shardList)
	res.Shards = shardList
	if len(shardList) > 0 {
		res.MerkleRoot = ComputeAuditMerkleRoot(shardMap)
		res.LastChainSeq = res.CheckedEntries
		if len(shardList) == 1 {
			res.LastEntryHash = shardList[0].LastEntryHash
		} else {
			res.LastEntryHash = res.MerkleRoot
		}
	}
	return res, nil
}

// AnchorAuditMerkleEpoch snapshots all active shard heads for orgID into a deterministic
// 16-leaf Merkle root in audit_merkle_epochs. If the org has no chained entries or its
// current root matches the latest persisted epoch, no duplicate row is inserted and the
// latest epoch (or zero-value epoch when empty) is returned.
func AnchorAuditMerkleEpoch(ctx context.Context, pool *pgxpool.Pool, orgID string) (AuditMerkleEpoch, error) {
	orgID = strings.TrimSpace(orgID)
	if pool == nil {
		return AuditMerkleEpoch{}, ErrDatabaseRequired
	}
	if _, err := uuid.Parse(orgID); err != nil {
		return AuditMerkleEpoch{}, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}

	tx, err := pool.Begin(ctx)
	if err != nil {
		return AuditMerkleEpoch{}, fmt.Errorf("ops: begin merkle epoch tx: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtextextended('fdbase_audit_merkle:' || $1, 0))`, orgID); err != nil {
		return AuditMerkleEpoch{}, fmt.Errorf("ops: lock merkle epoch: %w", err)
	}

	rows, err := tx.Query(ctx, `
		SELECT chain_shard, last_seq, last_entry_hash
		FROM audit_log_chain_heads
		WHERE org_id = $1::uuid
		ORDER BY chain_shard ASC
	`, orgID)
	if err != nil {
		return AuditMerkleEpoch{}, fmt.Errorf("ops: query shard heads for merkle epoch: %w", err)
	}

	headsByShard := make(map[int16]AuditChainShardStatus)
	headsJSONMap := make(map[string]AuditChainShardStatus)
	var totalEntries int64
	for rows.Next() {
		var st AuditChainShardStatus
		if err := rows.Scan(&st.ChainShard, &st.LastChainSeq, &st.LastEntryHash); err != nil {
			rows.Close()
			return AuditMerkleEpoch{}, fmt.Errorf("ops: scan shard head for merkle epoch: %w", err)
		}
		headsByShard[st.ChainShard] = st
		headsJSONMap[strconv.Itoa(int(st.ChainShard))] = st
		totalEntries += st.LastChainSeq
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return AuditMerkleEpoch{}, fmt.Errorf("ops: iterate shard heads for merkle epoch: %w", err)
	}
	rows.Close()

	if totalEntries == 0 {
		return AuditMerkleEpoch{OrgID: orgID, ShardHeads: headsJSONMap}, nil
	}

	merkleRoot := ComputeAuditMerkleRoot(headsByShard)

	var (
		latest        AuditMerkleEpoch
		latestRawJSON []byte
	)
	latestErr := tx.QueryRow(ctx, `
		SELECT id, org_id::text, epoch_seq, merkle_root, shard_heads, total_entries, created_at
		FROM audit_merkle_epochs
		WHERE org_id = $1::uuid
		ORDER BY epoch_seq DESC
		LIMIT 1
	`, orgID).Scan(&latest.ID, &latest.OrgID, &latest.EpochSeq, &latest.MerkleRoot, &latestRawJSON, &latest.TotalEntries, &latest.CreatedAt)
	if latestErr != nil && !errors.Is(latestErr, pgx.ErrNoRows) {
		return AuditMerkleEpoch{}, fmt.Errorf("ops: query latest merkle epoch: %w", latestErr)
	}
	if latestErr == nil && latest.MerkleRoot == merkleRoot && latest.TotalEntries == totalEntries {
		_ = json.Unmarshal(latestRawJSON, &latest.ShardHeads)
		return latest, nil
	}

	nextSeq := int64(1)
	if latestErr == nil {
		nextSeq = latest.EpochSeq + 1
	}

	headsBytes, err := json.Marshal(headsJSONMap)
	if err != nil {
		return AuditMerkleEpoch{}, fmt.Errorf("ops: marshal merkle shard heads: %w", err)
	}

	var inserted AuditMerkleEpoch
	if err := tx.QueryRow(ctx, `
		INSERT INTO audit_merkle_epochs (org_id, epoch_seq, merkle_root, shard_heads, total_entries)
		VALUES ($1::uuid, $2, $3, $4::jsonb, $5)
		RETURNING id, org_id::text, epoch_seq, merkle_root, total_entries, created_at
	`, orgID, nextSeq, merkleRoot, string(headsBytes), totalEntries).Scan(
		&inserted.ID, &inserted.OrgID, &inserted.EpochSeq, &inserted.MerkleRoot, &inserted.TotalEntries, &inserted.CreatedAt,
	); err != nil {
		return AuditMerkleEpoch{}, fmt.Errorf("ops: insert audit_merkle_epochs: %w", err)
	}
	inserted.ShardHeads = headsJSONMap

	if err := tx.Commit(ctx); err != nil {
		return AuditMerkleEpoch{}, fmt.Errorf("ops: commit merkle epoch tx: %w", err)
	}
	return inserted, nil
}

// AnchorAllOrgAuditMerkleEpochs checkpoints every organization with active audit shard heads.
func AnchorAllOrgAuditMerkleEpochs(ctx context.Context, pool *pgxpool.Pool) (int, error) {
	if pool == nil {
		return 0, ErrDatabaseRequired
	}
	rows, err := pool.Query(ctx, `SELECT DISTINCT org_id::text FROM audit_log_chain_heads`)
	if err != nil {
		return 0, fmt.Errorf("ops: list orgs for merkle epoch anchor: %w", err)
	}
	var orgIDs []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return 0, err
		}
		orgIDs = append(orgIDs, id)
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return 0, err
	}
	rows.Close()

	anchored := 0
	for _, orgID := range orgIDs {
		ep, err := AnchorAuditMerkleEpoch(ctx, pool, orgID)
		if err != nil {
			return anchored, err
		}
		if ep.EpochSeq > 0 {
			anchored++
		}
	}
	return anchored, nil
}

// StartAuditMerkleEpochLoop launches a periodic background Merkle epoch checkpoint goroutine
// (defaulting to 5s when interval <= 0) and returns a synchronous stop callback.
func StartAuditMerkleEpochLoop(ctx context.Context, pool *pgxpool.Pool, interval time.Duration) func() {
	if pool == nil {
		return func() {}
	}
	if interval <= 0 {
		interval = DefaultAuditMerkleEpochInterval
	}
	loopCtx, cancel := context.WithCancel(ctx)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		ticker := time.NewTicker(interval)
		defer ticker.Stop()
		for {
			select {
			case <-loopCtx.Done():
				return
			case <-ticker.C:
				tickCtx, tickCancel := context.WithTimeout(loopCtx, interval)
				if _, err := AnchorAllOrgAuditMerkleEpochs(tickCtx, pool); err != nil && loopCtx.Err() == nil {
					slog.Warn("ops: periodic audit merkle epoch anchor failed", "error", RedactSensitiveText(err.Error()))
				}
				tickCancel()
			}
		}
	}()
	var once sync.Once
	return func() {
		once.Do(func() {
			cancel()
			wg.Wait()
		})
	}
}

// VerifyAuditMerkleEpochs validates persisted audit_merkle_epochs rows for orgID:
// sequential epoch_seq numbering, recomputed 16-leaf Merkle root parity, monotonic
// per-shard progress, and cross-check of the latest epoch's shard tips against live audit_logs.
func VerifyAuditMerkleEpochs(ctx context.Context, pool *pgxpool.Pool, orgID string) (AuditMerkleEpochVerification, error) {
	orgID = strings.TrimSpace(orgID)
	res := AuditMerkleEpochVerification{OrgID: orgID, Valid: true}
	if pool == nil {
		res.Valid = false
		return res, ErrDatabaseRequired
	}
	if _, err := uuid.Parse(orgID); err != nil {
		res.Valid = false
		return res, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
	}

	rows, err := pool.Query(ctx, `
		SELECT epoch_seq, merkle_root, shard_heads, total_entries
		FROM audit_merkle_epochs
		WHERE org_id = $1::uuid
		ORDER BY epoch_seq ASC
	`, orgID)
	if err != nil {
		res.Valid = false
		return res, fmt.Errorf("ops: query audit_merkle_epochs: %w", err)
	}
	defer rows.Close()

	expectedEpoch := int64(1)
	prevShardSeqs := make(map[int16]int64)
	var latestHeads map[int16]AuditChainShardStatus

	for rows.Next() {
		var (
			epochSeq     int64
			merkleRoot   string
			rawHeads     []byte
			totalEntries int64
		)
		if err := rows.Scan(&epochSeq, &merkleRoot, &rawHeads, &totalEntries); err != nil {
			res.Valid = false
			return res, fmt.Errorf("ops: scan audit_merkle_epochs: %w", err)
		}
		res.CheckedEpochs++
		if epochSeq != expectedEpoch {
			res.Valid = false
			res.BrokenEpochSeq = epochSeq
			res.BrokenReason = fmt.Sprintf("epoch sequence gap: got %d, want %d", epochSeq, expectedEpoch)
			return res, nil
		}

		parsedStr := make(map[string]AuditChainShardStatus)
		if err := json.Unmarshal(rawHeads, &parsedStr); err != nil {
			res.Valid = false
			res.BrokenEpochSeq = epochSeq
			res.BrokenReason = fmt.Sprintf("invalid shard_heads json at epoch %d", epochSeq)
			return res, nil
		}
		byShard := make(map[int16]AuditChainShardStatus, len(parsedStr))
		var sumSeq int64
		for k, st := range parsedStr {
			n, convErr := strconv.Atoi(k)
			if convErr != nil || n < 0 || n >= AuditChainShardCount || int16(n) != st.ChainShard {
				res.Valid = false
				res.BrokenEpochSeq = epochSeq
				res.BrokenReason = fmt.Sprintf("invalid shard key %q at epoch %d", k, epochSeq)
				return res, nil
			}
			if st.LastChainSeq < prevShardSeqs[st.ChainShard] {
				res.Valid = false
				res.BrokenEpochSeq = epochSeq
				res.BrokenReason = fmt.Sprintf("shard %d regressed from %d to %d at epoch %d", st.ChainShard, prevShardSeqs[st.ChainShard], st.LastChainSeq, epochSeq)
				return res, nil
			}
			byShard[st.ChainShard] = st
			prevShardSeqs[st.ChainShard] = st.LastChainSeq
			sumSeq += st.LastChainSeq
		}
		if sumSeq != totalEntries {
			res.Valid = false
			res.BrokenEpochSeq = epochSeq
			res.BrokenReason = fmt.Sprintf("total_entries mismatch at epoch %d: stored=%d computed=%d", epochSeq, totalEntries, sumSeq)
			return res, nil
		}
		wantRoot := ComputeAuditMerkleRoot(byShard)
		if merkleRoot != wantRoot {
			res.Valid = false
			res.BrokenEpochSeq = epochSeq
			res.BrokenReason = fmt.Sprintf("merkle_root mismatch at epoch %d", epochSeq)
			return res, nil
		}

		res.LastEpochSeq = epochSeq
		res.LastMerkleRoot = merkleRoot
		latestHeads = byShard
		expectedEpoch = epochSeq + 1
	}
	if err := rows.Err(); err != nil {
		res.Valid = false
		return res, fmt.Errorf("ops: iterate audit_merkle_epochs: %w", err)
	}

	// Cross-check latest anchored shard tips against live audit_logs entries so deleting both
	// audit_logs AND audit_log_chain_heads is still detected by the Merkle epoch anchor.
	for shard, st := range latestHeads {
		var actualHash string
		err := pool.QueryRow(ctx, `
			SELECT entry_hash
			FROM audit_logs
			WHERE org_id = $1::uuid AND chain_shard = $2 AND chain_seq = $3
			LIMIT 1
		`, orgID, shard, st.LastChainSeq).Scan(&actualHash)
		if err != nil {
			if errors.Is(err, pgx.ErrNoRows) {
				res.Valid = false
				res.BrokenEpochSeq = res.LastEpochSeq
				res.BrokenReason = fmt.Sprintf("anchored entry missing from audit_logs for shard %d seq %d", shard, st.LastChainSeq)
				return res, nil
			}
			res.Valid = false
			return res, fmt.Errorf("ops: cross-check merkle epoch against audit_logs: %w", err)
		}
		if actualHash != st.LastEntryHash {
			res.Valid = false
			res.BrokenEpochSeq = res.LastEpochSeq
			res.BrokenReason = fmt.Sprintf("anchored entry_hash mismatch on shard %d seq %d", shard, st.LastChainSeq)
			return res, nil
		}
	}

	return res, nil
}
