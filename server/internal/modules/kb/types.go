package kb

import (
	"errors"
	"time"

	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

const (
	// DefaultPartSizeBytes is the default 5 MiB chunk size for resumable uploads
	// (bypasses Nginx 1MB defaults and survives flaky mobile/LAN networks).
	DefaultPartSizeBytes int64 = 5 * 1024 * 1024

	// DefaultDiskWarnPercent triggers an administrator warning when host disk usage reaches 85%.
	DefaultDiskWarnPercent float64 = 85.0

	// DefaultDiskBlockPercent rejects new uploads at >= 95% disk usage to keep PostgreSQL WAL alive.
	DefaultDiskBlockPercent float64 = 95.0

	// ExcelUnzipSizeLimit caps total uncompressed xlsx archive size (256 MiB) against ZIP bombs.
	ExcelUnzipSizeLimit int64 = 256 << 20

	// ExcelUnzipXMLSizeLimit caps individual worksheet XML size (16 MiB) against XML bombs.
	ExcelUnzipXMLSizeLimit int64 = 16 << 20

	// DefaultSheetPreviewLimit is the default page size for PreviewSheet.
	DefaultSheetPreviewLimit = 100

	// MaxSheetPreviewLimit caps a single PreviewSheet page to bound response payload size.
	MaxSheetPreviewLimit = 1000

	// DefaultSearchTopK is the default result limit for hybrid/FTS search.
	DefaultSearchTopK = 20

	// MaxSearchTopK is the maximum result limit for hybrid/FTS search.
	MaxSearchTopK = 100

	// DefaultCandidateLimit is the per-branch CTE LIMIT before RRF fusion.
	DefaultCandidateLimit = 40

	// DefaultRRFK is the standard Reciprocal Rank Fusion smoothing constant.
	DefaultRRFK = 60

	// DefaultHNSWEfSearch is the default pgvector HNSW ef_search session parameter.
	DefaultHNSWEfSearch = 64

	// SourceProviderVFS is the polymorphic source_provider value for Space VFS files.
	SourceProviderVFS = "vfs"

	// SourceKindFile is the polymorphic source_kind value for Space VFS files.
	SourceKindFile = "file"

	// Canonical refinery tiers.
	RefineryTierMetaOnly     = "meta_only"
	RefineryTier0Builtin     = "tier0_builtin"
	RefineryTier1Sidecar     = "tier1_sidecar"
	RefineryTier2VLM         = "tier2_vlm"

	// Canonical refinery status state machine.
	RefineryStatusPending = "pending"
	RefineryStatusQueued  = "queued"
	RefineryStatusParsing = "parsing"
	RefineryStatusIndexed = "indexed"
	RefineryStatusPartial = "partial"
	RefineryStatusFailed  = "failed"

	// EventVFSEntryMoved is published when a file or folder is moved/renamed.
	EventVFSEntryMoved = "vfs.entry.moved"

	// Canonical enterprise KB governance CloudEvents (Issue #116).
	EventKBDocDraftCreated    = "kb.doc.draft_created"
	EventKBDocReviewRequested = "kb.doc.review_requested"
	EventKBDocPublished       = "kb.doc.published"
	EventKBDocDeprecated      = "kb.doc.deprecated"
	EventKBDocACLChanged      = "kb.doc.acl_changed"
	EventKBDocReviewDue       = "kb.doc.review_due"
	EventKBDocReviewOverdue   = "kb.doc.review_overdue"

	// Canonical L1 HITL approval kinds handled by ext-vfs ApprovalHook.
	ApprovalKindDocPublish    = "kb:doc_publish"
	ApprovalKindDocDeprecate  = "kb:doc_deprecate"
	ApprovalKindProposalApply = "kb:proposal_apply"

	// KB Proposal types, statuses, and trigger sources (ADR-0007 P1).
	ProposalTypeUpdateDoc        = "update_doc"
	ProposalTypeCreateDoc        = "create_doc"
	ProposalTypeUpdateStorefront = "update_storefront"
	ProposalTypeDeprecateDoc     = "deprecate_doc"
	ProposalTypeFillGap          = "fill_gap"
	ProposalTypeVerifyRenew      = "verify_renew"

	ProposalStatusPending     = "pending"
	ProposalStatusApproved    = "approved"
	ProposalStatusApplied     = "applied"
	ProposalStatusRejected    = "rejected"
	ProposalStatusSuperseded  = "superseded"
	ProposalStatusConflict    = "conflict"
	ProposalStatusExpired     = "expired"
	ProposalStatusQuarantined = "quarantined"

	TriggerSourceManual          = "manual"
	TriggerSourceSourceUpsert    = "source_upsert"
	TriggerSourceConnectorSync   = "connector_sync"
	TriggerSourceGapCluster      = "gap_cluster"
	TriggerSourceSLAReview       = "sla_review"
	TriggerSourceMeetingFeedback = "meeting_feedback"
	TriggerSourceScheduledDigest = "scheduled_digest"

	// QueueKBGardener is the PG17 fdbase_jobs queue name for Knowledge Gardener debounced scans.
	QueueKBGardener = "ext.kb.gardener"

	// Source roles persisted in space_files.source_role for Wash-on-Ingest.
	SourceRoleRawArchive     = "raw_archive"
	SourceRoleLivingHandbook = "living_handbook"

	// Document governance lifecycle states.
	LifecycleDraft      = "draft"
	LifecycleInReview   = "in_review"
	LifecyclePublished  = "published"
	LifecycleDeprecated = "deprecated"
	LifecycleArchived   = "archived"

	// Document review SLA states.
	ReviewStateOK      = "ok"
	ReviewStateDueSoon = "due_soon"
	ReviewStateOverdue = "overdue"

	// Document authority tiers.
	AuthorityTierCanonical = "canonical"
	AuthorityTierStandard  = "standard"
	AuthorityTierReference = "reference"

	// Publish policy options.
	PublishPolicyDirect = "direct_publish"
	PublishPolicyHITL   = "require_hitl_approval"

	// Fine-grained ACL policy modes, target kinds, subjects, effects, permissions.
	ACLModeInherit    = "inherit"
	ACLModeRestricted = "restricted"

	ACLTargetFolder = "folder"
	ACLTargetFile   = "file"

	ACLSubjectDepartment = "department"
	ACLSubjectUser       = "user"

	ACLEffectAllow = "allow"
	ACLEffectDeny  = "deny"

	ACLPermRead  = "read"
	ACLPermWrite = "write"
	ACLPermAdmin = "admin"

	// DefaultReviewDueWindow is the pre-expiry window that transitions ok -> due_soon.
	DefaultReviewDueWindow = 7 * 24 * time.Hour
	MinReviewCycleDays     = 7
	MaxReviewCycleDays     = 1095
)

var (
	ErrDiskFull           = errors.New("kb: host disk usage exceeded 95% watermark")
	ErrQuotaExceeded      = errors.New("kb: space storage quota exceeded")
	ErrSpaceNotFound      = errors.New("kb: space not found")
	ErrFileNotFound       = errors.New("kb: file not found")
	ErrPathConflict       = errors.New("kb: an active file already exists at this path")
	ErrVersionConflict    = errors.New("kb: file was modified since last read")
	ErrUploadNotFound     = errors.New("kb: upload session not found")
	ErrUploadIncomplete   = errors.New("kb: upload session is missing required parts")
	ErrUploadSizeMismatch = errors.New("kb: merged upload size does not match declared total size")
	ErrPartTooLarge       = errors.New("kb: uploaded part exceeds part size limit")
	ErrInvalidPath        = errors.New("kb: invalid relative path")
	ErrInvalidSpaceSlug   = errors.New("kb: invalid space slug")
	ErrInvalidPartIndex   = errors.New("kb: invalid part index")
	ErrSheetNotFound      = errors.New("kb: worksheet not found")
	ErrUnsupportedFormat  = errors.New("kb: unsupported file format")
	ErrInvalidInput         = errors.New("kb: invalid input")
	ErrDatabaseRequired     = errors.New("kb: postgresql pool is required")
	ErrACLForbidden         = errors.New("kb: access denied by document/folder ACL")
	ErrGovernanceConflict   = errors.New("kb: invalid governance state transition")
	ErrTermNotFound         = errors.New("kb: taxonomy term not found")
	ErrPolicyNotFound       = errors.New("kb: acl policy not found")
	ErrFolderNotFound       = errors.New("kb: folder not found")
	ErrGapNotFound          = errors.New("kb: knowledge gap not found")
	ErrProposalNotFound     = errors.New("kb: proposal not found")
	ErrProposalConflict     = errors.New("kb: proposal target modified concurrently")
	ErrSelfApprovalBlocked  = errors.New("kb: origin actor cannot self-approve high-risk proposal")
	ErrApprovalsUnavailable = errors.New("kb: HITL approvals service unavailable")
	ErrTableWashUnavailable = errors.New("kb: table wash writer service unavailable")
)

// DiskWatermark reports host filesystem utilization for disk self-protection (85% warn / 95% block).
type DiskWatermark = drivers.DiskWatermark

// CheckDiskWatermark inspects the host filesystem containing dataDir and classifies utilization.
func CheckDiskWatermark(dataDir string) (DiskWatermark, error) {
	return drivers.CheckDiskWatermark(dataDir)
}

// SpaceFile represents a persisted metadata record in space_files.
type SpaceFile struct {
	ID                  string         `json:"id"`
	SpaceID             string         `json:"space_id"`
	SpaceSlug           string         `json:"space_slug"`
	RelPath             string         `json:"rel_path"`
	ParentPath          string         `json:"parent_path,omitempty"`
	SizeBytes           int64          `json:"size_bytes"`
	MimeType            string         `json:"mime_type"`
	SHA256              string         `json:"sha256"`
	VersionNo           int            `json:"version_no,omitempty"`
	Pinned              bool           `json:"pinned,omitempty"`
	TrashBatchID        string         `json:"trash_batch_id,omitempty"`
	RefineryTier        string         `json:"refinery_tier"`
	RefineryStatus      string         `json:"refinery_status"`
	RefineryEngine      string         `json:"refinery_engine,omitempty"`
	RefineryProfileHash string         `json:"refinery_profile_hash,omitempty"`
	RefineryError       string         `json:"refinery_error,omitempty"`
	RefineryWarnings    []string       `json:"refinery_warnings,omitempty"`
	RefineryMeta        map[string]any `json:"refinery_meta,omitempty"`
	ChunksCount         int            `json:"chunks_count,omitempty"`
	LastJobID           string         `json:"last_job_id,omitempty"`
	RefineryCacheSHA256 string         `json:"refinery_cache_sha256,omitempty"`
	RefinedAt           *time.Time     `json:"refined_at,omitempty"`
	UpdatedBy           string         `json:"updated_by,omitempty"`
	UpdatedAt           time.Time      `json:"updated_at"`
	CreatedAt           time.Time      `json:"created_at"`
	DeletedAt           *time.Time     `json:"deleted_at,omitempty"`
	DiskWarning         bool           `json:"disk_warning,omitempty"`
	StorageID           string         `json:"storage_id,omitempty"`
	ExternalID          string         `json:"external_id,omitempty"`
	ExternalRev         string         `json:"external_rev,omitempty"`
	CacheState          string         `json:"cache_state,omitempty"`
	BlobKey             string         `json:"blob_key,omitempty"`
}

// SpaceFolder represents a first-class directory entity in space_folders.
type SpaceFolder struct {
	ID           string     `json:"id"`
	SpaceID      string     `json:"space_id"`
	SpaceSlug    string     `json:"space_slug"`
	RelPath      string     `json:"rel_path"`
	ParentPath   string     `json:"parent_path"`
	Pinned       bool       `json:"pinned"`
	TrashBatchID string     `json:"trash_batch_id,omitempty"`
	CreatedAt    time.Time  `json:"created_at"`
	UpdatedAt    time.Time  `json:"updated_at"`
	DeletedAt    *time.Time `json:"deleted_at,omitempty"`
}

// TreeEntry describes a unified folder or file node returned by ListTreeChildren.
type TreeEntry struct {
	ID             string    `json:"id,omitempty"`
	Name           string    `json:"name"`
	RelPath        string    `json:"rel_path"`
	ParentPath     string    `json:"parent_path"`
	Kind           string    `json:"kind"` // "folder" | "file"
	IsDir          bool      `json:"is_dir"`
	SizeBytes      int64     `json:"size_bytes"`
	MimeType       string    `json:"mime_type"`
	Pinned         bool      `json:"pinned"`
	ChildCount     int       `json:"child_count,omitempty"`
	HasError       bool      `json:"has_error,omitempty"`
	RefineryTier   string    `json:"refinery_tier,omitempty"`
	RefineryStatus string    `json:"refinery_status,omitempty"`
	RefineryEngine string    `json:"refinery_engine,omitempty"`
	RefineryError  string    `json:"refinery_error,omitempty"`
	ChunksCount    int       `json:"chunks_count,omitempty"`
	StorageID      string    `json:"storage_id,omitempty"`
	SyncState      string    `json:"sync_state,omitempty"`
	CacheState         string    `json:"cache_state,omitempty"`
	Source             string    `json:"source,omitempty"` // "local" | "cloud"
	LifecycleStatus    string    `json:"lifecycle_status,omitempty"`
	ReviewState        string    `json:"review_state,omitempty"`
	AuthorityTier      string    `json:"authority_tier,omitempty"`
	PublishedVersionNo *int      `json:"published_version_no,omitempty"`
	ACLRestricted      bool      `json:"acl_restricted,omitempty"`
	UpdatedAt          time.Time `json:"updated_at"`
}

// SpaceQuota reports space storage consumption, configured limit, and recycle bin item count.
type SpaceQuota struct {
	UsedBytes  int64  `json:"used_bytes"`
	LimitBytes *int64 `json:"limit_bytes"`
	TrashCount int    `json:"trash_count"`
}

// TreeListing is the response payload for GET /api/v1/spaces/{slug}/tree.
type TreeListing struct {
	SpaceSlug string      `json:"space_slug"`
	Path      string      `json:"path"`
	Entries   []TreeEntry `json:"entries"`
	Pinned    []TreeEntry `json:"pinned"`
	Quota     SpaceQuota  `json:"quota"`
}

// TreeBatchResult is the response payload for POST /api/v1/spaces/{slug}/tree/batch.
type TreeBatchResult struct {
	SpaceSlug      string                 `json:"space_slug"`
	ChildrenByPath map[string][]TreeEntry `json:"children_by_path"`
	Pinned         []TreeEntry            `json:"pinned"`
	Quota          SpaceQuota             `json:"quota"`
}

// MoveEntryResult summarizes an atomic file or folder move/rename.
type MoveEntryResult struct {
	Moved        bool   `json:"moved"`
	FromPath     string `json:"from_path"`
	ToPath       string `json:"to_path"`
	Kind         string `json:"kind"` // "file" | "folder"
	UpdatedCount int    `json:"updated_count"`
}

// TrashEntryResult summarizes a soft-delete operation for a file or folder.
type TrashEntryResult struct {
	TrashBatchID string `json:"trash_batch_id"`
	RelPath      string `json:"rel_path"`
	Kind         string `json:"kind"` // "file" | "folder"
	DeletedCount int    `json:"deleted_count"`
}

// RestoreBatchResult summarizes restoring a trashed folder/batch by trash_batch_id.
type RestoreBatchResult struct {
	TrashBatchID  string      `json:"trash_batch_id"`
	RestoredCount int         `json:"restored_count"`
	Files         []SpaceFile `json:"files"`
}

// EntryMovedEventPayload is the JSON payload published on EventVFSEntryMoved ("vfs.entry.moved").
type EntryMovedEventPayload struct {
	SpaceID      string `json:"space_id"`
	SpaceSlug    string `json:"space_slug"`
	FromPath     string `json:"from_path"`
	ToPath       string `json:"to_path"`
	Kind         string `json:"kind"` // "file" | "folder"
	FileID       string `json:"file_id,omitempty"`
	UpdatedCount int    `json:"updated_count"`
	ActorID      string `json:"actor_id,omitempty"`
}

// FileEntry describes a directory child returned by ListFiles.
type FileEntry struct {
	Name      string    `json:"name"`
	RelPath   string    `json:"rel_path"`
	IsDir     bool      `json:"is_dir"`
	SizeBytes int64     `json:"size_bytes"`
	MimeType  string    `json:"mime_type"`
	SHA256    string    `json:"sha256,omitempty"`
	UpdatedAt time.Time `json:"updated_at"`
}

// UploadedPart records one completed chunk of a resumable upload session.
type UploadedPart struct {
	PartIndex  int       `json:"part_index"`
	SizeBytes  int64     `json:"size_bytes"`
	SHA256     string    `json:"sha256"`
	UploadedAt time.Time `json:"uploaded_at"`
}

// UploadSession tracks a 5MB-chunked resumable upload persisted under <dataDir>/runtime/uploads/<id>.
type UploadSession struct {
	UploadID      string               `json:"upload_id"`
	SpaceID       string               `json:"space_id,omitempty"`
	SpaceSlug     string               `json:"space_slug"`
	RelPath       string               `json:"rel_path"`
	TotalSize     int64                `json:"total_size"`
	PartSizeBytes int64                `json:"part_size_bytes"`
	TotalParts    int                  `json:"total_parts"`
	MimeType      string               `json:"mime_type"`
	Parts         map[int]UploadedPart `json:"parts"`
	DiskWarning   bool                 `json:"disk_warning,omitempty"`
	CreatedAt     time.Time            `json:"created_at"`
	UpdatedAt     time.Time            `json:"updated_at"`
}

// SheetPreview is the paginated JSON view produced by streaming excelize/v2 Rows() inspection.
type SheetPreview struct {
	SpaceSlug string     `json:"space_slug"`
	RelPath   string     `json:"rel_path"`
	SheetName string     `json:"sheet_name"`
	Sheets    []string   `json:"sheets"`
	Headers   []string   `json:"headers"`
	Rows      [][]string `json:"rows"`
	Offset    int        `json:"offset"`
	Limit     int        `json:"limit"`
	TotalRows int        `json:"total_rows"`
	HasMore   bool       `json:"has_more"`
}

// SearchInput configures permission-first dual-track FTS or RRF hybrid search.
type SearchInput struct {
	AllowedSpaceIDs   []string  `json:"allowed_space_ids"`
	AllowedPrincipals []string  `json:"allowed_principals,omitempty"`
	Query             string    `json:"query"`
	SourceProviders   []string  `json:"source_providers,omitempty"`
	SourceKinds       []string  `json:"source_kinds,omitempty"`
	QueryEmbedding    []float32 `json:"query_embedding,omitempty"`
	EmbeddingModel    string    `json:"embedding_model,omitempty"`
	EmbeddingDim      int       `json:"embedding_dim,omitempty"`
	TopK              int       `json:"top_k,omitempty"`
	CandidateLimit    int       `json:"candidate_limit,omitempty"`
	RRFK              int       `json:"rrf_k,omitempty"`
	EfSearch          int       `json:"ef_search,omitempty"`
}

// SearchHit represents one ranked chunk returned by SearchService.Search.
type SearchHit struct {
	ChunkID        string         `json:"chunk_id"`
	SpaceID        string         `json:"space_id"`
	SourceProvider string         `json:"source_provider"`
	SourceKind     string         `json:"source_kind"`
	SourceURI      string         `json:"source_uri"`
	SourceRev      string         `json:"source_rev"`
	ChunkIndex     int            `json:"chunk_index"`
	HeadingPath    string         `json:"heading_path"`
	Snippet        string         `json:"snippet"`
	AnchorMeta     map[string]any `json:"anchor_meta"`
	Score          float64        `json:"score"`
}
