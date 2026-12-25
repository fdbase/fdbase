package wireclient

import (
	"context"
	"encoding/json"
	"fmt"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Handler signatures for wire_provider Ontology RPCs and L2-05 host->plugin callbacks.
type (
	OntologyQueryHandler   func(ctx context.Context, req extsdk.OntologyQueryRequest) (*extsdk.OntologyQueryResponse, error)
	OntologyGetHandler     func(ctx context.Context, req extsdk.OntologyGetRequest) (*extsdk.OntologyGetResponse, error)
	OntologyMutateHandler  func(ctx context.Context, req extsdk.OntologyMutateRequest) (*extsdk.OntologyMutateResponse, error)
	ApprovalDecidedHandler func(ctx context.Context, note extsdk.ApprovalDecidedNotification) error
	SpaceLifecycleHandler  func(ctx context.Context, evt extsdk.SpaceLifecycleEvent) error
)

// OntologyQueryParams is the wire v2 RPC payload for `ontology.query`.
type OntologyQueryParams struct {
	Request extsdk.OntologyQueryRequest `json:"request"`
}

// OntologyGetParams is the wire v2 RPC payload for `ontology.get`.
type OntologyGetParams struct {
	Request extsdk.OntologyGetRequest `json:"request"`
}

// OntologyMutateParams is the wire v2 RPC payload for `ontology.mutate`.
type OntologyMutateParams struct {
	Request extsdk.OntologyMutateRequest `json:"request"`
}

// EventPublishParams is the wire v2 RPC payload for plugin -> host `event.publish`.
type EventPublishParams struct {
	Request extsdk.EventPublishRequest `json:"request"`
}

// ApprovalCreateParams is the wire v2 RPC payload for plugin -> host `approval.create`.
type ApprovalCreateParams struct {
	Request extsdk.ApprovalCreateRequest `json:"request"`
}

// ApprovalDecidedParams is the wire v2 RPC payload for host -> plugin `approval.decided`.
type ApprovalDecidedParams struct {
	Notification extsdk.ApprovalDecidedNotification `json:"notification"`
}

// SpaceLifecycleParams is the wire v2 RPC payload for host -> plugin `space.lifecycle`.
type SpaceLifecycleParams struct {
	Event extsdk.SpaceLifecycleEvent `json:"event"`
}

// HandleOntologyQuery registers a handler for `ontology.query` calls.
func (c *Client) HandleOntologyQuery(fn OntologyQueryHandler) *Client {
	c.mu.Lock()
	c.ontologyQueryHandler = fn
	c.mu.Unlock()
	return c
}

// HandleOntologyGet registers a handler for `ontology.get` calls.
func (c *Client) HandleOntologyGet(fn OntologyGetHandler) *Client {
	c.mu.Lock()
	c.ontologyGetHandler = fn
	c.mu.Unlock()
	return c
}

// HandleOntologyMutate registers a handler for `ontology.mutate` calls.
func (c *Client) HandleOntologyMutate(fn OntologyMutateHandler) *Client {
	c.mu.Lock()
	c.ontologyMutateHandler = fn
	c.mu.Unlock()
	return c
}

// HandleApprovalDecided registers a handler for targeted host -> plugin `approval.decided` callbacks.
func (c *Client) HandleApprovalDecided(fn ApprovalDecidedHandler) *Client {
	c.mu.Lock()
	c.approvalDecidedHandler = fn
	c.mu.Unlock()
	return c
}

// HandleSpaceLifecycle registers a handler for host -> plugin `space.lifecycle` cleanup notifications.
func (c *Client) HandleSpaceLifecycle(fn SpaceLifecycleHandler) *Client {
	c.mu.Lock()
	c.spaceLifecycleHandler = fn
	c.mu.Unlock()
	return c
}

// PublishEvent sends a plugin -> host `event.publish` RPC to emit a manifest-declared domain event.
func (c *Client) PublishEvent(ctx context.Context, req extsdk.EventPublishRequest) (*extsdk.EventPublishResponse, error) {
	if err := req.Validate(); err != nil {
		return nil, fmt.Errorf("wireclient: invalid event.publish request: %w", err)
	}
	raw, err := c.Call(ctx, MethodEventPublish, EventPublishParams{Request: req})
	if err != nil {
		return nil, err
	}
	var resp extsdk.EventPublishResponse
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &resp); err != nil {
			return nil, fmt.Errorf("wireclient: decode event.publish response: %w", err)
		}
	}
	return &resp, nil
}

// CreateApproval sends a plugin -> host `approval.create` RPC to create a persistent L1 approval request.
func (c *Client) CreateApproval(ctx context.Context, req extsdk.ApprovalCreateRequest) (*extsdk.ApprovalCreateResponse, error) {
	if err := req.Validate(); err != nil {
		return nil, fmt.Errorf("wireclient: invalid approval.create request: %w", err)
	}
	raw, err := c.Call(ctx, MethodApprovalCreate, ApprovalCreateParams{Request: req})
	if err != nil {
		return nil, err
	}
	var resp extsdk.ApprovalCreateResponse
	if len(raw) > 0 && string(raw) != "null" {
		if err := json.Unmarshal(raw, &resp); err != nil {
			return nil, fmt.Errorf("wireclient: decode approval.create response: %w", err)
		}
	}
	return &resp, nil
}
