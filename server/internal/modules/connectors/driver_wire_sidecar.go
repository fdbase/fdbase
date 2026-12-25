package connectors

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// WireSidecarDriver delegates `connector.sync_batch`, `connector.writeback`, and
// `connector.ingest_webhook` RPCs over FDBase's ext/wire v2 JSON-RPC bus to external
// Tier C connector sidecar plugins without recompiling fdbased.
//
// Vault-decrypted secrets are injected ONLY as transient in-memory envelopes per single RPC,
// cleared immediately upon return, and scrubbed from every error/diagnostic path.
type WireSidecarDriver struct {
	getDispatcher func() WireDispatcher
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

func (d *WireSidecarDriver) dispatcher() WireDispatcher {
	if d == nil || d.getDispatcher == nil {
		return nil
	}
	return d.getDispatcher()
}
