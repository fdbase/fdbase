package devstudio

import (
	"context"
	"errors"
	"fmt"

	"github.com/realchendahuang/fdbase/server/internal/platform/webhooks"
)

// Type aliases delegating Developer Portal outbound webhooks to internal/platform/webhooks
// while keeping devstudio's public API 100% backwards-compatible.
type (
	WebhookEndpoint             = webhooks.WebhookEndpoint
	CreatedWebhookEndpoint      = webhooks.CreatedWebhookEndpoint
	WebhookDelivery             = webhooks.WebhookDelivery
	CreateWebhookEndpointInput  = webhooks.CreateEndpointInput
	UpdateWebhookEndpointInput  = webhooks.UpdateEndpointInput
	ListWebhookDeliveriesFilter = webhooks.ListDeliveriesFilter
	RecordWebhookDeliveryInput  = webhooks.RecordDeliveryInput
)

// ComputeWebhookHMAC computes `v1=<hex>` HMAC-SHA256 over `<timestamp>.<body>`.
func ComputeWebhookHMAC(secret, timestamp string, body []byte) string {
	return webhooks.ComputeHMAC(secret, timestamp, body)
}

// Webhooks returns the underlying platform-level outbound webhook service.
func (s *Service) Webhooks() *webhooks.Service {
	if s == nil {
		return nil
	}
	return s.webhooks
}

func mapWebhookError(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, webhooks.ErrNotFound):
		return fmt.Errorf("%w: %w", ErrNotFound, err)
	case errors.Is(err, webhooks.ErrConflict):
		return fmt.Errorf("%w: %w", ErrConflict, err)
	case errors.Is(err, webhooks.ErrVaultRequired):
		return fmt.Errorf("%w: %w", ErrVaultRequired, err)
	case errors.Is(err, webhooks.ErrDatabaseRequired):
		return fmt.Errorf("%w: %w", ErrDatabaseRequired, err)
	case errors.Is(err, webhooks.ErrSSRFBlocked), errors.Is(err, webhooks.ErrInvalidInput):
		return fmt.Errorf("%w: %w", ErrInvalidInput, err)
	default:
		return err
	}
}

// CreateWebhookEndpoint creates an outbound event subscription webhook endpoint with a Vault-encrypted signing secret.
func (s *Service) CreateWebhookEndpoint(ctx context.Context, in CreateWebhookEndpointInput) (*CreatedWebhookEndpoint, error) {
	res, err := s.webhooks.CreateEndpoint(ctx, in)
	return res, mapWebhookError(err)
}

// ListWebhookEndpoints lists all configured outbound webhook endpoints for orgID.
func (s *Service) ListWebhookEndpoints(ctx context.Context, orgID string) ([]WebhookEndpoint, error) {
	items, err := s.webhooks.ListEndpoints(ctx, orgID)
	return items, mapWebhookError(err)
}

// UpdateWebhookEndpoint patches mutable fields on an outbound webhook endpoint.
func (s *Service) UpdateWebhookEndpoint(ctx context.Context, orgID, endpointID string, in UpdateWebhookEndpointInput) (*WebhookEndpoint, error) {
	res, err := s.webhooks.UpdateEndpoint(ctx, orgID, endpointID, in)
	return res, mapWebhookError(err)
}

// DeleteWebhookEndpoint removes an outbound webhook endpoint owned by orgID.
func (s *Service) DeleteWebhookEndpoint(ctx context.Context, orgID, endpointID string) error {
	return mapWebhookError(s.webhooks.DeleteEndpoint(ctx, orgID, endpointID))
}

// RotateWebhookEndpointSecret issues a new signing secret for endpointID and returns it once.
func (s *Service) RotateWebhookEndpointSecret(ctx context.Context, orgID, endpointID string) (*CreatedWebhookEndpoint, error) {
	res, err := s.webhooks.RotateEndpointSecret(ctx, orgID, endpointID)
	return res, mapWebhookError(err)
}

// TestWebhookEndpoint dispatches a signed `fdbase.webhook.ping` test event and records the delivery.
func (s *Service) TestWebhookEndpoint(ctx context.Context, orgID, endpointID string, customPayload map[string]any) (*WebhookDelivery, error) {
	res, err := s.webhooks.TestEndpoint(ctx, orgID, endpointID, customPayload)
	return res, mapWebhookError(err)
}

// DeliverToEndpoint sends a signed POST request to endpointID and persists the WebhookDelivery audit record.
func (s *Service) DeliverToEndpoint(
	ctx context.Context,
	orgID, endpointID, eventType, sourceKind, sourceID string,
	payload []byte,
	replayedFromID string,
) (*WebhookDelivery, error) {
	res, err := s.webhooks.DeliverToEndpoint(ctx, orgID, endpointID, eventType, sourceKind, sourceID, payload, replayedFromID)
	return res, mapWebhookError(err)
}

// RecordWebhookDelivery persists a webhook delivery snapshot in `webhook_deliveries`.
func (s *Service) RecordWebhookDelivery(ctx context.Context, in RecordWebhookDeliveryInput) (*WebhookDelivery, error) {
	res, err := s.webhooks.RecordDelivery(ctx, in)
	return res, mapWebhookError(err)
}

// ListWebhookDeliveries returns recent webhook deliveries matching filter.
func (s *Service) ListWebhookDeliveries(ctx context.Context, filter ListWebhookDeliveriesFilter) ([]WebhookDelivery, error) {
	items, err := s.webhooks.ListDeliveries(ctx, filter)
	return items, mapWebhookError(err)
}

// ReplayWebhookDelivery re-sends a prior outbound webhook delivery with a fresh signature and timestamp.
func (s *Service) ReplayWebhookDelivery(ctx context.Context, orgID, deliveryID string) (*WebhookDelivery, error) {
	res, err := s.webhooks.ReplayDelivery(ctx, orgID, deliveryID)
	return res, mapWebhookError(err)
}
