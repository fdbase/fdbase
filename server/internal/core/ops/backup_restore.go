package ops

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	backupCASManifestEntry  = "blobstore_cas_manifest.json"
	restoreFenceRelFilePath = "runtime/restore-outbound-paused.json"
	maxArchiveFileRestore   = 256 << 20 // 256 MiB per DataDir state file
)

var (
	// ErrMasterKeyMismatch is returned when a backup archive's master_key_kid does not match the active Vault key fingerprint.
	ErrMasterKeyMismatch = errors.New("ops/backup: master_key_kid mismatch with active Vault master key")

	appSchemaIdentRe = regexp.MustCompile(`^app_([a-z0-9_]{1,55})$`)

	// Non-secret <DataDir> subdirectories archived under datadir/<relpath> inside full backups.
	// Strictly excludes .master.key, backups/, blobs/, runtime/, and temp sockets.
	archivedDataDirSubtrees = []string{
		"brand",
		"spaces",
		"git",
		"trusted-esm",
		"apps",
		"skills",
	}
)

// BackupCASItem records a content-addressed blob digest and byte size in blobstore_cas_manifest.json.
type BackupCASItem struct {
	Path      string `json:"path"`
	SHA256    string `json:"sha256"`
	SizeBytes int64  `json:"size_bytes"`
}

// BackupCASManifest inventories local BlobStore CAS objects present under <DataDir>/blobs at backup time.
type BackupCASManifest struct {
	GeneratedAt time.Time       `json:"generated_at"`
	TotalBlobs  int             `json:"total_blobs"`
	TotalBytes  int64           `json:"total_bytes"`
	Entries     []BackupCASItem `json:"entries"`
}

// RestoreOptions configures BackupManager.RestoreBackup.
type RestoreOptions struct {
	Actor                  string `json:"actor,omitempty"`
	PauseOutboundOnRestore bool   `json:"pause_outbound_on_restore,omitempty"`
	ReconcileAppSchemas    bool   `json:"reconcile_app_schemas,omitempty"`
	RestoreDataDirState    bool   `json:"restore_datadir_state,omitempty"`
	PsqlBin                string `json:"-"`
}

// BackupRestoreResult summarizes a completed disaster-recovery restore execution.
type BackupRestoreResult struct {
	ID                     string                   `json:"id"`
	Mode                   string                   `json:"mode"`
	MasterKeyKID           string                   `json:"master_key_kid,omitempty"`
	DatabaseRestored       bool                     `json:"database_restored"`
	DataDirFilesRestored   int                      `json:"datadir_files_restored"`
	OutboundPaused         bool                     `json:"outbound_paused"`
	AppSchemasReconciled   bool                     `json:"app_schemas_reconciled"`
	ReconcileReport        *AppSchemaReconcileReport `json:"reconcile_report,omitempty"`
	RestoredAt             time.Time                `json:"restored_at"`
}

// BackupDrillResult reports a non-destructive end-to-end disaster-recovery drill over a backup archive.
type BackupDrillResult struct {
	ID                string    `json:"id"`
	OK                bool      `json:"ok"`
	Mode              string    `json:"mode"`
	SHA256Verified    bool      `json:"sha256_verified"`
	MasterKeyKID      string    `json:"master_key_kid,omitempty"`
	MasterKeyVerified bool      `json:"master_key_verified"`
	DumpPresent       bool      `json:"dump_present"`
	DumpBytes         int64     `json:"dump_bytes"`
	PublicTables      int       `json:"public_tables"`
	AppSchemaTables   int       `json:"app_schema_tables"`
	DataDirFiles      int       `json:"datadir_files"`
	CASManifestBlobs  int       `json:"cas_manifest_blobs"`
	Warnings          []string  `json:"warnings"`
	CheckedAt         time.Time `json:"checked_at"`
	Error             string    `json:"error,omitempty"`
}

// RestoreOutboundFenceState represents the persistent --pause-outbound-on-restore safety fence.
type RestoreOutboundFenceState struct {
	OutboundPaused bool      `json:"outbound_paused"`
	Reason         string    `json:"reason,omitempty"`
	BackupID       string    `json:"backup_id,omitempty"`
	UpdatedBy      string    `json:"updated_by,omitempty"`
	UpdatedAt      time.Time `json:"updated_at"`
}

// AppSchemaReconcileReport summarizes post-restore app_% schema and role_app_<slug> privilege reconciliation.
type AppSchemaReconcileReport struct {
	ReconciledSchemas []string  `json:"reconciled_schemas"`
	ReconciledRoles   []string  `json:"reconciled_roles"`
	Warnings          []string  `json:"warnings,omitempty"`
	CheckedAt         time.Time `json:"checked_at"`
}

func canonicalBackupTableName(schema, table string) string {
	s := strings.TrimSpace(schema)
	t := strings.TrimSpace(table)
	if s == "" || s == "public" {
		return t
	}
	return s + "." + t
}

func (m *BackupManager) verifyMasterKeyKID(archiveKID string) error {
	expected := strings.TrimSpace(m.vaultKeyID)
	actual := strings.TrimSpace(archiveKID)
	if expected == "" || actual == "" {
		return nil
	}
	if expected != actual {
		return fmt.Errorf("%w: backup requires key %q, active vault has %q", ErrMasterKeyMismatch, actual, expected)
	}
	return nil
}

func collectLocalCASManifest(dataDir string, now time.Time) (BackupCASManifest, error) {
	out := BackupCASManifest{
		GeneratedAt: now.UTC(),
		Entries:     make([]BackupCASItem, 0),
	}
	blobsRoot := filepath.Join(dataDir, "blobs")
	info, err := os.Lstat(blobsRoot)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return out, nil
		}
		return out, err
	}
	if !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return out, nil
	}

	_ = filepath.WalkDir(blobsRoot, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.IsDir() {
			if strings.HasPrefix(d.Name(), ".") {
				return filepath.SkipDir
			}
			return nil
		}
		if !d.Type().IsRegular() || strings.HasPrefix(d.Name(), ".") || strings.HasSuffix(d.Name(), ".tmp") {
			return nil
		}
		fi, statErr := d.Info()
		if statErr != nil {
			return nil
		}
		rel, relErr := filepath.Rel(blobsRoot, path)
		if relErr != nil {
			return nil
		}
		digest := ""
		base := strings.ToLower(filepath.Base(path))
		if len(base) == 64 && isHexDigest(base) {
			digest = base
		} else if f, openErr := os.Open(path); openErr == nil {
			h := sha256.New()
			_, _ = io.Copy(h, f)
			_ = f.Close()
			digest = hex.EncodeToString(h.Sum(nil))
		}
		out.Entries = append(out.Entries, BackupCASItem{
			Path:      filepath.ToSlash(rel),
			SHA256:    digest,
			SizeBytes: fi.Size(),
		})
		out.TotalBlobs++
		out.TotalBytes += fi.Size()
		return nil
	})
	sort.Slice(out.Entries, func(i, j int) bool { return out.Entries[i].Path < out.Entries[j].Path })
	return out, nil
}

func isHexDigest(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return len(s) > 0
}

func archiveDataDirState(tw *tar.Writer, dataDir string, modTime time.Time) (int, error) {
	archived := 0
	for _, sub := range archivedDataDirSubtrees {
		subRoot := filepath.Join(dataDir, sub)
		linfo, err := os.Lstat(subRoot)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			return archived, err
		}
		if !linfo.IsDir() || linfo.Mode()&os.ModeSymlink != 0 {
			continue
		}
		walkErr := filepath.WalkDir(subRoot, func(path string, d fs.DirEntry, wErr error) error {
			if wErr != nil {
				return nil
			}
			nameLower := strings.ToLower(d.Name())
			if nameLower == ".master.key" || strings.HasSuffix(nameLower, ".sock") || strings.HasSuffix(nameLower, ".tmp") {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			if d.Type()&os.ModeSymlink != 0 {
				if d.IsDir() {
					return filepath.SkipDir
				}
				return nil
			}
			if d.IsDir() {
				return nil
			}
			if !d.Type().IsRegular() {
				return nil
			}
			rel, rErr := filepath.Rel(dataDir, path)
			if rErr != nil {
				return rErr
			}
			tarName := "datadir/" + filepath.ToSlash(rel)
			if err := writeTarFile(tw, tarName, path, modTime); err != nil {
				return err
			}
			archived++
			return nil
		})
		if walkErr != nil {
			return archived, walkErr
		}
	}
	return archived, nil
}

// DrillBackup executes a non-destructive end-to-end disaster-recovery verification drill:
// validates archive SHA-256, gzip/tar CRC32, master_key_kid parity, public + app_% table
// inventory, pg_dump SQL payload presence, DataDir state entries, and BlobStore CAS manifest.
func (m *BackupManager) DrillBackup(ctx context.Context, backupID string) (BackupDrillResult, error) {
	if m == nil {
		return BackupDrillResult{}, fmt.Errorf("%w: backup manager is nil", ErrInvalidInput)
	}
	if err := validateBackupID(backupID); err != nil {
		return BackupDrillResult{}, err
	}
	now := m.now().UTC()
	res := BackupDrillResult{
		ID:        backupID,
		Warnings:  make([]string, 0),
		CheckedAt: now,
	}

	vRes, err := m.VerifyBackup(ctx, backupID)
	if err != nil {
		return BackupDrillResult{}, err
	}
	res.SHA256Verified = vRes.SHA256Match
	res.MasterKeyKID = vRes.MasterKeyKID
	if !vRes.Valid {
		res.Error = vRes.Error
		if (vRes.MasterKeyMatch != nil && !*vRes.MasterKeyMatch) || strings.Contains(vRes.Error, ErrMasterKeyMismatch.Error()) {
			return res, fmt.Errorf("%w: %s", ErrMasterKeyMismatch, vRes.Error)
		}
		return res, nil
	}

	record, err := m.findRecord(backupID)
	if err != nil {
		return BackupDrillResult{}, err
	}
	f, _, err := m.openSafeFile(record.Filename)
	if err != nil {
		return BackupDrillResult{}, err
	}
	defer f.Close()

	gzr, err := gzip.NewReader(f)
	if err != nil {
		res.Error = err.Error()
		return res, nil
	}
	defer gzr.Close()

	tr := tar.NewReader(gzr)
	var manifest backupArchiveManifest
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			res.Error = fmt.Sprintf("read archive tar: %v", err)
			return res, nil
		}
		clean := filepath.ToSlash(hdr.Name)
		switch {
		case clean == "manifest.json":
			raw, rErr := io.ReadAll(io.LimitReader(tr, maxManifestEntryBytes))
			if rErr != nil || json.Unmarshal(raw, &manifest) != nil {
				res.Error = "invalid manifest.json during drill"
				return res, nil
			}
		case clean == "dump.sql":
			res.DumpPresent = true
			n, cErr := io.Copy(io.Discard, tr)
			if cErr != nil {
				res.Error = fmt.Sprintf("corrupt dump.sql stream: %v", cErr)
				return res, nil
			}
			res.DumpBytes = n
		case clean == backupCASManifestEntry:
			raw, rErr := io.ReadAll(io.LimitReader(tr, maxManifestEntryBytes))
			if rErr == nil {
				var cas BackupCASManifest
				if json.Unmarshal(raw, &cas) == nil {
					res.CASManifestBlobs = cas.TotalBlobs
				}
			}
		case strings.HasPrefix(clean, "datadir/"):
			res.DataDirFiles++
			if _, cErr := io.Copy(io.Discard, tr); cErr != nil {
				res.Error = fmt.Sprintf("corrupt datadir entry %q: %v", clean, cErr)
				return res, nil
			}
		default:
			_, _ = io.Copy(io.Discard, tr)
		}
	}

	res.Mode = manifest.Mode
	res.MasterKeyKID = manifest.MasterKeyKID
	if err := m.verifyMasterKeyKID(manifest.MasterKeyKID); err != nil {
		res.Error = err.Error()
		return res, err
	}
	res.MasterKeyVerified = strings.TrimSpace(m.vaultKeyID) == "" || strings.TrimSpace(manifest.MasterKeyKID) == "" || manifest.MasterKeyKID == m.vaultKeyID

	for _, tbl := range manifest.Tables {
		if strings.HasPrefix(tbl.Schema, "app_") || strings.HasPrefix(tbl.Name, "app_") {
			res.AppSchemaTables++
		} else {
			res.PublicTables++
		}
	}
	if manifest.Mode == BackupModePgDump && (!res.DumpPresent || res.DumpBytes == 0) {
		res.Error = "pg_dump mode archive is missing non-empty dump.sql"
		return res, nil
	}
	if manifest.Mode != BackupModePgDump {
		res.Warnings = append(res.Warnings, fmt.Sprintf("archive mode is %q; row-level SQL replay requires pg_dump mode", manifest.Mode))
	}

	dryRep, err := m.DryRunRestore(ctx, backupID)
	if err != nil {
		return BackupDrillResult{}, err
	}
	res.Warnings = append(res.Warnings, dryRep.Warnings...)
	if !dryRep.Compatible {
		res.Error = dryRep.Error
		if res.Error == "" {
			res.Error = "dry-run compatibility preflight failed"
		}
		return res, nil
	}

	res.OK = true
	return res, nil
}

// RestoreBackup verifies SHA-256 + master_key_kid compatibility, optionally sets the persistent
// --pause-outbound-on-restore safety fence BEFORE replaying data, replays dump.sql via psql
// (zero credentials in argv), restores archived <DataDir> state files, and optionally reconciles
// app_% schemas and role_app_<slug> grants.
func (m *BackupManager) RestoreBackup(ctx context.Context, backupID string, opts RestoreOptions) (BackupRestoreResult, error) {
	if m == nil {
		return BackupRestoreResult{}, fmt.Errorf("%w: backup manager is nil", ErrInvalidInput)
	}
	if err := validateBackupID(backupID); err != nil {
		return BackupRestoreResult{}, err
	}

	vRes, err := m.VerifyBackup(ctx, backupID)
	if err != nil {
		return BackupRestoreResult{}, err
	}
	if !vRes.Valid {
		if (vRes.MasterKeyMatch != nil && !*vRes.MasterKeyMatch) || strings.Contains(vRes.Error, ErrMasterKeyMismatch.Error()) {
			return BackupRestoreResult{}, fmt.Errorf("%w: %s", ErrMasterKeyMismatch, vRes.Error)
		}
		return BackupRestoreResult{}, fmt.Errorf("%w: backup verification failed: %s", ErrInvalidInput, vRes.Error)
	}

	record, err := m.findRecord(backupID)
	if err != nil {
		return BackupRestoreResult{}, err
	}
	f, _, err := m.openSafeFile(record.Filename)
	if err != nil {
		return BackupRestoreResult{}, err
	}
	defer f.Close()

	manifest, dumpPath, restoredFiles, cleanupDump, err := m.extractRestoreArtifacts(f, opts.RestoreDataDirState)
	if cleanupDump != nil {
		defer cleanupDump()
	}
	if err != nil {
		return BackupRestoreResult{}, err
	}
	if err := m.verifyMasterKeyKID(manifest.MasterKeyKID); err != nil {
		return BackupRestoreResult{}, err
	}

	actor := strings.TrimSpace(opts.Actor)
	if actor == "" {
		actor = "backup-restore"
	}

	// Engage persistent outbound fence BEFORE data replay if requested so background workers
	// cannot emit duplicate webhooks/IM messages while or immediately after restore completes.
	if opts.PauseOutboundOnRestore {
		if err := SetRestoreOutboundFence(ctx, m.pool, m.dataDir, true, backupID, actor); err != nil {
			return BackupRestoreResult{}, err
		}
	}

	out := BackupRestoreResult{
		ID:                   backupID,
		Mode:                 manifest.Mode,
		MasterKeyKID:         manifest.MasterKeyKID,
		DataDirFilesRestored: restoredFiles,
		OutboundPaused:       opts.PauseOutboundOnRestore,
		RestoredAt:           m.now().UTC(),
	}

	if manifest.Mode == BackupModePgDump {
		if dumpPath == "" {
			return BackupRestoreResult{}, fmt.Errorf("%w: pg_dump archive missing dump.sql", ErrInvalidInput)
		}
		if m.directDSN == "" {
			return BackupRestoreResult{}, fmt.Errorf("%w: FDBASE_DATABASE_DIRECT_URL is required to replay pg_dump SQL", ErrInvalidInput)
		}
		psqlName := strings.TrimSpace(opts.PsqlBin)
		if psqlName == "" {
			psqlName = "psql"
		}
		psqlBin, lookErr := exec.LookPath(psqlName)
		if lookErr != nil || psqlBin == "" {
			return BackupRestoreResult{}, fmt.Errorf("ops/backup: psql binary %q not found in PATH: %w", psqlName, lookErr)
		}
		if err := m.replayDumpWithPsql(ctx, psqlBin, dumpPath); err != nil {
			return BackupRestoreResult{}, err
		}
		out.DatabaseRestored = true
		// Re-apply PG outbound fence row after SQL replay in case dump.sql overwrote system_restore_fence.
		if opts.PauseOutboundOnRestore {
			_ = SetRestoreOutboundFence(ctx, m.pool, m.dataDir, true, backupID, actor)
		}
	} else if manifest.Mode == BackupModeLogicalSnapshot {
		return BackupRestoreResult{}, fmt.Errorf("%w: backup %q is metadata-only logical_snapshot and cannot restore row data", ErrFullDumpRequired, backupID)
	}

	if opts.ReconcileAppSchemas && m.pool != nil {
		rep, recErr := ReconcileAppSchemasPG(ctx, m.pool)
		if recErr != nil {
			return BackupRestoreResult{}, recErr
		}
		out.AppSchemasReconciled = true
		out.ReconcileReport = &rep
	}

	return out, nil
}

func (m *BackupManager) extractRestoreArtifacts(r io.Reader, restoreDataDir bool) (backupArchiveManifest, string, int, func(), error) {
	gzr, err := gzip.NewReader(r)
	if err != nil {
		return backupArchiveManifest{}, "", 0, nil, fmt.Errorf("corrupt gzip stream: %w", err)
	}
	defer gzr.Close()

	var (
		manifest      backupArchiveManifest
		foundManifest bool
		dumpTempPath  string
		restoredFiles int
	)
	cleanup := func() {
		if dumpTempPath != "" {
			_ = os.Remove(dumpTempPath)
		}
	}

	tr := tar.NewReader(gzr)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			cleanup()
			return backupArchiveManifest{}, "", 0, nil, fmt.Errorf("corrupt tar stream: %w", err)
		}
		clean := filepath.ToSlash(hdr.Name)
		if strings.Contains(clean, "..") || strings.HasPrefix(clean, "/") || strings.Contains(strings.ToLower(clean), ".master.key") {
			cleanup()
			return backupArchiveManifest{}, "", 0, nil, fmt.Errorf("unsafe archive entry %q", hdr.Name)
		}
		switch {
		case clean == "manifest.json":
			raw, rErr := io.ReadAll(io.LimitReader(tr, maxManifestEntryBytes))
			if rErr != nil || json.Unmarshal(raw, &manifest) != nil {
				cleanup()
				return backupArchiveManifest{}, "", 0, nil, errors.New("invalid manifest.json")
			}
			foundManifest = true
		case clean == "dump.sql":
			tmp, cErr := os.CreateTemp(m.backupDir, ".restore-dump-*.sql.tmp")
			if cErr != nil {
				cleanup()
				return backupArchiveManifest{}, "", 0, nil, cErr
			}
			dumpTempPath = tmp.Name()
			_ = tmp.Chmod(0o600)
			if _, copyErr := io.Copy(tmp, tr); copyErr != nil {
				_ = tmp.Close()
				cleanup()
				return backupArchiveManifest{}, "", 0, nil, copyErr
			}
			_ = tmp.Close()
		case restoreDataDir && strings.HasPrefix(clean, "datadir/"):
			rel := strings.TrimPrefix(clean, "datadir/")
			if err := restoreSafeDataDirEntry(m.dataDir, rel, tr); err != nil {
				cleanup()
				return backupArchiveManifest{}, "", 0, nil, err
			}
			restoredFiles++
		default:
			_, _ = io.Copy(io.Discard, tr)
		}
	}
	if !foundManifest {
		cleanup()
		return backupArchiveManifest{}, "", 0, nil, errors.New("backup archive missing manifest.json")
	}
	return manifest, dumpTempPath, restoredFiles, cleanup, nil
}

func restoreSafeDataDirEntry(dataDir, relSlash string, r io.Reader) error {
	cleanSlash := strings.TrimPrefix(filepath.ToSlash(filepath.Clean(relSlash)), "/")
	if cleanSlash == "" || cleanSlash == "." || strings.Contains(cleanSlash, "..") {
		return fmt.Errorf("%w: invalid datadir restore path %q", ErrInvalidInput, relSlash)
	}
	topSeg, _, _ := strings.Cut(cleanSlash, "/")
	allowed := false
	for _, sub := range archivedDataDirSubtrees {
		if topSeg == sub {
			allowed = true
			break
		}
	}
	if !allowed {
		return fmt.Errorf("%w: datadir subtree %q is not eligible for restore", ErrInvalidInput, topSeg)
	}
	targetPath := filepath.Join(dataDir, filepath.FromSlash(cleanSlash))
	if err := os.MkdirAll(filepath.Dir(targetPath), 0o700); err != nil {
		return err
	}
	tmpFile, err := os.CreateTemp(filepath.Dir(targetPath), ".restore-*")
	if err != nil {
		return err
	}
	tmpPath := tmpFile.Name()
	_ = tmpFile.Chmod(0o600)
	if _, err := io.Copy(tmpFile, io.LimitReader(r, maxArchiveFileRestore)); err != nil {
		_ = tmpFile.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmpFile.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return os.Rename(tmpPath, targetPath)
}

func (m *BackupManager) replayDumpWithPsql(ctx context.Context, psqlBin, dumpPath string) error {
	baseCmd, cleanupCreds, err := buildPgDumpCommand(ctx, psqlBin, m.backupDir, m.directDSN)
	if err != nil {
		return err
	}
	defer cleanupCreds()

	cmd := exec.CommandContext(ctx, psqlBin, "--no-psqlrc", "--quiet", "--set=ON_ERROR_STOP=1", "--file="+dumpPath)
	cmd.Env = baseCmd.Env
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	cmd.Stdout = io.Discard
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("ops/backup: psql restore failed: %s", RedactSensitiveText(strings.TrimSpace(stderr.String())))
	}
	return nil
}

// SetRestoreOutboundFence persists or clears the post-restore outbound side-effect safety fence
// in both <DataDir>/runtime/restore-outbound-paused.json and PostgreSQL system_restore_fence.
func SetRestoreOutboundFence(ctx context.Context, pool *pgxpool.Pool, dataDir string, paused bool, backupID, actor string) error {
	now := time.Now().UTC()
	reason := ""
	if paused {
		reason = "pause_outbound_on_restore"
	}
	state := RestoreOutboundFenceState{
		OutboundPaused: paused,
		Reason:         reason,
		BackupID:       strings.TrimSpace(backupID),
		UpdatedBy:      strings.TrimSpace(actor),
		UpdatedAt:      now,
	}

	if trimmedDir := strings.TrimSpace(dataDir); trimmedDir != "" {
		fencePath := filepath.Join(trimmedDir, filepath.FromSlash(restoreFenceRelFilePath))
		if paused {
			if err := os.MkdirAll(filepath.Dir(fencePath), 0o700); err != nil {
				return fmt.Errorf("ops/backup: create restore fence dir: %w", err)
			}
			raw, _ := json.MarshalIndent(state, "", "  ")
			raw = append(raw, '\n')
			tmpPath := fencePath + ".tmp"
			if err := os.WriteFile(tmpPath, raw, 0o600); err != nil {
				return fmt.Errorf("ops/backup: write restore fence file: %w", err)
			}
			if err := os.Rename(tmpPath, fencePath); err != nil {
				_ = os.Remove(tmpPath)
				return fmt.Errorf("ops/backup: commit restore fence file: %w", err)
			}
		} else {
			_ = os.Remove(fencePath)
		}
	}

	if pool != nil {
		_, err := pool.Exec(ctx, `
			INSERT INTO system_restore_fence (singleton, outbound_paused, reason, backup_id, updated_by, updated_at)
			VALUES (TRUE, $1, $2, $3, $4, $5)
			ON CONFLICT (singleton) DO UPDATE SET
				outbound_paused = EXCLUDED.outbound_paused,
				reason          = EXCLUDED.reason,
				backup_id       = EXCLUDED.backup_id,
				updated_by      = EXCLUDED.updated_by,
				updated_at      = EXCLUDED.updated_at
		`, paused, state.Reason, state.BackupID, state.UpdatedBy, now)
		if err != nil {
			return fmt.Errorf("ops/backup: persist system_restore_fence: %w", err)
		}
	}
	return nil
}

// IsOutboundPausedOnRestore reports whether outbound side-effects (webhooks, IM notifications,
// external connector writes) are currently fenced after a backup restore.
func IsOutboundPausedOnRestore(ctx context.Context, pool *pgxpool.Pool, dataDir string) (bool, RestoreOutboundFenceState) {
	if trimmedDir := strings.TrimSpace(dataDir); trimmedDir != "" {
		fencePath := filepath.Join(trimmedDir, filepath.FromSlash(restoreFenceRelFilePath))
		if raw, err := os.ReadFile(fencePath); err == nil {
			var st RestoreOutboundFenceState
			if json.Unmarshal(raw, &st) == nil && st.OutboundPaused {
				return true, st
			}
		}
	}
	if pool != nil {
		var st RestoreOutboundFenceState
		err := pool.QueryRow(ctx, `
			SELECT outbound_paused, reason, backup_id, updated_by, updated_at
			FROM system_restore_fence
			WHERE singleton = TRUE
		`).Scan(&st.OutboundPaused, &st.Reason, &st.BackupID, &st.UpdatedBy, &st.UpdatedAt)
		if err == nil && st.OutboundPaused {
			return true, st
		}
	}
	return false, RestoreOutboundFenceState{}
}

// RestoreOutboundFenceStatus reports the current post-restore outbound fence state for this BackupManager.
func (m *BackupManager) RestoreOutboundFenceStatus(ctx context.Context) RestoreOutboundFenceState {
	if m == nil {
		return RestoreOutboundFenceState{}
	}
	paused, st := IsOutboundPausedOnRestore(ctx, m.pool, m.dataDir)
	if !paused {
		return RestoreOutboundFenceState{OutboundPaused: false}
	}
	return st
}

// ResumeOutboundAfterRestore clears the persistent post-restore outbound safety fence
// in both <DataDir>/runtime/restore-outbound-paused.json and PostgreSQL system_restore_fence.
func (m *BackupManager) ResumeOutboundAfterRestore(ctx context.Context, actor string) (RestoreOutboundFenceState, error) {
	if m == nil {
		return RestoreOutboundFenceState{}, fmt.Errorf("%w: backup manager is nil", ErrInvalidInput)
	}
	actor = strings.TrimSpace(actor)
	if actor == "" {
		actor = "admin"
	}
	if err := SetRestoreOutboundFence(ctx, m.pool, m.dataDir, false, "", actor); err != nil {
		return RestoreOutboundFenceState{}, err
	}
	return RestoreOutboundFenceState{
		OutboundPaused: false,
		UpdatedBy:      actor,
		UpdatedAt:      m.now().UTC(),
	}, nil
}

// ReconcileAppSchemasPG scans all PostgreSQL app_% plugin schemas and re-applies least-privilege
// role_app_<slug> grants and PUBLIC revocations (used after pg_dump --no-privileges restores).
func ReconcileAppSchemasPG(ctx context.Context, pool *pgxpool.Pool) (AppSchemaReconcileReport, error) {
	if pool == nil {
		return AppSchemaReconcileReport{}, ErrDatabaseRequired
	}
	rep := AppSchemaReconcileReport{
		ReconciledSchemas: make([]string, 0),
		ReconciledRoles:   make([]string, 0),
		Warnings:          make([]string, 0),
		CheckedAt:         time.Now().UTC(),
	}

	rows, err := pool.Query(ctx, `
		SELECT schema_name
		FROM information_schema.schemata
		WHERE schema_name LIKE 'app\_%' ESCAPE '\'
		ORDER BY schema_name ASC
	`)
	if err != nil {
		return rep, fmt.Errorf("ops/backup: query app_%% schemas: %w", err)
	}
	var schemas []string
	for rows.Next() {
		var s string
		if err := rows.Scan(&s); err != nil {
			rows.Close()
			return rep, err
		}
		schemas = append(schemas, s)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return rep, err
	}

	for _, schemaName := range schemas {
		m := appSchemaIdentRe.FindStringSubmatch(schemaName)
		if len(m) != 2 {
			rep.Warnings = append(rep.Warnings, fmt.Sprintf("skipped non-canonical schema name %q", schemaName))
			continue
		}
		roleName := "role_app_" + m[1]
		qSchema := quotePGIdent(schemaName)
		qRole := quotePGIdent(roleName)

		// Best-effort ensure NOLOGIN role exists (may lack CREATEROLE on managed RDS if pre-provisioned).
		if _, rErr := pool.Exec(ctx, fmt.Sprintf(`
			DO $$
			BEGIN
				IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '%s') THEN
					EXECUTE 'CREATE ROLE %s NOLOGIN NOINHERIT';
				END IF;
			EXCEPTION WHEN insufficient_privilege THEN
				NULL;
			END
			$$;
		`, strings.ReplaceAll(roleName, `'`, `''`), qRole)); rErr != nil {
			rep.Warnings = append(rep.Warnings, fmt.Sprintf("ensure role %s: %v", roleName, rErr))
		}

		var roleExists bool
		_ = pool.QueryRow(ctx, `SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)`, roleName).Scan(&roleExists)

		stmts := []string{
			fmt.Sprintf(`REVOKE ALL ON SCHEMA %s FROM PUBLIC`, qSchema),
		}
		if roleExists {
			stmts = append(stmts,
				fmt.Sprintf(`GRANT %s TO CURRENT_USER`, qRole),
				fmt.Sprintf(`GRANT USAGE, CREATE ON SCHEMA %s TO %s`, qSchema, qRole),
				fmt.Sprintf(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %s TO %s`, qSchema, qRole),
				fmt.Sprintf(`GRANT USAGE, SELECT, UPDATE ON ALL SEQUENCES IN SCHEMA %s TO %s`, qSchema, qRole),
				fmt.Sprintf(`ALTER DEFAULT PRIVILEGES IN SCHEMA %s GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO %s`, qSchema, qRole),
				fmt.Sprintf(`ALTER DEFAULT PRIVILEGES IN SCHEMA %s GRANT USAGE, SELECT, UPDATE ON SEQUENCES TO %s`, qSchema, qRole),
			)
		}
		for _, sqlStmt := range stmts {
			if _, gErr := pool.Exec(ctx, sqlStmt); gErr != nil {
				rep.Warnings = append(rep.Warnings, fmt.Sprintf("%s: %v", schemaName, gErr))
			}
		}
		rep.ReconciledSchemas = append(rep.ReconciledSchemas, schemaName)
		if roleExists {
			rep.ReconciledRoles = append(rep.ReconciledRoles, roleName)
		}
	}
	return rep, nil
}
