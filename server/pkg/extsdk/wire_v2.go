package extsdk

import (
	"encoding/json"
	"fmt"
	"strings"
	"time"
)

// Wire v2 ecosystem extension and Host-RPC method names & hard safety ceilings.
const (
	WireMethodEventEmit             = "event.emit"
	WireMethodTriggerEnable         = "trigger.enable"
	WireMethodTriggerDisable        = "trigger.disable"
	WireMethodTriggerPoll           = "trigger.poll"
	WireMethodToolOptions           = "tool.options"
	WireMethodHostKVGet             = "host.kv.get"
	WireMethodHostKVSet             = "host.kv.set"
	WireMethodHostKVDelete          = "host.kv.delete"
	WireMethodHostFileUploadInline  = "host.file.upload_inline"
	WireMethodHostFilePresignUpload = "host.file.presign_upload"
	WireMethodHostFileCommit        = "host.file.commit"
	WireMethodHostLLMInvoke         = "host.llm.invoke"
	WireMethodHostCredentialRefresh = "host.credential.refresh"

	// Wire v2 v0.12 Data-Plane Host-RPC & connector discovery methods.
	WireMethodConnectorDiscoverSchema = "connector.discover_schema"
	WireMethodHostVaultPut            = "host.vault.put"
	WireMethodHostVaultGet            = "host.vault.get"
	WireMethodHostVaultDelete         = "host.vault.delete"
	WireMethodHostDBQuery             = "host.db.query"
	WireMethodHostDBExec              = "host.db.exec"
	WireMethodHostDBTxBatch           = "host.db.tx_batch"
	WireMethodHostOntologyQuery       = "host.ontology.query"
	WireMethodHostOntologyGet         = "host.ontology.get"
	WireMethodHostOntologyMutate      = "host.ontology.mutate"
	WireMethodHostCASPutStream        = "host.cas.put_stream"

	WireMaxInlineFileBytes = 4 << 20 // 4 MiB hard cap (keeps Base64 well below 16 MiB frame limit)
	WireMaxKVValueBytes    = 1 << 20 // 1 MiB single KV entry ceiling
	WireMaxEventDepth      = 3       // Anti-storm recursion depth ceiling
)

// WireV2DataPlaneMethods returns the v0.12 data-plane Plugin->Host RPC method names.
func WireV2DataPlaneMethods() []string {
	return []string{
		WireMethodHostVaultPut,
		WireMethodHostVaultGet,
		WireMethodHostVaultDelete,
		WireMethodHostDBQuery,
		WireMethodHostDBExec,
		WireMethodHostDBTxBatch,
		WireMethodHostOntologyQuery,
		WireMethodHostOntologyGet,
		WireMethodHostOntologyMutate,
		WireMethodHostCASPutStream,
	}
}

// WireV2EcosystemMethods returns the 13 Wire v2 ecosystem & Host-RPC method names.
func WireV2EcosystemMethods() []string {
	return []string{
		WireMethodEventEmit,
		WireMethodTriggerEnable,
		WireMethodTriggerDisable,
		WireMethodTriggerPoll,
		WireMethodToolOptions,
		WireMethodHostKVGet,
		WireMethodHostKVSet,
		WireMethodHostKVDelete,
		WireMethodHostFileUploadInline,
		WireMethodHostFilePresignUpload,
		WireMethodHostFileCommit,
		WireMethodHostLLMInvoke,
		WireMethodHostCredentialRefresh,
	}
}

// WireEventEmitParams carries a plugin -> host `event.emit` request.
type WireEventEmitParams struct {
	EventType  string          `json:"event_type"`
	OrgID      string          `json:"org_id,omitempty"`
	SpaceID    string          `json:"space_id,omitempty"`
	SubjectURI string          `json:"subject_uri,omitempty"`
	DedupeKey  string          `json:"dedupe_key,omitempty"`
	Depth      int             `json:"depth,omitempty"`
	Payload    json.RawMessage `json:"payload,omitempty"`
	RunToken   string          `json:"run_token,omitempty"`
}

// WireEventEmitResult acknowledges an accepted `event.emit` call.
type WireEventEmitResult struct {
	Accepted  bool      `json:"accepted"`
	EventID   string    `json:"event_id"`
	EventType string    `json:"event_type"`
	EmittedAt time.Time `json:"emitted_at"`
}

// WireTriggerLifecycleParams carries a host -> plugin `trigger.enable` or `trigger.disable` request.
type WireTriggerLifecycleParams struct {
	WorkflowID  string         `json:"workflow_id"`
	TriggerID   string         `json:"trigger_id"`
	TriggerName string         `json:"trigger_name,omitempty"`
	OrgID       string         `json:"org_id,omitempty"`
	SpaceID     string         `json:"space_id,omitempty"`
	Config      map[string]any `json:"config,omitempty"`
	WebhookURL  string         `json:"webhook_url,omitempty"`
	Credentials map[string]any `json:"credentials,omitempty"`
	RunToken    string         `json:"run_token,omitempty"`
}

// WireTriggerLifecycleResult is returned by `trigger.enable` / `trigger.disable`.
type WireTriggerLifecycleResult struct {
	OK             bool           `json:"ok"`
	TriggerID      string         `json:"trigger_id"`
	SubscriptionID string         `json:"subscription_id,omitempty"`
	State          map[string]any `json:"state,omitempty"`
	Message        string         `json:"message,omitempty"`
}

// WireTriggerPollParams carries a host -> plugin `trigger.poll` request driven by L1 HA scheduler.
type WireTriggerPollParams struct {
	WorkflowID  string         `json:"workflow_id"`
	TriggerID   string         `json:"trigger_id"`
	TriggerName string         `json:"trigger_name,omitempty"`
	OrgID       string         `json:"org_id,omitempty"`
	SpaceID     string         `json:"space_id,omitempty"`
	Config      map[string]any `json:"config,omitempty"`
	CursorState map[string]any `json:"cursor_state,omitempty"`
	Credentials map[string]any `json:"credentials,omitempty"`
	MaxEvents   int            `json:"max_events,omitempty"`
	RunToken    string         `json:"run_token,omitempty"`
}

// WireTriggerPollEvent represents a single event emitted by `trigger.poll`.
type WireTriggerPollEvent struct {
	EventType  string          `json:"event_type"`
	DedupeKey  string          `json:"dedupe_key,omitempty"`
	SubjectURI string          `json:"subject_uri,omitempty"`
	OccurredAt *time.Time      `json:"occurred_at,omitempty"`
	Payload    json.RawMessage `json:"payload,omitempty"`
}

// WireTriggerPollResult is returned by `trigger.poll`.
type WireTriggerPollResult struct {
	Events     []WireTriggerPollEvent `json:"events"`
	NextCursor map[string]any         `json:"next_cursor,omitempty"`
	HasMore    bool                   `json:"has_more,omitempty"`
}

// WireToolOptionsParams carries a host -> plugin `tool.options` dynamic dropdown request.
type WireToolOptionsParams struct {
	ToolName      string         `json:"tool_name"`
	FieldName     string         `json:"field_name"`
	CurrentParams map[string]any `json:"current_params,omitempty"`
	Credentials   map[string]any `json:"credentials,omitempty"`
	Search        string         `json:"search,omitempty"`
	Cursor        string         `json:"cursor,omitempty"`
	Principal     Principal      `json:"principal,omitempty"`
	RunToken      string         `json:"run_token,omitempty"`
}

// WireToolOptionItem is a single selectable option returned by `tool.options`.
type WireToolOptionItem struct {
	Label       string `json:"label"`
	Value       string `json:"value"`
	Description string `json:"description,omitempty"`
	Icon        string `json:"icon,omitempty"`
}

// WireToolOptionsResult is returned by `tool.options`.
type WireToolOptionsResult struct {
	Options    []WireToolOptionItem `json:"options"`
	NextCursor string               `json:"next_cursor,omitempty"`
	HasMore    bool                 `json:"has_more,omitempty"`
}

// WireHostKVParams carries plugin -> host `host.kv.{get,set,delete}` requests.
type WireHostKVParams struct {
	RunToken string `json:"run_token"`
	SpaceID  string `json:"space_id,omitempty"`
	ScopeKey string `json:"scope_key,omitempty"`
	Key      string `json:"key"`
	ValueB64 string `json:"value_b64,omitempty"`
	TTLSec   int64  `json:"ttl_sec,omitempty"`
}

// WireHostKVResult is returned by `host.kv.{get,set,delete}`.
type WireHostKVResult struct {
	Found     bool       `json:"found,omitempty"`
	Deleted   bool       `json:"deleted,omitempty"`
	Key       string     `json:"key,omitempty"`
	ValueB64  string     `json:"value_b64,omitempty"`
	SizeBytes int        `json:"size_bytes,omitempty"`
	ExpiresAt *time.Time `json:"expires_at,omitempty"`
	UpdatedAt *time.Time `json:"updated_at,omitempty"`
}

// WireHostFileUploadInlineParams carries `host.file.upload_inline` (hard cap <= 4 MiB decoded).
type WireHostFileUploadInlineParams struct {
	RunToken   string `json:"run_token"`
	SpaceID    string `json:"space_id,omitempty"`
	Filename   string `json:"filename"`
	MimeType   string `json:"mime_type"`
	ContentB64 string `json:"content_b64"`
	SHA256     string `json:"sha256,omitempty"`
}

// WireHostFilePresignParams carries `host.file.presign_upload` (> 4 MiB two-phase upload step 1).
type WireHostFilePresignParams struct {
	RunToken  string `json:"run_token"`
	SpaceID   string `json:"space_id,omitempty"`
	Filename  string `json:"filename"`
	MimeType  string `json:"mime_type"`
	SizeBytes int64  `json:"size_bytes"`
	SHA256    string `json:"sha256,omitempty"`
	TTLSec    int64  `json:"ttl_sec,omitempty"`
}

// WireHostFilePresignResult returns a short-lived out-of-band upload URL for `host.file.presign_upload`.
type WireHostFilePresignResult struct {
	UploadID  string            `json:"upload_id"`
	UploadURL string            `json:"upload_url"`
	Method    string            `json:"method"`
	Headers   map[string]string `json:"headers,omitempty"`
	BlobKey   string            `json:"blob_key"`
	ExpiresAt time.Time         `json:"expires_at"`
}

// WireHostFileCommitParams finalizes a two-phase out-of-band upload (`host.file.commit`).
type WireHostFileCommitParams struct {
	RunToken  string `json:"run_token"`
	UploadID  string `json:"upload_id"`
	SHA256    string `json:"sha256,omitempty"`
	SizeBytes int64  `json:"size_bytes,omitempty"`
}

// WireHostFileUploadResult is returned by `host.file.upload_inline` and `host.file.commit`.
type WireHostFileUploadResult struct {
	URI       string    `json:"uri"`
	BlobKey   string    `json:"blob_key,omitempty"`
	Filename  string    `json:"filename,omitempty"`
	MimeType  string    `json:"mime_type"`
	SizeBytes int64     `json:"size_bytes"`
	SHA256    string    `json:"sha256"`
	CreatedAt time.Time `json:"created_at,omitempty"`
}

// WireHostLLMMessage is a single chat message for `host.llm.invoke`.
type WireHostLLMMessage struct {
	Role    string `json:"role"`
	Content string `json:"content"`
	Name    string `json:"name,omitempty"`
}

// WireHostLLMInvokeParams carries plugin -> host `host.llm.invoke` routed through core/gateway.
type WireHostLLMInvokeParams struct {
	RunToken       string               `json:"run_token"`
	ModelHint      string               `json:"model_hint,omitempty"`
	Messages       []WireHostLLMMessage `json:"messages"`
	ResponseSchema map[string]any       `json:"response_schema,omitempty"`
	JSONMode       bool                 `json:"json_mode,omitempty"`
	MaxTokens      int                  `json:"max_tokens,omitempty"`
	Temperature    *float64             `json:"temperature,omitempty"`
	Depth          int                  `json:"depth,omitempty"`
}

// WireHostLLMUsage reports token accounting from `host.llm.invoke`.
type WireHostLLMUsage struct {
	PromptTokens     int    `json:"prompt_tokens,omitempty"`
	CompletionTokens int    `json:"completion_tokens,omitempty"`
	TotalTokens      int    `json:"total_tokens,omitempty"`
	Model            string `json:"model,omitempty"`
	ProviderSlug     string `json:"provider_slug,omitempty"`
}

// WireHostLLMInvokeResult is returned by `host.llm.invoke`.
type WireHostLLMInvokeResult struct {
	Content      string           `json:"content"`
	FinishReason string           `json:"finish_reason,omitempty"`
	Usage        WireHostLLMUsage `json:"usage,omitempty"`
}

// WireHostCredentialRefreshParams carries plugin -> host `host.credential.refresh`.
type WireHostCredentialRefreshParams struct {
	RunToken       string `json:"run_token"`
	CredentialID   string `json:"credential_id,omitempty"`
	CredentialSlot string `json:"credential_slot,omitempty"`
	ForceRefresh   bool   `json:"force_refresh,omitempty"`
}

// WireHostCredentialRefreshResult returns ONLY a short-lived access token (never client_secret or refresh_token).
type WireHostCredentialRefreshResult struct {
	CredentialID string    `json:"credential_id,omitempty"`
	AccessToken  string    `json:"access_token"`
	TokenType    string    `json:"token_type,omitempty"`
	ExpiresAt    time.Time `json:"expires_at"`
	Scope        string    `json:"scope,omitempty"`
}

// ValidateWireEventTypeForPlugin verifies that eventType strictly belongs to the `ext.<slug>.*` namespace.
func ValidateWireEventTypeForPlugin(pluginSlug, eventType string) error {
	slug := strings.TrimSpace(pluginSlug)
	et := strings.TrimSpace(eventType)
	if !isValidExtSlug(slug) {
		return fmt.Errorf("invalid plugin slug %q", pluginSlug)
	}
	prefix := "ext." + slug + "."
	if !strings.HasPrefix(et, prefix) || len(et) <= len(prefix) || len(et) > 128 {
		return fmt.Errorf("event_type %q must match %s<event>", eventType, prefix)
	}
	suffix := et[len(prefix):]
	for i := 0; i < len(suffix); i++ {
		c := suffix[i]
		if !isLowerAlnum(c) && c != '.' && c != '_' && c != '-' {
			return fmt.Errorf("event_type %q contains forbidden character %q", eventType, c)
		}
		if c == '.' && (i == 0 || i == len(suffix)-1 || suffix[i-1] == '.') {
			return fmt.Errorf("event_type %q has invalid dot placement", eventType)
		}
	}
	return nil
}

// ValidateWireFilename validates a flat filename for host.file.* uploads (no path separators, traversal, or control chars).
func ValidateWireFilename(name string) error {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || len(trimmed) > 255 {
		return fmt.Errorf("invalid filename %q: length must be 1..255", name)
	}
	if trimmed == "." || trimmed == ".." || strings.Contains(trimmed, "..") {
		return fmt.Errorf("invalid filename %q: path traversal forbidden", name)
	}
	for i := 0; i < len(trimmed); i++ {
		c := trimmed[i]
		if c < 0x20 || c == 0x7f || c == '/' || c == '\\' {
			return fmt.Errorf("invalid filename %q: forbidden character", name)
		}
	}
	return nil
}

// ValidateWireMimeType validates a clean RFC 6838 type/subtype MIME type without parameters or control characters.
func ValidateWireMimeType(mimeType string) error {
	mt := strings.ToLower(strings.TrimSpace(mimeType))
	if mt == "" || len(mt) > 128 {
		return fmt.Errorf("invalid mime_type %q", mimeType)
	}
	slash := strings.IndexByte(mt, '/')
	if slash <= 0 || slash >= len(mt)-1 || strings.IndexByte(mt[slash+1:], '/') >= 0 {
		return fmt.Errorf("invalid mime_type %q: expected type/subtype", mimeType)
	}
	isToken := func(s string) bool {
		if len(s) == 0 || !isLowerAlnum(s[0]) {
			return false
		}
		for i := 1; i < len(s); i++ {
			c := s[i]
			if !isLowerAlnum(c) && c != '.' && c != '-' && c != '+' && c != '_' {
				return false
			}
		}
		return true
	}
	if !isToken(mt[:slash]) || !isToken(mt[slash+1:]) {
		return fmt.Errorf("invalid mime_type %q", mimeType)
	}
	return nil
}

// --- Wire v2 v0.12 Data-Plane Host-RPC Payloads (Vault, AppPlane DB, CAS Stream) ---

// WireHostVaultParams carries plugin -> host `host.vault.{put,get,delete}` requests.
// Values are encrypted at rest by the host microkernel (UID 10001) scoped strictly to (org_id, space_id, plugin_slug).
type WireHostVaultParams struct {
	RunToken string `json:"run_token,omitempty"`
	OrgID    string `json:"org_id,omitempty"`
	SpaceID  string `json:"space_id,omitempty"`
	Key      string `json:"key"`
	Value    string `json:"value,omitempty"`
}

// WireHostVaultResult is returned by `host.vault.{put,get,delete}`.
type WireHostVaultResult struct {
	Found     bool       `json:"found,omitempty"`
	Deleted   bool       `json:"deleted,omitempty"`
	Key       string     `json:"key,omitempty"`
	Value     string     `json:"value,omitempty"`
	Version   int        `json:"version,omitempty"`
	UpdatedAt *time.Time `json:"updated_at,omitempty"`
}

// WireHostDBQueryParams carries plugin -> host `host.db.query` requests routed to the host AppPlanePool.
// The host unconditionally enforces `SET LOCAL ROLE role_app_<slug>`, `SET LOCAL search_path = app_<slug>`,
// and `set_config('fdbase.org_id'/'fdbase.space_id', ..., true)` with FORCE ROW LEVEL SECURITY.
type WireHostDBQueryParams struct {
	RunToken string `json:"run_token,omitempty"`
	OrgID    string `json:"org_id"`
	SpaceID  string `json:"space_id,omitempty"`
	SQL      string `json:"sql"`
	Args     []any  `json:"args,omitempty"`
	MaxRows  int    `json:"max_rows,omitempty"`
}

// WireHostDBQueryResult is returned by `host.db.query`.
type WireHostDBQueryResult struct {
	Columns   []string         `json:"columns"`
	Rows      []map[string]any `json:"rows"`
	Truncated bool             `json:"truncated,omitempty"`
}

// WireHostDBExecParams carries plugin -> host `host.db.exec` requests routed to the host AppPlanePool.
type WireHostDBExecParams struct {
	RunToken string `json:"run_token,omitempty"`
	OrgID    string `json:"org_id"`
	SpaceID  string `json:"space_id,omitempty"`
	SQL      string `json:"sql"`
	Args     []any  `json:"args,omitempty"`
}

// WireHostDBExecResult is returned by `host.db.exec`.
type WireHostDBExecResult struct {
	RowsAffected int64 `json:"rows_affected"`
}

// WireHostDBTxStatement is a single SQL statement inside a `host.db.tx_batch` atomic transaction.
type WireHostDBTxStatement struct {
	SQL       string `json:"sql"`
	Args      []any  `json:"args,omitempty"`
	ReturnRow bool   `json:"return_row,omitempty"`
}

// WireHostDBTxBatchParams executes multiple SQL statements in one kernel-isolated PG transaction.
type WireHostDBTxBatchParams struct {
	RunToken   string                  `json:"run_token,omitempty"`
	OrgID      string                  `json:"org_id"`
	SpaceID    string                  `json:"space_id,omitempty"`
	Statements []WireHostDBTxStatement `json:"statements"`
}

// WireHostDBTxBatchItem captures the outcome of a single statement in `host.db.tx_batch`.
type WireHostDBTxBatchItem struct {
	RowsAffected int64            `json:"rows_affected"`
	Columns      []string         `json:"columns,omitempty"`
	Rows         []map[string]any `json:"rows,omitempty"`
}

// WireHostDBTxBatchResult is returned by `host.db.tx_batch`.
type WireHostDBTxBatchResult struct {
	Results []WireHostDBTxBatchItem `json:"results"`
}

// WireHostCASPutStreamParams requests a short-lived presigned or internal CAS stream target
// (`host.cas.put_stream`) so connectors upload attachments directly with their own upstream credentials
// without buffering through fdbased memory or exposing OAuth2 tokens.
type WireHostCASPutStreamParams struct {
	RunToken  string `json:"run_token,omitempty"`
	OrgID     string `json:"org_id,omitempty"`
	SpaceID   string `json:"space_id,omitempty"`
	Filename  string `json:"filename,omitempty"`
	MimeType  string `json:"mime_type"`
	SHA256    string `json:"sha256"`
	SizeBytes int64  `json:"size_bytes"`
	TTLSec    int64  `json:"ttl_sec,omitempty"`
}

// WireHostCASPutStreamResult is returned by `host.cas.put_stream`.
type WireHostCASPutStreamResult struct {
	AlreadyExists bool              `json:"already_exists,omitempty"`
	URI           string            `json:"uri,omitempty"`
	UploadURL     string            `json:"upload_url,omitempty"`
	Method        string            `json:"method,omitempty"`
	Headers       map[string]string `json:"headers,omitempty"`
	SHA256        string            `json:"sha256"`
	ExpiresAt     time.Time         `json:"expires_at,omitempty"`
}
