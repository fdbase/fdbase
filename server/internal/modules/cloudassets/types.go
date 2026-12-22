package cloudassets

import (
	"context"
	"errors"
	"fmt"
	"path"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"
)

// Supported cloud & self-hosted asset storage backends (6 canonical providers).
const (
	ProviderGDrive      = "gdrive"
	ProviderFeishuDrive = "feishu_drive"
	ProviderOneDrive    = "onedrive"
	ProviderSharePoint  = "sharepoint"
	ProviderS3          = "s3"
	ProviderWebDAV      = "webdav"

	// Asset store roles.
	RolePrimary = "primary"
	RoleMirror  = "mirror"
	RoleCold    = "cold"

	// Authentication modes.
	AuthModeOAuthUser      = "oauth_user"
	AuthModeOAuthApp       = "oauth_app"
	AuthModeServiceAccount = "service_account"
	AuthModeTenantApp      = "tenant_app"
	AuthModeAccessKey      = "access_key"
	AuthModeNone           = "none"

	// Sync modes.
	SyncModeWebhookPoll = "webhook_poll"
	SyncModePoll        = "poll"
	SyncModeManual      = "manual"

	// Store lifecycle statuses.
	StatusPending        = "pending"
	StatusSyncing        = "syncing"
	StatusReady          = "ready"
	StatusError          = "error"
	StatusPaused         = "paused"
	StatusReauthRequired = "reauth_required"

	// Sync run triggers.
	TriggerInitial = "initial"
	TriggerWebhook = "webhook"
	TriggerPoll    = "poll"
	TriggerManual  = "manual"

	// Sync run statuses.
	SyncRunRunning   = "running"
	SyncRunSucceeded = "succeeded"
	SyncRunFailed    = "failed"
	SyncRunSkipped   = "skipped"

	// space_files sync_state values.
	SyncStateSynced      = "synced"
	SyncStateUploading   = "uploading"
	SyncStateDownloading = "downloading"
	SyncStateConflict    = "conflict"
	SyncStateError       = "error"

	// space_files cache_state values.
	CacheStateNone    = "none"
	CacheStatePartial = "partial"
	CacheStateFull    = "full"
	CacheStatePinned  = "pinned"

	// Conflict resolution actions.
	ResolveKeepLocal  = "keep_local"
	ResolveKeepRemote = "keep_remote"
	ResolveKeepBoth   = "keep_both"

	// Space model policies.
	ModelPolicyAny       = "any"
	ModelPolicyLocalOnly = "local_only"

	// CloudEvents v1.0 domain events emitted by mod-cloud-assets.
	EventStoreCreated     = "ext.cloud-assets.store.created"
	EventStoreSynced      = "ext.cloud-assets.store.synced"
	EventConflictDetected = "ext.cloud-assets.conflict.detected"
	EventConflictResolved = "ext.cloud-assets.conflict.resolved"

	// DefaultQuotaBytes is 10 GiB per asset store.
	DefaultQuotaBytes int64 = 10 * 1024 * 1024 * 1024
)

// AllProviders lists the 6 supported asset storage providers in canonical order.
var AllProviders = []string{
	ProviderGDrive,
	ProviderFeishuDrive,
	ProviderOneDrive,
	ProviderSharePoint,
	ProviderS3,
	ProviderWebDAV,
}

// Sentinel errors returned by mod-cloud-assets.
var (
	ErrInvalidInput         = errors.New("cloudassets: invalid input")
	ErrNotFound             = errors.New("cloudassets: not found")
	ErrConflict             = errors.New("cloudassets: conflict")
	ErrPublicCloudForbidden = errors.New("cloudassets: public cloud storage is forbidden in local_only space")
	ErrVaultRequired        = errors.New("cloudassets: vault is required to encrypt credentials")
	ErrDatabaseRequired     = errors.New("cloudassets: database pool is required")
	ErrUnsupportedExport    = errors.New("cloudassets: unsupported export format")
)

var reStoreSlug = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)

// IsValidProvider reports whether p is one of the 6 supported storage providers.
func IsValidProvider(p string) bool {
	switch p {
	case ProviderGDrive, ProviderFeishuDrive, ProviderOneDrive, ProviderSharePoint, ProviderS3, ProviderWebDAV:
		return true
	default:
		return false
	}
}

// IsPublicCloudProvider reports whether p is a public cloud provider that is strictly
// forbidden inside `local_only` spaces. Only self-hosted `s3` and `webdav` are permitted.
func IsPublicCloudProvider(p string) bool {
	switch p {
	case ProviderGDrive, ProviderFeishuDrive, ProviderOneDrive, ProviderSharePoint:
		return true
	default:
		return false
	}
}

// ValidateProviderForSpace enforces the security redline: `local_only` spaces strictly reject
// public cloud providers (gdrive, feishu_drive, onedrive, sharepoint) with ErrPublicCloudForbidden.
func ValidateProviderForSpace(provider, spaceModelPolicy string) error {
	normProvider := strings.ToLower(strings.TrimSpace(provider))
	if !IsValidProvider(normProvider) {
		return fmt.Errorf("%w: unsupported provider %q", ErrInvalidInput, provider)
	}
	if strings.EqualFold(strings.TrimSpace(spaceModelPolicy), ModelPolicyLocalOnly) && IsPublicCloudProvider(normProvider) {
		return fmt.Errorf("%w: provider %q is not allowed in local_only space (only s3 or webdav permitted)", ErrPublicCloudForbidden, normProvider)
	}
	return nil
}

// IsValidRole reports whether r is primary|mirror|cold.
func IsValidRole(r string) bool {
	return r == RolePrimary || r == RoleMirror || r == RoleCold
}

// IsValidAuthMode reports whether m is a supported asset_stores.auth_mode.
func IsValidAuthMode(m string) bool {
	switch m {
	case AuthModeOAuthUser, AuthModeOAuthApp, AuthModeServiceAccount, AuthModeTenantApp, AuthModeAccessKey, AuthModeNone:
		return true
	default:
		return false
	}
}

// IsValidSyncMode reports whether m is webhook_poll|poll|manual.
func IsValidSyncMode(m string) bool {
	return m == SyncModeWebhookPoll || m == SyncModePoll || m == SyncModeManual
}

// IsValidTrigger reports whether tr is initial|webhook|poll|manual.
func IsValidTrigger(tr string) bool {
	return tr == TriggerInitial || tr == TriggerWebhook || tr == TriggerPoll || tr == TriggerManual
}

// IsValidResolution reports whether res is keep_local|keep_remote|keep_both.
func IsValidResolution(res string) bool {
	return res == ResolveKeepLocal || res == ResolveKeepRemote || res == ResolveKeepBoth
}

// MirrorPolicy configures path filtering, max file size, and cache eviction policy.
type MirrorPolicy struct {
	Include      []string `json:"include"`
	Exclude      []string `json:"exclude"`
	MaxFileBytes int64    `json:"max_file_bytes"`
	CachePolicy  string   `json:"cache_policy"`
}

// DefaultMirrorPolicy returns the canonical default MirrorPolicy.
func DefaultMirrorPolicy() MirrorPolicy {
	return MirrorPolicy{
		Include:      []string{"**"},
		Exclude:      []string{},
		MaxFileBytes: 2147483648,
		CachePolicy:  "hot_lru",
	}
}

// Normalize fills missing defaults and ensures slices are non-nil.
func (p MirrorPolicy) Normalize() MirrorPolicy {
	def := DefaultMirrorPolicy()
	out := p
	if len(out.Include) == 0 {
		out.Include = def.Include
	}
	if out.Exclude == nil {
		out.Exclude = make([]string, 0)
	}
	if out.MaxFileBytes <= 0 {
		out.MaxFileBytes = def.MaxFileBytes
	}
	if strings.TrimSpace(out.CachePolicy) == "" {
		out.CachePolicy = def.CachePolicy
	}
	return out
}

// AssetStore represents a mounted external/cloud asset store.
// Security invariant: credentials_enc and webhook_secret_enc are NEVER exposed in API structs.
type AssetStore struct {
	ID               string         `json:"id"`
	OrgID            string         `json:"org_id"`
	SpaceID          string         `json:"space_id"`
	SpaceSlug        string         `json:"space_slug,omitempty"`
	Slug             string         `json:"slug"`
	Name             string         `json:"name"`
	Provider         string         `json:"provider"`
	Role             string         `json:"role"`
	RootRef          string         `json:"root_ref"`
	AuthMode         string         `json:"auth_mode"`
	HasCredentials   bool           `json:"has_credentials"`
	HasWebhookSecret bool           `json:"has_webhook_secret"`
	SyncMode         string         `json:"sync_mode"`
	SyncCursor       map[string]any `json:"sync_cursor"`
	MirrorPolicy     MirrorPolicy   `json:"mirror_policy"`
	QuotaBytes       int64          `json:"quota_bytes"`
	UsedBytes        int64          `json:"used_bytes"`
	Status           string         `json:"status"`
	LastSyncedAt     *time.Time     `json:"last_synced_at,omitempty"`
	LastError        string         `json:"last_error,omitempty"`
	CreatedBy        string         `json:"created_by,omitempty"`
	CreatedAt        time.Time      `json:"created_at"`
	UpdatedAt        time.Time      `json:"updated_at"`
}

// BindStoreInput specifies parameters for mounting a cloud or self-hosted asset store into a space.
type BindStoreInput struct {
	OrgID         string        `json:"org_id,omitempty"`
	SpaceID       string        `json:"space_id,omitempty"`
	SpaceSlug     string        `json:"space_slug,omitempty"`
	Slug          string        `json:"slug,omitempty"`
	Name          string        `json:"name"`
	Provider      string        `json:"provider"`
	Role          string        `json:"role,omitempty"`
	RootRef       string        `json:"root_ref"`
	AuthMode      string        `json:"auth_mode,omitempty"`
	Credentials   string        `json:"credentials,omitempty"`
	WebhookSecret string        `json:"webhook_secret,omitempty"`
	SyncMode      string        `json:"sync_mode,omitempty"`
	MirrorPolicy  *MirrorPolicy `json:"mirror_policy,omitempty"`
	QuotaBytes    int64         `json:"quota_bytes,omitempty"`
	CreatedBy     string        `json:"created_by,omitempty"`
}

// SyncStats summarizes the outcome of a delta sync run.
type SyncStats struct {
	Added      int   `json:"added"`
	Updated    int   `json:"updated"`
	Deleted    int   `json:"deleted"`
	Unchanged  int   `json:"unchanged"`
	Conflicts  int   `json:"conflicts"`
	Skipped    int   `json:"skipped"`
	TotalBytes int64 `json:"total_bytes"`
}

// SyncRun records an audit entry in asset_store_sync_runs.
type SyncRun struct {
	ID           string         `json:"id"`
	OrgID        string         `json:"org_id"`
	StoreID      string         `json:"store_id"`
	Trigger      string         `json:"trigger"`
	Status       string         `json:"status"`
	Stats        SyncStats      `json:"stats"`
	CursorBefore map[string]any `json:"cursor_before"`
	CursorAfter  map[string]any `json:"cursor_after"`
	Error        string         `json:"error,omitempty"`
	StartedAt    time.Time      `json:"started_at"`
	FinishedAt   *time.Time     `json:"finished_at,omitempty"`
}

// SyncDeltaInput provides optional trigger, cursor, and clock overrides for SyncDeltaWithOptions.
type SyncDeltaInput struct {
	StoreID     string         `json:"store_id"`
	Trigger     string         `json:"trigger,omitempty"`
	RemoteItems []RemoteItem   `json:"remote_items,omitempty"`
	NextCursor  map[string]any `json:"next_cursor,omitempty"`
	Now         *time.Time     `json:"-"`
}

// FileSyncedEvent carries metadata about a newly added or updated cloud asset file
// emitted to optional post-sync hooks (e.g. queuing KB Refinery indexing).
type FileSyncedEvent struct {
	OrgID       string `json:"org_id"`
	SpaceID     string `json:"space_id"`
	SpaceSlug   string `json:"space_slug"`
	StoreID     string `json:"store_id"`
	Provider    string `json:"provider"`
	FileID      string `json:"file_id"`
	RelPath     string `json:"rel_path"`
	MimeType    string `json:"mime_type"`
	SizeBytes   int64  `json:"size_bytes"`
	ExternalID  string `json:"external_id"`
	ExternalRev string `json:"external_rev"`
	Action      string `json:"action"` // added | updated
}

// FileSyncedHook is an optional callback invoked after SyncDeltaWithOptions commits
// newly added or updated files, enabling downstream VFS mirroring or KB Refinery indexing.
type FileSyncedHook func(ctx context.Context, evt FileSyncedEvent)

// ConflictRecord describes a conflicted file or conflict copy surfaced in the Conflict Center.
type ConflictRecord struct {
	ID               string         `json:"id"`
	SpaceID          string         `json:"space_id"`
	StorageID        string         `json:"storage_id,omitempty"`
	StoreSlug        string         `json:"store_slug,omitempty"`
	RelPath          string         `json:"rel_path"`
	ExternalID       string         `json:"external_id,omitempty"`
	ExternalRev      string         `json:"external_rev,omitempty"`
	SizeBytes        int64          `json:"size_bytes"`
	SHA256           string         `json:"sha256,omitempty"`
	SyncState        string         `json:"sync_state"`
	CacheState       string         `json:"cache_state"`
	ConflictOfFileID string         `json:"conflict_of_file_id,omitempty"`
	ConflictCopyID   string         `json:"conflict_copy_id,omitempty"`
	ConflictCopyPath string         `json:"conflict_copy_path,omitempty"`
	RemoteRev        string         `json:"remote_rev,omitempty"`
	ReplicaState     map[string]any `json:"replica_state"`
	UpdatedAt        time.Time      `json:"updated_at"`
}

// FormatConflictPath builds the canonical conflict copy filename:
//
//	<dir>/<stem> (conflict YYYY-MM-DD HHMMSS)<ext>
//
// For example, "docs/spec.md" at 2026-12-17 04:30:05 UTC becomes
// "docs/spec (conflict 2026-12-17 043005).md".
func FormatConflictPath(relPath string, at time.Time) string {
	clean := path.Clean(strings.TrimPrefix(strings.ReplaceAll(strings.TrimSpace(relPath), "\\", "/"), "/"))
	dir, base := path.Split(clean)
	ext := path.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	if stem == "" {
		// Dotfile such as ".gitignore": keep entire name as stem.
		stem = base
		ext = ""
	}
	stamp := at.UTC().Format("2006-01-02 150405")
	return dir + stem + " (conflict " + stamp + ")" + ext
}

func formatConflictPathWithAttempt(relPath string, at time.Time, attempt int) string {
	if attempt <= 1 {
		return FormatConflictPath(relPath, at)
	}
	clean := path.Clean(strings.TrimPrefix(strings.ReplaceAll(strings.TrimSpace(relPath), "\\", "/"), "/"))
	dir, base := path.Split(clean)
	ext := path.Ext(base)
	stem := strings.TrimSuffix(base, ext)
	if stem == "" {
		stem = base
		ext = ""
	}
	stamp := at.UTC().Format("2006-01-02 150405")
	return fmt.Sprintf("%s%s (conflict %s -%d)%s", dir, stem, stamp, attempt, ext)
}

func normalizeRelPath(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", fmt.Errorf("%w: rel_path is required", ErrInvalidInput)
	}
	if strings.ContainsRune(trimmed, '\\') || strings.ContainsRune(trimmed, 0) {
		return "", fmt.Errorf("%w: invalid rel_path %q", ErrInvalidInput, raw)
	}
	trimmed = strings.TrimPrefix(trimmed, "/")
	clean := path.Clean(trimmed)
	if clean == "." || clean == "" || clean == ".." || strings.HasPrefix(clean, "../") || strings.HasPrefix(clean, "/") {
		return "", fmt.Errorf("%w: unsafe rel_path %q", ErrInvalidInput, raw)
	}
	return clean, nil
}

func validateUUID(field, value string, required bool) (string, error) {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		if required {
			return "", fmt.Errorf("%w: %s is required", ErrInvalidInput, field)
		}
		return "", nil
	}
	parsed, err := uuid.Parse(trimmed)
	if err != nil {
		return "", fmt.Errorf("%w: %s must be a valid UUID", ErrInvalidInput, field)
	}
	return parsed.String(), nil
}

func slugifyStoreName(name string) string {
	lower := strings.ToLower(strings.TrimSpace(name))
	var b strings.Builder
	lastDash := false
	for _, r := range lower {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') {
			b.WriteRune(r)
			lastDash = false
		} else if r == '-' || r == '_' || r == ' ' || r == '/' || r == '.' {
			if b.Len() > 0 && !lastDash {
				b.WriteByte('-')
				lastDash = true
			}
		}
		if b.Len() >= 48 {
			break
		}
	}
	out := strings.Trim(b.String(), "-_")
	if out == "" {
		return "asset-store"
	}
	return out
}
