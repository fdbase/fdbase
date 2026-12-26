package ops

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	backupManifestFileName = "backup-manifest.json"
	backupArchiveFormat    = "fdbase-backup/v1"

	// BackupModePgDump indicates a full PostgreSQL pg_dump archive containing schema and row data.
	BackupModePgDump = "pg_dump"
	// BackupModeLogicalSnapshot indicates a metadata-only snapshot (schema & row counts; no row data).
	BackupModeLogicalSnapshot = "logical_snapshot"
	// BackupModeExternalPITR indicates PostgreSQL row backups are managed by an external PITR system
	// (e.g. Pigsty pgBackRest / CloudNativePG) declared via ExternalDBBackup=true.
	BackupModeExternalPITR = "external_pitr"

	backupModePgDump       = BackupModePgDump
	backupModeLogical      = BackupModeLogicalSnapshot
	backupModeExternalPITR = BackupModeExternalPITR
	maxBackupLabelLen      = 120
	maxManifestEntryBytes  = 16 << 20 // 16 MiB
)

var (
	backupIDRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
)

// BackupConfig configures BackupManager.
type BackupConfig struct {
	// DataDir is the FDBase data root; backups are stored strictly inside <DataDir>/backups.
	DataDir string
	// Pool is the PostgreSQL 17 pool used for metadata inspection, logical snapshots, and dry-run restore checks.
	Pool *pgxpool.Pool
	// DirectDSN is an optional direct PostgreSQL DSN used when pg_dump is available.
	DirectDSN string
	// PgDumpBin optionally overrides the pg_dump binary name/path (default "pg_dump").
	PgDumpBin string
	// KeepLastN sets the default retention count when BackupOptions.KeepLastN <= 0 (0 = keep all).
	KeepLastN int
	// ExternalDBBackup declares that PostgreSQL backups are managed externally (e.g. Pigsty pgBackRest
	// or CloudNativePG PITR). When true, RequireFullDump requests may succeed in external_pitr mode
	// without a local pg_dump binary.
	ExternalDBBackup bool
	// VaultKeyID records the active Vault PrimaryKeyID() fingerprint (master_key_kid) in backup manifests
	// and enforces key-fingerprint parity during VerifyBackup, DryRunRestore, and RestoreBackup.
	VaultKeyID string
	// Now optionally overrides time.Now for deterministic testing.
	Now func() time.Time
}

// BackupOptions configures a single CreateBackup invocation.
type BackupOptions struct {
	Label     string `json:"label,omitempty"`
	KeepLastN int    `json:"keep_last_n,omitempty"`
	// RequireFullDump enforces a hard gate preventing silent fallback to metadata-only
	// logical_snapshot (used by upgrade preflight). Requires either a successful pg_dump
	// or an explicit external PITR declaration (ExternalDBBackup).
	RequireFullDump bool `json:"require_full_dump,omitempty"`
	// ExternalDBBackup overrides BackupConfig.ExternalDBBackup for this invocation when true.
	ExternalDBBackup bool `json:"external_db_backup,omitempty"`
}

// BackupRecord stores metadata for one backup archive inside backup-manifest.json.
type BackupRecord struct {
	ID             string    `json:"id"`
	Filename       string    `json:"filename"`
	Format         string    `json:"format"`
	Mode           string    `json:"mode"`
	Label          string    `json:"label,omitempty"`
	SHA256         string    `json:"sha256"`
	SizeBytes      int64     `json:"size_bytes"`
	TableCount     int       `json:"table_count"`
	PGVersion      string    `json:"pg_version,omitempty"`
	PGMajorVersion int       `json:"pg_major_version,omitempty"`
	DatabaseName   string    `json:"database_name,omitempty"`
	MasterKeyKID   string    `json:"master_key_kid,omitempty"`
	CreatedAt      time.Time `json:"created_at"`
}

// IsFullBackup reports whether this backup record satisfies upgrade preflight safety
// (either a real pg_dump archive or an attested external_pitr snapshot, never logical_snapshot).
func (r BackupRecord) IsFullBackup() bool {
	return r.Mode == BackupModePgDump || r.Mode == BackupModeExternalPITR
}

// BackupVerifyResult reports on-disk SHA-256 and archive integrity verification for a backup.
type BackupVerifyResult struct {
	ID             string    `json:"id"`
	Valid          bool      `json:"valid"`
	SHA256Match    bool      `json:"sha256_match"`
	MasterKeyKID   string    `json:"master_key_kid,omitempty"`
	MasterKeyMatch *bool     `json:"master_key_match,omitempty"`
	SizeBytes      int64     `json:"size_bytes"`
	TableCount     int       `json:"table_count"`
	CheckedAt      time.Time `json:"checked_at"`
	Error          string    `json:"error,omitempty"`
}

// BackupDryRunReport describes a non-destructive restore preflight analysis.
type BackupDryRunReport struct {
	ID              string    `json:"id"`
	Compatible      bool      `json:"compatible"`
	Format          string    `json:"format"`
	Mode            string    `json:"mode"`
	MasterKeyKID    string    `json:"master_key_kid,omitempty"`
	BackupPGMajor   int       `json:"backup_pg_major"`
	TargetPGMajor   int       `json:"target_pg_major"`
	TableCount      int       `json:"table_count"`
	TablesToRestore []string  `json:"tables_to_restore"`
	ExistingTables  []string  `json:"existing_tables"`
	MissingInTarget []string  `json:"missing_in_target"`
	Warnings        []string  `json:"warnings"`
	MasterKeyNotice string    `json:"master_key_notice"`
	CheckedAt       time.Time `json:"checked_at"`
	Error           string    `json:"error,omitempty"`
}

// backupIndexFile models the persistent <DataDir>/backups/backup-manifest.json index.
type backupIndexFile struct {
	Version   string         `json:"version"`
	UpdatedAt time.Time      `json:"updated_at"`
	Backups   []BackupRecord `json:"backups"`
}

type backupColumnMeta struct {
	Name                string `json:"name"`
	DataType            string `json:"data_type"`
	Nullable            bool   `json:"nullable"`
	Default             string `json:"default,omitempty"`
	Sensitive           bool   `json:"sensitive,omitempty"`
	CiphertextPreserved bool   `json:"ciphertext_preserved,omitempty"`
}

type backupTableSnapshot struct {
	Schema         string             `json:"schema"`
	Name           string             `json:"name"`
	RowCount       int64              `json:"row_count"`
	HasEncrypted   bool               `json:"has_encrypted_columns"`
	Columns        []backupColumnMeta `json:"columns"`
	IndexNames     []string           `json:"index_names"`
	ConstraintRows int                `json:"constraint_count"`
}

type backupArchiveManifest struct {
	Format               string                `json:"format"`
	BackupID             string                `json:"backup_id"`
	Mode                 string                `json:"mode"`
	Label                string                `json:"label,omitempty"`
	CreatedAt            time.Time             `json:"created_at"`
	PGVersion            string                `json:"pg_version"`
	PGMajorVersion       int                   `json:"pg_major_version"`
	DatabaseName         string                `json:"database_name"`
	MasterKeyKID         string                `json:"master_key_kid,omitempty"`
	MasterKeyExcluded    bool                  `json:"master_key_excluded"`
	EncryptedColsKeptRaw bool                  `json:"encrypted_columns_preserved_as_ciphertext"`
	DataDirFileCount     int                   `json:"datadir_file_count,omitempty"`
	CASBlobCount         int                   `json:"cas_blob_count,omitempty"`
	SchemaMigrations     []string              `json:"schema_migrations"`
	Tables               []backupTableSnapshot `json:"tables"`
}

// BackupManager manages PostgreSQL 17 backups, SHA-256 verification, retention pruning,
// and non-destructive restore dry-runs under <DataDir>/backups.
// It never reads or exports <DataDir>/.master.key and never decrypts Vault-encrypted columns.
type BackupManager struct {
	dataDir          string
	backupDir        string
	pool             *pgxpool.Pool
	directDSN        string
	pgDumpBin        string
	keepLastN        int
	externalDBBackup bool
	vaultKeyID       string
	now              func() time.Time

	mu sync.Mutex
}

// NewBackupManager initializes a BackupManager rooted at filepath.Join(cfg.DataDir, "backups").
func NewBackupManager(cfg BackupConfig) (*BackupManager, error) {
	dataDir := strings.TrimSpace(cfg.DataDir)
	if dataDir == "" {
		return nil, fmt.Errorf("%w: data_dir is required", ErrInvalidInput)
	}
	absDataDir, err := filepath.Abs(dataDir)
	if err != nil {
		return nil, fmt.Errorf("ops/backup: resolve data_dir: %w", err)
	}
	backupDir := filepath.Join(absDataDir, "backups")
	if err := os.MkdirAll(backupDir, 0o700); err != nil {
		return nil, fmt.Errorf("ops/backup: create backup directory: %w", err)
	}

	pgDumpBin := strings.TrimSpace(cfg.PgDumpBin)
	if pgDumpBin == "" {
		pgDumpBin = "pg_dump"
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	keepN := cfg.KeepLastN
	if keepN < 0 {
		keepN = 0
	}

	return &BackupManager{
		dataDir:          absDataDir,
		backupDir:        backupDir,
		pool:             cfg.Pool,
		directDSN:        strings.TrimSpace(cfg.DirectDSN),
		pgDumpBin:        pgDumpBin,
		keepLastN:        keepN,
		externalDBBackup: cfg.ExternalDBBackup,
		vaultKeyID:       strings.TrimSpace(cfg.VaultKeyID),
		now:              nowFn,
	}, nil
}

// ExternalDBBackup reports whether external PostgreSQL PITR backup management was declared.
func (m *BackupManager) ExternalDBBackup() bool {
	if m == nil {
		return false
	}
	return m.externalDBBackup
}

// CanCreateFullDump performs a read-only check of whether CreateBackup with RequireFullDump=true
// can currently satisfy the hard backup gate (either via local pg_dump + DirectDSN or external PITR).
func (m *BackupManager) CanCreateFullDump() (bool, string) {
	if m == nil {
		return false, "backup manager is nil"
	}
	if m.directDSN != "" {
		if resolvedBin, err := exec.LookPath(m.pgDumpBin); err == nil && resolvedBin != "" {
			return true, BackupModePgDump
		}
	}
	if m.externalDBBackup {
		return true, BackupModeExternalPITR
	}
	if m.directDSN == "" {
		return false, "FDBASE_DATABASE_DIRECT_URL is not configured and FDBASE_EXTERNAL_DB_BACKUP is not enabled"
	}
	return false, fmt.Sprintf("%q binary not found in PATH and FDBASE_EXTERNAL_DB_BACKUP is not enabled", m.pgDumpBin)
}

// BackupDir returns the absolute path to <DataDir>/backups.
func (m *BackupManager) BackupDir() string {
	if m == nil {
		return ""
	}
	return m.backupDir
}

// CreateBackup creates a new gzip-compressed tar backup archive in <DataDir>/backups,
// records its SHA-256 checksum and size in backup-manifest.json, and enforces KeepLastN retention.
func (m *BackupManager) CreateBackup(ctx context.Context, opts BackupOptions) (BackupRecord, error) {
	if m == nil {
		return BackupRecord{}, fmt.Errorf("%w: backup manager is nil", ErrInvalidInput)
	}

	now := m.now().UTC()
	backupID, err := generateBackupID(now)
	if err != nil {
		return BackupRecord{}, fmt.Errorf("ops/backup: generate id: %w", err)
	}
	label := sanitizeBackupLabel(opts.Label)
	filename := backupID + ".tar.gz"
	archivePath, err := m.resolveSafeFile(filename)
	if err != nil {
		return BackupRecord{}, err
	}

	// Collect PG metadata and non-secret table structure/row-counts (encrypted columns stay ciphertext).
	manifest := backupArchiveManifest{
		Format:               backupArchiveFormat,
		BackupID:             backupID,
		Mode:                 backupModeLogical,
		Label:                label,
		CreatedAt:            now,
		MasterKeyKID:         m.vaultKeyID,
		MasterKeyExcluded:    true,
		EncryptedColsKeptRaw: true,
		SchemaMigrations:     make([]string, 0),
		Tables:               make([]backupTableSnapshot, 0),
	}

	if m.pool != nil {
		if err := m.populateLogicalSnapshot(ctx, &manifest); err != nil {
			return BackupRecord{}, err
		}
	}

	// Prefer pg_dump when DirectDSN is configured and pg_dump binary is available on the host.
	// When opts.RequireFullDump is true, NEVER fall back silently to metadata-only logical_snapshot:
	// either pg_dump must succeed, or external PITR backup must be explicitly declared.
	externalDeclared := opts.ExternalDBBackup || m.externalDBBackup
	var dumpTempPath string
	var pgDumpErr error
	var pgDumpMissingReason string

	if m.directDSN == "" {
		pgDumpMissingReason = "FDBASE_DATABASE_DIRECT_URL is not configured"
	} else if resolvedBin, lookErr := exec.LookPath(m.pgDumpBin); lookErr != nil || resolvedBin == "" {
		pgDumpMissingReason = fmt.Sprintf("%q binary not found in PATH (%v)", m.pgDumpBin, lookErr)
	} else {
		tmpDump, dumpErr := m.runPgDumpToTemp(ctx, resolvedBin)
		if dumpErr == nil {
			dumpTempPath = tmpDump
			manifest.Mode = backupModePgDump
			defer func() { _ = os.Remove(dumpTempPath) }()
		} else {
			pgDumpErr = dumpErr
		}
	}

	if opts.RequireFullDump && manifest.Mode != backupModePgDump {
		if externalDeclared && pgDumpErr == nil {
			manifest.Mode = backupModeExternalPITR
		} else if pgDumpErr != nil {
			return BackupRecord{}, fmt.Errorf(
				"%w: %v (logical_snapshot is rejected when require_full_dump=true; verify PostgreSQL 17 pg_dump connectivity or declare FDBASE_EXTERNAL_DB_BACKUP=true if backups are managed externally)",
				ErrFullDumpRequired, pgDumpErr,
			)
		} else {
			return BackupRecord{}, fmt.Errorf(
				"%w: %s (metadata-only logical_snapshot cannot restore row data and is rejected when require_full_dump=true; install postgresql-client-17 and configure FDBASE_DATABASE_DIRECT_URL, or declare FDBASE_EXTERNAL_DB_BACKUP=true for external PITR)",
				ErrFullDumpRequired, pgDumpMissingReason,
			)
		}
	}

	// Write .tar.gz atomically while computing streaming SHA-256 and exact byte size.
	shaHex, sizeBytes, err := m.writeArchiveAtomic(archivePath, manifest, dumpTempPath)
	if err != nil {
		return BackupRecord{}, err
	}

	record := BackupRecord{
		ID:             backupID,
		Filename:       filename,
		Format:         backupArchiveFormat,
		Mode:           manifest.Mode,
		Label:          label,
		SHA256:         shaHex,
		SizeBytes:      sizeBytes,
		TableCount:     len(manifest.Tables),
		PGVersion:      manifest.PGVersion,
		PGMajorVersion: manifest.PGMajorVersion,
		DatabaseName:   manifest.DatabaseName,
		MasterKeyKID:   manifest.MasterKeyKID,
		CreatedAt:      now,
	}

	keepN := opts.KeepLastN
	if keepN <= 0 {
		keepN = m.keepLastN
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	index, err := m.loadIndexLocked()
	if err != nil {
		return BackupRecord{}, err
	}
	index.Backups = append(index.Backups, record)
	sortBackupsNewestFirst(index.Backups)

	if keepN > 0 && len(index.Backups) > keepN {
		toDelete := index.Backups[keepN:]
		index.Backups = append([]BackupRecord(nil), index.Backups[:keepN]...)
		for _, old := range toDelete {
			_ = m.removeSafeFile(old.Filename)
		}
	}

	index.Version = backupArchiveFormat
	index.UpdatedAt = now
	if err := m.saveIndexLocked(index); err != nil {
		return BackupRecord{}, err
	}

	return record, nil
}

// ListBackups returns all indexed backup records sorted newest first.
// Always returns a non-nil slice.
func (m *BackupManager) ListBackups(ctx context.Context) ([]BackupRecord, error) {
	if m == nil {
		return []BackupRecord{}, fmt.Errorf("%w: backup manager is nil", ErrInvalidInput)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	index, err := m.loadIndexLocked()
	if err != nil {
		return nil, err
	}
	out := make([]BackupRecord, len(index.Backups))
	copy(out, index.Backups)
	sortBackupsNewestFirst(out)
	return out, nil
}

// DeleteBackup removes a backup archive and its manifest entry safely.
func (m *BackupManager) DeleteBackup(ctx context.Context, backupID string) error {
	if m == nil {
		return fmt.Errorf("%w: backup manager is nil", ErrInvalidInput)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := validateBackupID(backupID); err != nil {
		return err
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	index, err := m.loadIndexLocked()
	if err != nil {
		return err
	}
	foundIdx := -1
	for i, b := range index.Backups {
		if b.ID == backupID {
			foundIdx = i
			break
		}
	}
	if foundIdx < 0 {
		return ErrNotFound
	}
	target := index.Backups[foundIdx]
	if rmErr := m.removeSafeFile(target.Filename); rmErr != nil && !errors.Is(rmErr, os.ErrNotExist) {
		return fmt.Errorf("ops/backup: remove archive: %w", rmErr)
	}
	index.Backups = append(index.Backups[:foundIdx], index.Backups[foundIdx+1:]...)
	index.UpdatedAt = m.now().UTC()
	return m.saveIndexLocked(index)
}

// VerifyBackup streams the on-disk archive to recompute its SHA-256 digest, validates gzip/tar
// integrity across all entries, verifies manifest.json format, and confirms no .master.key exists.
func (m *BackupManager) VerifyBackup(ctx context.Context, backupID string) (BackupVerifyResult, error) {
	if m == nil {
		return BackupVerifyResult{}, fmt.Errorf("%w: backup manager is nil", ErrInvalidInput)
	}
	if err := ctx.Err(); err != nil {
		return BackupVerifyResult{}, err
	}
	if err := validateBackupID(backupID); err != nil {
		return BackupVerifyResult{}, err
	}

	record, err := m.findRecord(backupID)
	if err != nil {
		return BackupVerifyResult{}, err
	}

	checkedAt := m.now().UTC()
	res := BackupVerifyResult{
		ID:        record.ID,
		CheckedAt: checkedAt,
	}

	f, _, err := m.openSafeFile(record.Filename)
	if err != nil {
		res.Error = fmt.Sprintf("open backup archive: %v", err)
		return res, nil
	}
	defer f.Close()

	// Pass 1: streaming SHA-256 and exact byte count.
	hasher := sha256.New()
	written, err := io.Copy(hasher, f)
	if err != nil {
		res.Error = fmt.Sprintf("hash backup archive: %v", err)
		return res, nil
	}
	res.SizeBytes = written
	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	res.SHA256Match = strings.EqualFold(actualSHA, record.SHA256)

	if !res.SHA256Match {
		res.Error = fmt.Sprintf("sha256 mismatch: expected %s, got %s", record.SHA256, actualSHA)
		return res, nil
	}
	if record.SizeBytes > 0 && written != record.SizeBytes {
		res.Error = fmt.Sprintf("size mismatch: expected %d bytes, got %d", record.SizeBytes, written)
		return res, nil
	}

	// Pass 2: full gzip + tar structural integrity scan and manifest inspection.
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		res.Error = fmt.Sprintf("rewind backup archive: %v", err)
		return res, nil
	}
	manifest, scanErr := inspectArchiveTarGz(f)
	if scanErr != nil {
		res.Error = scanErr.Error()
		return res, nil
	}

	res.MasterKeyKID = manifest.MasterKeyKID
	if m.vaultKeyID != "" && manifest.MasterKeyKID != "" {
		matched := m.vaultKeyID == manifest.MasterKeyKID
		res.MasterKeyMatch = &matched
		if !matched {
			res.Error = fmt.Sprintf("%s: backup requires key %q, active vault has %q", ErrMasterKeyMismatch.Error(), manifest.MasterKeyKID, m.vaultKeyID)
			return res, nil
		}
	}

	res.TableCount = len(manifest.Tables)
	res.Valid = true
	return res, nil
}

// DryRunRestore performs a strictly read-only restore preflight check:
// validates archive integrity & manifest format, compares PostgreSQL major version compatibility,
// and computes which tables would be restored vs. already present in the live database.
func (m *BackupManager) DryRunRestore(ctx context.Context, backupID string) (BackupDryRunReport, error) {
	if m == nil {
		return BackupDryRunReport{}, fmt.Errorf("%w: backup manager is nil", ErrInvalidInput)
	}
	if err := ctx.Err(); err != nil {
		return BackupDryRunReport{}, err
	}
	if err := validateBackupID(backupID); err != nil {
		return BackupDryRunReport{}, err
	}

	checkedAt := m.now().UTC()
	report := BackupDryRunReport{
		ID:              backupID,
		TablesToRestore: make([]string, 0),
		ExistingTables:  make([]string, 0),
		MissingInTarget: make([]string, 0),
		Warnings:        make([]string, 0),
		MasterKeyNotice: "Backup excludes .master.key; ensure the matching FDBASE_MASTER_KEY is mounted before restoring encrypted secrets.",
		CheckedAt:       checkedAt,
	}

	verifyRes, err := m.VerifyBackup(ctx, backupID)
	if err != nil {
		return BackupDryRunReport{}, err
	}
	if !verifyRes.Valid {
		report.Compatible = false
		report.Error = verifyRes.Error
		report.Warnings = append(report.Warnings, "backup integrity verification failed: "+verifyRes.Error)
		return report, nil
	}

	record, err := m.findRecord(backupID)
	if err != nil {
		return BackupDryRunReport{}, err
	}
	f, _, err := m.openSafeFile(record.Filename)
	if err != nil {
		return BackupDryRunReport{}, fmt.Errorf("ops/backup: open archive: %w", err)
	}
	defer f.Close()

	manifest, err := inspectArchiveTarGz(f)
	if err != nil {
		report.Compatible = false
		report.Error = err.Error()
		return report, nil
	}

	report.Format = manifest.Format
	report.Mode = manifest.Mode
	report.MasterKeyKID = manifest.MasterKeyKID
	report.BackupPGMajor = manifest.PGMajorVersion
	report.TableCount = len(manifest.Tables)

	for _, tbl := range manifest.Tables {
		report.TablesToRestore = append(report.TablesToRestore, tbl.Name)
	}
	sort.Strings(report.TablesToRestore)

	compatible := manifest.Format == backupArchiveFormat
	if !compatible {
		report.Warnings = append(report.Warnings, fmt.Sprintf("unsupported backup format %q", manifest.Format))
	}
	if manifest.Mode == backupModeLogical {
		report.Warnings = append(report.Warnings, "backup was captured via logical_snapshot (schema & row counts); full row data restore requires pg_dump mode")
	} else if manifest.Mode == backupModeExternalPITR {
		report.Warnings = append(report.Warnings, "backup was recorded under external_pitr mode (schema metadata snapshot only); restore full row data via your external PostgreSQL PITR / pgBackRest system")
	}

	if m.pool != nil {
		var versionNumStr string
		if err := m.pool.QueryRow(ctx, `SHOW server_version_num`).Scan(&versionNumStr); err == nil {
			if vNum, convErr := strconv.Atoi(strings.TrimSpace(versionNumStr)); convErr == nil {
				report.TargetPGMajor = vNum / 10000
			}
		}

		if report.BackupPGMajor > 0 && report.TargetPGMajor > 0 {
			if report.BackupPGMajor > report.TargetPGMajor {
				compatible = false
				report.Warnings = append(report.Warnings, fmt.Sprintf("cannot downgrade PostgreSQL major version from %d to %d", report.BackupPGMajor, report.TargetPGMajor))
			} else if report.BackupPGMajor < report.TargetPGMajor {
				report.Warnings = append(report.Warnings, fmt.Sprintf("backup PG major %d is older than target PG major %d; review schema compatibility", report.BackupPGMajor, report.TargetPGMajor))
			}
		}

		existingSet := make(map[string]struct{})
		rows, qErr := m.pool.Query(ctx, `
			SELECT table_schema, table_name
			FROM information_schema.tables
			WHERE (table_schema = 'public' OR table_schema LIKE 'app\_%' ESCAPE '\')
			  AND table_type = 'BASE TABLE'
		`)
		if qErr == nil {
			for rows.Next() {
				var schema, name string
				if err := rows.Scan(&schema, &name); err == nil {
					existingSet[canonicalBackupTableName(schema, name)] = struct{}{}
				}
			}
			rows.Close()
		}

		for _, tbl := range report.TablesToRestore {
			if _, ok := existingSet[tbl]; ok {
				report.ExistingTables = append(report.ExistingTables, tbl)
			} else {
				report.MissingInTarget = append(report.MissingInTarget, tbl)
			}
		}
	} else {
		report.Warnings = append(report.Warnings, "no live database pool configured; skipped target PG compatibility comparison")
	}

	report.Compatible = compatible
	return report, nil
}

func (m *BackupManager) populateLogicalSnapshot(ctx context.Context, manifest *backupArchiveManifest) error {
	var versionStr, versionNumStr, dbName string
	if err := m.pool.QueryRow(ctx, `SELECT version(), current_setting('server_version_num'), current_database()`).Scan(&versionStr, &versionNumStr, &dbName); err != nil {
		return fmt.Errorf("ops/backup: query pg version: %w", err)
	}
	manifest.PGVersion = versionStr
	manifest.DatabaseName = dbName
	if vNum, err := strconv.Atoi(strings.TrimSpace(versionNumStr)); err == nil {
		manifest.PGMajorVersion = vNum / 10000
	}

	// Best-effort capture of applied migrations if schema_migrations exists.
	migRows, migErr := m.pool.Query(ctx, `
		SELECT version::text
		FROM schema_migrations
		ORDER BY version ASC
	`)
	if migErr == nil {
		for migRows.Next() {
			var ver string
			if err := migRows.Scan(&ver); err == nil {
				manifest.SchemaMigrations = append(manifest.SchemaMigrations, ver)
			}
		}
		migRows.Close()
	}

	type schemaTableRef struct {
		schema string
		table  string
	}
	tblRows, err := m.pool.Query(ctx, `
		SELECT table_schema, table_name
		FROM information_schema.tables
		WHERE (table_schema = 'public' OR table_schema LIKE 'app\_%' ESCAPE '\')
		  AND table_type = 'BASE TABLE'
		ORDER BY (table_schema = 'public') DESC, table_schema ASC, table_name ASC
	`)
	if err != nil {
		return fmt.Errorf("ops/backup: list tables: %w", err)
	}
	var tableRefs []schemaTableRef
	for tblRows.Next() {
		var ref schemaTableRef
		if err := tblRows.Scan(&ref.schema, &ref.table); err != nil {
			tblRows.Close()
			return fmt.Errorf("ops/backup: scan table name: %w", err)
		}
		tableRefs = append(tableRefs, ref)
	}
	tblRows.Close()
	if err := tblRows.Err(); err != nil {
		return fmt.Errorf("ops/backup: iterate tables: %w", err)
	}

	// Fetch columns in one query across public + app_% schemas.
	colsByTable := make(map[string][]backupColumnMeta, len(tableRefs))
	colRows, err := m.pool.Query(ctx, `
		SELECT table_schema, table_name, column_name, data_type, is_nullable, COALESCE(column_default, '')
		FROM information_schema.columns
		WHERE table_schema = 'public' OR table_schema LIKE 'app\_%' ESCAPE '\'
		ORDER BY table_schema ASC, table_name ASC, ordinal_position ASC
	`)
	if err != nil {
		return fmt.Errorf("ops/backup: query columns: %w", err)
	}
	for colRows.Next() {
		var schema, tbl, col, dtype, nullable, defVal string
		if err := colRows.Scan(&schema, &tbl, &col, &dtype, &nullable, &defVal); err != nil {
			colRows.Close()
			return fmt.Errorf("ops/backup: scan column: %w", err)
		}
		key := schema + "." + tbl
		enc := isEncryptedColumnName(col)
		sens := enc || isSensitiveColumnName(col)
		colsByTable[key] = append(colsByTable[key], backupColumnMeta{
			Name:                col,
			DataType:            dtype,
			Nullable:            strings.EqualFold(nullable, "YES"),
			Default:             defVal,
			Sensitive:           sens,
			CiphertextPreserved: enc,
		})
	}
	colRows.Close()

	// Fetch indexes in one query across public + app_% schemas.
	idxByTable := make(map[string][]string, len(tableRefs))
	idxRows, idxErr := m.pool.Query(ctx, `
		SELECT schemaname, tablename, indexname
		FROM pg_indexes
		WHERE schemaname = 'public' OR schemaname LIKE 'app\_%' ESCAPE '\'
		ORDER BY schemaname ASC, tablename ASC, indexname ASC
	`)
	if idxErr == nil {
		for idxRows.Next() {
			var schema, tbl, idx string
			if err := idxRows.Scan(&schema, &tbl, &idx); err == nil {
				key := schema + "." + tbl
				idxByTable[key] = append(idxByTable[key], idx)
			}
		}
		idxRows.Close()
	}

	// Fetch constraint counts in one query across public + app_% schemas.
	conCounts := make(map[string]int, len(tableRefs))
	conRows, conErr := m.pool.Query(ctx, `
		SELECT table_schema, table_name, count(*)::int
		FROM information_schema.table_constraints
		WHERE table_schema = 'public' OR table_schema LIKE 'app\_%' ESCAPE '\'
		GROUP BY table_schema, table_name
	`)
	if conErr == nil {
		for conRows.Next() {
			var schema, tbl string
			var cnt int
			if err := conRows.Scan(&schema, &tbl, &cnt); err == nil {
				conCounts[schema+"."+tbl] = cnt
			}
		}
		conRows.Close()
	}

	for _, ref := range tableRefs {
		key := ref.schema + "." + ref.table
		displayName := canonicalBackupTableName(ref.schema, ref.table)
		var rowCount int64
		countSQL := fmt.Sprintf(`SELECT count(*) FROM %s.%s`, quotePGIdent(ref.schema), quotePGIdent(ref.table))
		if err := m.pool.QueryRow(ctx, countSQL).Scan(&rowCount); err != nil {
			return fmt.Errorf("ops/backup: count rows in %s: %w", displayName, err)
		}
		cols := colsByTable[key]
		if cols == nil {
			cols = make([]backupColumnMeta, 0)
		}
		hasEnc := false
		for _, c := range cols {
			if c.CiphertextPreserved {
				hasEnc = true
				break
			}
		}
		idxs := idxByTable[key]
		if idxs == nil {
			idxs = make([]string, 0)
		}
		manifest.Tables = append(manifest.Tables, backupTableSnapshot{
			Schema:         ref.schema,
			Name:           displayName,
			RowCount:       rowCount,
			HasEncrypted:   hasEnc,
			Columns:        cols,
			IndexNames:     idxs,
			ConstraintRows: conCounts[key],
		})
	}
	return nil
}

func (m *BackupManager) runPgDumpToTemp(ctx context.Context, binPath string) (string, error) {
	tmpFile, err := os.CreateTemp(m.backupDir, ".pgdump-*.sql.tmp")
	if err != nil {
		return "", fmt.Errorf("ops/backup: create temp pg_dump file: %w", err)
	}
	tmpPath := tmpFile.Name()
	if err := os.Chmod(tmpPath, 0o600); err != nil {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
		return "", fmt.Errorf("ops/backup: chmod temp pg_dump file: %w", err)
	}

	cmd, cleanupCreds, err := buildPgDumpCommand(ctx, binPath, m.backupDir, m.directDSN)
	if err != nil {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
		return "", err
	}
	defer cleanupCreds()

	var stderr bytes.Buffer
	cmd.Stdout = tmpFile
	cmd.Stderr = &stderr

	runErr := cmd.Run()
	closeErr := tmpFile.Close()
	if runErr != nil {
		_ = os.Remove(tmpPath)
		return "", fmt.Errorf("ops/backup: pg_dump failed: %s", RedactSensitiveText(strings.TrimSpace(stderr.String())))
	}
	if closeErr != nil {
		_ = os.Remove(tmpPath)
		return "", fmt.Errorf("ops/backup: close pg_dump output: %w", closeErr)
	}
	return tmpPath, nil
}

// buildPgDumpCommand constructs a pg_dump exec.Cmd with ZERO passwords or DSN credentials
// in argv (/proc/<pid>/cmdline). Credentials are scrubbed from the DSN, placed in a 0600
// ephemeral PGPASSFILE (or scrubbed PGPASSWORD env when the password contains newlines),
// and all unrelated control-plane secrets (FDBASE_*, DATABASE_*) are excluded from cmd.Env.
func buildPgDumpCommand(ctx context.Context, binPath, scratchDir, directDSN string) (*exec.Cmd, func(), error) {
	safeConn, user, password, err := scrubPgDSNForEnv(directDSN)
	if err != nil {
		return nil, func() {}, fmt.Errorf("ops/backup: parse direct dsn for pg_dump: %w", err)
	}

	env := make([]string, 0, 12)
	for _, k := range []string{"PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ", "SSL_CERT_FILE", "SSL_CERT_DIR"} {
		if v, ok := os.LookupEnv(k); ok {
			env = append(env, k+"="+v)
		}
	}
	if safeConn != "" {
		env = append(env, "PGDATABASE="+safeConn)
	}
	if user != "" {
		env = append(env, "PGUSER="+user)
	}

	var cleanupOnce sync.Once
	cleanup := func() {}
	if password != "" {
		if !strings.ContainsAny(password, "\r\n") {
			passFile, createErr := os.CreateTemp(scratchDir, ".pgpass-*")
			if createErr != nil {
				return nil, func() {}, fmt.Errorf("ops/backup: create ephemeral pgpass file: %w", createErr)
			}
			passPath := passFile.Name()
			if chmodErr := passFile.Chmod(0o600); chmodErr != nil {
				_ = passFile.Close()
				_ = os.Remove(passPath)
				return nil, func() {}, fmt.Errorf("ops/backup: chmod pgpass file: %w", chmodErr)
			}
			line := "*:*:*:*:" + escapePgPassField(password) + "\n"
			if _, wErr := passFile.WriteString(line); wErr != nil {
				_ = passFile.Close()
				_ = os.Remove(passPath)
				return nil, func() {}, fmt.Errorf("ops/backup: write pgpass file: %w", wErr)
			}
			if closeErr := passFile.Close(); closeErr != nil {
				_ = os.Remove(passPath)
				return nil, func() {}, fmt.Errorf("ops/backup: close pgpass file: %w", closeErr)
			}
			if chmodErr := os.Chmod(passPath, 0o600); chmodErr != nil {
				_ = os.Remove(passPath)
				return nil, func() {}, fmt.Errorf("ops/backup: enforce 0600 on pgpass file: %w", chmodErr)
			}
			env = append(env, "PGPASSFILE="+passPath)
			cleanup = func() {
				cleanupOnce.Do(func() {
					_ = os.Remove(passPath)
				})
			}
		} else {
			env = append(env, "PGPASSWORD="+password)
		}
	}

	cmd := exec.CommandContext(ctx, binPath,
		"--format=plain",
		"--no-owner",
		"--no-privileges",
	)
	cmd.Env = env
	return cmd, cleanup, nil
}

func escapePgPassField(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `:`, `\:`)
	return s
}

func scrubPgDSNForEnv(rawDSN string) (safeConn, user, password string, err error) {
	trimmed := strings.TrimSpace(rawDSN)
	if trimmed == "" {
		return "", "", "", errors.New("empty direct DSN")
	}
	lower := strings.ToLower(trimmed)
	if strings.HasPrefix(lower, "postgres://") || strings.HasPrefix(lower, "postgresql://") {
		u, parseErr := url.Parse(trimmed)
		if parseErr != nil {
			return "", "", "", parseErr
		}
		if u.User != nil {
			user = u.User.Username()
			if pw, hasPW := u.User.Password(); hasPW {
				password = pw
			}
			u.User = nil
		}
		q := u.Query()
		for k, vals := range q {
			if strings.EqualFold(k, "password") {
				if password == "" && len(vals) > 0 {
					password = vals[0]
				}
				q.Del(k)
			} else if strings.EqualFold(k, "user") {
				if user == "" && len(vals) > 0 {
					user = vals[0]
				}
				q.Del(k)
			}
		}
		u.RawQuery = q.Encode()
		return u.String(), user, password, nil
	}

	// Keyword/value libpq connection string (e.g. host=127.0.0.1 user=fdbase password=secret dbname=fdbase).
	pairs := parseLibpqKeyValues(trimmed)
	kept := make([]string, 0, len(pairs))
	for _, kv := range pairs {
		switch strings.ToLower(kv.key) {
		case "password":
			password = kv.val
		case "user":
			user = kv.val
		default:
			if strings.ContainsAny(kv.val, " \t\n\r'\\") || kv.val == "" {
				escaped := strings.ReplaceAll(kv.val, `\`, `\\`)
				escaped = strings.ReplaceAll(escaped, `'`, `\'`)
				kept = append(kept, kv.key+"='"+escaped+"'")
			} else {
				kept = append(kept, kv.key+"="+kv.val)
			}
		}
	}
	return strings.Join(kept, " "), user, password, nil
}

type libpqKV struct {
	key string
	val string
}

func parseLibpqKeyValues(s string) []libpqKV {
	var out []libpqKV
	i := 0
	n := len(s)
	for i < n {
		for i < n && (s[i] == ' ' || s[i] == '\t' || s[i] == '\n' || s[i] == '\r') {
			i++
		}
		if i >= n {
			break
		}
		kStart := i
		for i < n && s[i] != '=' && s[i] != ' ' && s[i] != '\t' {
			i++
		}
		key := s[kStart:i]
		for i < n && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		if i >= n || s[i] != '=' {
			break
		}
		i++ // skip '='
		for i < n && (s[i] == ' ' || s[i] == '\t') {
			i++
		}
		var val strings.Builder
		if i < n && s[i] == '\'' {
			i++
			for i < n && s[i] != '\'' {
				if s[i] == '\\' && i+1 < n {
					i++
				}
				val.WriteByte(s[i])
				i++
			}
			if i < n && s[i] == '\'' {
				i++
			}
		} else {
			for i < n && s[i] != ' ' && s[i] != '\t' && s[i] != '\n' && s[i] != '\r' {
				if s[i] == '\\' && i+1 < n {
					i++
				}
				val.WriteByte(s[i])
				i++
			}
		}
		out = append(out, libpqKV{key: key, val: val.String()})
	}
	return out
}

func (m *BackupManager) writeArchiveAtomic(destPath string, manifest backupArchiveManifest, dumpTempPath string) (string, int64, error) {
	tmpFile, err := os.CreateTemp(m.backupDir, ".bkp-*.tar.gz.tmp")
	if err != nil {
		return "", 0, fmt.Errorf("ops/backup: create temp archive: %w", err)
	}
	tmpPath := tmpFile.Name()
	cleanup := func() {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
	}
	_ = os.Chmod(tmpPath, 0o600)

	hasher := sha256.New()
	counter := &countingWriter{}
	mw := io.MultiWriter(tmpFile, hasher, counter)

	gzw, err := gzip.NewWriterLevel(mw, gzip.DefaultCompression)
	if err != nil {
		cleanup()
		return "", 0, fmt.Errorf("ops/backup: init gzip writer: %w", err)
	}
	tw := tar.NewWriter(gzw)

	casManifest, casErr := collectLocalCASManifest(m.dataDir, manifest.CreatedAt)
	if casErr == nil {
		manifest.CASBlobCount = casManifest.TotalBlobs
	}

	manifestBytes, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		cleanup()
		return "", 0, fmt.Errorf("ops/backup: marshal manifest: %w", err)
	}
	manifestBytes = append(manifestBytes, '\n')

	if err := writeTarBytes(tw, "manifest.json", manifestBytes, manifest.CreatedAt); err != nil {
		cleanup()
		return "", 0, fmt.Errorf("ops/backup: write manifest.json: %w", err)
	}

	// Write BlobStore CAS inventory entry (always present for disaster-recovery verification).
	casBytes, err := json.MarshalIndent(casManifest, "", "  ")
	if err == nil {
		casBytes = append(casBytes, '\n')
		if wErr := writeTarBytes(tw, backupCASManifestEntry, casBytes, manifest.CreatedAt); wErr != nil {
			cleanup()
			return "", 0, fmt.Errorf("ops/backup: write %s: %w", backupCASManifestEntry, wErr)
		}
	}

	// Archive non-secret <DataDir> state subdirectories (strictly excluding .master.key & backups/).
	if _, dErr := archiveDataDirState(tw, m.dataDir, manifest.CreatedAt); dErr != nil {
		cleanup()
		return "", 0, fmt.Errorf("ops/backup: archive datadir state: %w", dErr)
	}

	// Write logical schema snapshot entry (always present for deterministic inspection).
	schemaBytes, err := json.MarshalIndent(map[string]any{
		"format":           manifest.Format,
		"database_name":    manifest.DatabaseName,
		"pg_version":       manifest.PGVersion,
		"pg_major_version": manifest.PGMajorVersion,
		"tables":           manifest.Tables,
	}, "", "  ")
	if err != nil {
		cleanup()
		return "", 0, fmt.Errorf("ops/backup: marshal schema snapshot: %w", err)
	}
	schemaBytes = append(schemaBytes, '\n')
	if err := writeTarBytes(tw, "schema_snapshot.json", schemaBytes, manifest.CreatedAt); err != nil {
		cleanup()
		return "", 0, fmt.Errorf("ops/backup: write schema_snapshot.json: %w", err)
	}

	if dumpTempPath != "" {
		if err := writeTarFile(tw, "dump.sql", dumpTempPath, manifest.CreatedAt); err != nil {
			cleanup()
			return "", 0, fmt.Errorf("ops/backup: write dump.sql: %w", err)
		}
	}

	if err := tw.Close(); err != nil {
		cleanup()
		return "", 0, fmt.Errorf("ops/backup: finalize tar: %w", err)
	}
	if err := gzw.Close(); err != nil {
		cleanup()
		return "", 0, fmt.Errorf("ops/backup: finalize gzip: %w", err)
	}
	if err := tmpFile.Sync(); err != nil {
		cleanup()
		return "", 0, fmt.Errorf("ops/backup: sync archive: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return "", 0, fmt.Errorf("ops/backup: close archive: %w", err)
	}
	if err := os.Rename(tmpPath, destPath); err != nil {
		_ = os.Remove(tmpPath)
		return "", 0, fmt.Errorf("ops/backup: publish archive: %w", err)
	}
	_ = os.Chmod(destPath, 0o600)

	return hex.EncodeToString(hasher.Sum(nil)), counter.n, nil
}

func writeTarBytes(tw *tar.Writer, name string, data []byte, modTime time.Time) error {
	hdr := &tar.Header{
		Name:    name,
		Mode:    0o600,
		Size:    int64(len(data)),
		ModTime: modTime,
	}
	if err := tw.WriteHeader(hdr); err != nil {
		return err
	}
	_, err := tw.Write(data)
	return err
}

func writeTarFile(tw *tar.Writer, tarName, srcPath string, modTime time.Time) error {
	info, err := os.Stat(srcPath)
	if err != nil {
		return err
	}
	f, err := os.Open(srcPath)
	if err != nil {
		return err
	}
	defer f.Close()

	hdr := &tar.Header{
		Name:    tarName,
		Mode:    0o600,
		Size:    info.Size(),
		ModTime: modTime,
	}
	if err := tw.WriteHeader(hdr); err != nil {
		return err
	}
	_, err = io.Copy(tw, f)
	return err
}

func inspectArchiveTarGz(r io.Reader) (backupArchiveManifest, error) {
	gzr, err := gzip.NewReader(r)
	if err != nil {
		return backupArchiveManifest{}, fmt.Errorf("corrupt gzip stream: %w", err)
	}
	defer gzr.Close()

	tr := tar.NewReader(gzr)
	var (
		foundManifest bool
		manifest      backupArchiveManifest
	)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return backupArchiveManifest{}, fmt.Errorf("corrupt tar stream: %w", err)
		}
		cleanName := filepath.ToSlash(hdr.Name)
		if strings.Contains(cleanName, "..") || strings.HasPrefix(cleanName, "/") {
			return backupArchiveManifest{}, fmt.Errorf("unsafe archive entry path %q", hdr.Name)
		}
		if strings.Contains(strings.ToLower(cleanName), ".master.key") {
			return backupArchiveManifest{}, errors.New("security violation: backup archive must never contain .master.key")
		}
		if cleanName == "manifest.json" {
			data, readErr := io.ReadAll(io.LimitReader(tr, maxManifestEntryBytes))
			if readErr != nil {
				return backupArchiveManifest{}, fmt.Errorf("read manifest.json: %w", readErr)
			}
			if unmErr := json.Unmarshal(data, &manifest); unmErr != nil {
				return backupArchiveManifest{}, fmt.Errorf("invalid manifest.json: %w", unmErr)
			}
			foundManifest = true
			continue
		}
		// Drain remaining entry bytes to verify full gzip CRC32 integrity.
		if _, copyErr := io.Copy(io.Discard, tr); copyErr != nil {
			return backupArchiveManifest{}, fmt.Errorf("corrupt archive entry %q: %w", hdr.Name, copyErr)
		}
	}
	if err := gzr.Close(); err != nil {
		return backupArchiveManifest{}, fmt.Errorf("gzip trailer verification failed: %w", err)
	}
	if !foundManifest {
		return backupArchiveManifest{}, errors.New("backup archive missing manifest.json")
	}
	if manifest.Format != backupArchiveFormat {
		return backupArchiveManifest{}, fmt.Errorf("unsupported backup format %q", manifest.Format)
	}
	return manifest, nil
}

func (m *BackupManager) findRecord(backupID string) (BackupRecord, error) {
	m.mu.Lock()
	defer m.mu.Unlock()

	index, err := m.loadIndexLocked()
	if err != nil {
		return BackupRecord{}, err
	}
	for _, b := range index.Backups {
		if b.ID == backupID {
			return b, nil
		}
	}
	return BackupRecord{}, ErrNotFound
}

func (m *BackupManager) indexPath() string {
	return filepath.Join(m.backupDir, backupManifestFileName)
}

func (m *BackupManager) loadIndexLocked() (backupIndexFile, error) {
	empty := backupIndexFile{
		Version: backupArchiveFormat,
		Backups: make([]BackupRecord, 0),
	}
	data, err := os.ReadFile(m.indexPath())
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return empty, nil
		}
		return empty, fmt.Errorf("ops/backup: read manifest index: %w", err)
	}
	var idx backupIndexFile
	if err := json.Unmarshal(data, &idx); err != nil {
		return empty, fmt.Errorf("ops/backup: parse manifest index: %w", err)
	}
	if idx.Backups == nil {
		idx.Backups = make([]BackupRecord, 0)
	}
	return idx, nil
}

func (m *BackupManager) saveIndexLocked(idx backupIndexFile) error {
	if idx.Backups == nil {
		idx.Backups = make([]BackupRecord, 0)
	}
	raw, err := json.MarshalIndent(idx, "", "  ")
	if err != nil {
		return fmt.Errorf("ops/backup: marshal manifest index: %w", err)
	}
	raw = append(raw, '\n')

	tmpFile, err := os.CreateTemp(m.backupDir, ".manifest-*.tmp")
	if err != nil {
		return fmt.Errorf("ops/backup: create temp manifest: %w", err)
	}
	tmpPath := tmpFile.Name()
	_ = os.Chmod(tmpPath, 0o600)
	if _, err := tmpFile.Write(raw); err != nil {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
		return fmt.Errorf("ops/backup: write temp manifest: %w", err)
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
		return fmt.Errorf("ops/backup: sync temp manifest: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("ops/backup: close temp manifest: %w", err)
	}
	if err := os.Rename(tmpPath, m.indexPath()); err != nil {
		_ = os.Remove(tmpPath)
		return fmt.Errorf("ops/backup: publish manifest index: %w", err)
	}
	_ = os.Chmod(m.indexPath(), 0o600)
	return nil
}

func (m *BackupManager) validateSafeFilename(filename string) (string, error) {
	name := strings.TrimSpace(filename)
	if name == "" || strings.Contains(name, "..") || strings.ContainsAny(name, `/\`) || strings.ContainsRune(name, 0) {
		return "", fmt.Errorf("%w: unsafe backup filename %q", ErrInvalidInput, filename)
	}
	if strings.EqualFold(name, ".master.key") || strings.EqualFold(name, backupManifestFileName) {
		return "", fmt.Errorf("%w: reserved filename %q", ErrInvalidInput, filename)
	}
	return name, nil
}

func (m *BackupManager) openSafeFile(filename string) (*os.File, os.FileInfo, error) {
	name, err := m.validateSafeFilename(filename)
	if err != nil {
		return nil, nil, err
	}
	root, err := os.OpenRoot(m.backupDir)
	if err != nil {
		return nil, nil, fmt.Errorf("ops/backup: open os.Root: %w", err)
	}
	defer root.Close()

	linfo, err := root.Lstat(name)
	if err != nil {
		return nil, nil, err
	}
	if linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular() {
		return nil, nil, fmt.Errorf("%w: backup archive %q must be a regular non-symlink file", ErrInvalidInput, name)
	}
	f, err := root.Open(name)
	if err != nil {
		return nil, nil, err
	}
	finfo, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	if !finfo.Mode().IsRegular() {
		_ = f.Close()
		return nil, nil, fmt.Errorf("%w: backup archive %q is not a regular file", ErrInvalidInput, name)
	}
	return f, finfo, nil
}

func (m *BackupManager) removeSafeFile(filename string) error {
	name, err := m.validateSafeFilename(filename)
	if err != nil {
		return err
	}
	root, err := os.OpenRoot(m.backupDir)
	if err != nil {
		return err
	}
	defer root.Close()
	return root.Remove(name)
}

func (m *BackupManager) resolveSafeFile(filename string) (string, error) {
	name, err := m.validateSafeFilename(filename)
	if err != nil {
		return "", err
	}
	full := filepath.Join(m.backupDir, name)
	rel, err := filepath.Rel(m.backupDir, full)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", fmt.Errorf("%w: backup path escapes backups directory", ErrInvalidInput)
	}
	return full, nil
}

func validateBackupID(id string) error {
	s := strings.TrimSpace(id)
	if s == "" || strings.Contains(s, "..") || strings.ContainsAny(s, `/\`) || !backupIDRe.MatchString(s) {
		return fmt.Errorf("%w: invalid backup_id %q", ErrInvalidInput, id)
	}
	return nil
}

func generateBackupID(now time.Time) (string, error) {
	buf := make([]byte, 4)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return fmt.Sprintf("bkp_%s_%s", now.UTC().Format("20060102T150405Z"), hex.EncodeToString(buf)), nil
}

func sanitizeBackupLabel(raw string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(raw) {
		if r >= 0x20 && r != 0x7f {
			b.WriteRune(r)
		}
	}
	s := b.String()
	if len(s) > maxBackupLabelLen {
		s = s[:maxBackupLabelLen]
	}
	return s
}

func sortBackupsNewestFirst(items []BackupRecord) {
	sort.SliceStable(items, func(i, j int) bool {
		if items[i].CreatedAt.Equal(items[j].CreatedAt) {
			return items[i].ID > items[j].ID
		}
		return items[i].CreatedAt.After(items[j].CreatedAt)
	})
}

func quotePGIdent(ident string) string {
	return `"` + strings.ReplaceAll(ident, `"`, `""`) + `"`
}

func isEncryptedColumnName(col string) bool {
	c := strings.ToLower(strings.TrimSpace(col))
	return strings.HasSuffix(c, "_enc") || strings.Contains(c, "encrypted") || strings.Contains(c, "ciphertext")
}

func isSensitiveColumnName(col string) bool {
	c := strings.ToLower(strings.TrimSpace(col))
	for _, kw := range []string{"secret", "password", "token_hash", "credentials", "api_key", "private_key"} {
		if strings.Contains(c, kw) {
			return true
		}
	}
	return false
}

type countingWriter struct {
	n int64
}

func (w *countingWriter) Write(p []byte) (int, error) {
	w.n += int64(len(p))
	return len(p), nil
}
