package wire

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// MethodConnectorIngestWebhook is the canonical ext/wire v2 RPC method for inbound
// connector webhook signature verification and CDC record normalization.
const MethodConnectorIngestWebhook = "connector.ingest_webhook"

// ConnectorIngestWebhookParams is the wire v2 RPC payload for `connector.ingest_webhook`.
type ConnectorIngestWebhookParams struct {
	Principal extsdk.Principal            `json:"principal,omitempty"`
	Request   extsdk.IngestWebhookRequest `json:"request"`
}

// IngestConnectorWebhook invokes `connector.ingest_webhook` on the connected sidecar plugin for slug.
// Transient Secrets on req are scrubbed from any returned error messages.
func (h *Hub) IngestConnectorWebhook(
	ctx context.Context,
	slug string,
	principal extsdk.Principal,
	req extsdk.IngestWebhookRequest,
) (*extsdk.IngestWebhookResponse, error) {
	if err := req.Validate(); err != nil {
		return nil, fmt.Errorf("wire: invalid connector.ingest_webhook request: %s", extsdk.ScrubSecrets(err.Error(), req.Secrets))
	}
	peer, ok := h.GetPeer(slug)
	if !ok || peer == nil {
		return nil, fmt.Errorf("%w: %s", ErrPluginOffline, slug)
	}
	return ingestConnectorWebhookPeer(ctx, peer, principal, req)
}

func ingestConnectorWebhookPeer(
	ctx context.Context,
	peer *Peer,
	principal extsdk.Principal,
	req extsdk.IngestWebhookRequest,
) (*extsdk.IngestWebhookResponse, error) {
	payload, err := json.Marshal(ConnectorIngestWebhookParams{
		Principal: principal,
		Request:   req,
	})
	if err != nil {
		return nil, fmt.Errorf("wire: marshal connector.ingest_webhook: %s", extsdk.ScrubSecrets(err.Error(), req.Secrets))
	}
	raw, _, err := peer.Call(ctx, MethodConnectorIngestWebhook, payload)
	if err != nil {
		return nil, fmt.Errorf("wire: connector.ingest_webhook: %s", extsdk.ScrubSecrets(err.Error(), req.Secrets))
	}
	var resp extsdk.IngestWebhookResponse
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &resp); err != nil {
			return nil, fmt.Errorf("wire: decode connector.ingest_webhook result: %s", extsdk.ScrubSecrets(err.Error(), req.Secrets))
		}
	}
	if resp.Reason != "" {
		resp.Reason = extsdk.ScrubSecrets(resp.Reason, req.Secrets)
	}
	return &resp, nil
}
