package wireclient

import (
	"context"
	"encoding/json"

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

// ConnectorIngestWebhookHandler handles inbound `connector.ingest_webhook` calls from the host.
type ConnectorIngestWebhookHandler func(
	ctx context.Context,
	principal extsdk.Principal,
	req extsdk.IngestWebhookRequest,
) (*extsdk.IngestWebhookResponse, error)

// HandleConnectorIngestWebhook registers a typed handler for `connector.ingest_webhook`.
// Any transient Vault secrets attached to the request are cleared after the handler returns,
// and any returned error text is scrubbed so secrets never leak into JSON-RPC error envelopes.
func (c *Client) HandleConnectorIngestWebhook(fn ConnectorIngestWebhookHandler) *Client {
	if fn == nil {
		return c
	}
	return c.HandleMethod(MethodConnectorIngestWebhook, func(ctx context.Context, params json.RawMessage) (json.RawMessage, error) {
		var p ConnectorIngestWebhookParams
		if err := json.Unmarshal(params, &p); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: "invalid connector.ingest_webhook params: " + err.Error()}
		}
		secretsSnapshot := extsdk.CloneSecrets(p.Request.Secrets)
		defer func() {
			extsdk.ClearSecrets(p.Request.Secrets)
			extsdk.ClearSecrets(secretsSnapshot)
		}()
		if err := p.Request.Validate(); err != nil {
			return nil, &RPCError{Code: CodeInvalidParams, Message: extsdk.ScrubSecrets(err.Error(), secretsSnapshot)}
		}
		out, err := fn(ctx, p.Principal, p.Request)
		if err != nil {
			return nil, scrubRPCError(toRPCError(err), secretsSnapshot)
		}
		if out != nil && out.Reason != "" {
			out.Reason = extsdk.ScrubSecrets(out.Reason, secretsSnapshot)
		}
		b, err := json.Marshal(out)
		if err != nil {
			return nil, &RPCError{Code: CodeInternalError, Message: extsdk.ScrubSecrets(err.Error(), secretsSnapshot)}
		}
		return b, nil
	})
}

func scrubRPCError(rpcErr *RPCError, secrets map[string]string) *RPCError {
	if rpcErr == nil {
		return nil
	}
	cp := *rpcErr
	cp.Message = extsdk.ScrubSecrets(cp.Message, secrets)
	if len(cp.Data) > 0 && len(secrets) > 0 {
		cp.Data = json.RawMessage(extsdk.ScrubSecrets(string(cp.Data), secrets))
	}
	return &cp
}
