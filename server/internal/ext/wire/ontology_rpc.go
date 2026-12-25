package wire

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// DiscoverConnectorSchema invokes `connector.discover_schema` on the connected sidecar plugin for slug.
func (h *Hub) DiscoverConnectorSchema(
	ctx context.Context,
	slug string,
	principal extsdk.Principal,
	req extsdk.DiscoverSchemaRequest,
) (*extsdk.DiscoverSchemaResponse, error) {
	if err := req.Validate(); err != nil {
		return nil, fmt.Errorf("wire: invalid connector.discover_schema request: %w", err)
	}
	peer, ok := h.GetPeer(slug)
	if !ok || peer == nil {
		return nil, fmt.Errorf("%w: %s", ErrPluginOffline, slug)
	}
	return discoverConnectorSchemaPeer(ctx, peer, principal, req)
}

func discoverConnectorSchemaPeer(
	ctx context.Context,
	peer *Peer,
	principal extsdk.Principal,
	req extsdk.DiscoverSchemaRequest,
) (*extsdk.DiscoverSchemaResponse, error) {
	payload, err := json.Marshal(ConnectorDiscoverSchemaParams{
		Principal: principal,
		Request:   req,
	})
	if err != nil {
		return nil, fmt.Errorf("wire: marshal connector.discover_schema: %w", err)
	}
	raw, _, err := peer.Call(ctx, MethodConnectorDiscoverSchema, payload)
	if err != nil {
		return nil, err
	}
	var resp extsdk.DiscoverSchemaResponse
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &resp); err != nil {
			return nil, fmt.Errorf("wire: decode connector.discover_schema result: %w", err)
		}
	}
	return &resp, nil
}

// SyncConnectorBatch invokes `connector.sync_batch` on the connected sidecar plugin for slug.
func (h *Hub) SyncConnectorBatch(
	ctx context.Context,
	slug string,
	principal extsdk.Principal,
	req extsdk.SyncBatchRequest,
) (*extsdk.SyncBatchResponse, error) {
	if err := req.Validate(); err != nil {
		return nil, fmt.Errorf("wire: invalid connector.sync_batch request: %w", err)
	}
	peer, ok := h.GetPeer(slug)
	if !ok || peer == nil {
		return nil, fmt.Errorf("%w: %s", ErrPluginOffline, slug)
	}
	return syncConnectorBatchPeer(ctx, peer, principal, req)
}

func syncConnectorBatchPeer(
	ctx context.Context,
	peer *Peer,
	principal extsdk.Principal,
	req extsdk.SyncBatchRequest,
) (*extsdk.SyncBatchResponse, error) {
	payload, err := json.Marshal(ConnectorSyncBatchParams{
		Principal: principal,
		Request:   req,
	})
	if err != nil {
		return nil, fmt.Errorf("wire: marshal connector.sync_batch: %w", err)
	}
	raw, _, err := peer.Call(ctx, MethodConnectorSyncBatch, payload)
	if err != nil {
		return nil, err
	}
	var resp extsdk.SyncBatchResponse
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &resp); err != nil {
			return nil, fmt.Errorf("wire: decode connector.sync_batch result: %w", err)
		}
	}
	return &resp, nil
}

// ExecuteConnectorWriteback invokes `connector.writeback` on the connected sidecar plugin for slug.
func (h *Hub) ExecuteConnectorWriteback(
	ctx context.Context,
	slug string,
	principal extsdk.Principal,
	req extsdk.WritebackRequest,
) (*extsdk.WritebackResponse, error) {
	if err := req.Validate(); err != nil {
		return nil, fmt.Errorf("wire: invalid connector.writeback request: %w", err)
	}
	peer, ok := h.GetPeer(slug)
	if !ok || peer == nil {
		return nil, fmt.Errorf("%w: %s", ErrPluginOffline, slug)
	}
	return executeConnectorWritebackPeer(ctx, peer, principal, req)
}

func executeConnectorWritebackPeer(
	ctx context.Context,
	peer *Peer,
	principal extsdk.Principal,
	req extsdk.WritebackRequest,
) (*extsdk.WritebackResponse, error) {
	payload, err := json.Marshal(ConnectorWritebackParams{
		Principal: principal,
		Request:   req,
	})
	if err != nil {
		return nil, fmt.Errorf("wire: marshal connector.writeback: %w", err)
	}
	raw, _, err := peer.Call(ctx, MethodConnectorWriteback, payload)
	if err != nil {
		return nil, err
	}
	var resp extsdk.WritebackResponse
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &resp); err != nil {
			return nil, fmt.Errorf("wire: decode connector.writeback result: %w", err)
		}
	}
	return &resp, nil
}

// ExecuteAction invokes `action.execute` on the connected Function-Backed Action sidecar for slug.
func (h *Hub) ExecuteAction(
	ctx context.Context,
	slug string,
	req extsdk.ActionExecuteRequest,
) (*extsdk.ActionExecuteResponse, error) {
	if err := req.Validate(); err != nil {
		return nil, fmt.Errorf("wire: invalid action.execute request: %w", err)
	}
	peer, ok := h.GetPeer(slug)
	if !ok || peer == nil {
		return nil, fmt.Errorf("%w: %s", ErrPluginOffline, slug)
	}
	return executeActionPeer(ctx, peer, req)
}

func executeActionPeer(
	ctx context.Context,
	peer *Peer,
	req extsdk.ActionExecuteRequest,
) (*extsdk.ActionExecuteResponse, error) {
	payload, err := json.Marshal(ActionExecuteParams{
		Request: req,
	})
	if err != nil {
		return nil, fmt.Errorf("wire: marshal action.execute: %w", err)
	}
	raw, _, err := peer.Call(ctx, MethodActionExecute, payload)
	if err != nil {
		return nil, err
	}
	var resp extsdk.ActionExecuteResponse
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &resp); err != nil {
			return nil, fmt.Errorf("wire: decode action.execute result: %w", err)
		}
	}
	return &resp, nil
}
