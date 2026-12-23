package gitkb

import (
	"encoding/json"
	"errors"
	"time"
)

const (
	// Git providers supported by mod-git-kb.
	ProviderGitHub  = "github"
	ProviderGitLab  = "gitlab"
	ProviderGitee   = "gitee"
	ProviderGeneric = "generic"

	// Authentication modes for git_repositories.auth_mode.
	AuthModeNone      = "none"
	AuthModePAT       = "pat"
	AuthModeOAuthApp  = "oauth_app"
	AuthModeDeployKey = "deploy_key"

	// Sync modes for git_repositories.sync_mode.
	SyncModeWebhookPoll = "webhook_poll"
	SyncModeManual      = "manual"

	// Repository statuses for git_repositories.status.
	RepoStatusPending = "pending"
	RepoStatusSyncing = "syncing"
	RepoStatusReady   = "ready"
	RepoStatusError   = "error"
	RepoStatusPaused  = "paused"

	// Sync trigger sources for git_sync_runs.trigger.
	TriggerInitial = "initial"
	TriggerWebhook = "webhook"
	TriggerPoll    = "poll"
	TriggerManual  = "manual"

	// Sync run statuses for git_sync_runs.status.
	SyncStatusRunning   = "running"
	SyncStatusSucceeded = "succeeded"
	SyncStatusFailed    = "failed"
	SyncStatusSkipped   = "skipped"

	// Issue states for git_issues.state.
	IssueStateOpen   = "open"
	IssueStateClosed = "closed"

	// DefaultQuotaBytes is the default per-repository bare mirror storage quota (512 MiB).
	DefaultQuotaBytes int64 = 536870912

	// DefaultMaxFileBytes is the default per-file size limit for indexing (1 MiB).
	DefaultMaxFileBytes int64 = 1048576

	// DefaultCloneDepth is the default shallow clone/fetch depth.
	DefaultCloneDepth = 1

	// MaxCodeChunkTokens is the fallback token ceiling for oversized symbols/files.
	MaxCodeChunkTokens = 1200

	// CodeChunkOverlapRatio is the 15% overlap ratio used during oversized fallback chunking.
	CodeChunkOverlapRatio = 0.15

	defaultListLimit = 50
	maxListLimit     = 200
)

// Sentinel errors returned by mod-git-kb.
var (
	ErrNotFound                = errors.New("gitkb: not found")
	ErrInvalidInput            = errors.New("gitkb: invalid input")
	ErrConflict                = errors.New("gitkb: conflict")
	ErrSSRFBlocked             = errors.New("gitkb: remote URL blocked by SSRF policy")
	ErrInvalidWebhookSignature = errors.New("gitkb: invalid webhook signature")
	ErrQuotaExceeded           = errors.New("gitkb: repository storage quota exceeded")
	ErrCommitUnreachable       = errors.New("gitkb: commit not reachable in shallow mirror")
	ErrGitCommand              = errors.New("gitkb: git command failed")
	ErrDatabaseRequired        = errors.New("gitkb: postgresql pool is required")
	ErrVaultRequired           = errors.New("gitkb: crypto vault is required for encrypted secrets")
)

// IsValidProvider reports whether provider is one of github|gitlab|gitee|generic.
func IsValidProvider(provider string) bool {
	switch provider {
	case ProviderGitHub, ProviderGitLab, ProviderGitee, ProviderGeneric:
		return true
	default:
		return false
	}
}

// IsValidAuthMode reports whether authMode is one of pat|oauth_app|deploy_key|none.
func IsValidAuthMode(authMode string) bool {
	switch authMode {
	case AuthModeNone, AuthModePAT, AuthModeOAuthApp, AuthModeDeployKey:
		return true
	default:
		return false
	}
}

// IsValidSyncMode reports whether syncMode is one of webhook_poll|manual.
func IsValidSyncMode(syncMode string) bool {
	return syncMode == SyncModeWebhookPoll || syncMode == SyncModeManual
}

// IsValidTrigger reports whether trigger is one of initial|webhook|poll|manual.
func IsValidTrigger(trigger string) bool {
	switch trigger {
	case TriggerInitial, TriggerWebhook, TriggerPoll, TriggerManual:
		return true
	default:
		return false
	}
}

// FileBlob represents a safe read-only file snapshot read directly from a repository's bare mirror.
type FileBlob struct {
	RepoID    string `json:"repo_id"`
	Ref       string `json:"ref"`
	Path      string `json:"path"`
	Content   string `json:"content"`
	SizeBytes int64  `json:"size_bytes"`
	Language  string `json:"language"`
	IsBinary  bool   `json:"is_binary"`
	SourceURI string `json:"source_uri"`
}

// PathFilters defines glob include/exclude rules for indexing files in a repository.
type PathFilters struct {
	Include []string `json:"include"`
	Exclude []string `json:"exclude"`
}

// DefaultPathFilters returns the default PathFilters (`{"include":["**"],"exclude":[]}`).
func DefaultPathFilters() PathFilters {
	return PathFilters{
		Include: []string{"**"},
		Exclude: []string{},
	}
}

// Normalize ensures non-nil slices and defaults empty Include to `["**"]`.
func (f PathFilters) Normalize() PathFilters {
	out := PathFilters{
		Include: make([]string, 0, len(f.Include)),
		Exclude: make([]string, 0, len(f.Exclude)),
	}
	for _, p := range f.Include {
		if p != "" {
			out.Include = append(out.Include, p)
		}
	}
	if len(out.Include) == 0 {
		out.Include = []string{"**"}
	}
	for _, p := range f.Exclude {
		if p != "" {
			out.Exclude = append(out.Exclude, p)
		}
	}
	return out
}

// IndexPolicy configures clone depth, content kinds, file size cap, and embedding alias.
type IndexPolicy struct {
	Depth          int    `json:"depth"`
	Docs           bool   `json:"docs"`
	Code           bool   `json:"code"`
	Issues         bool   `json:"issues"`
	Comments       bool   `json:"comments"`
	MaxFileBytes   int64  `json:"max_file_bytes"`
	EmbeddingAlias string `json:"embedding_alias"`
}

// DefaultIndexPolicy returns the architecture-standard IndexPolicy defaults.
func DefaultIndexPolicy() IndexPolicy {
	return IndexPolicy{
		Depth:          DefaultCloneDepth,
		Docs:           true,
		Code:           true,
		Issues:         true,
		Comments:       false,
		MaxFileBytes:   DefaultMaxFileBytes,
		EmbeddingAlias: "embedding",
	}
}

// Normalize fills zero-valued fields with safe defaults.
func (p IndexPolicy) Normalize() IndexPolicy {
	if p.Depth <= 0 {
		p.Depth = DefaultCloneDepth
	}
	if p.MaxFileBytes <= 0 {
		p.MaxFileBytes = DefaultMaxFileBytes
	}
	if p.EmbeddingAlias == "" {
		p.EmbeddingAlias = "embedding"
	}
	return p
}

// Repository represents a bound Git repository in git_repositories.
// Encrypted secrets (auth_enc, webhook_secret_enc) are never exposed in JSON.
type Repository struct {
	ID               string      `json:"id"`
	OrgID            string      `json:"org_id"`
	SpaceID          string      `json:"space_id"`
	SpaceSlug        string      `json:"space_slug,omitempty"`
	Slug             string      `json:"slug"`
	Name             string      `json:"name"`
	Provider         string      `json:"provider"`
	RemoteURL        string      `json:"remote_url"`
	AuthMode         string      `json:"auth_mode"`
	HasAuth          bool        `json:"has_auth"`
	HasWebhookSecret bool        `json:"has_webhook_secret"`
	TrackedRefs      []string    `json:"tracked_refs"`
	PathFilters      PathFilters `json:"path_filters"`
	IndexPolicy      IndexPolicy `json:"index_policy"`
	SyncMode         string      `json:"sync_mode"`
	Status           string      `json:"status"`
	LastSyncedCommit string      `json:"last_synced_commit,omitempty"`
	LastSyncedAt     *time.Time  `json:"last_synced_at,omitempty"`
	LastError        string      `json:"last_error,omitempty"`
	StorageBytes     int64       `json:"storage_bytes"`
	QuotaBytes       int64       `json:"quota_bytes"`
	CreatedBy        string      `json:"created_by,omitempty"`
	CreatedAt        time.Time   `json:"created_at"`
	UpdatedAt        time.Time   `json:"updated_at"`
}

// BindRepositoryInput configures binding a new Git repository to a space.
type BindRepositoryInput struct {
	OrgID         string       `json:"org_id,omitempty"`
	SpaceID       string       `json:"space_id,omitempty"`
	SpaceSlug     string       `json:"space_slug,omitempty"`
	Slug          string       `json:"slug,omitempty"`
	Name          string       `json:"name"`
	Provider      string       `json:"provider"`
	RemoteURL     string       `json:"remote_url"`
	AuthMode      string       `json:"auth_mode,omitempty"`
	AuthSecret    string       `json:"auth_secret,omitempty"`
	WebhookSecret string       `json:"webhook_secret,omitempty"`
	TrackedRefs   []string     `json:"tracked_refs,omitempty"`
	PathFilters   *PathFilters `json:"path_filters,omitempty"`
	IndexPolicy   *IndexPolicy `json:"index_policy,omitempty"`
	SyncMode      string       `json:"sync_mode,omitempty"`
	QuotaBytes    int64        `json:"quota_bytes,omitempty"`
	CreatedBy     string       `json:"created_by,omitempty"`

	// AllowLAN permits RFC1918/ULA internal LAN Git servers (never permits loopback or 169.254.x.x).
	AllowLAN bool `json:"allow_lan,omitempty"`
	// AllowLocalForTest is strictly for non-production tests (permits local file:// / filesystem repos).
	AllowLocalForTest bool `json:"-"`
}

// SkippedFile records a repository path skipped by the pre-index security/size scanner.
type SkippedFile struct {
	Path   string `json:"path"`
	Reason string `json:"reason"`
}

// SyncStats holds structured metrics persisted in git_sync_runs.stats.
type SyncStats struct {
	Mode           string         `json:"mode"` // full | incremental | noop
	FilesScanned   int            `json:"files_scanned"`
	FilesIndexed   int            `json:"files_indexed"`
	FilesDeleted   int            `json:"files_deleted"`
	ChunksWritten  int            `json:"chunks_written"`
	FilesSkipped   int            `json:"files_skipped"`
	SkippedReasons map[string]int `json:"skipped_reasons,omitempty"`
	SkippedFiles   []SkippedFile  `json:"skipped_files,omitempty"`
	StorageBytes   int64          `json:"storage_bytes"`
	DurationMS     int64          `json:"duration_ms"`
}

// SyncRun represents a single audit record in git_sync_runs.
type SyncRun struct {
	ID         string     `json:"id"`
	OrgID      string     `json:"org_id"`
	RepoID     string     `json:"repo_id"`
	Trigger    string     `json:"trigger"`
	Ref        string     `json:"ref"`
	BeforeSHA  string     `json:"before_sha,omitempty"`
	AfterSHA   string     `json:"after_sha,omitempty"`
	Status     string     `json:"status"`
	Stats      SyncStats  `json:"stats"`
	Error      string     `json:"error,omitempty"`
	StartedAt  time.Time  `json:"started_at"`
	FinishedAt *time.Time `json:"finished_at,omitempty"`
}

// SyncRepositoryInput configures a repository mirror & index sync invocation.
type SyncRepositoryInput struct {
	Trigger   string `json:"trigger,omitempty"`
	Ref       string `json:"ref,omitempty"`
	ForceFull bool   `json:"force_full,omitempty"`
}

// Issue represents a mirrored issue record in git_issues.
type Issue struct {
	ID               string          `json:"id"`
	OrgID            string          `json:"org_id"`
	RepoID           string          `json:"repo_id"`
	Number           int             `json:"number"`
	ExternalID       string          `json:"external_id,omitempty"`
	Title            string          `json:"title"`
	BodyMD           string          `json:"body_md"`
	State            string          `json:"state"`
	Labels           []string        `json:"labels"`
	AssigneeExternal string          `json:"assignee_external,omitempty"`
	AuthorExternal   string          `json:"author_external,omitempty"`
	URL              string          `json:"url,omitempty"`
	Meta             json.RawMessage `json:"meta"`
	OpenedAt         *time.Time      `json:"opened_at,omitempty"`
	UpdatedAt        time.Time       `json:"updated_at"`
	SyncedAt         time.Time       `json:"synced_at"`
}

// IssueInput supplies a single issue payload for UpsertIssues.
type IssueInput struct {
	Number           int             `json:"number"`
	ExternalID       string          `json:"external_id,omitempty"`
	Title            string          `json:"title"`
	BodyMD           string          `json:"body_md"`
	State            string          `json:"state"`
	Labels           []string        `json:"labels,omitempty"`
	AssigneeExternal string          `json:"assignee_external,omitempty"`
	AuthorExternal   string          `json:"author_external,omitempty"`
	URL              string          `json:"url,omitempty"`
	Meta             json.RawMessage `json:"meta,omitempty"`
	OpenedAt         *time.Time      `json:"opened_at,omitempty"`
	UpdatedAt        *time.Time      `json:"updated_at,omitempty"`
}

// ListIssuesFilter filters ListIssues queries.
type ListIssuesFilter struct {
	State  string `json:"state,omitempty"` // open | closed | ""
	Query  string `json:"query,omitempty"`
	Limit  int    `json:"limit,omitempty"`
	Offset int    `json:"offset,omitempty"`
}

// CodeChunk represents a single language-symbol-aware or overlap-fallback chunk produced by ChunkCode.
type CodeChunk struct {
	ChunkIndex  int    `json:"chunk_index"`
	HeadingPath string `json:"heading_path"`
	SymbolPath  string `json:"symbol_path"`
	Lang        string `json:"git_lang"`
	LineStart   int    `json:"line_start"`
	LineEnd     int    `json:"line_end"`
	Content     string `json:"content"`
	TokenCount  int    `json:"token_count"`
}

// TreeEntry describes one regular file blob inside a bare Git mirror tree.
type TreeEntry struct {
	Mode string `json:"mode"`
	Hash string `json:"hash"`
	Size int64  `json:"size"`
	Path string `json:"path"`
}

// RepoTreeNode represents one immediate directory or regular-file child returned by non-recursive ls-tree.
type RepoTreeNode struct {
	Name string `json:"name"`
	Path string `json:"path"`
	Kind string `json:"kind"` // "tree" | "blob"
	Size int64  `json:"size"`
	Mode string `json:"mode"`
}

// RepoTreeResult is the payload for GET /api/v1/git/repositories/{id}/tree.
type RepoTreeResult struct {
	RepositoryID string         `json:"repository_id"`
	Ref          string         `json:"ref"`
	Path         string         `json:"path"`
	Entries      []RepoTreeNode `json:"entries"`
}

// DiffChange describes one path change returned by DiffChangedFiles.
type DiffChange struct {
	Status  string `json:"status"` // A, M, D, T, R, C
	OldPath string `json:"old_path,omitempty"`
	Path    string `json:"path"`
}

// LogEntry represents one commit returned by Log.
type LogEntry struct {
	Commit      string    `json:"commit"`
	AuthorName  string    `json:"author_name"`
	AuthorEmail string    `json:"author_email"`
	AuthoredAt  time.Time `json:"authored_at"`
	Subject     string    `json:"subject"`
}

// GrepMatch represents one line match returned by Grep.
type GrepMatch struct {
	Path       string `json:"path"`
	LineNumber int    `json:"line_number"`
	Line       string `json:"line"`
}
