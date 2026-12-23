package kb

import (
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/db"
)

// Type aliases forwarding to platform/db so VFS and sibling modules stay decoupled.
type (
	CloudFileRow      = db.CloudFileRow
	CloudFileInsert   = db.CloudFileInsert
	CloudFileUpdate   = db.CloudFileUpdate
	CloudStorageEntry = db.CloudStorageEntry
	CloudFileWriter   = db.CloudFileWriter
	PGCloudFileWriter = db.PGCloudFileWriter
)

// NewPGCloudFileWriter constructs a CloudFileWriter backed by pool.
func NewPGCloudFileWriter(pool *pgxpool.Pool) *PGCloudFileWriter {
	return db.NewPGCloudFileWriter(pool)
}
