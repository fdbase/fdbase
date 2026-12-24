package contracts

import (
	"context"
	"errors"
	"time"

	"github.com/jackc/pgx/v5"
)

// ErrCloudFileNotFound is returned when a cloud-synchronized file record cannot be located.
var ErrCloudFileNotFound = errors.New("contracts: cloud file not found")

// CloudFileRow represents a cloud-synchronized file record managed by the VFS/KB module.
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

// CloudFileInsert describes a new cloud-synchronized file row.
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

// CloudFileUpdate describes mutable fields for updating a cloud-synchronized file row.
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

// CloudStorageEntry represents a lightweight cloud-synchronized storage listing entry.
type CloudStorageEntry struct {
	ExternalID  string
	ExternalRev string
	RelPath     string
	SizeBytes   int64
	SHA256      string
	MimeType    string
	ModifiedAt  time.Time
}

// CloudFileWriter is the pure L2 SPI contract implemented by Layer 3 `internal/modules/kb`
// and injected into sibling modules (such as `mod-cloud-assets`) via Cordis Scope so
// neither `internal/platform/db` nor `internal/modules/cloudassets` executes SQL against KB tables.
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
