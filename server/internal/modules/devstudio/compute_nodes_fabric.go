package devstudio

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/compute"
)

// Constants re-exported from platform/compute for backwards compatibility.
const (
	NodeKindEmbedded     = compute.NodeKindEmbedded
	NodeKindServer       = compute.NodeKindServer
	NodeKindDesktopLocal = compute.NodeKindDesktopLocal
	NodeKindRemoteGPU    = compute.NodeKindRemoteGPU
	NodeKindK8s          = compute.NodeKindK8s

	RuntimeDriverProcess = compute.RuntimeDriverProcess
	RuntimeDriverDocker  = compute.RuntimeDriverDocker
	RuntimeDriverPodman  = compute.RuntimeDriverPodman
	RuntimeDriverRunsc   = compute.RuntimeDriverRunsc
	RuntimeDriverK8s     = compute.RuntimeDriverK8s

	NodeStatusOnline   = compute.NodeStatusOnline
	NodeStatusDraining = compute.NodeStatusDraining
	NodeStatusOffline  = compute.NodeStatusOffline

	NodeTransportHeartbeatOnly = compute.NodeTransportHeartbeatOnly
	NodeTransportReverseWS     = compute.NodeTransportReverseWS
	NodeTransportNetmeshHTTP   = compute.NodeTransportNetmeshHTTP

	NodeScopePersonal = compute.NodeScopePersonal
	NodeScopeOrg      = compute.NodeScopeOrg

	NodeTokenPrefix        = compute.NodeTokenPrefix
	DefaultComputeLeaseTTL = compute.DefaultComputeLeaseTTL
	MinComputeLeaseTTL     = compute.MinComputeLeaseTTL
	MaxComputeLeaseTTL     = compute.MaxComputeLeaseTTL
)

// Type aliases delegating compute node fabric models to internal/platform/compute.
type (
	InstalledAgentInfo          = compute.InstalledAgentInfo
	LocalModelServerInfo        = compute.LocalModelServerInfo
	ComputeNode                 = compute.ComputeNode
	EnrollComputeNodeInput      = compute.EnrollComputeNodeInput
	EnrollComputeNodeResult     = compute.EnrollComputeNodeResult
	UpdateNodeCapabilitiesInput = compute.UpdateNodeCapabilitiesInput
	HeartbeatNodeInput          = compute.HeartbeatNodeInput
	ListNodesFilter             = compute.ListNodesFilter
)

// IsValidNodeKind checks whether kind is a supported compute_nodes.kind value.
func IsValidNodeKind(kind string) bool { return compute.IsValidNodeKind(kind) }

// IsValidRuntimeDriver checks whether driver is a supported compute_nodes.runtime_driver value.
func IsValidRuntimeDriver(driver string) bool { return compute.IsValidRuntimeDriver(driver) }

// IsValidNodeStatus checks whether status is a supported compute_nodes.status value.
func IsValidNodeStatus(status string) bool { return compute.IsValidNodeStatus(status) }

// IsValidNodeTransport checks whether transport is a supported compute_nodes.transport value.
func IsValidNodeTransport(transport string) bool { return compute.IsValidNodeTransport(transport) }

// Compute returns the underlying Layer 1 compute node service.
func (s *Service) Compute() *compute.Service {
	if s == nil {
		return nil
	}
	return s.compute
}

// Fabric returns the underlying compute node service (deprecated alias for Compute).
func (s *Service) Fabric() *compute.Service {
	return s.Compute()
}

func mapFabricError(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, compute.ErrNotFound):
		return fmt.Errorf("%w: %w", ErrNotFound, err)
	case errors.Is(err, compute.ErrInvalidInput):
		return fmt.Errorf("%w: %w", ErrInvalidInput, err)
	case errors.Is(err, compute.ErrConflict):
		return fmt.Errorf("%w: %w", ErrConflict, err)
	case errors.Is(err, compute.ErrPermissionDenied):
		return fmt.Errorf("%w: %w", ErrPermissionDenied, err)
	case errors.Is(err, compute.ErrInvalidNodeToken):
		return fmt.Errorf("%w: %w", ErrInvalidNodeToken, err)
	case errors.Is(err, compute.ErrDatabaseRequired):
		return fmt.Errorf("%w: %w", ErrDatabaseRequired, err)
	default:
		return err
	}
}

// EnrollComputeNode registers a compute node and mints a dedicated `fdbnode_...` token.
func (s *Service) EnrollComputeNode(ctx context.Context, in EnrollComputeNodeInput) (*EnrollComputeNodeResult, error) {
	res, err := s.compute.EnrollComputeNode(ctx, in)
	return res, mapFabricError(err)
}

// VerifyNodeToken authenticates a raw `fdbnode_...` token against `compute_nodes.node_token_hash`.
func (s *Service) VerifyNodeToken(ctx context.Context, slug, rawToken string) (*ComputeNode, error) {
	node, err := s.compute.VerifyNodeToken(ctx, slug, rawToken)
	return node, mapFabricError(err)
}

// GetNodeBySlug fetches a single compute node by slug (optionally scoped to orgID).
func (s *Service) GetNodeBySlug(ctx context.Context, orgID, slug string) (*ComputeNode, error) {
	node, err := s.compute.GetNodeBySlug(ctx, orgID, slug)
	return node, mapFabricError(err)
}

// UpdateNodeCapabilities updates a connected compute node's reported agents, models, transport, slots, and lease.
func (s *Service) UpdateNodeCapabilities(ctx context.Context, slug string, in UpdateNodeCapabilitiesInput) (*ComputeNode, error) {
	node, err := s.compute.UpdateNodeCapabilities(ctx, slug, in)
	return node, mapFabricError(err)
}

// RevokeNodesByOwner wipes node_token_hash and marks all personal compute nodes owned by userID offline.
func (s *Service) RevokeNodesByOwner(ctx context.Context, orgID, userID string) ([]string, error) {
	slugs, err := s.compute.RevokeNodesByOwner(ctx, orgID, userID)
	return slugs, mapFabricError(err)
}

// DeleteNode revokes and removes a compute node by slug.
func (s *Service) DeleteNode(ctx context.Context, orgID, actorUserID, actorRole, slug string) error {
	return mapFabricError(s.compute.DeleteNode(ctx, orgID, actorUserID, actorRole, slug))
}

// HeartbeatNode registers a compute node or renews its active heartbeat lease.
func (s *Service) HeartbeatNode(ctx context.Context, in HeartbeatNodeInput) (*ComputeNode, error) {
	node, err := s.compute.HeartbeatNode(ctx, in)
	return node, mapFabricError(err)
}

// HeartbeatNodeByToken atomically authenticates a raw `fdbnode_...` token and updates
// the existing compute node's heartbeat lease without ever resurrecting deleted/revoked rows.
func (s *Service) HeartbeatNodeByToken(ctx context.Context, rawToken string, in HeartbeatNodeInput) (*ComputeNode, error) {
	node, err := s.compute.HeartbeatNodeByToken(ctx, rawToken, in)
	return node, mapFabricError(err)
}

// ListNodes returns compute nodes matching filter. Always returns a non-nil slice.
func (s *Service) ListNodes(ctx context.Context, filter ListNodesFilter) ([]ComputeNode, error) {
	nodes, err := s.compute.ListNodes(ctx, filter)
	return nodes, mapFabricError(err)
}

// ReapExpiredNodes transitions all compute nodes whose lease has expired at the current UTC time to offline.
func (s *Service) ReapExpiredNodes(ctx context.Context) (int, error) {
	n, err := s.compute.ReapExpiredNodes(ctx)
	return n, mapFabricError(err)
}

// ReapStaleNodes transitions all non-offline compute nodes whose `lease_expires_at <= now` to offline.
func (s *Service) ReapStaleNodes(ctx context.Context, now time.Time) ([]ComputeNode, error) {
	nodes, err := s.compute.ReapStaleNodes(ctx, now)
	return nodes, mapFabricError(err)
}
