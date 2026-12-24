package gitkb

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

var reNonSlug = regexp.MustCompile(`[^a-z0-9-]+`)

// ServiceConfig configures the mod-git-kb service.
type ServiceConfig struct {
	Pool       *pgxpool.Pool
	DirectPool *pgxpool.Pool
	Vault      *platformcrypto.Vault
	DataDir    string
	EventBus   drivers.EventBus
	GitBin     string
	// ChunkIndex optionally injects the first-party RAG chunk store (ext-rag-pgvector).
	// When nil and no RAG plugin is active, Git KB operates purely over bare Git mirrors + git_issues.
	ChunkIndex contracts.ChunkIndexStore

	// AllowLAN permits RFC1918/ULA private addresses when binding/syncing LAN Git servers.
	AllowLAN bool
	// AllowLocalForTest is strictly for non-production tests (allows local file:// / filesystem repos).
	AllowLocalForTest bool
}

// Service manages Git repository bindings, read-only bare mirrors, optional RAG code/issue
// indexing, webhook signature verification, and cascading unbind cleanup.
type Service struct {
	pool              *pgxpool.Pool
	vault             *platformcrypto.Vault
	dataDir           string
	eventBus          drivers.EventBus
	git               *GitExecutor
	allowLAN          bool
	allowLocalForTest bool

	chunkMu       sync.RWMutex
	chunkIndex    contracts.ChunkIndexStore
	chunkIndexSet bool
}

// NewService constructs a mod-git-kb Service.
func NewService(cfg ServiceConfig) (*Service, error) {
	dataDir := strings.TrimSpace(cfg.DataDir)
	if dataDir == "" {
		dataDir = filepath.Join(os.TempDir(), "fdbase-gitkb")
	}
	absDataDir, err := filepath.Abs(dataDir)
	if err != nil {
		return nil, fmt.Errorf("gitkb: resolve dataDir: %w", err)
	}

	gitBin := strings.TrimSpace(cfg.GitBin)
	if gitBin == "" {
		gitBin = "git"
	}

	return &Service{
		pool:     cfg.Pool,
		vault:    cfg.Vault,
		dataDir:  absDataDir,
		eventBus: cfg.EventBus,
		git: &GitExecutor{
			GitBin:            gitBin,
			AllowFileProtocol: cfg.AllowLocalForTest,
			CommandTimeout:    defaultGitTimeout,
		},
		allowLAN:          cfg.AllowLAN,
		allowLocalForTest: cfg.AllowLocalForTest,
		chunkIndex:        cfg.ChunkIndex,
		chunkIndexSet:     cfg.ChunkIndex != nil,
	}, nil
}

// SetChunkIndex attaches (or detaches when nil) an optional ChunkIndexStore backend.
func (s *Service) SetChunkIndex(store contracts.ChunkIndexStore) {
	if s == nil {
		return
	}
	s.chunkMu.Lock()
	s.chunkIndex = store
	s.chunkIndexSet = true
	s.chunkMu.Unlock()
}

func (s *Service) resolveChunkIndex() contracts.ChunkIndexStore {
	if s == nil {
		return nil
	}
	s.chunkMu.RLock()
	ci := s.chunkIndex
	s.chunkMu.RUnlock()
	return ci
}

// DataDir returns the resolved base data directory (<dataDir>/git/...).
func (s *Service) DataDir() string {
	return s.dataDir
}

// Git returns the configured GitExecutor.
func (s *Service) Git() *GitExecutor {
	return s.git
}

// BindRepository validates SSRF policy, encrypts auth/webhook secrets with row-level AAD,
// and binds a Git repository to a space.
func (s *Service) BindRepository(ctx context.Context, in BindRepositoryInput) (*Repository, error) {

	orgID, spaceID, spaceSlug, modelPolicy, err := s.resolveSpace(ctx, in.OrgID, in.SpaceID, in.SpaceSlug)
	if err != nil {
		return nil, err
	}

	name := strings.TrimSpace(in.Name)
	slug := strings.TrimSpace(in.Slug)
	if name == "" && slug != "" {
		name = slug
	}
	if name == "" {
		return nil, fmt.Errorf("%w: repository name is required", ErrInvalidInput)
	}
	if slug == "" {
		slug = deriveRepoSlug(name)
	}
	if err := validatePathSlug("slug", slug); err != nil {
		return nil, err
	}

	provider := strings.ToLower(strings.TrimSpace(in.Provider))
	if provider == "" {
		provider = ProviderGeneric
	}
	if !IsValidProvider(provider) {
		return nil, fmt.Errorf("%w: invalid provider %q", ErrInvalidInput, provider)
	}

	authMode := strings.ToLower(strings.TrimSpace(in.AuthMode))
	if authMode == "" {
		if strings.TrimSpace(in.AuthSecret) != "" {
			authMode = AuthModePAT
		} else {
			authMode = AuthModeNone
		}
	}
	if !IsValidAuthMode(authMode) {
		return nil, fmt.Errorf("%w: invalid auth_mode %q", ErrInvalidInput, authMode)
	}
	if authMode != AuthModeNone && strings.TrimSpace(in.AuthSecret) == "" {
		return nil, fmt.Errorf("%w: auth_secret is required when auth_mode=%q", ErrInvalidInput, authMode)
	}

	syncMode := strings.ToLower(strings.TrimSpace(in.SyncMode))
	if syncMode == "" {
		syncMode = SyncModeWebhookPoll
	}
	if !IsValidSyncMode(syncMode) {
		return nil, fmt.Errorf("%w: invalid sync_mode %q", ErrInvalidInput, syncMode)
	}

	// SSRF validation (with local_only enforcement: public internet URLs blocked if space is local_only without allowLAN/local).
	allowLAN := s.allowLAN || in.AllowLAN
	allowLocal := s.allowLocalForTest || in.AllowLocalForTest
	if err := ValidateRemoteURLWithOptions(in.RemoteURL, URLValidationOptions{
		AllowLAN:          allowLAN,
		AllowLocalForTest: allowLocal,
	}); err != nil {
		return nil, err
	}
	if modelPolicy == "local_only" && !allowLocal && !allowLAN {
		return nil, fmt.Errorf("%w: local_only space only allows LAN or local bundle Git sources", ErrSSRFBlocked)
	}

	trackedRefs := normalizeTrackedRefs(in.TrackedRefs)
	for _, r := range trackedRefs {
		if err := validateGitRef(r); err != nil {
			return nil, err
		}
	}

	filters := DefaultPathFilters()
	if in.PathFilters != nil {
		filters = in.PathFilters.Normalize()
	}
	policy := DefaultIndexPolicy()
	if in.IndexPolicy != nil {
		policy = in.IndexPolicy.Normalize()
	}
	quotaBytes := in.QuotaBytes
	if quotaBytes <= 0 {
		quotaBytes = DefaultQuotaBytes
	}

	repoID := uuid.NewString()

	var authEnc *string
	if authMode != AuthModeNone {
		if s.vault == nil {
			return nil, ErrVaultRequired
		}
		aad := platformcrypto.RowAAD("git_repositories", repoID, "auth_enc")
		enc, encErr := s.vault.EncryptSecret([]byte(in.AuthSecret), aad)
		if encErr != nil {
			return nil, fmt.Errorf("gitkb: encrypt auth_enc: %w", encErr)
		}
		authEnc = &enc
	}

	var webhookSecretEnc *string
	if strings.TrimSpace(in.WebhookSecret) != "" {
		if s.vault == nil {
			return nil, ErrVaultRequired
		}
		aad := platformcrypto.RowAAD("git_repositories", repoID, "webhook_secret_enc")
		enc, encErr := s.vault.EncryptSecret([]byte(in.WebhookSecret), aad)
		if encErr != nil {
			return nil, fmt.Errorf("gitkb: encrypt webhook_secret_enc: %w", encErr)
		}
		webhookSecretEnc = &enc
	}

	refsJSON, err := json.Marshal(trackedRefs)
	if err != nil {
		return nil, fmt.Errorf("gitkb: marshal tracked_refs: %w", err)
	}
	filtersJSON, err := json.Marshal(filters)
	if err != nil {
		return nil, fmt.Errorf("gitkb: marshal path_filters: %w", err)
	}
	policyJSON, err := json.Marshal(policy)
	if err != nil {
		return nil, fmt.Errorf("gitkb: marshal index_policy: %w", err)
	}

	var createdBy *string
	if strings.TrimSpace(in.CreatedBy) != "" {
		cb := strings.TrimSpace(in.CreatedBy)
		createdBy = &cb
	}

	_, err = s.pool.Exec(ctx, `
		INSERT INTO git_repositories (
			id, org_id, space_id, slug, name, provider, remote_url,
			auth_mode, auth_enc, webhook_secret_enc,
			tracked_refs, path_filters, index_policy, sync_mode,
			status, quota_bytes, created_by
		)
		VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7,
			$8, $9, $10,
			$11::jsonb, $12::jsonb, $13::jsonb, $14,
			$15, $16, $17::uuid
		)
	`,
		repoID, orgID, spaceID, slug, name, provider, strings.TrimSpace(in.RemoteURL),
		authMode, authEnc, webhookSecretEnc,
		string(refsJSON), string(filtersJSON), string(policyJSON), syncMode,
		RepoStatusPending, quotaBytes, createdBy,
	)
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			return nil, fmt.Errorf("%w: repository slug %q already exists in space %q", ErrConflict, slug, spaceSlug)
		}
		return nil, fmt.Errorf("gitkb: insert git_repositories: %w", err)
	}

	return s.GetRepository(ctx, repoID)
}

// GetRepository returns a single repository binding by UUID (never exposing encrypted secrets).
func (s *Service) GetRepository(ctx context.Context, repoID string) (*Repository, error) {
	if _, err := uuid.Parse(strings.TrimSpace(repoID)); err != nil {
		return nil, fmt.Errorf("%w: invalid repo_id %q", ErrInvalidInput, repoID)
	}

	repo, _, _, err := s.loadRepositoryRow(ctx, repoID)
	if err != nil {
		return nil, err
	}
	return &repo, nil
}

// ListRepositories returns all bound Git repositories for spaceID (always non-nil slice).
func (s *Service) ListRepositories(ctx context.Context, spaceID string) ([]Repository, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if _, err := uuid.Parse(strings.TrimSpace(spaceID)); err != nil {
		return nil, fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, spaceID)
	}

	rows, err := s.pool.Query(ctx, `
		SELECT
			r.id::text, r.org_id::text, r.space_id::text, sp.slug,
			r.slug, r.name, r.provider, r.remote_url, r.auth_mode,
			(r.auth_enc IS NOT NULL), (r.webhook_secret_enc IS NOT NULL),
			r.tracked_refs, r.path_filters, r.index_policy, r.sync_mode,
			r.status, COALESCE(r.last_synced_commit, ''), r.last_synced_at, COALESCE(r.last_error, ''),
			r.storage_bytes, r.quota_bytes, COALESCE(r.created_by::text, ''),
			r.created_at, r.updated_at
		FROM git_repositories r
		JOIN spaces sp ON sp.id = r.space_id
		WHERE r.space_id = $1::uuid
		ORDER BY r.created_at DESC
	`, spaceID)
	if err != nil {
		return nil, fmt.Errorf("gitkb: list repositories: %w", err)
	}
	defer rows.Close()

	repos := make([]Repository, 0)
	for rows.Next() {
		repo, scanErr := scanRepository(rows)
		if scanErr != nil {
			return nil, scanErr
		}
		repos = append(repos, repo)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("gitkb: iterate repositories: %w", err)
	}
	return repos, nil
}

// ListRepositoriesBySpaceSlug lists all bound Git repositories in the space identified by spaceSlug.
func (s *Service) ListRepositoriesBySpaceSlug(ctx context.Context, spaceSlug string) ([]Repository, error) {
	_, spaceID, _, _, err := s.resolveSpace(ctx, "", "", spaceSlug)
	if err != nil {
		return nil, err
	}
	return s.ListRepositories(ctx, spaceID)
}

// SyncRepository synchronizes the read-only bare mirror for repoID and optionally projects
// changed code/doc files into the configured ChunkIndexStore while removing deleted/renamed paths.
func (s *Service) SyncRepository(ctx context.Context, repoID string, in SyncRepositoryInput) (*SyncRun, error) {
	start := time.Now().UTC()

	repo, authEnc, _, err := s.loadRepositoryRow(ctx, repoID)
	if err != nil {
		return nil, err
	}

	trigger := strings.ToLower(strings.TrimSpace(in.Trigger))
	if trigger == "" {
		if repo.LastSyncedCommit == "" {
			trigger = TriggerInitial
		} else {
			trigger = TriggerManual
		}
	}
	if !IsValidTrigger(trigger) {
		return nil, fmt.Errorf("%w: invalid sync trigger %q", ErrInvalidInput, trigger)
	}

	ref := strings.TrimSpace(in.Ref)
	if ref == "" && len(repo.TrackedRefs) > 0 {
		ref = repo.TrackedRefs[0]
	}
	if ref == "" {
		ref = "main"
	}
	if err := validateGitRef(ref); err != nil {
		return nil, err
	}

	// Defense-in-depth SSRF re-validation before invoking git subprocess.
	if err := ValidateRemoteURLWithOptions(repo.RemoteURL, URLValidationOptions{
		AllowLAN:          s.allowLAN,
		AllowLocalForTest: s.allowLocalForTest,
	}); err != nil {
		return nil, err
	}

	var auth *GitAuth
	if repo.AuthMode != AuthModeNone && authEnc != "" {
		if s.vault == nil {
			return nil, ErrVaultRequired
		}
		aad := platformcrypto.RowAAD("git_repositories", repo.ID, "auth_enc")
		plain, decErr := s.vault.DecryptSecret(authEnc, aad)
		if decErr != nil {
			return nil, fmt.Errorf("gitkb: decrypt auth_enc: %w", decErr)
		}
		auth = &GitAuth{Mode: repo.AuthMode, Secret: string(plain)}
	}

	mirrorDir, err := MirrorPath(s.dataDir, repo.SpaceSlug, repo.Slug)
	if err != nil {
		return nil, err
	}

	// Mark syncing and create audit run row.
	runID := uuid.NewString()
	prevIndexedSHA := repo.LastSyncedCommit

	if _, err := s.pool.Exec(ctx, `
		UPDATE git_repositories
		SET status = $2, updated_at = now()
		WHERE id = $1::uuid
	`, repo.ID, RepoStatusSyncing); err != nil {
		return nil, fmt.Errorf("gitkb: mark repository syncing: %w", err)
	}

	if _, err := s.pool.Exec(ctx, `
		INSERT INTO git_sync_runs (id, org_id, repo_id, trigger, ref, before_sha, status, started_at)
		VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, NULLIF($6, ''), $7, $8)
	`, runID, repo.OrgID, repo.ID, trigger, ref, prevIndexedSHA, SyncStatusRunning, start); err != nil {
		return nil, fmt.Errorf("gitkb: insert git_sync_runs: %w", err)
	}

	failRun := func(syncErr error, afterSHA string, stats SyncStats) (*SyncRun, error) {
		finished := time.Now().UTC()
		stats.DurationMS = finished.Sub(start).Milliseconds()
		statsJSON, _ := json.Marshal(stats)
		errMsg := syncErr.Error()
		_, _ = s.pool.Exec(ctx, `
			UPDATE git_sync_runs
			SET status = $2, after_sha = NULLIF($3, ''), stats = $4::jsonb, error = $5, finished_at = $6
			WHERE id = $1::uuid
		`, runID, SyncStatusFailed, afterSHA, string(statsJSON), errMsg, finished)
		_, _ = s.pool.Exec(ctx, `
			UPDATE git_repositories
			SET status = $2, last_error = $3, storage_bytes = $4, updated_at = now()
			WHERE id = $1::uuid
		`, repo.ID, RepoStatusError, errMsg, stats.StorageBytes)
		return nil, syncErr
	}

	// 1. Sync bare mirror via isolated system git subprocess.
	_, afterSHA, err := s.git.SyncBareMirror(ctx, mirrorDir, repo.RemoteURL, ref, repo.IndexPolicy.Depth, auth)
	if err != nil {
		return failRun(err, "", SyncStats{})
	}

	storageBytes, _ := DirSizeBytes(mirrorDir)
	if repo.QuotaBytes > 0 && storageBytes > repo.QuotaBytes {
		return failRun(
			fmt.Errorf("%w: mirror size %d exceeds quota %d", ErrQuotaExceeded, storageBytes, repo.QuotaBytes),
			afterSHA,
			SyncStats{StorageBytes: storageBytes},
		)
	}

	stats := SyncStats{
		SkippedReasons: make(map[string]int),
		StorageBytes:   storageBytes,
	}

	// 2. Short-circuit if commit SHA unchanged and not ForceFull.
	if !in.ForceFull && prevIndexedSHA != "" && prevIndexedSHA == afterSHA {
		finished := time.Now().UTC()
		stats.Mode = "noop"
		stats.DurationMS = finished.Sub(start).Milliseconds()
		statsJSON, _ := json.Marshal(stats)
		if _, err := s.pool.Exec(ctx, `
			UPDATE git_sync_runs
			SET status = $2, after_sha = $3, stats = $4::jsonb, finished_at = $5
			WHERE id = $1::uuid
		`, runID, SyncStatusSkipped, afterSHA, string(statsJSON), finished); err != nil {
			return nil, fmt.Errorf("gitkb: finalize skipped sync run: %w", err)
		}
		if _, err := s.pool.Exec(ctx, `
			UPDATE git_repositories
			SET status = $2, last_synced_at = $3, last_error = NULL, storage_bytes = $4, updated_at = now()
			WHERE id = $1::uuid
		`, repo.ID, RepoStatusReady, finished, storageBytes); err != nil {
			return nil, fmt.Errorf("gitkb: update repo ready after noop: %w", err)
		}
		return &SyncRun{
			ID:         runID,
			OrgID:      repo.OrgID,
			RepoID:     repo.ID,
			Trigger:    trigger,
			Ref:        ref,
			BeforeSHA:  prevIndexedSHA,
			AfterSHA:   afterSHA,
			Status:     SyncStatusSkipped,
			Stats:      stats,
			StartedAt:  start,
			FinishedAt: &finished,
		}, nil
	}

	// 3. Determine incremental tree diff vs full tree indexing.
	var diffChanges []DiffChange
	incremental := false
	if !in.ForceFull && prevIndexedSHA != "" {
		changes, diffErr := s.git.DiffChangedFiles(ctx, mirrorDir, prevIndexedSHA, afterSHA)
		if diffErr == nil {
			diffChanges = changes
			incremental = true
		} else if !errors.Is(diffErr, ErrCommitUnreachable) {
			return failRun(diffErr, afterSHA, stats)
		}
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return failRun(fmt.Errorf("gitkb: begin index tx: %w", err), afterSHA, stats)
	}
	defer tx.Rollback(ctx)

	if incremental {
		stats.Mode = "incremental"
		if err := s.applyIncrementalIndexTx(ctx, tx, repo, mirrorDir, ref, afterSHA, diffChanges, &stats); err != nil {
			return failRun(err, afterSHA, stats)
		}
	} else {
		stats.Mode = "full"
		if err := s.applyFullIndexTx(ctx, tx, repo, mirrorDir, ref, afterSHA, &stats); err != nil {
			return failRun(err, afterSHA, stats)
		}
	}

	finished := time.Now().UTC()
	stats.DurationMS = finished.Sub(start).Milliseconds()
	if len(stats.SkippedReasons) == 0 {
		stats.SkippedReasons = nil
	}
	statsJSON, err := json.Marshal(stats)
	if err != nil {
		return failRun(fmt.Errorf("gitkb: marshal sync stats: %w", err), afterSHA, stats)
	}

	if _, err := tx.Exec(ctx, `
		UPDATE git_sync_runs
		SET status = $2, after_sha = $3, stats = $4::jsonb, finished_at = $5
		WHERE id = $1::uuid
	`, runID, SyncStatusSucceeded, afterSHA, string(statsJSON), finished); err != nil {
		return failRun(fmt.Errorf("gitkb: update sync run succeeded: %w", err), afterSHA, stats)
	}

	if _, err := tx.Exec(ctx, `
		UPDATE git_repositories
		SET status = $2,
		    last_synced_commit = $3,
		    last_synced_at = $4,
		    last_error = NULL,
		    storage_bytes = $5,
		    updated_at = now()
		WHERE id = $1::uuid
	`, repo.ID, RepoStatusReady, afterSHA, finished, storageBytes); err != nil {
		return failRun(fmt.Errorf("gitkb: update repo ready: %w", err), afterSHA, stats)
	}

	if err := tx.Commit(ctx); err != nil {
		return failRun(fmt.Errorf("gitkb: commit sync tx: %w", err), afterSHA, stats)
	}

	run := &SyncRun{
		ID:         runID,
		OrgID:      repo.OrgID,
		RepoID:     repo.ID,
		Trigger:    trigger,
		Ref:        ref,
		BeforeSHA:  prevIndexedSHA,
		AfterSHA:   afterSHA,
		Status:     SyncStatusSucceeded,
		Stats:      stats,
		StartedAt:  start,
		FinishedAt: &finished,
	}

	s.emitSyncEvents(ctx, repo, run)
	return run, nil
}

func (s *Service) applyIncrementalIndexTx(
	ctx context.Context,
	tx pgx.Tx,
	repo Repository,
	mirrorDir, ref, afterSHA string,
	changes []DiffChange,
	stats *SyncStats,
) error {
	deleteURIs := make([]string, 0)
	candidatePaths := make([]string, 0, len(changes))
	seenCandidate := make(map[string]struct{}, len(changes))

	for _, ch := range changes {
		// Physically purge old chunks for deleted or renamed paths.
		if ch.Status == "D" || ch.Status == "R" {
			delPath := ch.Path
			if ch.Status == "R" {
				delPath = ch.OldPath
			}
			if delURI, uriErr := BuildCodeSourceURI(repo.SpaceSlug, repo.ID, ref, delPath); uriErr == nil {
				deleteURIs = append(deleteURIs, delURI)
			}
			if ch.Status == "D" {
				continue
			}
		}
		if _, dup := seenCandidate[ch.Path]; !dup {
			seenCandidate[ch.Path] = struct{}{}
			candidatePaths = append(candidatePaths, ch.Path)
		}
	}

	// Purge explicitly deleted/renamed old paths via optional RAG index.
	ci := s.resolveChunkIndex()
	if len(deleteURIs) > 0 && ci != nil {
		deletedFiles, err := ci.DeleteByURIs(ctx, repo.SpaceID, SourceProvider, deleteURIs)
		if err != nil {
			return fmt.Errorf("gitkb: delete chunks for removed/renamed paths: %w", err)
		}
		stats.FilesDeleted += deletedFiles
	}

	if len(candidatePaths) == 0 {
		return nil
	}

	maxBytes := repo.IndexPolicy.MaxFileBytes
	if maxBytes <= 0 {
		maxBytes = DefaultMaxFileBytes
	}

	// Pre-filter paths by URI validity, path filters, and index policy before touching git.
	type candidateFile struct {
		path      string
		sourceURI string
	}
	toInspect := make([]candidateFile, 0, len(candidatePaths))
	staleSkippedURIs := make([]string, 0)

	for _, relPath := range candidatePaths {
		stats.FilesScanned++
		sourceURI, uriErr := BuildCodeSourceURI(repo.SpaceSlug, repo.ID, ref, relPath)
		if uriErr != nil {
			recordSkipped(stats, relPath, "invalid_uri")
			continue
		}
		if !MatchPathFilters(relPath, repo.PathFilters) {
			recordSkipped(stats, relPath, "path_filtered")
			staleSkippedURIs = append(staleSkippedURIs, sourceURI)
			continue
		}
		if !isPathAllowedByPolicy(relPath, repo.IndexPolicy) {
			recordSkipped(stats, relPath, "policy_disabled")
			staleSkippedURIs = append(staleSkippedURIs, sourceURI)
			continue
		}
		toInspect = append(toInspect, candidateFile{path: relPath, sourceURI: sourceURI})
	}

	// Single `git ls-tree -r -l -z <afterSHA>` resolves mode, blob OID, and size for all
	// regular file blobs at once (symlinks 120000 and submodules 160000 are excluded).
	var entryByPath map[string]TreeEntry
	if len(toInspect) > 0 {
		entries, err := s.git.ListTreeFiles(ctx, mirrorDir, afterSHA)
		if err != nil {
			return err
		}
		entryByPath = make(map[string]TreeEntry, len(entries))
		for _, e := range entries {
			entryByPath[e.Path] = e
		}
	}

	type fetchTarget struct {
		entry     TreeEntry
		sourceURI string
	}
	targets := make([]fetchTarget, 0, len(toInspect))
	for _, cand := range toInspect {
		entry, ok := entryByPath[cand.path]
		if !ok || entry.Size > maxBytes {
			// Symlinks, submodules, missing blobs, or oversized files are skipped and purged if previously indexed.
			recordSkipped(stats, cand.path, "non_regular_or_oversized")
			staleSkippedURIs = append(staleSkippedURIs, cand.sourceURI)
			continue
		}
		targets = append(targets, fetchTarget{entry: entry, sourceURI: cand.sourceURI})
	}

	replaceURIs := make([]string, 0, len(targets))
	pendingRows := make([]contracts.ChunkRecord, 0)

	if len(targets) > 0 {
		reader, err := s.git.OpenBatchBlobReader(ctx, mirrorDir)
		if err != nil {
			return err
		}
		defer func() { _ = reader.Close() }()

		for _, t := range targets {
			content, readErr := reader.ReadBlob(ctx, t.entry.Hash, maxBytes)
			if readErr != nil {
				if ctx.Err() != nil {
					return ctx.Err()
				}
				recordSkipped(stats, t.entry.Path, "non_regular_or_oversized")
				staleSkippedURIs = append(staleSkippedURIs, t.sourceURI)
				continue
			}
			if skip, reason := ShouldSkipFileWithLimit(t.entry.Path, content, maxBytes); skip {
				recordSkipped(stats, t.entry.Path, reason)
				staleSkippedURIs = append(staleSkippedURIs, t.sourceURI)
				continue
			}
			chunks := ChunkCode(t.entry.Path, string(content))
			if len(chunks) == 0 {
				recordSkipped(stats, t.entry.Path, "empty_chunks")
				staleSkippedURIs = append(staleSkippedURIs, t.sourceURI)
				continue
			}
			rows := buildCodeChunkRecords(repo.SpaceID, repo, ref, afterSHA, t.entry.Path, t.sourceURI, chunks)
			replaceURIs = append(replaceURIs, t.sourceURI)
			pendingRows = append(pendingRows, rows...)
			stats.FilesIndexed++
		}
		_ = reader.Close()
	}

	if ci != nil {
		if len(staleSkippedURIs) > 0 {
			deletedFiles, err := ci.DeleteByURIs(ctx, repo.SpaceID, SourceProvider, staleSkippedURIs)
			if err != nil {
				return fmt.Errorf("gitkb: purge skipped path chunks: %w", err)
			}
			stats.FilesDeleted += deletedFiles
		}
		if len(replaceURIs) > 0 || len(pendingRows) > 0 {
			written, err := ci.BulkReplaceChunks(ctx, repo.SpaceID, SourceProvider, replaceURIs, pendingRows)
			if err != nil {
				return fmt.Errorf("gitkb: replace modified path chunks: %w", err)
			}
			stats.ChunksWritten += written
		}
	}
	return nil
}

func (s *Service) applyFullIndexTx(
	ctx context.Context,
	tx pgx.Tx,
	repo Repository,
	mirrorDir, ref, afterSHA string,
	stats *SyncStats,
) error {
	// Single `git ls-tree -r -l -z <afterSHA>` collects every regular file blob + size.
	entries, err := s.git.ListTreeFiles(ctx, mirrorDir, afterSHA)
	if err != nil {
		return err
	}

	// Purge prior code chunks for this repo@ref via optional RAG index.
	ci := s.resolveChunkIndex()
	if ci != nil {
		uriPrefix := fmt.Sprintf("fdb://%s/%s/%s/%s@%s:%%", repo.SpaceSlug, SourceProvider, SourceKindCode, repo.ID, ref)
		if err := ci.DeleteByURIPrefix(ctx, repo.SpaceID, SourceProvider, SourceKindCode, uriPrefix); err != nil {
			return fmt.Errorf("gitkb: purge prior ref chunks: %w", err)
		}
	}

	maxBytes := repo.IndexPolicy.MaxFileBytes
	if maxBytes <= 0 {
		maxBytes = DefaultMaxFileBytes
	}

	type indexCandidate struct {
		entry     TreeEntry
		sourceURI string
	}
	candidates := make([]indexCandidate, 0, len(entries))
	for _, entry := range entries {
		stats.FilesScanned++
		if !MatchPathFilters(entry.Path, repo.PathFilters) {
			recordSkipped(stats, entry.Path, "path_filtered")
			continue
		}
		if !isPathAllowedByPolicy(entry.Path, repo.IndexPolicy) {
			recordSkipped(stats, entry.Path, "policy_disabled")
			continue
		}
		if entry.Size > maxBytes {
			recordSkipped(stats, entry.Path, "file_too_large")
			continue
		}
		sourceURI, uriErr := BuildCodeSourceURI(repo.SpaceSlug, repo.ID, ref, entry.Path)
		if uriErr != nil {
			recordSkipped(stats, entry.Path, "invalid_uri")
			continue
		}
		candidates = append(candidates, indexCandidate{entry: entry, sourceURI: sourceURI})
	}

	if len(candidates) == 0 {
		return nil
	}

	// Stream all candidate blobs through ONE long-lived `git cat-file --batch` subprocess.
	reader, err := s.git.OpenBatchBlobReader(ctx, mirrorDir)
	if err != nil {
		return err
	}
	defer func() { _ = reader.Close() }()

	pendingRows := make([]contracts.ChunkRecord, 0, min(len(candidates)*2, copyChunkBatchFlushSize))
	flushPending := func() error {
		if len(pendingRows) == 0 {
			return nil
		}
		if ci != nil {
			written, copyErr := ci.BulkReplaceChunks(ctx, repo.SpaceID, SourceProvider, nil, pendingRows)
			if copyErr != nil {
				return copyErr
			}
			stats.ChunksWritten += written
		}
		pendingRows = pendingRows[:0]
		return nil
	}

	for _, cand := range candidates {
		content, readErr := reader.ReadBlob(ctx, cand.entry.Hash, maxBytes)
		if readErr != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			recordSkipped(stats, cand.entry.Path, "unreadable_blob")
			continue
		}
		if skip, reason := ShouldSkipFileWithLimit(cand.entry.Path, content, maxBytes); skip {
			recordSkipped(stats, cand.entry.Path, reason)
			continue
		}
		chunks := ChunkCode(cand.entry.Path, string(content))
		if len(chunks) == 0 {
			recordSkipped(stats, cand.entry.Path, "empty_chunks")
			continue
		}
		rows := buildCodeChunkRecords(repo.SpaceID, repo, ref, afterSHA, cand.entry.Path, cand.sourceURI, chunks)
		pendingRows = append(pendingRows, rows...)
		stats.FilesIndexed++

		if len(pendingRows) >= copyChunkBatchFlushSize {
			if err := flushPending(); err != nil {
				return err
			}
		}
	}

	if err := flushPending(); err != nil {
		return err
	}
	_ = reader.Close()
	return nil
}

func isPathAllowedByPolicy(relPath string, policy IndexPolicy) bool {
	if IsDocFile(relPath) {
		return policy.Docs
	}
	return policy.Code
}

func recordSkipped(stats *SyncStats, relPath, reason string) {
	stats.FilesSkipped++
	if stats.SkippedReasons == nil {
		stats.SkippedReasons = make(map[string]int)
	}
	stats.SkippedReasons[reason]++
	if len(stats.SkippedFiles) < 200 {
		stats.SkippedFiles = append(stats.SkippedFiles, SkippedFile{
			Path:   relPath,
			Reason: reason,
		})
	}
}

// ListSyncRuns returns recent sync runs for repoID ordered newest first.
func (s *Service) ListSyncRuns(ctx context.Context, repoID string, limit int) ([]SyncRun, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if _, err := uuid.Parse(strings.TrimSpace(repoID)); err != nil {
		return nil, fmt.Errorf("%w: invalid repo_id %q", ErrInvalidInput, repoID)
	}
	if limit <= 0 {
		limit = defaultListLimit
	}
	if limit > maxListLimit {
		limit = maxListLimit
	}

	rows, err := s.pool.Query(ctx, `
		SELECT
			id::text, org_id::text, repo_id::text, trigger, ref,
			COALESCE(before_sha, ''), COALESCE(after_sha, ''),
			status, stats, COALESCE(error, ''), started_at, finished_at
		FROM git_sync_runs
		WHERE repo_id = $1::uuid
		ORDER BY started_at DESC
		LIMIT $2
	`, repoID, limit)
	if err != nil {
		return nil, fmt.Errorf("gitkb: list sync runs: %w", err)
	}
	defer rows.Close()

	runs := make([]SyncRun, 0)
	for rows.Next() {
		var r SyncRun
		var statsRaw []byte
		if err := rows.Scan(
			&r.ID, &r.OrgID, &r.RepoID, &r.Trigger, &r.Ref,
			&r.BeforeSHA, &r.AfterSHA,
			&r.Status, &statsRaw, &r.Error, &r.StartedAt, &r.FinishedAt,
		); err != nil {
			return nil, fmt.Errorf("gitkb: scan sync run: %w", err)
		}
		if len(statsRaw) > 0 {
			_ = json.Unmarshal(statsRaw, &r.Stats)
		}
		runs = append(runs, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("gitkb: iterate sync runs: %w", err)
	}
	return runs, nil
}

// UpsertIssues mirrors issues into git_issues and optionally projects them into the configured RAG index
// with source_provider='ext:git-kb', source_kind='issue', and source_uri='fdb://<space>/ext:git-kb/issue/<repo_id>#<number>'.
func (s *Service) UpsertIssues(ctx context.Context, repoID string, issues []IssueInput) ([]Issue, error) {
	repo, _, _, err := s.loadRepositoryRow(ctx, repoID)
	if err != nil {
		return nil, err
	}
	if len(issues) == 0 {
		return []Issue{}, nil
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return nil, fmt.Errorf("gitkb: begin upsert issues tx: %w", err)
	}
	defer tx.Rollback(ctx)

	now := time.Now().UTC()
	out := make([]Issue, 0, len(issues))
	var issueChunkURIs []string
	var pendingIssueRows []contracts.ChunkRecord

	for _, item := range issues {
		if item.Number <= 0 {
			return nil, fmt.Errorf("%w: issue number must be > 0", ErrInvalidInput)
		}
		title := strings.TrimSpace(item.Title)
		if title == "" {
			return nil, fmt.Errorf("%w: issue #%d title is required", ErrInvalidInput, item.Number)
		}
		state := strings.ToLower(strings.TrimSpace(item.State))
		if state == "" {
			state = IssueStateOpen
		}
		if state != IssueStateOpen && state != IssueStateClosed {
			return nil, fmt.Errorf("%w: invalid issue state %q", ErrInvalidInput, state)
		}

		labels := item.Labels
		if labels == nil {
			labels = []string{}
		}
		meta := item.Meta
		if len(meta) == 0 {
			meta = json.RawMessage(`{}`)
		} else if !json.Valid(meta) {
			return nil, fmt.Errorf("%w: issue #%d meta is not valid JSON", ErrInvalidInput, item.Number)
		}

		updatedAt := now
		if item.UpdatedAt != nil && !item.UpdatedAt.IsZero() {
			updatedAt = item.UpdatedAt.UTC()
		}

		var persisted Issue
		var metaBytes []byte
		if err := tx.QueryRow(ctx, `
			INSERT INTO git_issues (
				org_id, repo_id, number, external_id, title, body_md, state,
				labels, assignee_external, author_external, url, meta,
				opened_at, updated_at, synced_at
			)
			VALUES (
				$1::uuid, $2::uuid, $3, NULLIF($4, ''), $5, $6, $7,
				$8::text[], NULLIF($9, ''), NULLIF($10, ''), NULLIF($11, ''), $12::jsonb,
				$13, $14, now()
			)
			ON CONFLICT (repo_id, number)
			DO UPDATE SET
				external_id = COALESCE(EXCLUDED.external_id, git_issues.external_id),
				title = EXCLUDED.title,
				body_md = EXCLUDED.body_md,
				state = EXCLUDED.state,
				labels = EXCLUDED.labels,
				assignee_external = EXCLUDED.assignee_external,
				author_external = EXCLUDED.author_external,
				url = EXCLUDED.url,
				meta = EXCLUDED.meta,
				opened_at = COALESCE(EXCLUDED.opened_at, git_issues.opened_at),
				updated_at = EXCLUDED.updated_at,
				synced_at = now()
			RETURNING
				id::text, org_id::text, repo_id::text, number, COALESCE(external_id, ''),
				title, body_md, state, labels,
				COALESCE(assignee_external, ''), COALESCE(author_external, ''),
				COALESCE(url, ''), meta, opened_at, updated_at, synced_at
		`,
			repo.OrgID, repo.ID, item.Number, strings.TrimSpace(item.ExternalID),
			title, item.BodyMD, state,
			labels, strings.TrimSpace(item.AssigneeExternal), strings.TrimSpace(item.AuthorExternal),
			strings.TrimSpace(item.URL), string(meta),
			item.OpenedAt, updatedAt,
		).Scan(
			&persisted.ID, &persisted.OrgID, &persisted.RepoID, &persisted.Number, &persisted.ExternalID,
			&persisted.Title, &persisted.BodyMD, &persisted.State, &persisted.Labels,
			&persisted.AssigneeExternal, &persisted.AuthorExternal,
			&persisted.URL, &metaBytes, &persisted.OpenedAt, &persisted.UpdatedAt, &persisted.SyncedAt,
		); err != nil {
			return nil, fmt.Errorf("gitkb: upsert git_issues #%d: %w", item.Number, err)
		}
		if persisted.Labels == nil {
			persisted.Labels = []string{}
		}
		persisted.Meta = json.RawMessage(metaBytes)

		if repo.IndexPolicy.Issues {
			sourceURI, uriErr := BuildIssueSourceURI(repo.SpaceSlug, repo.ID, persisted.Number)
			if uriErr != nil {
				return nil, uriErr
			}
			chunks := ChunkIssue(repo.Slug, IssueInput{
				Number:           persisted.Number,
				Title:            persisted.Title,
				BodyMD:           persisted.BodyMD,
				State:            persisted.State,
				Labels:           persisted.Labels,
				AssigneeExternal: persisted.AssigneeExternal,
				AuthorExternal:   persisted.AuthorExternal,
				URL:              persisted.URL,
			})
			rows := buildIssueChunkRecords(repo.SpaceID, repo, persisted, sourceURI, chunks)
			issueChunkURIs = append(issueChunkURIs, sourceURI)
			pendingIssueRows = append(pendingIssueRows, rows...)
		}

		out = append(out, persisted)
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("gitkb: commit upsert issues tx: %w", err)
	}

	if ci := s.resolveChunkIndex(); ci != nil && (len(issueChunkURIs) > 0 || len(pendingIssueRows) > 0) {
		if _, err := ci.BulkReplaceChunks(ctx, repo.SpaceID, SourceProvider, issueChunkURIs, pendingIssueRows); err != nil {
			return nil, fmt.Errorf("gitkb: index mirrored issues: %w", err)
		}
	}

	if s.eventBus != nil {
		for _, iss := range out {
			uri, _ := BuildIssueSourceURI(repo.SpaceSlug, repo.ID, iss.Number)
			payload, _ := json.Marshal(map[string]any{
				"repo_id":      repo.ID,
				"repo_slug":    repo.Slug,
				"issue_number": iss.Number,
				"state":        iss.State,
				"source_uri":   uri,
			})
			_ = s.eventBus.Publish(ctx, drivers.Event{
				Type:       extsdk.EventKBSourceIndexed,
				Source:     "/modules/git-kb",
				OrgID:      repo.OrgID,
				SpaceID:    repo.SpaceID,
				SubjectURI: uri,
				Data:       payload,
			})
			_ = s.eventBus.Publish(ctx, drivers.Event{
				Type:       "ext.git-kb.issue.updated",
				Source:     "/modules/git-kb",
				OrgID:      repo.OrgID,
				SpaceID:    repo.SpaceID,
				SubjectURI: uri,
				Data:       payload,
			})
		}
	}

	return out, nil
}

// ListIssues returns mirrored issues for repoID (always returning a non-nil slice).
func (s *Service) ListIssues(ctx context.Context, repoID string, filter ListIssuesFilter) ([]Issue, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if _, err := uuid.Parse(strings.TrimSpace(repoID)); err != nil {
		return nil, fmt.Errorf("%w: invalid repo_id %q", ErrInvalidInput, repoID)
	}

	limit := filter.Limit
	if limit <= 0 {
		limit = defaultListLimit
	}
	if limit > maxListLimit {
		limit = maxListLimit
	}
	offset := filter.Offset
	if offset < 0 {
		offset = 0
	}

	state := strings.ToLower(strings.TrimSpace(filter.State))
	if state != "" && state != IssueStateOpen && state != IssueStateClosed {
		return nil, fmt.Errorf("%w: invalid state filter %q", ErrInvalidInput, state)
	}
	query := strings.TrimSpace(filter.Query)

	rows, err := s.pool.Query(ctx, `
		SELECT
			id::text, org_id::text, repo_id::text, number, COALESCE(external_id, ''),
			title, body_md, state, labels,
			COALESCE(assignee_external, ''), COALESCE(author_external, ''),
			COALESCE(url, ''), meta, opened_at, updated_at, synced_at
		FROM git_issues
		WHERE repo_id = $1::uuid
		  AND ($2 = '' OR state = $2)
		  AND ($3 = '' OR title ILIKE '%' || $3 || '%' OR body_md ILIKE '%' || $3 || '%')
		ORDER BY number DESC
		LIMIT $4 OFFSET $5
	`, repoID, state, query, limit, offset)
	if err != nil {
		return nil, fmt.Errorf("gitkb: list issues: %w", err)
	}
	defer rows.Close()

	issues := make([]Issue, 0)
	for rows.Next() {
		var iss Issue
		var metaBytes []byte
		if err := rows.Scan(
			&iss.ID, &iss.OrgID, &iss.RepoID, &iss.Number, &iss.ExternalID,
			&iss.Title, &iss.BodyMD, &iss.State, &iss.Labels,
			&iss.AssigneeExternal, &iss.AuthorExternal,
			&iss.URL, &metaBytes, &iss.OpenedAt, &iss.UpdatedAt, &iss.SyncedAt,
		); err != nil {
			return nil, fmt.Errorf("gitkb: scan issue: %w", err)
		}
		if iss.Labels == nil {
			iss.Labels = []string{}
		}
		iss.Meta = json.RawMessage(metaBytes)
		issues = append(issues, iss)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("gitkb: iterate issues: %w", err)
	}
	return issues, nil
}

// UnbindRepository deletes the repository binding, cascades git_sync_runs & git_issues,
// purges associated RAG index entries (when active), and removes the bare mirror directory.
func (s *Service) UnbindRepository(ctx context.Context, repoID string) error {
	repo, _, _, err := s.loadRepositoryRow(ctx, repoID)
	if err != nil {
		return err
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return fmt.Errorf("gitkb: begin unbind tx: %w", err)
	}
	defer tx.Rollback(ctx)

	cmdTag, err := tx.Exec(ctx, `DELETE FROM git_repositories WHERE id = $1::uuid`, repo.ID)
	if err != nil {
		return fmt.Errorf("gitkb: delete git_repositories: %w", err)
	}
	if cmdTag.RowsAffected() == 0 {
		return ErrNotFound
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("gitkb: commit unbind tx: %w", err)
	}

	if ci := s.resolveChunkIndex(); ci != nil {
		codePrefix := fmt.Sprintf("fdb://%s/%s/%s/%s@%%", repo.SpaceSlug, SourceProvider, SourceKindCode, repo.ID)
		issuePrefix := fmt.Sprintf("fdb://%s/%s/%s/%s#%%", repo.SpaceSlug, SourceProvider, SourceKindIssue, repo.ID)
		if err := ci.DeleteByMeta(ctx, repo.SpaceID, SourceProvider, []string{codePrefix, issuePrefix}, "repo_id", repo.ID); err != nil {
			return fmt.Errorf("gitkb: purge index chunks on unbind: %w", err)
		}
	}

	// Remove bare mirror directory (<dataDir>/git/<space-slug>/<repo-slug>).
	if mirrorDir, pathErr := MirrorPath(s.dataDir, repo.SpaceSlug, repo.Slug); pathErr == nil {
		_ = os.RemoveAll(filepath.Dir(mirrorDir))
	}

	return nil
}

// VerifyRepoWebhook decrypts the repository's webhook_secret_enc using row-level AAD
// and validates the incoming webhook request signature.
func (s *Service) VerifyRepoWebhook(ctx context.Context, repoID string, headers http.Header, body []byte) error {
	repo, _, webhookSecretEnc, err := s.loadRepositoryRow(ctx, repoID)
	if err != nil {
		return err
	}
	if webhookSecretEnc == "" {
		return fmt.Errorf("%w: repository %s has no webhook secret configured", ErrInvalidWebhookSignature, repo.ID)
	}
	if s.vault == nil {
		return ErrVaultRequired
	}
	aad := platformcrypto.RowAAD("git_repositories", repo.ID, "webhook_secret_enc")
	secretBytes, err := s.vault.DecryptSecret(webhookSecretEnc, aad)
	if err != nil {
		return fmt.Errorf("gitkb: decrypt webhook_secret_enc: %w", err)
	}
	return VerifyWebhookSignature(repo.Provider, string(secretBytes), headers, body)
}

// ReadRepoFile reads a file directly from the repository's read-only bare mirror without checkout.
func (s *Service) ReadRepoFile(ctx context.Context, repoID, ref, filePath string) ([]byte, error) {
	repo, _, _, err := s.loadRepositoryRow(ctx, repoID)
	if err != nil {
		return nil, err
	}
	if ref == "" && len(repo.TrackedRefs) > 0 {
		ref = repo.TrackedRefs[0]
	}
	mirrorDir, err := MirrorPath(s.dataDir, repo.SpaceSlug, repo.Slug)
	if err != nil {
		return nil, err
	}
	return s.git.ReadBlob(ctx, mirrorDir, ref, filePath)
}

// ReadFileBlob safely fetches a size-bounded read-only file blob for code-viewer HTTP endpoints,
// returning structured metadata (language, size, binary indicator, canonical fdb:// source_uri)
// without checking out a working tree.
func (s *Service) ReadFileBlob(ctx context.Context, repoID, ref, filePath string) (*FileBlob, error) {
	cleanPath := strings.TrimPrefix(strings.TrimSpace(filePath), "/")
	if cleanPath == "" || strings.Contains(cleanPath, "..") || strings.ContainsRune(cleanPath, '\x00') {
		return nil, fmt.Errorf("%w: invalid file path %q", ErrInvalidInput, filePath)
	}
	repo, _, _, err := s.loadRepositoryRow(ctx, repoID)
	if err != nil {
		return nil, err
	}
	ref = strings.TrimSpace(ref)
	if ref == "" && len(repo.TrackedRefs) > 0 {
		ref = repo.TrackedRefs[0]
	}
	if ref == "" {
		ref = "main"
	}
	if err := validateGitRef(ref); err != nil {
		return nil, err
	}
	mirrorDir, err := MirrorPath(s.dataDir, repo.SpaceSlug, repo.Slug)
	if err != nil {
		return nil, err
	}
	maxBytes := repo.IndexPolicy.MaxFileBytes
	if maxBytes <= 0 {
		maxBytes = DefaultMaxFileBytes
	}
	raw, err := s.git.ReadBlobWithLimit(ctx, mirrorDir, ref, cleanPath, maxBytes)
	if err != nil {
		return nil, err
	}
	isBinary := bytes.IndexByte(raw, 0) >= 0
	content := ""
	if !isBinary {
		content = string(raw)
	}
	sourceURI, _ := BuildCodeSourceURI(repo.SpaceSlug, repo.ID, ref, cleanPath)
	return &FileBlob{
		RepoID:    repo.ID,
		Ref:       ref,
		Path:      cleanPath,
		Content:   content,
		SizeBytes: int64(len(raw)),
		Language:  DetectLanguage(cleanPath),
		IsBinary:  isBinary,
		SourceURI: sourceURI,
	}, nil
}

// ListRepoTree lists immediate children of dirPath in a synced repository's read-only bare mirror
// using non-recursive `git ls-tree -z -l` (hard-filtering symlinks and submodules).
func (s *Service) ListRepoTree(ctx context.Context, repoID, ref, dirPath string) (*RepoTreeResult, error) {
	repo, _, _, err := s.loadRepositoryRow(ctx, repoID)
	if err != nil {
		return nil, err
	}
	ref = strings.TrimSpace(ref)
	if ref == "" && len(repo.TrackedRefs) > 0 {
		ref = repo.TrackedRefs[0]
	}
	if ref == "" {
		ref = "HEAD"
	}
	if err := validateGitRef(ref); err != nil {
		return nil, err
	}
	cleanDir := strings.Trim(strings.TrimSpace(strings.ReplaceAll(dirPath, "\\", "/")), "/")
	if cleanDir == "." {
		cleanDir = ""
	}
	if cleanDir != "" {
		sanitized, sanErr := sanitizeRepoPath(cleanDir)
		if sanErr != nil {
			return nil, sanErr
		}
		cleanDir = sanitized
	}

	mirrorDir, err := MirrorPath(s.dataDir, repo.SpaceSlug, repo.Slug)
	if err != nil {
		return nil, err
	}
	entries, err := s.git.ListTreeDir(ctx, mirrorDir, ref, cleanDir)
	if err != nil {
		return nil, err
	}
	if entries == nil {
		entries = []RepoTreeNode{}
	}
	return &RepoTreeResult{
		RepositoryID: repo.ID,
		Ref:          ref,
		Path:         cleanDir,
		Entries:      entries,
	}, nil
}

// RepoLog returns commit log entries directly from the repository's read-only bare mirror.
func (s *Service) RepoLog(ctx context.Context, repoID, ref string, limit int) ([]LogEntry, error) {
	repo, _, _, err := s.loadRepositoryRow(ctx, repoID)
	if err != nil {
		return nil, err
	}
	if ref == "" && len(repo.TrackedRefs) > 0 {
		ref = repo.TrackedRefs[0]
	}
	mirrorDir, err := MirrorPath(s.dataDir, repo.SpaceSlug, repo.Slug)
	if err != nil {
		return nil, err
	}
	return s.git.Log(ctx, mirrorDir, ref, limit)
}

// RepoGrep performs exact text grep directly against the repository's read-only bare mirror.
func (s *Service) RepoGrep(ctx context.Context, repoID, ref, pattern string, limit int) ([]GrepMatch, error) {
	repo, _, _, err := s.loadRepositoryRow(ctx, repoID)
	if err != nil {
		return nil, err
	}
	if ref == "" && len(repo.TrackedRefs) > 0 {
		ref = repo.TrackedRefs[0]
	}
	mirrorDir, err := MirrorPath(s.dataDir, repo.SpaceSlug, repo.Slug)
	if err != nil {
		return nil, err
	}
	return s.git.Grep(ctx, mirrorDir, ref, pattern, limit)
}

// HandleDomainEvent reacts to subscribed CloudEvents (e.g., space.deleted mirror cleanup).
func (s *Service) HandleDomainEvent(_ context.Context, evt *extsdk.DomainEvent) error {
	if evt == nil {
		return nil
	}
	if evt.Type == extsdk.EventSpaceDeleted && evt.SubjectURI != "" {
		if parsed, err := extsdk.ParseURI(evt.SubjectURI); err == nil && parsed.Space != "" {
			if err := validatePathSlug("space_slug", parsed.Space); err == nil {
				_ = os.RemoveAll(filepath.Join(s.dataDir, "git", parsed.Space))
			}
		}
	}
	return nil
}

func (s *Service) emitSyncEvents(ctx context.Context, repo Repository, run *SyncRun) {
	if s.eventBus == nil || run == nil {
		return
	}
	subjectURI := fmt.Sprintf("fdb://%s/%s/%s/%s@%s", repo.SpaceSlug, SourceProvider, SourceKindCode, repo.ID, run.Ref)
	payload, _ := json.Marshal(map[string]any{
		"repo_id":        repo.ID,
		"repo_slug":      repo.Slug,
		"ref":            run.Ref,
		"before_sha":     run.BeforeSHA,
		"after_sha":      run.AfterSHA,
		"files_indexed":  run.Stats.FilesIndexed,
		"files_deleted":  run.Stats.FilesDeleted,
		"chunks_written": run.Stats.ChunksWritten,
		"source_uri":     subjectURI,
	})
	_ = s.eventBus.Publish(ctx, drivers.Event{
		Type:       extsdk.EventKBSourceIndexed,
		Source:     "/modules/git-kb",
		OrgID:      repo.OrgID,
		SpaceID:    repo.SpaceID,
		SubjectURI: subjectURI,
		Data:       payload,
	})
	_ = s.eventBus.Publish(ctx, drivers.Event{
		Type:       "ext.git-kb.repo.synced",
		Source:     "/modules/git-kb",
		OrgID:      repo.OrgID,
		SpaceID:    repo.SpaceID,
		SubjectURI: subjectURI,
		Data:       payload,
	})
}

func (s *Service) resolveSpace(ctx context.Context, orgID, spaceID, spaceSlug string) (outOrgID, outSpaceID, outSlug, modelPolicy string, err error) {
	if s == nil || s.pool == nil {
		return "", "", "", "", ErrDatabaseRequired
	}
	spaceID = strings.TrimSpace(spaceID)
	spaceSlug = strings.TrimSpace(spaceSlug)
	orgID = strings.TrimSpace(orgID)

	var row pgx.Row
	switch {
	case spaceID != "":
		if _, parseErr := uuid.Parse(spaceID); parseErr != nil {
			return "", "", "", "", fmt.Errorf("%w: invalid space_id %q", ErrInvalidInput, spaceID)
		}
		row = s.pool.QueryRow(ctx, `
			SELECT org_id::text, id::text, slug, COALESCE(model_policy, 'any')
			FROM spaces
			WHERE id = $1::uuid
		`, spaceID)
	case spaceSlug != "" && orgID != "":
		row = s.pool.QueryRow(ctx, `
			SELECT org_id::text, id::text, slug, COALESCE(model_policy, 'any')
			FROM spaces
			WHERE org_id = $1::uuid AND slug = $2
		`, orgID, spaceSlug)
	case spaceSlug != "":
		row = s.pool.QueryRow(ctx, `
			SELECT org_id::text, id::text, slug, COALESCE(model_policy, 'any')
			FROM spaces
			WHERE slug = $1
			LIMIT 1
		`, spaceSlug)
	default:
		return "", "", "", "", fmt.Errorf("%w: space_id or space_slug is required", ErrInvalidInput)
	}

	if err := row.Scan(&outOrgID, &outSpaceID, &outSlug, &modelPolicy); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return "", "", "", "", fmt.Errorf("%w: space not found", ErrNotFound)
		}
		return "", "", "", "", fmt.Errorf("gitkb: resolve space: %w", err)
	}
	if orgID != "" && orgID != outOrgID {
		return "", "", "", "", fmt.Errorf("%w: space does not belong to org %s", ErrInvalidInput, orgID)
	}
	return outOrgID, outSpaceID, outSlug, modelPolicy, nil
}

func (s *Service) loadRepositoryRow(ctx context.Context, repoID string) (repo Repository, authEnc string, webhookSecretEnc string, err error) {
	if s == nil || s.pool == nil {
		return Repository{}, "", "", ErrDatabaseRequired
	}
	if _, parseErr := uuid.Parse(strings.TrimSpace(repoID)); parseErr != nil {
		return Repository{}, "", "", fmt.Errorf("%w: invalid repo_id %q", ErrInvalidInput, repoID)
	}

	var refsRaw, filtersRaw, policyRaw []byte
	var authEncNS, webhookEncNS *string

	err = s.pool.QueryRow(ctx, `
		SELECT
			r.id::text, r.org_id::text, r.space_id::text, sp.slug,
			r.slug, r.name, r.provider, r.remote_url, r.auth_mode,
			r.auth_enc, r.webhook_secret_enc,
			r.tracked_refs, r.path_filters, r.index_policy, r.sync_mode,
			r.status, COALESCE(r.last_synced_commit, ''), r.last_synced_at, COALESCE(r.last_error, ''),
			r.storage_bytes, r.quota_bytes, COALESCE(r.created_by::text, ''),
			r.created_at, r.updated_at
		FROM git_repositories r
		JOIN spaces sp ON sp.id = r.space_id
		WHERE r.id = $1::uuid
	`, repoID).Scan(
		&repo.ID, &repo.OrgID, &repo.SpaceID, &repo.SpaceSlug,
		&repo.Slug, &repo.Name, &repo.Provider, &repo.RemoteURL, &repo.AuthMode,
		&authEncNS, &webhookEncNS,
		&refsRaw, &filtersRaw, &policyRaw, &repo.SyncMode,
		&repo.Status, &repo.LastSyncedCommit, &repo.LastSyncedAt, &repo.LastError,
		&repo.StorageBytes, &repo.QuotaBytes, &repo.CreatedBy,
		&repo.CreatedAt, &repo.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return Repository{}, "", "", ErrNotFound
		}
		return Repository{}, "", "", fmt.Errorf("gitkb: load repository: %w", err)
	}

	if authEncNS != nil {
		authEnc = *authEncNS
		repo.HasAuth = true
	}
	if webhookEncNS != nil {
		webhookSecretEnc = *webhookEncNS
		repo.HasWebhookSecret = true
	}
	populateRepoJSONFields(&repo, refsRaw, filtersRaw, policyRaw)
	return repo, authEnc, webhookSecretEnc, nil
}

func scanRepository(rows pgx.Rows) (Repository, error) {
	var repo Repository
	var refsRaw, filtersRaw, policyRaw []byte
	if err := rows.Scan(
		&repo.ID, &repo.OrgID, &repo.SpaceID, &repo.SpaceSlug,
		&repo.Slug, &repo.Name, &repo.Provider, &repo.RemoteURL, &repo.AuthMode,
		&repo.HasAuth, &repo.HasWebhookSecret,
		&refsRaw, &filtersRaw, &policyRaw, &repo.SyncMode,
		&repo.Status, &repo.LastSyncedCommit, &repo.LastSyncedAt, &repo.LastError,
		&repo.StorageBytes, &repo.QuotaBytes, &repo.CreatedBy,
		&repo.CreatedAt, &repo.UpdatedAt,
	); err != nil {
		return Repository{}, fmt.Errorf("gitkb: scan repository: %w", err)
	}
	populateRepoJSONFields(&repo, refsRaw, filtersRaw, policyRaw)
	return repo, nil
}

func populateRepoJSONFields(repo *Repository, refsRaw, filtersRaw, policyRaw []byte) {
	var refs []string
	if len(refsRaw) > 0 {
		_ = json.Unmarshal(refsRaw, &refs)
	}
	repo.TrackedRefs = normalizeTrackedRefs(refs)

	filters := DefaultPathFilters()
	if len(filtersRaw) > 0 {
		_ = json.Unmarshal(filtersRaw, &filters)
	}
	repo.PathFilters = filters.Normalize()

	policy := DefaultIndexPolicy()
	if len(policyRaw) > 0 {
		_ = json.Unmarshal(policyRaw, &policy)
	}
	repo.IndexPolicy = policy.Normalize()
}

func normalizeTrackedRefs(refs []string) []string {
	out := make([]string, 0, len(refs))
	seen := make(map[string]struct{}, len(refs))
	for _, r := range refs {
		r = strings.TrimSpace(r)
		if r == "" {
			continue
		}
		if _, ok := seen[r]; ok {
			continue
		}
		seen[r] = struct{}{}
		out = append(out, r)
	}
	if len(out) == 0 {
		return []string{"main"}
	}
	return out
}

func deriveRepoSlug(name string) string {
	s := strings.ToLower(strings.TrimSpace(name))
	s = reNonSlug.ReplaceAllString(s, "-")
	s = strings.Trim(s, "-")
	if s == "" {
		return "repo-" + uuid.NewString()[:8]
	}
	if len(s) > 60 {
		s = strings.TrimRight(s[:60], "-")
	}
	return s
}
