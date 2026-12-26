package wireclient

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type attachmentsContextKey struct{}
type traceparentContextKey struct{}

// WithAttachments attaches incoming wire v2 Frame.Attachments to ctx so handlers can access
// out-of-band binary references without breaking existing handler signatures.
func WithAttachments(ctx context.Context, atts []AttachmentRef) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	if len(atts) == 0 {
		return ctx
	}
	cp := make([]AttachmentRef, len(atts))
	copy(cp, atts)
	return context.WithValue(ctx, attachmentsContextKey{}, cp)
}

// AttachmentsFromContext returns a copy of any incoming Frame.Attachments propagated on ctx.
func AttachmentsFromContext(ctx context.Context) []AttachmentRef {
	if ctx == nil {
		return nil
	}
	atts, ok := ctx.Value(attachmentsContextKey{}).([]AttachmentRef)
	if !ok || len(atts) == 0 {
		return nil
	}
	cp := make([]AttachmentRef, len(atts))
	copy(cp, atts)
	return cp
}

// WithTraceparent attaches a W3C traceparent string to ctx for cross-process wire v2 tracing.
func WithTraceparent(ctx context.Context, traceparent string) context.Context {
	if ctx == nil {
		ctx = context.Background()
	}
	tp := strings.TrimSpace(traceparent)
	if tp == "" {
		return ctx
	}
	return context.WithValue(ctx, traceparentContextKey{}, tp)
}

// TraceparentFromContext retrieves the W3C traceparent string propagated on ctx, if any.
func TraceparentFromContext(ctx context.Context) string {
	if ctx == nil {
		return ""
	}
	tp, _ := ctx.Value(traceparentContextKey{}).(string)
	return tp
}

// --- Typed Host -> Plugin Handler Signatures & Registration ---

// ConnectorDiscoverSchemaParams is the wire v2 RPC payload for `connector.discover_schema`.
type ConnectorDiscoverSchemaParams struct {
	Principal extsdk.Principal             `json:"principal,omitempty"`
	Request   extsdk.DiscoverSchemaRequest `json:"request"`
}

// ConnectorDiscoverSchemaHandler handles host -> plugin `connector.discover_schema` calls.
type ConnectorDiscoverSchemaHandler func(
	ctx context.Context,
	principal extsdk.Principal,
	req extsdk.DiscoverSchemaRequest,
) (*extsdk.DiscoverSchemaResponse, error)

// TriggerLifecycleHandler handles host -> plugin `trigger.enable` and `trigger.disable` calls.
type TriggerLifecycleHandler func(ctx context.Context, params extsdk.WireTriggerLifecycleParams) (*extsdk.WireTriggerLifecycleResult, error)

// TriggerPollHandler handles host -> plugin `trigger.poll` calls driven by the L1 HA scheduler.
type TriggerPollHandler func(ctx context.Context, params extsdk.WireTriggerPollParams) (*extsdk.WireTriggerPollResult, error)

// ToolOptionsHandler handles host -> plugin `tool.options` dynamic dropdown queries.
type ToolOptionsHandler func(ctx context.Context, params extsdk.WireToolOptionsParams) (*extsdk.WireToolOptionsResult, error)

// HandleConnectorDiscoverSchema registers a typed handler for `connector.discover_schema`.
func (c *Client) HandleConnectorDiscoverSchema(fn ConnectorDiscoverSchemaHandler) *Client {
	c.mu.Lock()
	c.connectorDiscoverSchemaHandler = fn
	c.mu.Unlock()
	return c
}

// HandleTriggerEnable registers a typed handler for `trigger.enable`.
func (c *Client) HandleTriggerEnable(fn TriggerLifecycleHandler) *Client {
	c.mu.Lock()
	c.triggerEnableHandler = fn
	c.mu.Unlock()
	return c
}

// HandleTriggerDisable registers a typed handler for `trigger.disable`.
func (c *Client) HandleTriggerDisable(fn TriggerLifecycleHandler) *Client {
	c.mu.Lock()
	c.triggerDisableHandler = fn
	c.mu.Unlock()
	return c
}

// HandleTriggerPoll registers a typed handler for `trigger.poll`.
func (c *Client) HandleTriggerPoll(fn TriggerPollHandler) *Client {
	c.mu.Lock()
	c.triggerPollHandler = fn
	c.mu.Unlock()
	return c
}

// HandleToolOptions registers a typed handler for `tool.options`.
func (c *Client) HandleToolOptions(fn ToolOptionsHandler) *Client {
	c.mu.Lock()
	c.toolOptionsHandler = fn
	c.mu.Unlock()
	return c
}

// --- Typed Plugin -> Host RPC Helpers ---

func callTyped[T any](ctx context.Context, c *Client, method string, params any) (*T, error) {
	raw, err := c.Call(ctx, method, params)
	if err != nil {
		return nil, err
	}
	var out T
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &out); err != nil {
			return nil, fmt.Errorf("wireclient: decode %s response: %w", method, err)
		}
	}
	return &out, nil
}

// EventEmit invokes plugin -> host `event.emit`.
func (c *Client) EventEmit(ctx context.Context, params extsdk.WireEventEmitParams) (*extsdk.WireEventEmitResult, error) {
	return callTyped[extsdk.WireEventEmitResult](ctx, c, MethodEventEmit, params)
}

// HostKVGet invokes plugin -> host `host.kv.get`.
func (c *Client) HostKVGet(ctx context.Context, params extsdk.WireHostKVParams) (*extsdk.WireHostKVResult, error) {
	return callTyped[extsdk.WireHostKVResult](ctx, c, MethodHostKVGet, params)
}

// HostKVSet invokes plugin -> host `host.kv.set`.
func (c *Client) HostKVSet(ctx context.Context, params extsdk.WireHostKVParams) (*extsdk.WireHostKVResult, error) {
	return callTyped[extsdk.WireHostKVResult](ctx, c, MethodHostKVSet, params)
}

// HostKVDelete invokes plugin -> host `host.kv.delete`.
func (c *Client) HostKVDelete(ctx context.Context, params extsdk.WireHostKVParams) (*extsdk.WireHostKVResult, error) {
	return callTyped[extsdk.WireHostKVResult](ctx, c, MethodHostKVDelete, params)
}

// HostFileUploadInline invokes plugin -> host `host.file.upload_inline`.
func (c *Client) HostFileUploadInline(ctx context.Context, params extsdk.WireHostFileUploadInlineParams) (*extsdk.WireHostFileUploadResult, error) {
	if err := extsdk.ValidateWireFilename(params.Filename); err != nil {
		return nil, fmt.Errorf("wireclient: %w", err)
	}
	if err := extsdk.ValidateWireMimeType(params.MimeType); err != nil {
		return nil, fmt.Errorf("wireclient: %w", err)
	}
	return callTyped[extsdk.WireHostFileUploadResult](ctx, c, MethodHostFileUploadInline, params)
}

// HostFilePresignUpload invokes plugin -> host `host.file.presign_upload`.
func (c *Client) HostFilePresignUpload(ctx context.Context, params extsdk.WireHostFilePresignParams) (*extsdk.WireHostFilePresignResult, error) {
	if err := extsdk.ValidateWireFilename(params.Filename); err != nil {
		return nil, fmt.Errorf("wireclient: %w", err)
	}
	if err := extsdk.ValidateWireMimeType(params.MimeType); err != nil {
		return nil, fmt.Errorf("wireclient: %w", err)
	}
	return callTyped[extsdk.WireHostFilePresignResult](ctx, c, MethodHostFilePresignUpload, params)
}

// HostFileCommitUpload invokes plugin -> host `host.file.commit`.
func (c *Client) HostFileCommitUpload(ctx context.Context, params extsdk.WireHostFileCommitParams) (*extsdk.WireHostFileUploadResult, error) {
	return callTyped[extsdk.WireHostFileUploadResult](ctx, c, MethodHostFileCommit, params)
}

// HostLLMInvoke invokes plugin -> host `host.llm.invoke`.
func (c *Client) HostLLMInvoke(ctx context.Context, params extsdk.WireHostLLMInvokeParams) (*extsdk.WireHostLLMInvokeResult, error) {
	return callTyped[extsdk.WireHostLLMInvokeResult](ctx, c, MethodHostLLMInvoke, params)
}

// HostCredentialRefresh invokes plugin -> host `host.credential.refresh`.
func (c *Client) HostCredentialRefresh(ctx context.Context, params extsdk.WireHostCredentialRefreshParams) (*extsdk.WireHostCredentialRefreshResult, error) {
	return callTyped[extsdk.WireHostCredentialRefreshResult](ctx, c, MethodHostCredentialRefresh, params)
}

// HostVaultPut invokes plugin -> host `host.vault.put`.
func (c *Client) HostVaultPut(ctx context.Context, params extsdk.WireHostVaultParams) (*extsdk.WireHostVaultResult, error) {
	return callTyped[extsdk.WireHostVaultResult](ctx, c, MethodHostVaultPut, params)
}

// HostVaultGet invokes plugin -> host `host.vault.get`.
func (c *Client) HostVaultGet(ctx context.Context, params extsdk.WireHostVaultParams) (*extsdk.WireHostVaultResult, error) {
	return callTyped[extsdk.WireHostVaultResult](ctx, c, MethodHostVaultGet, params)
}

// HostVaultDelete invokes plugin -> host `host.vault.delete`.
func (c *Client) HostVaultDelete(ctx context.Context, params extsdk.WireHostVaultParams) (*extsdk.WireHostVaultResult, error) {
	return callTyped[extsdk.WireHostVaultResult](ctx, c, MethodHostVaultDelete, params)
}

// HostDBQuery invokes plugin -> host `host.db.query`.
func (c *Client) HostDBQuery(ctx context.Context, params extsdk.WireHostDBQueryParams) (*extsdk.WireHostDBQueryResult, error) {
	return callTyped[extsdk.WireHostDBQueryResult](ctx, c, MethodHostDBQuery, params)
}

// HostDBExec invokes plugin -> host `host.db.exec`.
func (c *Client) HostDBExec(ctx context.Context, params extsdk.WireHostDBExecParams) (*extsdk.WireHostDBExecResult, error) {
	return callTyped[extsdk.WireHostDBExecResult](ctx, c, MethodHostDBExec, params)
}

// HostDBTxBatch invokes plugin -> host `host.db.tx_batch`.
func (c *Client) HostDBTxBatch(ctx context.Context, params extsdk.WireHostDBTxBatchParams) (*extsdk.WireHostDBTxBatchResult, error) {
	return callTyped[extsdk.WireHostDBTxBatchResult](ctx, c, MethodHostDBTxBatch, params)
}

// HostOntologyQuery invokes plugin -> host `host.ontology.query`.
func (c *Client) HostOntologyQuery(ctx context.Context, req extsdk.OntologyQueryRequest) (*extsdk.OntologyQueryResponse, error) {
	if err := req.Validate(); err != nil {
		return nil, fmt.Errorf("wireclient: invalid host.ontology.query request: %w", err)
	}
	return callTyped[extsdk.OntologyQueryResponse](ctx, c, MethodHostOntologyQuery, OntologyQueryParams{Request: req})
}

// HostOntologyGet invokes plugin -> host `host.ontology.get`.
func (c *Client) HostOntologyGet(ctx context.Context, req extsdk.OntologyGetRequest) (*extsdk.OntologyGetResponse, error) {
	if err := req.Validate(); err != nil {
		return nil, fmt.Errorf("wireclient: invalid host.ontology.get request: %w", err)
	}
	return callTyped[extsdk.OntologyGetResponse](ctx, c, MethodHostOntologyGet, OntologyGetParams{Request: req})
}

// HostOntologyMutate invokes plugin -> host `host.ontology.mutate`.
func (c *Client) HostOntologyMutate(ctx context.Context, req extsdk.OntologyMutateRequest) (*extsdk.OntologyMutateResponse, error) {
	if err := req.Validate(); err != nil {
		return nil, fmt.Errorf("wireclient: invalid host.ontology.mutate request: %w", err)
	}
	return callTyped[extsdk.OntologyMutateResponse](ctx, c, MethodHostOntologyMutate, OntologyMutateParams{Request: req})
}

// HostCASPutStream invokes plugin -> host `host.cas.put_stream`.
func (c *Client) HostCASPutStream(ctx context.Context, params extsdk.WireHostCASPutStreamParams) (*extsdk.WireHostCASPutStreamResult, error) {
	if err := extsdk.ValidateWireMimeType(params.MimeType); err != nil {
		return nil, fmt.Errorf("wireclient: %w", err)
	}
	return callTyped[extsdk.WireHostCASPutStreamResult](ctx, c, MethodHostCASPutStream, params)
}
