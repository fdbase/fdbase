package db

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// ErrCloudFileNotFound is returned when a cloud-synchronized file record cannot be located.
var ErrCloudFileNotFound = errors.New("db: cloud file not found")

// CloudFileRow represents a cloud-synchronized file record managed in space_files.
type CloudFileRow struct {
	ID             string
	SpaceID        string
	StorageID      string
	RelPath        string
	ExternalID     string
	ExternalRev    string
	SizeBytes      int64
	MimeType       string
	SHA256         string
	SyncState      string
	CacheState     string
	ReplicaState   map[string]any
	UpdatedAt      time.Time
	LastVerifiedAt *time.Time
}

// CloudFileInsert describes a new cloud-synchronized space_files row.
type CloudFileInsert struct {
	ID           string
	SpaceID      string
	StorageID    string
	RelPath      string
	SizeBytes    int64
	MimeType     string
	SHA256       string
	ExternalID   string
	ExternalRev  string
	SyncState    string
	CacheState   string
	ReplicaState []byte
	Timestamp    time.Time
}

// CloudFileUpdate describes mutable fields for updating a cloud-synchronized space_files row.
type CloudFileUpdate struct {
	ID           string
	RelPath      *string
	SizeBytes    *int64
	MimeType     *string
	SHA256       *string
	ExternalRev  *string
	SyncState    string
	ReplicaState []byte
	Timestamp    time.Time
}

// CloudStorageEntry represents a lightweight storage listing entry from space_files.
type CloudStorageEntry struct {
	ExternalID  string
	ExternalRev string
	RelPath     string
	SizeBytes   int64
	SHA256      string
	MimeType    string
	ModifiedAt  time.Time
}

// CloudFileWriter is the clean platform/db boundary so external storage modules
// (such as mod-cloud-assets) never import sibling VFS modules or issue direct SQL against space_files.
type CloudFileWriter interface {
	MarkLocalModified(ctx context.Context, fileID, newSHA256 string, newSizeBytes int64) (bool, error)
	LookupByExternalTx(ctx context.Context, tx pgx.Tx, storeID, externalID string) (CloudFileRow, bool, error)
	LookupByPathTx(ctx context.Context, tx pgx.Tx, spaceID, relPath string) (CloudFileRow, bool, error)
	LookupByIDTx(ctx context.Context, tx pgx.Tx, fileID string) (CloudFileRow, bool, error)
	PathExistsTx(ctx context.Context, tx pgx.Tx, spaceID, relPath string) (bool, error)
	InsertCloudFileTx(ctx context.Context, tx pgx.Tx, in CloudFileInsert) error
	UpdateCloudFileTx(ctx context.Context, tx pgx.Tx, in CloudFileUpdate) error
	SoftDeleteFileTx(ctx context.Context, tx pgx.Tx, fileID string, deletedAt time.Time) error
	MarkConflictedTx(ctx context.Context, tx pgx.Tx, fileID, syncState string, replicaState []byte) error
	AppendCloudFileVersionTx(ctx context.Context, tx pgx.Tx, fileID, sha, extRev string, sizeBytes int64, note string) error
	SumStoreBytesTx(ctx context.Context, tx pgx.Tx, storeID string) (int64, error)
	ListConflictedFiles(ctx context.Context, spaceID, syncState string) ([]CloudFileRow, error)
	ListCloudEntries(ctx context.Context, prefix string, limit int) ([]CloudStorageEntry, error)
	StatCloudEntry(ctx context.Context, externalID string) (*CloudStorageEntry, error)
}

// PGCloudFileWriter is the PostgreSQL 17 implementation of CloudFileWriter.
type PGCloudFileWriter struct {
	pool *pgxpool.Pool
}

// NewPGCloudFileWriter constructs a CloudFileWriter backed by pool.
func NewPGCloudFileWriter(pool *pgxpool.Pool) *PGCloudFileWriter {
	return &PGCloudFileWriter{pool: pool}
}

var _ CloudFileWriter = (*PGCloudFileWriter)(nil)

func (w *PGCloudFileWriter) MarkLocalModified(ctx context.Context, fileID, newSHA256 string, newSizeBytes int64) (bool, error) {
	if w == nil || w.pool == nil {
		return false, nil
	}
	var shaParam any
	if strings.TrimSpace(newSHA256) != "" {
		shaParam = strings.TrimSpace(newSHA256)
	}
	tag, err := w.pool.Exec(ctx, `
		UPDATE space_files
		SET sha256        = COALESCE($2, sha256),
		    size_bytes    = CASE WHEN $3 >= 0 THEN $3 ELSE size_bytes END,
		    replica_state = COALESCE(replica_state, '{}'::jsonb) || '{"local_dirty":true}'::jsonb,
		    updated_at    = now()
		WHERE id = $1::uuid AND deleted_at IS NULL
	`, fileID, shaParam, newSizeBytes)
	if err != nil {
		return false, fmt.Errorf("db: mark local modified: %w", err)
	}
	return tag.RowsAffected() > 0, nil
}

func (w *PGCloudFileWriter) LookupByExternalTx(ctx context.Context, tx pgx.Tx, storeID, externalID string) (CloudFileRow, bool, error) {
	row := tx.QueryRow(ctx, `
		SELECT id::text, space_id::text, COALESCE(storage_id::text, ''), rel_path,
		       COALESCE(external_id, ''), COALESCE(external_rev, ''), size_bytes, mime_type,
		       COALESCE(sha256, ''), sync_state, cache_state, replica_state, updated_at, last_verified_at
		FROM space_files
		WHERE storage_id = $1::uuid AND external_id = $2 AND deleted_at IS NULL
		LIMIT 1
	`, storeID, externalID)
	return scanCloudFileRow(row)
}

func (w *PGCloudFileWriter) LookupByPathTx(ctx context.Context, tx pgx.Tx, spaceID, relPath string) (CloudFileRow, bool, error) {
	row := tx.QueryRow(ctx, `
		SELECT id::text, space_id::text, COALESCE(storage_id::text, ''), rel_path,
		       COALESCE(external_id, ''), COALESCE(external_rev, ''), size_bytes, mime_type,
		       COALESCE(sha256, ''), sync_state, cache_state, replica_state, updated_at, last_verified_at
		FROM space_files
		WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		LIMIT 1
	`, spaceID, relPath)
	return scanCloudFileRow(row)
}

func (w *PGCloudFileWriter) LookupByIDTx(ctx context.Context, tx pgx.Tx, fileID string) (CloudFileRow, bool, error) {
	row := tx.QueryRow(ctx, `
		SELECT id::text, space_id::text, COALESCE(storage_id::text, ''), rel_path,
		       COALESCE(external_id, ''), COALESCE(external_rev, ''), size_bytes, mime_type,
		       COALESCE(sha256, ''), sync_state, cache_state, replica_state, updated_at, last_verified_at
		FROM space_files
		WHERE id = $1::uuid AND deleted_at IS NULL
		LIMIT 1
	`, fileID)
	return scanCloudFileRow(row)
}

func (w *PGCloudFileWriter) PathExistsTx(ctx context.Context, tx pgx.Tx, spaceID, relPath string) (bool, error) {
	var exists bool
	if err := tx.QueryRow(ctx, `
		SELECT EXISTS(
			SELECT 1 FROM space_files
			WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		)
	`, spaceID, relPath).Scan(&exists); err != nil {
		return false, err
	}
	return exists, nil
}

func (w *PGCloudFileWriter) InsertCloudFileTx(ctx context.Context, tx pgx.Tx, in CloudFileInsert) error {
	var extID any
	if strings.TrimSpace(in.ExternalID) != "" {
		extID = strings.TrimSpace(in.ExternalID)
	}
	var sha any
	if strings.TrimSpace(in.SHA256) != "" {
		sha = strings.TrimSpace(in.SHA256)
	}
	_, err := tx.Exec(ctx, `
		INSERT INTO space_files (
			id, space_id, rel_path, size_bytes, mime_type, sha256,
			storage_id, external_id, external_rev, sync_state, cache_state,
			replica_state, updated_at, last_verified_at
		)
		VALUES (
			$1::uuid, $2::uuid, $3, $4, $5, $6,
			$7::uuid, $8, $9, $10, $11,
			$12::jsonb, $13, $13
		)
	`, in.ID, in.SpaceID, in.RelPath, in.SizeBytes, in.MimeType, sha,
		in.StorageID, extID, in.ExternalRev, in.SyncState, in.CacheState, in.ReplicaState, in.Timestamp)
	return err
}

func (w *PGCloudFileWriter) UpdateCloudFileTx(ctx context.Context, tx pgx.Tx, in CloudFileUpdate) error {
	var relPath, mimeType, sha, extRev any
	var sizeBytes any
	if in.RelPath != nil {
		relPath = *in.RelPath
	}
	if in.SizeBytes != nil {
		sizeBytes = *in.SizeBytes
	}
	if in.MimeType != nil {
		mimeType = *in.MimeType
	}
	if in.SHA256 != nil {
		if trimmed := strings.TrimSpace(*in.SHA256); trimmed != "" {
			sha = trimmed
		}
	}
	if in.ExternalRev != nil {
		if trimmed := strings.TrimSpace(*in.ExternalRev); trimmed != "" {
			extRev = trimmed
		}
	}
	_, err := tx.Exec(ctx, `
		UPDATE space_files
		SET rel_path         = COALESCE($2, rel_path),
		    size_bytes       = COALESCE($3, size_bytes),
		    mime_type        = COALESCE($4, mime_type),
		    sha256           = COALESCE($5, sha256),
		    external_rev     = COALESCE($6, external_rev),
		    sync_state       = $7,
		    replica_state    = $8::jsonb,
		    updated_at       = $9,
		    last_verified_at = $9
		WHERE id = $1::uuid
	`, in.ID, relPath, sizeBytes, mimeType, sha, extRev, in.SyncState, in.ReplicaState, in.Timestamp)
	return err
}

func (w *PGCloudFileWriter) SoftDeleteFileTx(ctx context.Context, tx pgx.Tx, fileID string, deletedAt time.Time) error {
	_, err := tx.Exec(ctx, `
		UPDATE space_files
		SET deleted_at = $2, updated_at = $2
		WHERE id = $1::uuid
	`, fileID, deletedAt)
	return err
}

func (w *PGCloudFileWriter) MarkConflictedTx(ctx context.Context, tx pgx.Tx, fileID, syncState string, replicaState []byte) error {
	_, err := tx.Exec(ctx, `
		UPDATE space_files
		SET sync_state    = $2,
		    replica_state = $3::jsonb
		WHERE id = $1::uuid
	`, fileID, syncState, replicaState)
	return err
}

func (w *PGCloudFileWriter) AppendCloudFileVersionTx(ctx context.Context, tx pgx.Tx, fileID, sha, extRev string, sizeBytes int64, note string) error {
	var nextVer int
	if err := tx.QueryRow(ctx, `
		SELECT COALESCE(MAX(version_no), 0) + 1
		FROM space_file_versions
		WHERE file_id = $1::uuid
	`, fileID).Scan(&nextVer); err != nil {
		return fmt.Errorf("db: next file version: %w", err)
	}
	var shaParam, revParam any
	if strings.TrimSpace(sha) != "" {
		shaParam = strings.TrimSpace(sha)
	}
	if strings.TrimSpace(extRev) != "" {
		revParam = strings.TrimSpace(extRev)
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO space_file_versions (file_id, version_no, sha256, external_rev, size_bytes, note)
		VALUES ($1::uuid, $2, $3, $4, $5, $6)
	`, fileID, nextVer, shaParam, revParam, sizeBytes, note); err != nil {
		return fmt.Errorf("db: insert file version: %w", err)
	}
	return nil
}

func (w *PGCloudFileWriter) SumStoreBytesTx(ctx context.Context, tx pgx.Tx, storeID string) (int64, error) {
	var usedBytes int64
	if err := tx.QueryRow(ctx, `
		SELECT COALESCE(SUM(size_bytes), 0)
		FROM space_files
		WHERE storage_id = $1::uuid AND deleted_at IS NULL
	`, storeID).Scan(&usedBytes); err != nil {
		return 0, err
	}
	return usedBytes, nil
}

func (w *PGCloudFileWriter) ListConflictedFiles(ctx context.Context, spaceID, syncState string) ([]CloudFileRow, error) {
	if w == nil || w.pool == nil {
		return []CloudFileRow{}, nil
	}
	rows, err := w.pool.Query(ctx, `
		SELECT id::text, space_id::text, COALESCE(storage_id::text, ''), rel_path,
		       COALESCE(external_id, ''), COALESCE(external_rev, ''), size_bytes, mime_type,
		       COALESCE(sha256, ''), sync_state, cache_state, replica_state, updated_at, last_verified_at
		FROM space_files
		WHERE space_id = $1::uuid
		  AND deleted_at IS NULL
		  AND sync_state = $2
		ORDER BY updated_at DESC, rel_path ASC
	`, spaceID, syncState)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]CloudFileRow, 0)
	for rows.Next() {
		rec, ok, scanErr := scanCloudFileRow(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		if ok {
			out = append(out, rec)
		}
	}
	return out, rows.Err()
}

func (w *PGCloudFileWriter) ListCloudEntries(ctx context.Context, prefix string, limit int) ([]CloudStorageEntry, error) {
	if w == nil || w.pool == nil {
		return []CloudStorageEntry{}, nil
	}
	if limit <= 0 {
		limit = 500
	}
	rows, err := w.pool.Query(ctx, `
		SELECT COALESCE(external_id, id::text), COALESCE(external_rev, ''), rel_path,
		       size_bytes, COALESCE(sha256, ''), mime_type, updated_at
		FROM space_files
		WHERE storage_id IS NOT NULL
		  AND deleted_at IS NULL
		  AND ($1 = '' OR rel_path LIKE $1 || '%')
		ORDER BY rel_path ASC
		LIMIT $2
	`, prefix, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]CloudStorageEntry, 0)
	for rows.Next() {
		var e CloudStorageEntry
		if err := rows.Scan(&e.ExternalID, &e.ExternalRev, &e.RelPath, &e.SizeBytes, &e.SHA256, &e.MimeType, &e.ModifiedAt); err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

func (w *PGCloudFileWriter) StatCloudEntry(ctx context.Context, externalID string) (*CloudStorageEntry, error) {
	if w == nil || w.pool == nil {
		return nil, ErrCloudFileNotFound
	}
	var e CloudStorageEntry
	err := w.pool.QueryRow(ctx, `
		SELECT external_id, COALESCE(external_rev, ''), rel_path,
		       size_bytes, COALESCE(sha256, ''), mime_type, updated_at
		FROM space_files
		WHERE external_id = $1 AND deleted_at IS NULL
		ORDER BY updated_at DESC
		LIMIT 1
	`, externalID).Scan(&e.ExternalID, &e.ExternalRev, &e.RelPath, &e.SizeBytes, &e.SHA256, &e.MimeType, &e.ModifiedAt)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrCloudFileNotFound
		}
		return nil, err
	}
	return &e, nil
}

type cloudRowScanner interface {
	Scan(dest ...any) error
}

func scanCloudFileRow(r cloudRowScanner) (CloudFileRow, bool, error) {
	var f CloudFileRow
	var rawReplica []byte
	err := r.Scan(
		&f.ID,
		&f.SpaceID,
		&f.StorageID,
		&f.RelPath,
		&f.ExternalID,
		&f.ExternalRev,
		&f.SizeBytes,
		&f.MimeType,
		&f.SHA256,
		&f.SyncState,
		&f.CacheState,
		&rawReplica,
		&f.UpdatedAt,
		&f.LastVerifiedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return CloudFileRow{}, false, nil
		}
		return CloudFileRow{}, false, err
	}
	m := make(map[string]any)
	if len(rawReplica) > 0 {
		_ = json.Unmarshal(rawReplica, &m)
	}
	if m == nil {
		m = make(map[string]any)
	}
	f.ReplicaState = m
	return f, true, nil
}
