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

// QueryOntology invokes `ontology.query` on the connected wire_provider plugin for slug,
// forwarding a cloned Principal and enforcing request validation.
func (h *Hub) QueryOntology(
	ctx context.Context,
	slug string,
	req extsdk.OntologyQueryRequest,
) (*extsdk.OntologyQueryResponse, error) {
	if !isValidWireSlug(slug) {
		return nil, fmt.Errorf("wire: invalid ontology.query plugin slug %q", slug)
	}
	if err := req.Validate(); err != nil {
		return nil, fmt.Errorf("wire: invalid ontology.query request: %w", err)
	}
	peer, ok := h.GetPeer(slug)
	if !ok || peer == nil {
		return nil, fmt.Errorf("%w: %s", ErrPluginOffline, slug)
	}
	req.Principal = cloneForwardedPrincipal(req.Principal)
	return queryOntologyPeer(ctx, peer, req)
}

func queryOntologyPeer(
	ctx context.Context,
	peer *Peer,
	req extsdk.OntologyQueryRequest,
) (*extsdk.OntologyQueryResponse, error) {
	payload, err := json.Marshal(OntologyQueryParams{Request: req})
	if err != nil {
		return nil, fmt.Errorf("wire: marshal ontology.query: %w", err)
	}
	raw, _, err := peer.Call(ctx, MethodOntologyQuery, payload)
	if err != nil {
		return nil, err
	}
	var resp extsdk.OntologyQueryResponse
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &resp); err != nil {
			return nil, fmt.Errorf("wire: decode ontology.query result: %w", err)
		}
	}
	return &resp, nil
}

// GetOntologyObject invokes `ontology.get` on the connected wire_provider plugin for slug,
// forwarding a cloned Principal and enforcing request validation.
func (h *Hub) GetOntologyObject(
	ctx context.Context,
	slug string,
	req extsdk.OntologyGetRequest,
) (*extsdk.OntologyGetResponse, error) {
	if !isValidWireSlug(slug) {
		return nil, fmt.Errorf("wire: invalid ontology.get plugin slug %q", slug)
	}
	if err := req.Validate(); err != nil {
		return nil, fmt.Errorf("wire: invalid ontology.get request: %w", err)
	}
	peer, ok := h.GetPeer(slug)
	if !ok || peer == nil {
		return nil, fmt.Errorf("%w: %s", ErrPluginOffline, slug)
	}
	req.Principal = cloneForwardedPrincipal(req.Principal)
	return getOntologyObjectPeer(ctx, peer, req)
}

func getOntologyObjectPeer(
	ctx context.Context,
	peer *Peer,
	req extsdk.OntologyGetRequest,
) (*extsdk.OntologyGetResponse, error) {
	payload, err := json.Marshal(OntologyGetParams{Request: req})
	if err != nil {
		return nil, fmt.Errorf("wire: marshal ontology.get: %w", err)
	}
	raw, _, err := peer.Call(ctx, MethodOntologyGet, payload)
	if err != nil {
		return nil, err
	}
	var resp extsdk.OntologyGetResponse
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &resp); err != nil {
			return nil, fmt.Errorf("wire: decode ontology.get result: %w", err)
		}
	}
	return &resp, nil
}

// MutateOntologyObject invokes `ontology.mutate` on the connected wire_provider plugin for slug,
// forwarding a cloned Principal and enforcing request validation.
func (h *Hub) MutateOntologyObject(
	ctx context.Context,
	slug string,
	req extsdk.OntologyMutateRequest,
) (*extsdk.OntologyMutateResponse, error) {
	if !isValidWireSlug(slug) {
		return nil, fmt.Errorf("wire: invalid ontology.mutate plugin slug %q", slug)
	}
	if err := req.Validate(); err != nil {
		return nil, fmt.Errorf("wire: invalid ontology.mutate request: %w", err)
	}
	peer, ok := h.GetPeer(slug)
	if !ok || peer == nil {
		return nil, fmt.Errorf("%w: %s", ErrPluginOffline, slug)
	}
	req.Principal = cloneForwardedPrincipal(req.Principal)
	return mutateOntologyObjectPeer(ctx, peer, req)
}

func mutateOntologyObjectPeer(
	ctx context.Context,
	peer *Peer,
	req extsdk.OntologyMutateRequest,
) (*extsdk.OntologyMutateResponse, error) {
	payload, err := json.Marshal(OntologyMutateParams{Request: req})
	if err != nil {
		return nil, fmt.Errorf("wire: marshal ontology.mutate: %w", err)
	}
	raw, _, err := peer.Call(ctx, MethodOntologyMutate, payload)
	if err != nil {
		return nil, err
	}
	var resp extsdk.OntologyMutateResponse
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &resp); err != nil {
			return nil, fmt.Errorf("wire: decode ontology.mutate result: %w", err)
		}
	}
	return &resp, nil
}
