package extsdk

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"
)

// HealthStatus reports the runtime health of a registered extension.
type HealthStatus struct {
	Healthy   bool              `json:"healthy"`
	State     string            `json:"state"` // "ready", "degraded", "unhealthy", "stopped"
	Message   string            `json:"message,omitempty"`
	CheckedAt time.Time         `json:"checked_at"`
	Details   map[string]string `json:"details,omitempty"`
}

// Extension is the universal lifecycle interface implemented by all Go extensions
// (Tier B in-process modules and Tier C/D bridge adapters).
//
// Deprecated: Use Plugin and ManifestV2 (schemaVersion "fdbase.ext/v2") with the
// Cordis runtime Scope/Token[T] container instead. Retained for v1 compatibility.
type Extension interface {
	Manifest() *Manifest
	Init(ctx context.Context, cfg map[string]any) error
	Start(ctx context.Context) error
	Stop(ctx context.Context) error
	Health(ctx context.Context) HealthStatus
}

// EventHandler is optionally implemented by extensions that subscribe to DomainEvents.
type EventHandler interface {
	OnEvent(ctx context.Context, evt *DomainEvent) error
}

// --- Slot 1: storage ---

// StorageEntry represents a file or directory item in an external virtual storage backend.
type StorageEntry struct {
	ExternalID  string    `json:"external_id"`
	ExternalRev string    `json:"external_rev,omitempty"`
	RelPath     string    `json:"rel_path"`
	IsDir       bool      `json:"is_dir"`
	SizeBytes   int64     `json:"size_bytes"`
	SHA256      string    `json:"sha256,omitempty"`
	MimeType    string    `json:"mime_type,omitempty"`
	ModifiedAt  time.Time `json:"modified_at"`
}

// StorageExtension is implemented by extensions contributing to the "storage" slot.
type StorageExtension interface {
	Extension
	List(ctx context.Context, prefix string) ([]StorageEntry, error)
	Stat(ctx context.Context, externalID string) (*StorageEntry, error)
}

// --- Slot 2: source ---

// SourceChunk is a single indexed fragment of a SourceDocument mapped to document_chunks.
//
// Deprecated: Upstream knowledge plugins in v2 expose native tools, SearchProvider,
// and optional TextProjector instead of pre-chunking for document_chunks.
type SourceChunk struct {
	ChunkIndex  int            `json:"chunk_index"`
	HeadingPath string         `json:"heading_path,omitempty"`
	Content     string         `json:"content"`
	AnchorMeta  map[string]any `json:"anchor_meta,omitempty"`
	TokenCount  int            `json:"token_count,omitempty"`
}

// SourceDocument is the canonical output contract for the "source" slot.
// It maps directly to the polymorphic document_chunks table with zero schema migrations.
//
// Deprecated: Use ResourceResolver, SearchProvider, and TextProjector in v2.
type SourceDocument struct {
	SourceURI  string         `json:"source_uri"`
	Provider   string         `json:"provider"`
	Kind       string         `json:"kind"`
	Rev        string         `json:"rev"`
	Title      string         `json:"title,omitempty"`
	Chunks     []SourceChunk  `json:"chunks"`
	AnchorMeta map[string]any `json:"anchor_meta,omitempty"`
	UpdatedAt  time.Time      `json:"updated_at"`
}

// SourceSyncRequest requests full or incremental synchronization from a knowledge source.
type SourceSyncRequest struct {
	SpaceSlug   string `json:"space_slug"`
	DeltaCursor string `json:"delta_cursor,omitempty"`
	Limit       int    `json:"limit,omitempty"`
}

// SourceSyncResult returns synced SourceDocuments, deleted URIs, and the next delta cursor.
type SourceSyncResult struct {
	Documents   []SourceDocument `json:"documents"`
	DeletedURIs []string         `json:"deleted_uris,omitempty"`
	NextCursor  string           `json:"next_cursor,omitempty"`
	HasMore     bool             `json:"has_more,omitempty"`
}

// SourceExtension is implemented by extensions contributing to the "source" slot.
//
// Deprecated: Use Plugin with ResourceResolver, SearchProvider, and TextProjector capabilities.
type SourceExtension interface {
	Extension
	Sync(ctx context.Context, req SourceSyncRequest) (*SourceSyncResult, error)
}

// --- Slot 3: operator ---

// OperatorRequest invokes a stateless processing or ingestion operator.
type OperatorRequest struct {
	OperatorID string         `json:"operator_id"`
	InputURI   string         `json:"input_uri"`
	Params     map[string]any `json:"params,omitempty"`
	TraceID    string         `json:"trace_id,omitempty"`
}

// OperatorArtifact describes a generated artifact emitted by an operator.
type OperatorArtifact struct {
	URI       string `json:"uri"`
	Kind      string `json:"kind"`
	MimeType  string `json:"mime_type,omitempty"`
	SizeBytes int64  `json:"size_bytes,omitempty"`
	SHA256    string `json:"sha256,omitempty"`
}

// UsageCost tracks token or compute usage incurred by an operator execution.
type UsageCost struct {
	InputTokens  int64   `json:"input_tokens,omitempty"`
	OutputTokens int64   `json:"output_tokens,omitempty"`
	DurationMS   int64   `json:"duration_ms,omitempty"`
	CostCents    float64 `json:"cost_cents,omitempty"`
	Currency     string  `json:"currency,omitempty"`
}

// OperatorResult is the standardized output contract for the "operator" slot.
type OperatorResult struct {
	OutputArtifacts []OperatorArtifact `json:"output_artifacts,omitempty"`
	Markdown        string             `json:"markdown,omitempty"`
	Anchors         map[string]any     `json:"anchors,omitempty"`
	Usage           UsageCost          `json:"usage_cost,omitempty"`
}

// OperatorExtension is implemented by extensions contributing to the "operator" slot.
type OperatorExtension interface {
	Extension
	Execute(ctx context.Context, req OperatorRequest) (*OperatorResult, error)
}

// --- Slot 4: channel ---

// CardAction defines an interactive button on an AbstractCardIR.
// CallbackToken MUST NOT exceed MaxCallbackTokenBytes (32 bytes) to stay compatible
// across Telegram (64B), WeCom, Feishu, Slack, and plain-text fallbacks.
type CardAction struct {
	ID            string `json:"id"`
	Label         string `json:"label"`
	Style         string `json:"style,omitempty"` // "primary", "danger", "default"
	CallbackToken string `json:"callback_token"`
}

// CardSection is a structured key/value or markdown block inside an AbstractCardIR.
type CardSection struct {
	Heading  string            `json:"heading,omitempty"`
	Markdown string            `json:"markdown,omitempty"`
	Fields   map[string]string `json:"fields,omitempty"`
}

// AbstractCardIR is the FDBase Channel Protocol v1.0 channel-agnostic interactive card.
// Adapters automatically degrade across 3 levels:
// Native Card -> Inline Buttons -> Plain Text command (FallbackText) + Signed PWA Link (FallbackURL).
type AbstractCardIR struct {
	CardID       string        `json:"card_id"`
	Title        string        `json:"title"`
	Summary      string        `json:"summary,omitempty"`
	Sections     []CardSection `json:"sections,omitempty"`
	Actions      []CardAction  `json:"actions,omitempty"`
	FallbackText string        `json:"fallback_text"`
	FallbackURL  string        `json:"fallback_url,omitempty"`
}

// Validate enforces the Channel Protocol v1.0 invariants (including <=32B callback tokens).
func (c *AbstractCardIR) Validate() error {
	if c == nil {
		return errors.New("abstract card IR is nil")
	}
	if strings.TrimSpace(c.Title) == "" {
		return errors.New("card title is required")
	}
	if strings.TrimSpace(c.FallbackText) == "" {
		return errors.New("card fallback_text is required for 3-tier channel degradation")
	}
	for i, act := range c.Actions {
		if strings.TrimSpace(act.ID) == "" || strings.TrimSpace(act.Label) == "" {
			return fmt.Errorf("card action[%d] requires id and label", i)
		}
		if len(act.CallbackToken) == 0 || len(act.CallbackToken) > MaxCallbackTokenBytes {
			return fmt.Errorf("card action[%d].callback_token length %d must be between 1 and %d bytes", i, len(act.CallbackToken), MaxCallbackTokenBytes)
		}
	}
	return nil
}

// InboundMessage normalizes incoming channel messages into microkernel conversations.
type InboundMessage struct {
	SourceDriver      string    `json:"source_driver"`
	ExternalThreadKey string    `json:"external_thread_key"`
	ExternalMessageID string    `json:"external_message_id"`
	SenderHandle      string    `json:"sender_handle"`
	SenderName        string    `json:"sender_name,omitempty"`
	ContentMarkdown   string    `json:"content_md"`
	AttachmentURIs    []string  `json:"attachment_uris,omitempty"`
	SentAt            time.Time `json:"sent_at"`
}

// ChannelExtension is implemented by extensions contributing to the "channel" slot.
type ChannelExtension interface {
	Extension
	SendCard(ctx context.Context, threadKey string, card *AbstractCardIR) (externalMsgID string, err error)
	UpdateCard(ctx context.Context, threadKey, externalMsgID string, card *AbstractCardIR) error
}

// --- Slot 5: harness ---

// HarnessCapabilities declares what an Agent execution engine supports.
type HarnessCapabilities struct {
	SupportsFork      bool `json:"supports_fork"`
	SupportsSteer     bool `json:"supports_steer"`
	SupportsStreaming bool `json:"supports_streaming"`
	SupportsSandbox   bool `json:"supports_sandbox"`
}

// HarnessExtension is implemented by extensions contributing to the "harness" slot.
type HarnessExtension interface {
	Extension
	Capabilities() HarnessCapabilities
}

// --- Slot 6: tool ---

// ToolDefinition describes an AI-callable tool exposed through MCP or CLI.
type ToolDefinition struct {
	Name             string         `json:"name"`
	Description      string         `json:"description"`
	RiskLevel        RiskLevel      `json:"risk_level"`
	InputSchema      map[string]any `json:"input_schema,omitempty"`
	Ecosystem        string         `json:"ecosystem,omitempty"`
	CredentialSchema map[string]any `json:"credential_schema,omitempty"`
	DynamicOptions   []string       `json:"dynamic_options,omitempty"`
	Category         string         `json:"category,omitempty"`
}

// ToolCallRequest carries a single tool invocation from the microkernel or Agent.
type ToolCallRequest struct {
	ToolName  string         `json:"tool_name"`
	Arguments map[string]any `json:"arguments,omitempty"`
	SpaceSlug string         `json:"space_slug,omitempty"`
	ActorID   string         `json:"actor_id,omitempty"`
}

// ToolCallResult carries the structured response from a tool execution.
type ToolCallResult struct {
	Content   string         `json:"content,omitempty"`
	Data      map[string]any `json:"data,omitempty"`
	IsError   bool           `json:"is_error,omitempty"`
	NeedsHITL bool           `json:"needs_hitl,omitempty"`
}

// ToolExtension is implemented by extensions contributing to the "tool" slot.
//
// Deprecated: Use ToolProvider and Scope.RegisterTool in v2.
type ToolExtension interface {
	Extension
	Tools() []ToolDefinition
	Invoke(ctx context.Context, req ToolCallRequest) (*ToolCallResult, error)
}

// --- Slot 7: ui ---

// UIExtension is optionally implemented by extensions that dynamically resolve UI assets.
type UIExtension interface {
	Extension
	UIContributions() *UIContributions
}

// --- Slot 8: app ---

// AppProxyTarget describes the upstream target for a stateful L2/L3 application.
type AppProxyTarget struct {
	BasePath    string `json:"base_path"`
	UpstreamURL string `json:"upstream_url"`
	HealthPath  string `json:"health_path,omitempty"`
}

// AppExtension is implemented by extensions contributing to the "app" slot.
type AppExtension interface {
	Extension
	ProxyTarget() AppProxyTarget
}
