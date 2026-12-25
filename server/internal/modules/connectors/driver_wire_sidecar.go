package connectors

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// WireSidecarDriver delegates `connector.sync_batch`, `connector.writeback`,
// `connector.ingest_webhook`, and `connector.discover_schema` RPCs over FDBase's
// ext/wire v2 JSON-RPC bus to external Tier C connector sidecar plugins without recompiling fdbased.
//
// Vault-decrypted secrets are injected ONLY as transient in-memory envelopes per single RPC,
// cleared immediately upon return, and scrubbed from every error/diagnostic path.
type WireSidecarDriver struct {
	getDispatcher func() WireDispatcher
}

// SchemaDiscoveryWireDispatcher extends WireDispatcher with `connector.discover_schema` RPCs
// implemented by ext/wire.Hub.
type SchemaDiscoveryWireDispatcher interface {
	DiscoverConnectorSchema(ctx context.Context, slug string, principal extsdk.Principal, req extsdk.DiscoverSchemaRequest) (*extsdk.DiscoverSchemaResponse, error)
}

var _ WebhookDriver = (*WireSidecarDriver)(nil)

// NewWireSidecarDriver creates a Tier C wire_sidecar driver backed by getDispatcher.
func NewWireSidecarDriver(getDispatcher func() WireDispatcher) *WireSidecarDriver {
	return &WireSidecarDriver{getDispatcher: getDispatcher}
}

func (d *WireSidecarDriver) Kind() extsdk.ConnectorDriverKind {
	return extsdk.ConnectorDriverWireSidecar
}

func (d *WireSidecarDriver) SyncBatch(
	ctx context.Context,
	src *ConnectorSource,
	secrets map[string]string,
	principal extsdk.Principal,
	req extsdk.SyncBatchRequest,
) (*extsdk.SyncBatchResponse, error) {
	if src == nil || strings.TrimSpace(src.PluginSlug) == "" {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: wire_sidecar connector requires plugin_slug", ErrInvalidInput)}
	}
	disp := d.dispatcher()
	if disp == nil {
		return nil, &DriverError{Retryable: true, Err: fmt.Errorf("%w: wire hub not configured", ErrSidecarUnavailable)}
	}
	transientSecrets := extsdk.CloneSecrets(secrets)
	req.Secrets = transientSecrets
	defer extsdk.ClearSecrets(transientSecrets)

	resp, err := disp.SyncConnectorBatch(ctx, src.PluginSlug, principal, req)
	if err != nil {
		cleanMsg := scrubSecrets(err.Error(), secrets)
		return nil, &DriverError{
			Retryable: true,
			Message:   fmt.Sprintf("wire_sidecar %q sync_batch failed: %s", src.PluginSlug, cleanMsg),
			Err:       errors.New(cleanMsg),
		}
	}
	if resp == nil {
		return &extsdk.SyncBatchResponse{Records: []extsdk.ProjectedRecord{}}, nil
	}
	return resp, nil
}

func (d *WireSidecarDriver) Writeback(
	ctx context.Context,
	src *ConnectorSource,
	secrets map[string]string,
	principal extsdk.Principal,
	req extsdk.WritebackRequest,
) (*extsdk.WritebackResponse, error) {
	if src == nil || strings.TrimSpace(src.PluginSlug) == "" {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: wire_sidecar connector requires plugin_slug", ErrInvalidInput)}
	}
	disp := d.dispatcher()
	if disp == nil {
		return nil, &DriverError{Retryable: true, Err: fmt.Errorf("%w: wire hub not configured", ErrSidecarUnavailable)}
	}
	transientSecrets := extsdk.CloneSecrets(secrets)
	req.Secrets = transientSecrets
	defer extsdk.ClearSecrets(transientSecrets)

	resp, err := disp.ExecuteConnectorWriteback(ctx, src.PluginSlug, principal, req)
	if err != nil {
		cleanMsg := scrubSecrets(err.Error(), secrets)
		return nil, &DriverError{
			Retryable: true,
			Message:   fmt.Sprintf("wire_sidecar %q writeback failed: %s", src.PluginSlug, cleanMsg),
			Err:       errors.New(cleanMsg),
		}
	}
	if resp == nil {
		return nil, &DriverError{Retryable: true, Message: fmt.Sprintf("wire_sidecar %q returned empty writeback response", src.PluginSlug)}
	}
	if resp.Message != "" {
		resp.Message = scrubSecrets(resp.Message, secrets)
	}
	if strings.EqualFold(strings.TrimSpace(resp.ErrorCode), "CONFLICT_STALE_ETAG") {
		return resp, &DriverError{
			Retryable: false,
			Message:   firstNonEmpty(resp.Message, "stale source_etag rejected by remote connector"),
			Err:       ErrStaleETag,
		}
	}
	if resp.Status == extsdk.WritebackStatusFailed || resp.Status == extsdk.WritebackStatusDeadLetter {
		return resp, &DriverError{
			Retryable: resp.Retryable,
			Message:   resp.Message,
		}
	}
	return resp, nil
}

// IngestWebhook delegates inbound webhook signature verification and CDC record extraction to the
// connected wire v2 sidecar with transient Vault secrets injected only in memory for this single call.
func (d *WireSidecarDriver) IngestWebhook(
	ctx context.Context,
	src *ConnectorSource,
	secrets map[string]string,
	principal extsdk.Principal,
	req extsdk.IngestWebhookRequest,
) (*extsdk.IngestWebhookResponse, error) {
	if src == nil || strings.TrimSpace(src.PluginSlug) == "" {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: wire_sidecar connector requires plugin_slug", ErrInvalidInput)}
	}
	disp := d.dispatcher()
	if disp == nil {
		return nil, &DriverError{Retryable: true, Err: fmt.Errorf("%w: wire hub not configured", ErrSidecarUnavailable)}
	}
	whDisp, ok := disp.(WebhookWireDispatcher)
	if !ok || whDisp == nil {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: wire dispatcher does not support connector.ingest_webhook", ErrSidecarUnavailable)}
	}
	transientSecrets := extsdk.CloneSecrets(secrets)
	req.Secrets = transientSecrets
	defer extsdk.ClearSecrets(transientSecrets)

	resp, err := whDisp.IngestConnectorWebhook(ctx, src.PluginSlug, principal, req)
	if err != nil {
		cleanMsg := scrubSecrets(err.Error(), secrets)
		return nil, &DriverError{
			Retryable: true,
			Message:   fmt.Sprintf("wire_sidecar %q ingest_webhook failed: %s", src.PluginSlug, cleanMsg),
			Err:       errors.New(cleanMsg),
		}
	}
	if resp == nil {
		return nil, fmt.Errorf("%w: sidecar %q returned empty webhook verification response", ErrWebhookUnauthorized, src.PluginSlug)
	}
	if resp.Reason != "" {
		resp.Reason = scrubSecrets(resp.Reason, secrets)
	}
	if !resp.Verified || resp.Rejected {
		reason := firstNonEmpty(resp.Reason, "webhook signature verification failed")
		return resp, fmt.Errorf("%w: %s", ErrWebhookUnauthorized, reason)
	}
	return resp, nil
}

// DiscoverSchema delegates external schema discovery (`connector.discover_schema`) to the
// connected wire v2 sidecar, injecting transient Vault-decrypted secrets only in memory for
// this single RPC and scrubbing secret values from every error path.
func (d *WireSidecarDriver) DiscoverSchema(
	ctx context.Context,
	src *ConnectorSource,
	secrets map[string]string,
	principal extsdk.Principal,
	req extsdk.DiscoverSchemaRequest,
) (*extsdk.DiscoverSchemaResponse, error) {
	if src == nil || strings.TrimSpace(src.PluginSlug) == "" {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: wire_sidecar connector requires plugin_slug", ErrInvalidInput)}
	}
	disp := d.dispatcher()
	if disp == nil {
		return nil, &DriverError{Retryable: true, Err: fmt.Errorf("%w: wire hub not configured", ErrSidecarUnavailable)}
	}
	discDisp, ok := disp.(SchemaDiscoveryWireDispatcher)
	if !ok || discDisp == nil {
		return nil, &DriverError{Retryable: false, Err: fmt.Errorf("%w: wire dispatcher does not support connector.discover_schema", ErrSidecarUnavailable)}
	}
	transientSecrets := extsdk.CloneSecrets(secrets)
	req.Secrets = transientSecrets
	defer func() {
		extsdk.ClearSecrets(transientSecrets)
		req.Secrets = nil
	}()

	resp, err := discDisp.DiscoverConnectorSchema(ctx, src.PluginSlug, principal, req)
	if err != nil {
		cleanMsg := scrubSecrets(err.Error(), secrets)
		return nil, &DriverError{
			Retryable: true,
			Message:   fmt.Sprintf("wire_sidecar %q discover_schema failed: %s", src.PluginSlug, cleanMsg),
			Err:       errors.New(cleanMsg),
		}
	}
	if resp == nil {
		return nil, &DriverError{
			Retryable: true,
			Message:   fmt.Sprintf("wire_sidecar %q returned empty discover_schema response", src.PluginSlug),
		}
	}
	if vErr := resp.Validate(); vErr != nil {
		cleanMsg := scrubSecrets(vErr.Error(), secrets)
		return nil, &DriverError{
			Retryable: false,
			Message:   fmt.Sprintf("wire_sidecar %q returned invalid discover_schema response: %s", src.PluginSlug, cleanMsg),
			Err:       errors.New(cleanMsg),
		}
	}
	return resp, nil
}

// DiscoverSchema resolves an existing org-scoped connector instance, decrypts its Vault secrets
// transiently in memory (never echoed or logged), and invokes `connector.discover_schema` on its
// wire sidecar plugin.
func (s *Service) DiscoverSchema(
	ctx context.Context,
	orgID, connectorInstanceID string,
	principal extsdk.Principal,
	req extsdk.DiscoverSchemaRequest,
) (*extsdk.DiscoverSchemaResponse, *ConnectorSource, error) {
	if s == nil || s.pool == nil {
		return nil, nil, ErrDatabaseRequired
	}
	if err := rejectPlaintextConfigSecrets(req.Config); err != nil {
		return nil, nil, err
	}
	src, err := s.GetSource(ctx, orgID, connectorInstanceID)
	if err != nil {
		return nil, nil, err
	}
	if src.Driver != extsdk.ConnectorDriverWireSidecar {
		return nil, src, fmt.Errorf("%w: schema discovery via sidecar requires wire_sidecar driver (got %q)", ErrUnsupportedDriver, src.Driver)
	}
	secrets, err := s.decryptSecrets(ctx, orgID, src.ID)
	if err != nil {
		return nil, src, err
	}
	defer extsdk.ClearSecrets(secrets)

	if strings.TrimSpace(req.ConnectorID) == "" {
		req.ConnectorID = src.ID
	}
	if strings.TrimSpace(req.SourceTable) == "" {
		req.SourceTable = src.SourceTable
	}
	mergedCfg := make(map[string]any, len(src.Config)+len(req.Config))
	for k, v := range src.Config {
		mergedCfg[k] = v
	}
	for k, v := range req.Config {
		mergedCfg[k] = v
	}
	req.Config = mergedCfg

	drv, err := s.getDriver(extsdk.ConnectorDriverWireSidecar)
	if err != nil {
		return nil, src, err
	}
	wsDrv, ok := drv.(*WireSidecarDriver)
	if !ok || wsDrv == nil {
		return nil, src, fmt.Errorf("%w: wire_sidecar driver unavailable", ErrSidecarUnavailable)
	}
	resp, err := wsDrv.DiscoverSchema(ctx, src, secrets, principal, req)
	if err != nil {
		return nil, src, err
	}
	return resp, src, nil
}

// DiscoverSchemaByPlugin invokes `connector.discover_schema` directly against a wire sidecar plugin
// slug (URL + plugin slug mode without a pre-provisioned connector instance). Plaintext secret keys
// inside req.Config are strictly rejected.
func (s *Service) DiscoverSchemaByPlugin(
	ctx context.Context,
	pluginSlug string,
	principal extsdk.Principal,
	req extsdk.DiscoverSchemaRequest,
) (*extsdk.DiscoverSchemaResponse, error) {
	if s == nil {
		return nil, ErrSidecarUnavailable
	}
	slug := strings.TrimSpace(pluginSlug)
	if slug == "" {
		return nil, fmt.Errorf("%w: plugin_slug is required", ErrInvalidInput)
	}
	if err := rejectPlaintextConfigSecrets(req.Config); err != nil {
		return nil, err
	}
	drv, err := s.getDriver(extsdk.ConnectorDriverWireSidecar)
	if err != nil {
		return nil, err
	}
	wsDrv, ok := drv.(*WireSidecarDriver)
	if !ok || wsDrv == nil {
		return nil, fmt.Errorf("%w: wire_sidecar driver unavailable", ErrSidecarUnavailable)
	}
	if strings.TrimSpace(req.ConnectorID) == "" {
		req.ConnectorID = slug
	}
	req.Secrets = nil
	syntheticSrc := &ConnectorSource{
		PluginSlug: slug,
		Driver:     extsdk.ConnectorDriverWireSidecar,
	}
	return wsDrv.DiscoverSchema(ctx, syntheticSrc, nil, principal, req)
}

func rejectPlaintextConfigSecrets(cfg map[string]any) error {
	for k := range cfg {
		if forbiddenPlaintextConfigKeys[strings.ToLower(strings.TrimSpace(k))] {
			return fmt.Errorf("%w: config key %q must be stored in connector Vault secrets, not plaintext config", ErrInvalidInput, k)
		}
	}
	return nil
}

func (d *WireSidecarDriver) dispatcher() WireDispatcher {
	if d == nil || d.getDispatcher == nil {
		return nil
	}
	return d.getDispatcher()
}
