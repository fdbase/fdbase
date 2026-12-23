package cloudassets

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	platformdb "github.com/realchendahuang/fdbase/server/internal/platform/db"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// ServiceConfig configures the mod-cloud-assets Service.
type ServiceConfig struct {
	Pool           *pgxpool.Pool
	DirectPool     *pgxpool.Pool
	Vault          *platformcrypto.Vault
	EventBus       drivers.EventBus
	VFSFileWriter  platformdb.CloudFileWriter
	Adapters       map[string]ProviderAdapter
	AdapterOptions AdapterFactoryOptions
	OnFileSynced   FileSyncedHook
}

// Service manages multi-backend cloud asset stores, local_only public-cloud enforcement,
// encrypted credential storage, idempotent delta synchronization, and zero-silent-overwrite conflict handling.
type Service struct {
	pool        *pgxpool.Pool
	vault       *platformcrypto.Vault
	eventBus    drivers.EventBus
	vfsWriter   platformdb.CloudFileWriter
	adapterOpts AdapterFactoryOptions

	mu           sync.RWMutex
	adapters     map[string]ProviderAdapter
	onFileSynced FileSyncedHook
}

// NewService constructs a mod-cloud-assets Service.
func NewService(cfg ServiceConfig) *Service {
	adapters := make(map[string]ProviderAdapter, len(cfg.Adapters))
	for k, v := range cfg.Adapters {
		if v != nil {
			adapters[strings.ToLower(strings.TrimSpace(k))] = v
		}
	}
	vfsWriter := cfg.VFSFileWriter
	return &Service{
		pool:         cfg.Pool,
		vault:        cfg.Vault,
		eventBus:     cfg.EventBus,
		vfsWriter:    vfsWriter,
		adapterOpts:  cfg.AdapterOptions,
		adapters:     adapters,
		onFileSynced: cfg.OnFileSynced,
	}
}

// SetVFSFileWriter injects or replaces the optional CloudFileWriter SPI provided by modules/kb via Cordis Scope.
func (s *Service) SetVFSFileWriter(w platformdb.CloudFileWriter) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.vfsWriter = w
	s.mu.Unlock()
}

// SetOnFileSynced registers or replaces the optional post-sync file hook.
func (s *Service) SetOnFileSynced(fn FileSyncedHook) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.onFileSynced = fn
	s.mu.Unlock()
}

// RegisterAdapter registers a ProviderAdapter under a provider enum (e.g. "gdrive") or specific store ID.
func (s *Service) RegisterAdapter(key string, adapter ProviderAdapter) {
	if s == nil || adapter == nil {
		return
	}
	norm := strings.ToLower(strings.TrimSpace(key))
	if norm == "" {
		norm = strings.ToLower(strings.TrimSpace(adapter.Provider()))
	}
	s.mu.Lock()
	s.adapters[norm] = adapter
	s.mu.Unlock()
}

// AdapterFor looks up a registered ProviderAdapter by storeID first, then by provider enum.
func (s *Service) AdapterFor(storeID, provider string) (ProviderAdapter, bool) {
	if s == nil {
		return nil, false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if storeID != "" {
		if a, ok := s.adapters[strings.ToLower(strings.TrimSpace(storeID))]; ok {
			return a, true
		}
	}
	a, ok := s.adapters[strings.ToLower(strings.TrimSpace(provider))]
	return a, ok
}

// ResolveAdapter returns the ProviderAdapter for storeID: first checking manually registered
// adapters (via RegisterAdapter / ServiceConfig.Adapters), and otherwise decrypting the store's
// Vault-encrypted credentials to instantiate the real production provider adapter.
func (s *Service) ResolveAdapter(ctx context.Context, storeID string) (ProviderAdapter, error) {
	store, err := s.GetStore(ctx, storeID)
	if err != nil {
		return nil, err
	}
	return s.resolveAdapterForStore(ctx, store)
}

// FetchAsset downloads the full content of an externally synced cloud asset from its backing
// AssetStore (using the store's Vault-encrypted credentials and SSRF-safe adapter transport).
// It implements kb.CloudAssetFetcher without introducing any reverse dependency from core/kb.
func (s *Service) FetchAsset(ctx context.Context, storageID, externalID string) ([]byte, error) {
	if s == nil {
		return nil, ErrNotFound
	}
	sid := strings.TrimSpace(storageID)
	extID := strings.TrimSpace(externalID)
	if sid == "" || extID == "" {
		return nil, fmt.Errorf("%w: storage_id and external_id are required", ErrInvalidInput)
	}
	store, err := s.GetStore(ctx, sid)
	if err != nil {
		return nil, err
	}
	adapter, err := s.resolveAdapterForStore(ctx, store)
	if err != nil {
		return nil, err
	}
	return adapter.RangeRead(ctx, store.RootRef, extID, 0, 0)
}

// TestConnection decrypts store credentials (when no explicit override adapter is registered)
// and probes connectivity against the remote storage provider.
// Security invariant: plaintext credentials, secrets, and tokens are NEVER returned.
func (s *Service) TestConnection(ctx context.Context, storeID string) (*ConnectionTestResult, error) {
	store, err := s.GetStore(ctx, storeID)
	if err != nil {
		return nil, err
	}

	started := time.Now()
	adapter, err := s.resolveAdapterForStore(ctx, store)
	if err != nil {
		return &ConnectionTestResult{
			StoreID:   store.ID,
			Provider:  store.Provider,
			OK:        false,
			LatencyMS: time.Since(started).Milliseconds(),
			Message:   err.Error(),
			CheckedAt: time.Now().UTC(),
		}, err
	}

	if tester, ok := adapter.(ConnectionTester); ok {
		res, testErr := tester.TestConnection(ctx, store.RootRef)
		if res == nil {
			res = &ConnectionTestResult{
				Provider:  store.Provider,
				OK:        testErr == nil,
				LatencyMS: time.Since(started).Milliseconds(),
				CheckedAt: time.Now().UTC(),
			}
			if testErr != nil {
				res.Message = testErr.Error()
			}
		}
		res.StoreID = store.ID
		if res.Provider == "" {
			res.Provider = store.Provider
		}
		return res, testErr
	}

	// Fallback for registered adapters that do not implement ConnectionTester (e.g. MemoryProviderAdapter).
	_, listErr := adapter.ListDelta(ctx, store.RootRef, store.SyncCursor)
	res := &ConnectionTestResult{
		StoreID:   store.ID,
		Provider:  store.Provider,
		OK:        listErr == nil,
		LatencyMS: time.Since(started).Milliseconds(),
		Message:   "adapter probe succeeded",
		CheckedAt: time.Now().UTC(),
	}
	if listErr != nil {
		res.Message = listErr.Error()
	}
	return res, listErr
}

func (s *Service) resolveAdapterForStore(ctx context.Context, store AssetStore) (ProviderAdapter, error) {
	if adapter, ok := s.AdapterFor(store.ID, store.Provider); ok {
		return adapter, nil
	}

	var credEnc *string
	err := s.pool.QueryRow(ctx, `
		SELECT credentials_enc
		FROM asset_stores
		WHERE id = $1::uuid
	`, store.ID).Scan(&credEnc)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("cloudassets: load encrypted store credentials: %w", err)
	}

	var plaintext []byte
	if credEnc != nil && strings.TrimSpace(*credEnc) != "" {
		if s.vault == nil {
			return nil, ErrVaultRequired
		}
		dec, decErr := s.vault.DecryptSecret(
			*credEnc,
			platformcrypto.RowAAD("asset_stores", store.ID, "credentials_enc"),
		)
		if decErr != nil {
			return nil, fmt.Errorf("cloudassets: decrypt store credentials: %w", decErr)
		}
		plaintext = dec
	}

	return NewAdapterFromCredentials(store.Provider, store.RootRef, plaintext, s.adapterOpts)
}

// BindStore validates space policy (hard-blocking public clouds on local_only spaces),
// encrypts credentials & webhook secrets via Vault with row-level AAD, and mounts the store.
func (s *Service) BindStore(ctx context.Context, in BindStoreInput) (AssetStore, error) {

	orgID, spaceID, spaceSlug, modelPolicy, err := s.resolveSpace(ctx, in.OrgID, in.SpaceID, in.SpaceSlug)
	if err != nil {
		return AssetStore{}, err
	}

	provider := strings.ToLower(strings.TrimSpace(in.Provider))
	if err := ValidateProviderForSpace(provider, modelPolicy); err != nil {
		return AssetStore{}, err
	}

	name := strings.TrimSpace(in.Name)
	slug := strings.TrimSpace(in.Slug)
	if name == "" && slug != "" {
		name = slug
	}
	if name == "" {
		return AssetStore{}, fmt.Errorf("%w: store name is required", ErrInvalidInput)
	}
	if slug == "" {
		slug = slugifyStoreName(name)
	}
	if !reStoreSlug.MatchString(slug) {
		return AssetStore{}, fmt.Errorf("%w: invalid store slug %q", ErrInvalidInput, slug)
	}

	role := strings.ToLower(strings.TrimSpace(in.Role))
	if role == "" {
		role = RoleMirror
	}
	if !IsValidRole(role) {
		return AssetStore{}, fmt.Errorf("%w: invalid role %q", ErrInvalidInput, role)
	}

	rootRef := strings.TrimSpace(in.RootRef)
	if rootRef == "" {
		return AssetStore{}, fmt.Errorf("%w: root_ref is required", ErrInvalidInput)
	}

	authMode := strings.ToLower(strings.TrimSpace(in.AuthMode))
	if authMode == "" {
		if strings.TrimSpace(in.Credentials) != "" {
			switch provider {
			case ProviderS3, ProviderWebDAV:
				authMode = AuthModeAccessKey
			case ProviderFeishuDrive:
				authMode = AuthModeTenantApp
			default:
				authMode = AuthModeOAuthApp
			}
		} else {
			authMode = AuthModeNone
		}
	}
	if !IsValidAuthMode(authMode) {
		return AssetStore{}, fmt.Errorf("%w: invalid auth_mode %q", ErrInvalidInput, authMode)
	}
	if authMode != AuthModeNone && strings.TrimSpace(in.Credentials) == "" {
		return AssetStore{}, fmt.Errorf("%w: credentials are required when auth_mode=%q", ErrInvalidInput, authMode)
	}

	syncMode := strings.ToLower(strings.TrimSpace(in.SyncMode))
	if syncMode == "" {
		syncMode = SyncModeWebhookPoll
	}
	if !IsValidSyncMode(syncMode) {
		return AssetStore{}, fmt.Errorf("%w: invalid sync_mode %q", ErrInvalidInput, syncMode)
	}

	createdBy, err := validateUUID("created_by", in.CreatedBy, false)
	if err != nil {
		return AssetStore{}, err
	}

	quotaBytes := in.QuotaBytes
	if quotaBytes <= 0 {
		quotaBytes = DefaultQuotaBytes
	}

	mirrorPolicy := DefaultMirrorPolicy()
	if in.MirrorPolicy != nil {
		mirrorPolicy = in.MirrorPolicy.Normalize()
	}
	mirrorPolicyBytes, err := json.Marshal(mirrorPolicy)
	if err != nil {
		return AssetStore{}, fmt.Errorf("%w: marshal mirror_policy: %v", ErrInvalidInput, err)
	}

	storeID := uuid.NewString()

	var credEnc any
	if strings.TrimSpace(in.Credentials) != "" {
		if s.vault == nil {
			return AssetStore{}, ErrVaultRequired
		}
		enc, err := s.vault.EncryptSecret(
			[]byte(in.Credentials),
			platformcrypto.RowAAD("asset_stores", storeID, "credentials_enc"),
		)
		if err != nil {
			return AssetStore{}, fmt.Errorf("cloudassets: encrypt credentials: %w", err)
		}
		credEnc = enc
	}

	var webhookEnc any
	if strings.TrimSpace(in.WebhookSecret) != "" {
		if s.vault == nil {
			return AssetStore{}, ErrVaultRequired
		}
		enc, err := s.vault.EncryptSecret(
			[]byte(in.WebhookSecret),
			platformcrypto.RowAAD("asset_stores", storeID, "webhook_secret_enc"),
		)
		if err != nil {
			return AssetStore{}, fmt.Errorf("cloudassets: encrypt webhook_secret: %w", err)
		}
		webhookEnc = enc
	}

	var createdByParam any
	if createdBy != "" {
		createdByParam = createdBy
	}

	row := s.pool.QueryRow(ctx, `
		INSERT INTO asset_stores (
			id, org_id, space_id, slug, name, provider, role, root_ref,
			auth_mode, credentials_enc, webhook_secret_enc, sync_mode,
			mirror_policy, quota_bytes, created_by
		)
		VALUES (
			$1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8,
			$9, $10, $11, $12,
			$13::jsonb, $14, $15::uuid
		)
		RETURNING id::text, org_id::text, space_id::text, slug, name, provider, role, root_ref,
		          auth_mode, credentials_enc IS NOT NULL, webhook_secret_enc IS NOT NULL,
		          sync_mode, sync_cursor, mirror_policy, quota_bytes, used_bytes,
		          status, last_synced_at, COALESCE(last_error, ''), created_by::text,
		          created_at, updated_at
	`, storeID, orgID, spaceID, slug, name, provider, role, rootRef,
		authMode, credEnc, webhookEnc, syncMode,
		mirrorPolicyBytes, quotaBytes, createdByParam)

	store, err := scanAssetStore(row)
	if err != nil {
		return AssetStore{}, mapPGError(err, "bind store")
	}
	store.SpaceSlug = spaceSlug

	s.publishEvent(ctx, EventStoreCreated, store.OrgID, store.SpaceID,
		fmt.Sprintf("fdb://%s/ext:cloud-assets/store/%s", spaceSlug, store.ID),
		map[string]any{
			"store_id": store.ID,
			"slug":     store.Slug,
			"provider": store.Provider,
			"role":     store.Role,
		})

	return store, nil
}

// GetStore fetches a single mounted asset store without exposing any credentials.
func (s *Service) GetStore(ctx context.Context, storeID string) (AssetStore, error) {
	normID, err := validateUUID("store_id", storeID, true)
	if err != nil {
		return AssetStore{}, err
	}

	row := s.pool.QueryRow(ctx, `
		SELECT a.id::text, a.org_id::text, a.space_id::text, a.slug, a.name, a.provider, a.role, a.root_ref,
		       a.auth_mode, a.credentials_enc IS NOT NULL, a.webhook_secret_enc IS NOT NULL,
		       a.sync_mode, a.sync_cursor, a.mirror_policy, a.quota_bytes, a.used_bytes,
		       a.status, a.last_synced_at, COALESCE(a.last_error, ''), a.created_by::text,
		       a.created_at, a.updated_at, sp.slug
		FROM asset_stores a
		JOIN spaces sp ON sp.id = a.space_id
		WHERE a.id = $1::uuid
	`, normID)

	store, err := scanAssetStoreWithSpaceSlug(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return AssetStore{}, ErrNotFound
		}
		return AssetStore{}, fmt.Errorf("cloudassets: get store: %w", err)
	}
	return store, nil
}

// ListStores returns all asset stores mounted in spaceID. Always returns a non-nil slice ([]).
func (s *Service) ListStores(ctx context.Context, spaceID string) ([]AssetStore, error) {
	normSpaceID, err := validateUUID("space_id", spaceID, true)
	if err != nil {
		return nil, err
	}

	rows, err := s.pool.Query(ctx, `
		SELECT a.id::text, a.org_id::text, a.space_id::text, a.slug, a.name, a.provider, a.role, a.root_ref,
		       a.auth_mode, a.credentials_enc IS NOT NULL, a.webhook_secret_enc IS NOT NULL,
		       a.sync_mode, a.sync_cursor, a.mirror_policy, a.quota_bytes, a.used_bytes,
		       a.status, a.last_synced_at, COALESCE(a.last_error, ''), a.created_by::text,
		       a.created_at, a.updated_at, sp.slug
		FROM asset_stores a
		JOIN spaces sp ON sp.id = a.space_id
		WHERE a.space_id = $1::uuid
		ORDER BY a.created_at ASC, a.id ASC
	`, normSpaceID)
	if err != nil {
		return nil, fmt.Errorf("cloudassets: list stores: %w", err)
	}
	defer rows.Close()

	out := make([]AssetStore, 0)
	for rows.Next() {
		st, err := scanAssetStoreWithSpaceSlug(rows)
		if err != nil {
			return nil, fmt.Errorf("cloudassets: scan store: %w", err)
		}
		out = append(out, st)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("cloudassets: iterate stores: %w", err)
	}
	return out, nil
}

// DeleteStore unmounts an asset store (cascading its sync runs and mapped store files).
func (s *Service) DeleteStore(ctx context.Context, storeID string) error {
	normID, err := validateUUID("store_id", storeID, true)
	if err != nil {
		return err
	}
	tag, err := s.pool.Exec(ctx, `DELETE FROM asset_stores WHERE id = $1::uuid`, normID)
	if err != nil {
		return fmt.Errorf("cloudassets: delete store: %w", err)
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}

// ListSyncRuns returns recent delta sync audit entries for a store. Always returns a non-nil slice ([]).
func (s *Service) ListSyncRuns(ctx context.Context, storeID string, limit int) ([]SyncRun, error) {
	normID, err := validateUUID("store_id", storeID, true)
	if err != nil {
		return nil, err
	}
	if limit <= 0 || limit > 200 {
		limit = 50
	}

	rows, err := s.pool.Query(ctx, `
		SELECT id::text, org_id::text, store_id::text, trigger, status, stats,
		       cursor_before, cursor_after, COALESCE(error, ''), started_at, finished_at
		FROM asset_store_sync_runs
		WHERE store_id = $1::uuid
		ORDER BY started_at DESC, id DESC
		LIMIT $2
	`, normID, limit)
	if err != nil {
		return nil, fmt.Errorf("cloudassets: list sync runs: %w", err)
	}
	defer rows.Close()

	out := make([]SyncRun, 0)
	for rows.Next() {
		r, err := scanSyncRun(rows)
		if err != nil {
			return nil, fmt.Errorf("cloudassets: scan sync run: %w", err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("cloudassets: iterate sync runs: %w", err)
	}
	return out, nil
}

// MarkLocalModified marks a tracked space_file as locally edited so a subsequent remote revision
// change will trigger a conflict copy instead of silently overwriting local edits.
func (s *Service) MarkLocalModified(ctx context.Context, fileID, newSHA256 string, newSizeBytes int64) error {
	if s.vfsWriter == nil {
		return fmt.Errorf("cloudassets: vfs file writer not configured")
	}
	normID, err := validateUUID("file_id", fileID, true)
	if err != nil {
		return err
	}
	updated, err := s.vfsWriter.MarkLocalModified(ctx, normID, newSHA256, newSizeBytes)
	if err != nil {
		return fmt.Errorf("cloudassets: mark local modified: %w", err)
	}
	if !updated {
		return ErrNotFound
	}
	return nil
}

// SyncDelta idempotently applies remoteItems onto the Space VFS via CloudFileWriter for storeID.
// When remoteItems is nil and a ProviderAdapter is registered for the store/provider,
// it automatically fetches the incremental delta page via adapter.ListDelta.
// Security & safety invariant: when a file has local modifications and its remote external_rev
// diverges, SyncDelta NEVER silently overwrites local edits; it creates a conflict copy named
// `<stem> (conflict YYYY-MM-DD HHMMSS)<ext>` and sets sync_state='conflict'.
func (s *Service) SyncDelta(ctx context.Context, storeID string, remoteItems []RemoteItem) (SyncRun, error) {
	return s.SyncDeltaWithOptions(ctx, SyncDeltaInput{
		StoreID:     storeID,
		Trigger:     TriggerManual,
		RemoteItems: remoteItems,
	})
}

// SyncStore pulls the next incremental delta batch from the store's registered ProviderAdapter
// and applies it via SyncDeltaWithOptions.
func (s *Service) SyncStore(ctx context.Context, storeID, trigger string) (SyncRun, error) {
	if strings.TrimSpace(trigger) == "" {
		trigger = TriggerManual
	}
	return s.SyncDeltaWithOptions(ctx, SyncDeltaInput{
		StoreID: storeID,
		Trigger: trigger,
	})
}

// SyncDeltaWithOptions executes an audited delta sync run with configurable trigger, cursor, and clock.
func (s *Service) SyncDeltaWithOptions(ctx context.Context, in SyncDeltaInput) (SyncRun, error) {
	store, err := s.GetStore(ctx, in.StoreID)
	if err != nil {
		return SyncRun{}, err
	}

	trigger := strings.ToLower(strings.TrimSpace(in.Trigger))
	if trigger == "" {
		trigger = TriggerManual
	}
	if !IsValidTrigger(trigger) {
		return SyncRun{}, fmt.Errorf("%w: invalid sync trigger %q", ErrInvalidInput, trigger)
	}

	syncNow := time.Now().UTC()
	if in.Now != nil && !in.Now.IsZero() {
		syncNow = in.Now.UTC()
	}

	items := in.RemoteItems
	nextCursor := in.NextCursor
	if items == nil {
		var adapter ProviderAdapter
		var hasAdapter bool
		if registered, ok := s.AdapterFor(store.ID, store.Provider); ok {
			adapter = registered
			hasAdapter = true
		} else if store.HasCredentials || (store.Provider == ProviderWebDAV && (strings.HasPrefix(store.RootRef, "http://") || strings.HasPrefix(store.RootRef, "https://"))) {
			resolved, resolveErr := s.resolveAdapterForStore(ctx, store)
			if resolveErr != nil {
				return s.recordFailedSyncRun(ctx, store, trigger, store.SyncCursor, resolveErr)
			}
			adapter = resolved
			hasAdapter = true
		}

		if hasAdapter {
			page, err := adapter.ListDelta(ctx, store.RootRef, store.SyncCursor)
			if err != nil {
				return s.recordFailedSyncRun(ctx, store, trigger, store.SyncCursor, err)
			}
			items = page.Items
			if nextCursor == nil && page.NextCursor != nil {
				nextCursor = page.NextCursor
			}
		} else {
			items = make([]RemoteItem, 0)
		}
	}
	if nextCursor == nil {
		nextCursor = map[string]any{
			"synced_at":  syncNow.Format(time.RFC3339Nano),
			"item_count": len(items),
		}
	}

	cursorBeforeBytes, _ := json.Marshal(store.SyncCursor)
	runID := uuid.NewString()

	if _, err := s.pool.Exec(ctx, `
		INSERT INTO asset_store_sync_runs (id, org_id, store_id, trigger, status, cursor_before, started_at)
		VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::jsonb, $7)
	`, runID, store.OrgID, store.ID, trigger, SyncRunRunning, cursorBeforeBytes, syncNow); err != nil {
		return SyncRun{}, fmt.Errorf("cloudassets: insert sync run: %w", err)
	}

	_, _ = s.pool.Exec(ctx, `
		UPDATE asset_stores SET status = $2, updated_at = now() WHERE id = $1::uuid
	`, store.ID, StatusSyncing)

	type conflictEventInfo struct {
		fileID       string
		copyID       string
		relPath      string
		conflictPath string
		remoteRev    string
	}
	var conflictEvents []conflictEventInfo
	var syncedFileEvents []FileSyncedEvent
	var stats SyncStats

	if s.vfsWriter == nil {
		return SyncRun{}, fmt.Errorf("cloudassets: vfs file writer not configured")
	}
	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return s.finalizeFailedSyncRun(ctx, store, runID, trigger, store.SyncCursor, err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	applyErr := func() error {
		for _, item := range items {
			if item.IsDir {
				stats.Skipped++
				continue
			}
			extID := strings.TrimSpace(item.ExternalID)
			if extID == "" {
				return fmt.Errorf("%w: remote item external_id is required", ErrInvalidInput)
			}

			existing, foundByExt, err := s.vfsWriter.LookupByExternalTx(ctx, tx, store.ID, extID)
			if err != nil {
				return err
			}

			if item.Deleted {
				if foundByExt {
					if err := s.vfsWriter.SoftDeleteFileTx(ctx, tx, existing.ID, syncNow); err != nil {
						return fmt.Errorf("cloudassets: soft-delete remote file: %w", err)
					}
					stats.Deleted++
				} else {
					stats.Unchanged++
				}
				continue
			}

			relPath, err := normalizeRelPath(item.RelPath)
			if err != nil {
				return err
			}
			mimeType := strings.TrimSpace(item.MimeType)
			if mimeType == "" {
				mimeType = "application/octet-stream"
			}
			extRev := strings.TrimSpace(item.ExternalRev)
			itemSHA := strings.TrimSpace(item.SHA256)

			if foundByExt {
				localMod := isFileLocallyModified(existing)
				revChanged := extRev != existing.ExternalRev
				shaChanged := itemSHA != "" && existing.SHA256 != "" && itemSHA != existing.SHA256
				pathChanged := relPath != existing.RelPath

				if !localMod && !revChanged && !pathChanged && !shaChanged && existing.SyncState != SyncStateConflict {
					// Idempotent no-op when revision and path are unchanged and local row is clean.
					stats.Unchanged++
					stats.TotalBytes += existing.SizeBytes
					continue
				}

				if (localMod || existing.SyncState == SyncStateConflict) && (revChanged || shaChanged) {
					// ZERO SILENT OVERWRITE: preserve local file untouched and create a conflict copy.
					copyPath, err := s.nextAvailableConflictPath(ctx, tx, store.SpaceID, existing.RelPath, syncNow)
					if err != nil {
						return err
					}
					copyID, err := s.insertConflictCopy(ctx, tx, store, existing, copyPath, item, mimeType, syncNow)
					if err != nil {
						return err
					}
					if err := s.markPrimaryFileConflicted(ctx, tx, existing, copyID, copyPath, extRev, itemSHA, syncNow); err != nil {
						return err
					}
					stats.Conflicts++
					stats.TotalBytes += existing.SizeBytes + item.SizeBytes
					conflictEvents = append(conflictEvents, conflictEventInfo{
						fileID:       existing.ID,
						copyID:       copyID,
						relPath:      existing.RelPath,
						conflictPath: copyPath,
						remoteRev:    extRev,
					})
					continue
				}

				// If renamed remotely into an occupied local path, protect the occupant with a conflict copy.
				if pathChanged {
					occupant, hasOccupant, err := s.vfsWriter.LookupByPathTx(ctx, tx, store.SpaceID, relPath)
					if err != nil {
						return err
					}
					if hasOccupant && occupant.ID != existing.ID {
						copyPath, err := s.nextAvailableConflictPath(ctx, tx, store.SpaceID, relPath, syncNow)
						if err != nil {
							return err
						}
						copyID, err := s.insertConflictCopy(ctx, tx, store, occupant, copyPath, item, mimeType, syncNow)
						if err != nil {
							return err
						}
						if err := s.markPrimaryFileConflicted(ctx, tx, occupant, copyID, copyPath, extRev, itemSHA, syncNow); err != nil {
							return err
						}
						stats.Conflicts++
						stats.TotalBytes += occupant.SizeBytes + item.SizeBytes
						conflictEvents = append(conflictEvents, conflictEventInfo{
							fileID:       occupant.ID,
							copyID:       copyID,
							relPath:      occupant.RelPath,
							conflictPath: copyPath,
							remoteRev:    extRev,
						})
						continue
					}
				}

				// Clean remote update (no local conflict).
				newReplica := cloneMap(existing.ReplicaState)
				newReplica["synced_rev"] = extRev
				newReplica["synced_sha256"] = itemSHA
				newReplica["local_dirty"] = false
				delete(newReplica, "conflict_copy_id")
				delete(newReplica, "conflict_copy_path")
				delete(newReplica, "conflict_remote_rev")
				delete(newReplica, "conflict_remote_sha256")
				delete(newReplica, "conflict_detected_at")
				replicaBytes, _ := json.Marshal(newReplica)

				sizeVal := item.SizeBytes
				if err := s.vfsWriter.UpdateCloudFileTx(ctx, tx, platformdb.CloudFileUpdate{
					ID:           existing.ID,
					RelPath:      &relPath,
					SizeBytes:    &sizeVal,
					MimeType:     &mimeType,
					SHA256:       &itemSHA,
					ExternalRev:  &extRev,
					SyncState:    SyncStateSynced,
					ReplicaState: replicaBytes,
					Timestamp:    syncNow,
				}); err != nil {
					return fmt.Errorf("cloudassets: update synced vfs file: %w", err)
				}
				if err := s.vfsWriter.AppendCloudFileVersionTx(ctx, tx, existing.ID, itemSHA, extRev, item.SizeBytes, "cloud delta sync"); err != nil {
					return err
				}
				stats.Updated++
				stats.TotalBytes += item.SizeBytes
				syncedFileEvents = append(syncedFileEvents, FileSyncedEvent{
					OrgID:       store.OrgID,
					SpaceID:     store.SpaceID,
					SpaceSlug:   store.SpaceSlug,
					StoreID:     store.ID,
					Provider:    store.Provider,
					FileID:      existing.ID,
					RelPath:     relPath,
					MimeType:    mimeType,
					SizeBytes:   item.SizeBytes,
					ExternalID:  extID,
					ExternalRev: extRev,
					Action:      "updated",
				})
				continue
			}

			// Not found by (storage_id, external_id): check whether an independent active file already occupies relPath.
			occupant, hasOccupant, err := s.vfsWriter.LookupByPathTx(ctx, tx, store.SpaceID, relPath)
			if err != nil {
				return err
			}
			if hasOccupant {
				// Path collision with an existing local file -> zero silent overwrite!
				copyPath, err := s.nextAvailableConflictPath(ctx, tx, store.SpaceID, relPath, syncNow)
				if err != nil {
					return err
				}
				copyID, err := s.insertConflictCopy(ctx, tx, store, occupant, copyPath, item, mimeType, syncNow)
				if err != nil {
					return err
				}
				if err := s.markPrimaryFileConflicted(ctx, tx, occupant, copyID, copyPath, extRev, itemSHA, syncNow); err != nil {
					return err
				}
				stats.Conflicts++
				stats.TotalBytes += occupant.SizeBytes + item.SizeBytes
				conflictEvents = append(conflictEvents, conflictEventInfo{
					fileID:       occupant.ID,
					copyID:       copyID,
					relPath:      occupant.RelPath,
					conflictPath: copyPath,
					remoteRev:    extRev,
				})
				continue
			}

			// Brand-new remote file: insert clean VFS file row + initial version via CloudFileWriter.
			newFileID := uuid.NewString()
			replicaBytes, _ := json.Marshal(map[string]any{
				"synced_rev":    extRev,
				"synced_sha256": itemSHA,
				"local_dirty":   false,
				"provider":      store.Provider,
			})
			if err := s.vfsWriter.InsertCloudFileTx(ctx, tx, platformdb.CloudFileInsert{
				ID:           newFileID,
				SpaceID:      store.SpaceID,
				StorageID:    store.ID,
				RelPath:      relPath,
				SizeBytes:    item.SizeBytes,
				MimeType:     mimeType,
				SHA256:       itemSHA,
				ExternalID:   extID,
				ExternalRev:  extRev,
				SyncState:    SyncStateSynced,
				CacheState:   CacheStateNone,
				ReplicaState: replicaBytes,
				Timestamp:    syncNow,
			}); err != nil {
				return fmt.Errorf("cloudassets: insert synced vfs file: %w", err)
			}
			if err := s.vfsWriter.AppendCloudFileVersionTx(ctx, tx, newFileID, itemSHA, extRev, item.SizeBytes, "initial cloud delta sync"); err != nil {
				return err
			}
			stats.Added++
			stats.TotalBytes += item.SizeBytes
			syncedFileEvents = append(syncedFileEvents, FileSyncedEvent{
				OrgID:       store.OrgID,
				SpaceID:     store.SpaceID,
				SpaceSlug:   store.SpaceSlug,
				StoreID:     store.ID,
				Provider:    store.Provider,
				FileID:      newFileID,
				RelPath:     relPath,
				MimeType:    mimeType,
				SizeBytes:   item.SizeBytes,
				ExternalID:  extID,
				ExternalRev: extRev,
				Action:      "added",
			})
		}

		// Recompute total active bytes owned by this store via CloudFileWriter.
		usedBytes, err := s.vfsWriter.SumStoreBytesTx(ctx, tx, store.ID)
		if err != nil {
			return fmt.Errorf("cloudassets: sum store used_bytes: %w", err)
		}

		nextCursorBytes, _ := json.Marshal(nextCursor)
		statsBytes, _ := json.Marshal(stats)
		finishedAt := time.Now().UTC()

		if _, err := tx.Exec(ctx, `
			UPDATE asset_stores
			SET status         = $2,
			    sync_cursor    = $3::jsonb,
			    used_bytes     = $4,
			    last_synced_at = $5,
			    last_error     = NULL,
			    updated_at     = $5
			WHERE id = $1::uuid
		`, store.ID, StatusReady, nextCursorBytes, usedBytes, finishedAt); err != nil {
			return fmt.Errorf("cloudassets: update asset_store after sync: %w", err)
		}

		if _, err := tx.Exec(ctx, `
			UPDATE asset_store_sync_runs
			SET status       = $2,
			    stats        = $3::jsonb,
			    cursor_after = $4::jsonb,
			    finished_at  = $5
			WHERE id = $1::uuid
		`, runID, SyncRunSucceeded, statsBytes, nextCursorBytes, finishedAt); err != nil {
			return fmt.Errorf("cloudassets: finalize sync run: %w", err)
		}

		return nil
	}()

	if applyErr != nil {
		_ = tx.Rollback(ctx)
		return s.finalizeFailedSyncRun(ctx, store, runID, trigger, store.SyncCursor, applyErr)
	}

	if err := tx.Commit(ctx); err != nil {
		return s.finalizeFailedSyncRun(ctx, store, runID, trigger, store.SyncCursor, err)
	}

	var run SyncRun
	row := s.pool.QueryRow(ctx, `
		SELECT id::text, org_id::text, store_id::text, trigger, status, stats,
		       cursor_before, cursor_after, COALESCE(error, ''), started_at, finished_at
		FROM asset_store_sync_runs
		WHERE id = $1::uuid
	`, runID)
	run, err = scanSyncRun(row)
	if err != nil {
		return SyncRun{}, fmt.Errorf("cloudassets: reload sync run: %w", err)
	}

	s.publishEvent(ctx, EventStoreSynced, store.OrgID, store.SpaceID,
		fmt.Sprintf("fdb://%s/ext:cloud-assets/store/%s", store.SpaceSlug, store.ID),
		map[string]any{
			"run_id":   run.ID,
			"store_id": store.ID,
			"stats":    run.Stats,
		})

	for _, ce := range conflictEvents {
		s.publishEvent(ctx, EventConflictDetected, store.OrgID, store.SpaceID,
			fmt.Sprintf("fdb://%s/vfs/file/%s", store.SpaceSlug, ce.fileID),
			map[string]any{
				"store_id":      store.ID,
				"file_id":       ce.fileID,
				"copy_id":       ce.copyID,
				"rel_path":      ce.relPath,
				"conflict_path": ce.conflictPath,
				"remote_rev":    ce.remoteRev,
			})
	}

	s.mu.RLock()
	onFileSynced := s.onFileSynced
	s.mu.RUnlock()
	if onFileSynced != nil {
		for _, fe := range syncedFileEvents {
			onFileSynced(ctx, fe)
		}
	}

	return run, nil
}

// ListConflicts returns all active conflicted files & conflict copies in spaceID.
// Always returns a non-nil slice ([]).
func (s *Service) ListConflicts(ctx context.Context, spaceID string) ([]ConflictRecord, error) {
	if s.vfsWriter == nil {
		return nil, fmt.Errorf("cloudassets: vfs file writer not configured")
	}
	normSpaceID, err := validateUUID("space_id", spaceID, true)
	if err != nil {
		return nil, err
	}

	files, err := s.vfsWriter.ListConflictedFiles(ctx, normSpaceID, SyncStateConflict)
	if err != nil {
		return nil, fmt.Errorf("cloudassets: list conflicts: %w", err)
	}
	slugByStore := s.loadStoreSlugMap(ctx, normSpaceID)
	out := make([]ConflictRecord, 0, len(files))
	for _, f := range files {
		out = append(out, cloudRowToConflictRecord(f, slugByStore[f.StorageID]))
	}
	return out, nil
}

// ResolveConflict resolves a conflicted file (or its linked conflict copy) using one of:
// `keep_local`, `keep_remote`, or `keep_both`.
func (s *Service) ResolveConflict(ctx context.Context, fileID, resolution string) (ConflictRecord, error) {
	if s.vfsWriter == nil {
		return ConflictRecord{}, fmt.Errorf("cloudassets: vfs file writer not configured")
	}
	normFileID, err := validateUUID("file_id", fileID, true)
	if err != nil {
		return ConflictRecord{}, err
	}
	res := strings.ToLower(strings.TrimSpace(resolution))
	if !IsValidResolution(res) {
		return ConflictRecord{}, fmt.Errorf("%w: resolution must be keep_local|keep_remote|keep_both, got %q", ErrInvalidInput, resolution)
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return ConflictRecord{}, fmt.Errorf("cloudassets: begin resolve conflict: %w", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()

	target, found, err := s.vfsWriter.LookupByIDTx(ctx, tx, normFileID)
	if err != nil {
		return ConflictRecord{}, err
	}
	if !found {
		return ConflictRecord{}, ErrNotFound
	}
	if target.SyncState != SyncStateConflict {
		return ConflictRecord{}, fmt.Errorf("%w: file %s is not in conflict state (state=%q)", ErrConflict, target.ID, target.SyncState)
	}

	// Determine primary file and conflict copy pair regardless of which ID was supplied.
	primary := target
	var copyRow platformdb.CloudFileRow
	hasCopy := false

	if ofID := stringFromMap(target.ReplicaState, "conflict_of_file_id"); ofID != "" {
		copyRow = target
		hasCopy = true
		p, ok, err := s.vfsWriter.LookupByIDTx(ctx, tx, ofID)
		if err != nil {
			return ConflictRecord{}, err
		}
		if ok {
			primary = p
		}
	} else if cID := stringFromMap(target.ReplicaState, "conflict_copy_id"); cID != "" {
		c, ok, err := s.vfsWriter.LookupByIDTx(ctx, tx, cID)
		if err != nil {
			return ConflictRecord{}, err
		}
		if ok {
			copyRow = c
			hasCopy = true
		}
	}

	now := time.Now().UTC()
	cleanPrimaryReplica := clearConflictMetadata(primary.ReplicaState)
	cleanPrimaryReplica["local_dirty"] = false
	cleanPrimaryReplica["last_resolution"] = res
	cleanPrimaryReplica["resolved_at"] = now.Format(time.RFC3339)

	switch res {
	case ResolveKeepLocal:
		newRev := primary.ExternalRev
		if remoteRev := stringFromMap(primary.ReplicaState, "conflict_remote_rev"); remoteRev != "" {
			newRev = remoteRev
		}
		cleanPrimaryReplica["synced_sha256"] = primary.SHA256
		cleanPrimaryReplica["synced_rev"] = newRev
		replicaBytes, _ := json.Marshal(cleanPrimaryReplica)

		if err := s.vfsWriter.UpdateCloudFileTx(ctx, tx, platformdb.CloudFileUpdate{
			ID:           primary.ID,
			ExternalRev:  &newRev,
			SyncState:    SyncStateSynced,
			ReplicaState: replicaBytes,
			Timestamp:    now,
		}); err != nil {
			return ConflictRecord{}, fmt.Errorf("cloudassets: keep_local update primary: %w", err)
		}
		if hasCopy && copyRow.ID != primary.ID {
			if err := s.vfsWriter.SoftDeleteFileTx(ctx, tx, copyRow.ID, now); err != nil {
				return ConflictRecord{}, fmt.Errorf("cloudassets: keep_local soft-delete copy: %w", err)
			}
		}

	case ResolveKeepRemote:
		newSHA := primary.SHA256
		newSize := primary.SizeBytes
		newMime := primary.MimeType
		newRev := primary.ExternalRev
		if hasCopy && copyRow.ID != primary.ID {
			newSHA = copyRow.SHA256
			newSize = copyRow.SizeBytes
			newMime = copyRow.MimeType
			if copyRow.ExternalRev != "" {
				newRev = copyRow.ExternalRev
			}
		} else if remoteRev := stringFromMap(primary.ReplicaState, "conflict_remote_rev"); remoteRev != "" {
			newRev = remoteRev
		}
		cleanPrimaryReplica["synced_sha256"] = newSHA
		cleanPrimaryReplica["synced_rev"] = newRev
		replicaBytes, _ := json.Marshal(cleanPrimaryReplica)

		if err := s.vfsWriter.UpdateCloudFileTx(ctx, tx, platformdb.CloudFileUpdate{
			ID:           primary.ID,
			SizeBytes:    &newSize,
			MimeType:     &newMime,
			SHA256:       &newSHA,
			ExternalRev:  &newRev,
			SyncState:    SyncStateSynced,
			ReplicaState: replicaBytes,
			Timestamp:    now,
		}); err != nil {
			return ConflictRecord{}, fmt.Errorf("cloudassets: keep_remote update primary: %w", err)
		}
		if err := s.vfsWriter.AppendCloudFileVersionTx(ctx, tx, primary.ID, newSHA, newRev, newSize, "conflict resolved: keep_remote"); err != nil {
			return ConflictRecord{}, err
		}
		if hasCopy && copyRow.ID != primary.ID {
			if err := s.vfsWriter.SoftDeleteFileTx(ctx, tx, copyRow.ID, now); err != nil {
				return ConflictRecord{}, fmt.Errorf("cloudassets: keep_remote soft-delete copy: %w", err)
			}
		}

	case ResolveKeepBoth:
		cleanPrimaryReplica["synced_sha256"] = primary.SHA256
		cleanPrimaryReplica["synced_rev"] = primary.ExternalRev
		primaryBytes, _ := json.Marshal(cleanPrimaryReplica)
		if err := s.vfsWriter.UpdateCloudFileTx(ctx, tx, platformdb.CloudFileUpdate{
			ID:           primary.ID,
			SyncState:    SyncStateSynced,
			ReplicaState: primaryBytes,
			Timestamp:    now,
		}); err != nil {
			return ConflictRecord{}, fmt.Errorf("cloudassets: keep_both update primary: %w", err)
		}
		if hasCopy && copyRow.ID != primary.ID {
			cleanCopyReplica := clearConflictMetadata(copyRow.ReplicaState)
			cleanCopyReplica["local_dirty"] = false
			cleanCopyReplica["synced_sha256"] = copyRow.SHA256
			cleanCopyReplica["synced_rev"] = copyRow.ExternalRev
			cleanCopyReplica["last_resolution"] = res
			copyBytes, _ := json.Marshal(cleanCopyReplica)
			if err := s.vfsWriter.UpdateCloudFileTx(ctx, tx, platformdb.CloudFileUpdate{
				ID:           copyRow.ID,
				SyncState:    SyncStateSynced,
				ReplicaState: copyBytes,
				Timestamp:    now,
			}); err != nil {
				return ConflictRecord{}, fmt.Errorf("cloudassets: keep_both update copy: %w", err)
			}
		}
	}

	reloaded, ok, err := s.vfsWriter.LookupByIDTx(ctx, tx, primary.ID)
	if err != nil || !ok {
		return ConflictRecord{}, fmt.Errorf("cloudassets: reload resolved file: %w", err)
	}
	var storeSlug string
	if reloaded.StorageID != "" {
		_ = tx.QueryRow(ctx, `SELECT slug FROM asset_stores WHERE id = $1::uuid`, reloaded.StorageID).Scan(&storeSlug)
	}
	resolved := cloudRowToConflictRecord(reloaded, storeSlug)

	var orgID, spaceSlug string
	_ = tx.QueryRow(ctx, `SELECT org_id::text, slug FROM spaces WHERE id = $1::uuid`, primary.SpaceID).Scan(&orgID, &spaceSlug)

	if err := tx.Commit(ctx); err != nil {
		return ConflictRecord{}, fmt.Errorf("cloudassets: commit resolve conflict: %w", err)
	}

	if spaceSlug != "" {
		s.publishEvent(ctx, EventConflictResolved, orgID, primary.SpaceID,
			fmt.Sprintf("fdb://%s/vfs/file/%s", spaceSlug, primary.ID),
			map[string]any{
				"file_id":    primary.ID,
				"resolution": res,
				"rel_path":   resolved.RelPath,
			})
	}

	return resolved, nil
}

// ListStorageEntries implements the backing query for extsdk.StorageExtension.List.
func (s *Service) ListStorageEntries(ctx context.Context, prefix string) ([]extsdk.StorageEntry, error) {
	if s.vfsWriter == nil {
		return nil, fmt.Errorf("cloudassets: vfs file writer not configured")
	}
	cleanPrefix := strings.TrimPrefix(strings.TrimSpace(prefix), "/")
	rows, err := s.vfsWriter.ListCloudEntries(ctx, cleanPrefix, 500)
	if err != nil {
		return nil, fmt.Errorf("cloudassets: list storage entries: %w", err)
	}
	entries := make([]extsdk.StorageEntry, 0, len(rows))
	for _, r := range rows {
		entries = append(entries, extsdk.StorageEntry{
			ExternalID:  r.ExternalID,
			ExternalRev: r.ExternalRev,
			RelPath:     r.RelPath,
			SizeBytes:   r.SizeBytes,
			SHA256:      r.SHA256,
			MimeType:    r.MimeType,
			ModifiedAt:  r.ModifiedAt,
		})
	}
	return entries, nil
}

// StatStorageEntry implements the backing lookup for extsdk.StorageExtension.Stat.
func (s *Service) StatStorageEntry(ctx context.Context, externalID string) (*extsdk.StorageEntry, error) {
	if s.vfsWriter == nil {
		return nil, fmt.Errorf("cloudassets: vfs file writer not configured")
	}
	extID := strings.TrimSpace(externalID)
	if extID == "" {
		return nil, fmt.Errorf("%w: external_id is required", ErrInvalidInput)
	}
	r, err := s.vfsWriter.StatCloudEntry(ctx, extID)
	if err != nil {
		if errors.Is(err, platformdb.ErrCloudFileNotFound) {
			return nil, ErrNotFound
		}
		return nil, fmt.Errorf("cloudassets: stat storage entry: %w", err)
	}
	return &extsdk.StorageEntry{
		ExternalID:  r.ExternalID,
		ExternalRev: r.ExternalRev,
		RelPath:     r.RelPath,
		SizeBytes:   r.SizeBytes,
		SHA256:      r.SHA256,
		MimeType:    r.MimeType,
		ModifiedAt:  r.ModifiedAt,
	}, nil
}

// Internal helpers.

func (s *Service) loadStoreSlugMap(ctx context.Context, spaceID string) map[string]string {
	out := make(map[string]string)
	if s == nil || s.pool == nil {
		return out
	}
	rows, err := s.pool.Query(ctx, `SELECT id::text, slug FROM asset_stores WHERE space_id = $1::uuid`, spaceID)
	if err != nil {
		return out
	}
	defer rows.Close()
	for rows.Next() {
		var id, slug string
		if rows.Scan(&id, &slug) == nil {
			out[id] = slug
		}
	}
	return out
}

func cloudRowToConflictRecord(f platformdb.CloudFileRow, storeSlug string) ConflictRecord {
	remoteRev := stringFromMap(f.ReplicaState, "conflict_remote_rev")
	if remoteRev == "" {
		remoteRev = stringFromMap(f.ReplicaState, "remote_rev")
	}
	return ConflictRecord{
		ID:               f.ID,
		SpaceID:          f.SpaceID,
		StorageID:        f.StorageID,
		StoreSlug:        storeSlug,
		RelPath:          f.RelPath,
		ExternalID:       f.ExternalID,
		ExternalRev:      f.ExternalRev,
		SizeBytes:        f.SizeBytes,
		SHA256:           f.SHA256,
		SyncState:        f.SyncState,
		CacheState:       f.CacheState,
		ConflictOfFileID: stringFromMap(f.ReplicaState, "conflict_of_file_id"),
		ConflictCopyID:   stringFromMap(f.ReplicaState, "conflict_copy_id"),
		ConflictCopyPath: stringFromMap(f.ReplicaState, "conflict_copy_path"),
		RemoteRev:        remoteRev,
		ReplicaState:     f.ReplicaState,
		UpdatedAt:        f.UpdatedAt,
	}
}

func isFileLocallyModified(f platformdb.CloudFileRow) bool {
	if f.SyncState == SyncStateUploading {
		return true
	}
	if dirty, ok := f.ReplicaState["local_dirty"].(bool); ok && dirty {
		return true
	}
	if syncedSHA := stringFromMap(f.ReplicaState, "synced_sha256"); syncedSHA != "" && f.SHA256 != syncedSHA {
		return true
	}
	if f.LastVerifiedAt != nil && f.UpdatedAt.After(f.LastVerifiedAt.Add(time.Millisecond)) {
		return true
	}
	return false
}

func (s *Service) nextAvailableConflictPath(ctx context.Context, tx pgx.Tx, spaceID, relPath string, at time.Time) (string, error) {
	for attempt := 1; attempt <= 99; attempt++ {
		candidate := formatConflictPathWithAttempt(relPath, at, attempt)
		exists, err := s.vfsWriter.PathExistsTx(ctx, tx, spaceID, candidate)
		if err != nil {
			return "", fmt.Errorf("cloudassets: check conflict path: %w", err)
		}
		if !exists {
			return candidate, nil
		}
	}
	return "", fmt.Errorf("%w: unable to allocate unique conflict path for %q", ErrConflict, relPath)
}

func (s *Service) insertConflictCopy(
	ctx context.Context,
	tx pgx.Tx,
	store AssetStore,
	primary platformdb.CloudFileRow,
	copyPath string,
	item RemoteItem,
	mimeType string,
	syncNow time.Time,
) (string, error) {
	copyID := uuid.NewString()
	copyReplicaBytes, _ := json.Marshal(map[string]any{
		"conflict_of_file_id":     primary.ID,
		"conflict_of_rel_path":    primary.RelPath,
		"conflict_of_external_id": item.ExternalID,
		"conflict_origin":         "remote",
		"remote_rev":              item.ExternalRev,
		"detected_at":             syncNow.Format(time.RFC3339),
	})
	if err := s.vfsWriter.InsertCloudFileTx(ctx, tx, platformdb.CloudFileInsert{
		ID:           copyID,
		SpaceID:      store.SpaceID,
		StorageID:    store.ID,
		RelPath:      copyPath,
		SizeBytes:    item.SizeBytes,
		MimeType:     mimeType,
		SHA256:       strings.TrimSpace(item.SHA256),
		ExternalRev:  strings.TrimSpace(item.ExternalRev),
		SyncState:    SyncStateConflict,
		CacheState:   CacheStateNone,
		ReplicaState: copyReplicaBytes,
		Timestamp:    syncNow,
	}); err != nil {
		return "", fmt.Errorf("cloudassets: insert conflict copy: %w", err)
	}
	return copyID, nil
}

func (s *Service) markPrimaryFileConflicted(
	ctx context.Context,
	tx pgx.Tx,
	primary platformdb.CloudFileRow,
	copyID, copyPath, remoteRev, remoteSHA string,
	syncNow time.Time,
) error {
	updatedReplica := cloneMap(primary.ReplicaState)
	updatedReplica["conflict_copy_id"] = copyID
	updatedReplica["conflict_copy_path"] = copyPath
	updatedReplica["conflict_remote_rev"] = remoteRev
	if remoteSHA != "" {
		updatedReplica["conflict_remote_sha256"] = remoteSHA
	}
	updatedReplica["conflict_detected_at"] = syncNow.Format(time.RFC3339)
	replicaBytes, _ := json.Marshal(updatedReplica)
	if err := s.vfsWriter.MarkConflictedTx(ctx, tx, primary.ID, SyncStateConflict, replicaBytes); err != nil {
		return fmt.Errorf("cloudassets: mark primary file conflicted: %w", err)
	}
	return nil
}

func (s *Service) recordFailedSyncRun(ctx context.Context, store AssetStore, trigger string, cursorBefore map[string]any, syncErr error) (SyncRun, error) {
	now := time.Now().UTC()
	runID := uuid.NewString()
	cursorBytes, _ := json.Marshal(cursorBefore)
	_, _ = s.pool.Exec(ctx, `
		INSERT INTO asset_store_sync_runs (id, org_id, store_id, trigger, status, cursor_before, error, started_at, finished_at)
		VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6::jsonb, $7, $8, $8)
	`, runID, store.OrgID, store.ID, trigger, SyncRunFailed, cursorBytes, syncErr.Error(), now)
	_, _ = s.pool.Exec(ctx, `
		UPDATE asset_stores SET status = $2, last_error = $3, updated_at = $4 WHERE id = $1::uuid
	`, store.ID, StatusError, syncErr.Error(), now)
	return SyncRun{
		ID:           runID,
		OrgID:        store.OrgID,
		StoreID:      store.ID,
		Trigger:      trigger,
		Status:       SyncRunFailed,
		CursorBefore: cursorBefore,
		CursorAfter:  map[string]any{},
		Error:        syncErr.Error(),
		StartedAt:    now,
		FinishedAt:   &now,
	}, syncErr
}

func (s *Service) finalizeFailedSyncRun(ctx context.Context, store AssetStore, runID, trigger string, cursorBefore map[string]any, syncErr error) (SyncRun, error) {
	now := time.Now().UTC()
	_, _ = s.pool.Exec(ctx, `
		UPDATE asset_store_sync_runs
		SET status = $2, error = $3, finished_at = $4
		WHERE id = $1::uuid
	`, runID, SyncRunFailed, syncErr.Error(), now)
	_, _ = s.pool.Exec(ctx, `
		UPDATE asset_stores SET status = $2, last_error = $3, updated_at = $4 WHERE id = $1::uuid
	`, store.ID, StatusError, syncErr.Error(), now)
	return SyncRun{
		ID:           runID,
		OrgID:        store.OrgID,
		StoreID:      store.ID,
		Trigger:      trigger,
		Status:       SyncRunFailed,
		CursorBefore: cursorBefore,
		CursorAfter:  map[string]any{},
		Error:        syncErr.Error(),
		StartedAt:    now,
		FinishedAt:   &now,
	}, syncErr
}

func (s *Service) resolveSpace(ctx context.Context, orgID, spaceID, spaceSlug string) (string, string, string, string, error) {
	normSpaceID, err := validateUUID("space_id", spaceID, false)
	if err != nil {
		return "", "", "", "", err
	}
	normOrgID, err := validateUUID("org_id", orgID, false)
	if err != nil {
		return "", "", "", "", err
	}
	slug := strings.TrimSpace(spaceSlug)

	var outOrgID, outSpaceID, outSlug, outPolicy string
	switch {
	case normSpaceID != "":
		err = s.pool.QueryRow(ctx, `
			SELECT org_id::text, id::text, slug, model_policy
			FROM spaces
			WHERE id = $1::uuid
		`, normSpaceID).Scan(&outOrgID, &outSpaceID, &outSlug, &outPolicy)
	case slug != "" && normOrgID != "":
		err = s.pool.QueryRow(ctx, `
			SELECT org_id::text, id::text, slug, model_policy
			FROM spaces
			WHERE org_id = $1::uuid AND slug = $2
		`, normOrgID, slug).Scan(&outOrgID, &outSpaceID, &outSlug, &outPolicy)
	case slug != "":
		err = s.pool.QueryRow(ctx, `
			SELECT org_id::text, id::text, slug, model_policy
			FROM spaces
			WHERE slug = $1
			ORDER BY created_at ASC
			LIMIT 1
		`, slug).Scan(&outOrgID, &outSpaceID, &outSlug, &outPolicy)
	default:
		return "", "", "", "", fmt.Errorf("%w: space_id or space_slug is required", ErrInvalidInput)
	}

	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return "", "", "", "", fmt.Errorf("%w: space", ErrNotFound)
		}
		return "", "", "", "", fmt.Errorf("cloudassets: resolve space: %w", err)
	}
	return outOrgID, outSpaceID, outSlug, outPolicy, nil
}

func (s *Service) publishEvent(ctx context.Context, eventType, orgID, spaceID, subjectURI string, payload map[string]any) {
	if s.eventBus == nil {
		return
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return
	}
	_ = s.eventBus.Publish(ctx, drivers.Event{
		SpecVersion: drivers.CloudEventsSpecVersion,
		ID:          uuid.NewString(),
		Type:        eventType,
		Source:      ModuleID,
		OrgID:       orgID,
		SpaceID:     spaceID,
		SubjectURI:  subjectURI,
		Time:        time.Now().UTC(),
		Data:        raw,
	})
}

type rowScanner interface {
	Scan(dest ...any) error
}

func scanAssetStore(r rowScanner) (AssetStore, error) {
	var st AssetStore
	var rawCursor, rawPolicy []byte
	var createdBy *string
	if err := r.Scan(
		&st.ID,
		&st.OrgID,
		&st.SpaceID,
		&st.Slug,
		&st.Name,
		&st.Provider,
		&st.Role,
		&st.RootRef,
		&st.AuthMode,
		&st.HasCredentials,
		&st.HasWebhookSecret,
		&st.SyncMode,
		&rawCursor,
		&rawPolicy,
		&st.QuotaBytes,
		&st.UsedBytes,
		&st.Status,
		&st.LastSyncedAt,
		&st.LastError,
		&createdBy,
		&st.CreatedAt,
		&st.UpdatedAt,
	); err != nil {
		return AssetStore{}, err
	}
	st.SyncCursor = decodeJSONMap(rawCursor)
	st.MirrorPolicy = decodeMirrorPolicy(rawPolicy)
	if createdBy != nil {
		st.CreatedBy = *createdBy
	}
	return st, nil
}

func scanAssetStoreWithSpaceSlug(r rowScanner) (AssetStore, error) {
	var st AssetStore
	var rawCursor, rawPolicy []byte
	var createdBy *string
	if err := r.Scan(
		&st.ID,
		&st.OrgID,
		&st.SpaceID,
		&st.Slug,
		&st.Name,
		&st.Provider,
		&st.Role,
		&st.RootRef,
		&st.AuthMode,
		&st.HasCredentials,
		&st.HasWebhookSecret,
		&st.SyncMode,
		&rawCursor,
		&rawPolicy,
		&st.QuotaBytes,
		&st.UsedBytes,
		&st.Status,
		&st.LastSyncedAt,
		&st.LastError,
		&createdBy,
		&st.CreatedAt,
		&st.UpdatedAt,
		&st.SpaceSlug,
	); err != nil {
		return AssetStore{}, err
	}
	st.SyncCursor = decodeJSONMap(rawCursor)
	st.MirrorPolicy = decodeMirrorPolicy(rawPolicy)
	if createdBy != nil {
		st.CreatedBy = *createdBy
	}
	return st, nil
}

func scanSyncRun(r rowScanner) (SyncRun, error) {
	var run SyncRun
	var rawStats, rawBefore, rawAfter []byte
	if err := r.Scan(
		&run.ID,
		&run.OrgID,
		&run.StoreID,
		&run.Trigger,
		&run.Status,
		&rawStats,
		&rawBefore,
		&rawAfter,
		&run.Error,
		&run.StartedAt,
		&run.FinishedAt,
	); err != nil {
		return SyncRun{}, err
	}
	if len(rawStats) > 0 {
		_ = json.Unmarshal(rawStats, &run.Stats)
	}
	run.CursorBefore = decodeJSONMap(rawBefore)
	run.CursorAfter = decodeJSONMap(rawAfter)
	return run, nil
}

func scanConflictRecord(r rowScanner) (ConflictRecord, error) {
	var rec ConflictRecord
	var rawReplica []byte
	if err := r.Scan(
		&rec.ID,
		&rec.SpaceID,
		&rec.StorageID,
		&rec.StoreSlug,
		&rec.RelPath,
		&rec.ExternalID,
		&rec.ExternalRev,
		&rec.SizeBytes,
		&rec.SHA256,
		&rec.SyncState,
		&rec.CacheState,
		&rawReplica,
		&rec.UpdatedAt,
	); err != nil {
		return ConflictRecord{}, err
	}
	rec.ReplicaState = decodeJSONMap(rawReplica)
	rec.ConflictOfFileID = stringFromMap(rec.ReplicaState, "conflict_of_file_id")
	rec.ConflictCopyID = stringFromMap(rec.ReplicaState, "conflict_copy_id")
	rec.ConflictCopyPath = stringFromMap(rec.ReplicaState, "conflict_copy_path")
	rec.RemoteRev = stringFromMap(rec.ReplicaState, "conflict_remote_rev")
	if rec.RemoteRev == "" {
		rec.RemoteRev = stringFromMap(rec.ReplicaState, "remote_rev")
	}
	return rec, nil
}

func decodeJSONMap(raw []byte) map[string]any {
	out := make(map[string]any)
	if len(raw) == 0 {
		return out
	}
	if err := json.Unmarshal(raw, &out); err != nil || out == nil {
		return make(map[string]any)
	}
	return out
}

func decodeMirrorPolicy(raw []byte) MirrorPolicy {
	var p MirrorPolicy
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &p)
	}
	return p.Normalize()
}

func cloneMap(in map[string]any) map[string]any {
	out := make(map[string]any, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

func clearConflictMetadata(in map[string]any) map[string]any {
	out := cloneMap(in)
	for _, k := range []string{
		"conflict_copy_id",
		"conflict_copy_path",
		"conflict_remote_rev",
		"conflict_remote_sha256",
		"conflict_detected_at",
		"conflict_of_file_id",
		"conflict_of_rel_path",
		"conflict_of_external_id",
		"conflict_origin",
	} {
		delete(out, k)
	}
	return out
}

func stringFromMap(m map[string]any, key string) string {
	if m == nil {
		return ""
	}
	v, ok := m[key]
	if !ok || v == nil {
		return ""
	}
	s, _ := v.(string)
	return s
}

func nullableString(s string) any {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	return s
}

func mapPGError(err error, op string) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505":
			return fmt.Errorf("%w: %s: %s", ErrConflict, op, pgErr.Message)
		case "23503":
			return fmt.Errorf("%w: %s: %s", ErrNotFound, op, pgErr.Message)
		case "23514", "22P02":
			return fmt.Errorf("%w: %s: %s", ErrInvalidInput, op, pgErr.Message)
		}
	}
	return fmt.Errorf("cloudassets: %s: %w", op, err)
}
