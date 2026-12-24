package connectors

import (
	"context"
	"fmt"
	"strings"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// WireSidecarDriver delegates `connector.sync_batch` and `connector.writeback` RPCs over
// FDBase's ext/wire v2 JSON-RPC bus to external Python/TS/Go ERP sidecar plugins (JinDie,
// YongYou, SAP, custom ERP) without recompiling fdbased.
type WireSidecarDriver struct {
	getDispatcher func() WireDispatcher
}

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
	_ map[string]string,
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
	resp, err := disp.SyncConnectorBatch(ctx, src.PluginSlug, principal, req)
	if err != nil {
		return nil, &DriverError{Retryable: true, Message: fmt.Sprintf("wire_sidecar %q sync_batch failed: %v", src.PluginSlug, err), Err: err}
	}
	if resp == nil {
		return &extsdk.SyncBatchResponse{Records: []extsdk.ProjectedRecord{}}, nil
	}
	return resp, nil
}

func (d *WireSidecarDriver) Writeback(
	ctx context.Context,
	src *ConnectorSource,
	_ map[string]string,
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
	resp, err := disp.ExecuteConnectorWriteback(ctx, src.PluginSlug, principal, req)
	if err != nil {
		return nil, &DriverError{Retryable: true, Message: fmt.Sprintf("wire_sidecar %q writeback failed: %v", src.PluginSlug, err), Err: err}
	}
	if resp == nil {
		return nil, &DriverError{Retryable: true, Message: fmt.Sprintf("wire_sidecar %q returned empty writeback response", src.PluginSlug)}
	}
	if resp.Status == extsdk.WritebackStatusFailed || resp.Status == extsdk.WritebackStatusDeadLetter {
		return resp, &DriverError{
			Retryable: resp.Retryable,
			Message:   resp.Message,
		}
	}
	return resp, nil
}

func (d *WireSidecarDriver) dispatcher() WireDispatcher {
	if d == nil || d.getDispatcher == nil {
		return nil
	}
	return d.getDispatcher()
}
