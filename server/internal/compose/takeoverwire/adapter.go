package takeoverwire

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/fdbase/fdbase/server/internal/modules/connectors"
	"github.com/fdbase/fdbase/server/internal/modules/tables"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// ConnectorDiscoverer adapts *connectors.Service to tables.TakeoverSchemaDiscoverer
// without introducing a direct cross-module import between internal/modules/tables and
// internal/modules/connectors.
type ConnectorDiscoverer struct {
	svc *connectors.Service
}

var _ tables.TakeoverSchemaDiscoverer = (*ConnectorDiscoverer)(nil)

// NewConnectorDiscoverer creates a tables.TakeoverSchemaDiscoverer backed by connSvc.
func NewConnectorDiscoverer(connSvc *connectors.Service) *ConnectorDiscoverer {
	return &ConnectorDiscoverer{svc: connSvc}
}

// AttachDiscoverer wires a ConnectorDiscoverer onto tblStore and returns a Cordis
// Scope.Defer cleanup function that detaches it in strict LIFO order.
func AttachDiscoverer(tblStore *tables.Store, connSvc *connectors.Service) func(context.Context) error {
	if tblStore == nil || connSvc == nil {
		return func(context.Context) error { return nil }
	}
	tblStore.SetTakeoverSchemaDiscoverer(NewConnectorDiscoverer(connSvc))
	return func(context.Context) error {
		tblStore.SetTakeoverSchemaDiscoverer(nil)
		return nil
	}
}

// DiscoverSchema resolves either an existing Vault-backed connector instance or a direct
// wire sidecar plugin slug and invokes `connector.discover_schema`.
func (d *ConnectorDiscoverer) DiscoverSchema(
	ctx context.Context,
	req tables.TakeoverDiscoveryRequest,
) (*extsdk.DiscoverSchemaResponse, error) {
	if d == nil || d.svc == nil {
		return nil, tables.ErrTakeoverSidecarUnavailable
	}

	spaceSlug := strings.TrimSpace(req.SpaceSlug)
	if spaceSlug == "" {
		spaceSlug = "default"
	}
	wireReq := extsdk.DiscoverSchemaRequest{
		ConnectorID:  strings.TrimSpace(req.ConnectorInstanceID),
		SpaceSlug:    spaceSlug,
		SourceURL:    strings.TrimSpace(req.SourceURL),
		SourceTable:  strings.TrimSpace(req.SourceTable),
		IncludeViews: req.IncludeViews,
		Config:       req.Config,
	}

	instanceID := strings.TrimSpace(req.ConnectorInstanceID)
	if instanceID != "" {
		orgID := strings.TrimSpace(req.OrgID)
		if reqSpaceID := strings.TrimSpace(req.SpaceID); reqSpaceID != "" {
			src, err := d.svc.GetSource(ctx, orgID, instanceID)
			if err != nil {
				return nil, mapConnectorDiscoverErr(err)
			}
			if src.SpaceID != reqSpaceID {
				return nil, fmt.Errorf("%w: connector instance does not belong to target space", tables.ErrForbidden)
			}
		}
		resp, _, err := d.svc.DiscoverSchema(ctx, orgID, instanceID, req.Principal, wireReq)
		if err != nil {
			return nil, mapConnectorDiscoverErr(err)
		}
		return resp, nil
	}

	pluginSlug := strings.TrimSpace(req.ConnectorSlug)
	if pluginSlug == "" {
		pluginSlug = tables.DefaultFeishuConnectorSlug
	}
	wireReq.ConnectorID = pluginSlug
	resp, err := d.svc.DiscoverSchemaByPlugin(ctx, pluginSlug, req.Principal, wireReq)
	if err != nil {
		return nil, mapConnectorDiscoverErr(err)
	}
	return resp, nil
}

func mapConnectorDiscoverErr(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, connectors.ErrSidecarUnavailable):
		return fmt.Errorf("%w: %v", tables.ErrTakeoverSidecarUnavailable, err)
	case errors.Is(err, connectors.ErrNotFound):
		return fmt.Errorf("%w: %v", tables.ErrNotFound, err)
	case errors.Is(err, connectors.ErrInvalidInput), errors.Is(err, connectors.ErrUnsupportedDriver):
		return fmt.Errorf("%w: %v", tables.ErrInvalid, err)
	default:
		return err
	}
}
