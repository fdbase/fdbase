package devstudio

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio/fabric"
)

// Constants re-exported from devstudio/fabric for backwards compatibility.
const (
	NodeKindEmbedded     = fabric.NodeKindEmbedded
	NodeKindServer       = fabric.NodeKindServer
	NodeKindDesktopLocal = fabric.NodeKindDesktopLocal
	NodeKindRemoteGPU    = fabric.NodeKindRemoteGPU
	NodeKindK8s          = fabric.NodeKindK8s

	RuntimeDriverProcess = fabric.RuntimeDriverProcess
	RuntimeDriverDocker  = fabric.RuntimeDriverDocker
	RuntimeDriverPodman  = fabric.RuntimeDriverPodman
	RuntimeDriverRunsc   = fabric.RuntimeDriverRunsc
	RuntimeDriverK8s     = fabric.RuntimeDriverK8s

	NodeStatusOnline   = fabric.NodeStatusOnline
	NodeStatusDraining = fabric.NodeStatusDraining
	NodeStatusOffline  = fabric.NodeStatusOffline

	NodeTransportHeartbeatOnly = fabric.NodeTransportHeartbeatOnly
	NodeTransportReverseWS     = fabric.NodeTransportReverseWS
	NodeTransportNetmeshHTTP   = fabric.NodeTransportNetmeshHTTP

	NodeScopePersonal = fabric.NodeScopePersonal
	NodeScopeOrg      = fabric.NodeScopeOrg

	NodeTokenPrefix        = fabric.NodeTokenPrefix
	DefaultComputeLeaseTTL = fabric.DefaultComputeLeaseTTL
)

// Type aliases delegating compute node fabric models to internal/modules/devstudio/fabric.
type (
	InstalledAgentInfo          = fabric.InstalledAgentInfo
	LocalModelServerInfo        = fabric.LocalModelServerInfo
	ComputeNode                 = fabric.ComputeNode
	EnrollComputeNodeInput      = fabric.EnrollComputeNodeInput
	EnrollComputeNodeResult     = fabric.EnrollComputeNodeResult
	UpdateNodeCapabilitiesInput = fabric.UpdateNodeCapabilitiesInput
	HeartbeatNodeInput          = fabric.HeartbeatNodeInput
	ListNodesFilter             = fabric.ListNodesFilter
)

// IsValidNodeKind checks whether kind is a supported compute_nodes.kind value.
func IsValidNodeKind(kind string) bool { return fabric.IsValidNodeKind(kind) }

// IsValidRuntimeDriver checks whether driver is a supported compute_nodes.runtime_driver value.
func IsValidRuntimeDriver(driver string) bool { return fabric.IsValidRuntimeDriver(driver) }

// IsValidNodeStatus checks whether status is a supported compute_nodes.status value.
func IsValidNodeStatus(status string) bool { return fabric.IsValidNodeStatus(status) }

// IsValidNodeTransport checks whether transport is a supported compute_nodes.transport value.
func IsValidNodeTransport(transport string) bool { return fabric.IsValidNodeTransport(transport) }

// Fabric returns the underlying compute node fabric service.
func (s *Service) Fabric() *fabric.Service {
	if s == nil {
		return nil
	}
	return s.fabric
}

func mapFabricError(err error) error {
	if err == nil {
		return nil
	}
	switch {
	case errors.Is(err, fabric.ErrNotFound):
		return fmt.Errorf("%w: %w", ErrNotFound, err)
	case errors.Is(err, fabric.ErrInvalidInput):
		return fmt.Errorf("%w: %w", ErrInvalidInput, err)
	case errors.Is(err, fabric.ErrConflict):
		return fmt.Errorf("%w: %w", ErrConflict, err)
	case errors.Is(err, fabric.ErrPermissionDenied):
		return fmt.Errorf("%w: %w", ErrPermissionDenied, err)
	case errors.Is(err, fabric.ErrInvalidNodeToken):
		return fmt.Errorf("%w: %w", ErrInvalidNodeToken, err)
	default:
		return err
	}
}

// EnrollComputeNode registers a compute node and mints a dedicated `fdbnode_...` token.
func (s *Service) EnrollComputeNode(ctx context.Context, in EnrollComputeNodeInput) (*EnrollComputeNodeResult, error) {
	res, err := s.fabric.EnrollComputeNode(ctx, in)
	return res, mapFabricError(err)
}

// VerifyNodeToken authenticates a raw `fdbnode_...` token against `compute_nodes.node_token_hash`.
func (s *Service) VerifyNodeToken(ctx context.Context, slug, rawToken string) (*ComputeNode, error) {
	node, err := s.fabric.VerifyNodeToken(ctx, slug, rawToken)
	return node, mapFabricError(err)
}

// GetNodeBySlug fetches a single compute node by slug (optionally scoped to orgID).
func (s *Service) GetNodeBySlug(ctx context.Context, orgID, slug string) (*ComputeNode, error) {
	node, err := s.fabric.GetNodeBySlug(ctx, orgID, slug)
	return node, mapFabricError(err)
}

// UpdateNodeCapabilities updates a connected compute node's reported agents, models, transport, slots, and lease.
func (s *Service) UpdateNodeCapabilities(ctx context.Context, slug string, in UpdateNodeCapabilitiesInput) (*ComputeNode, error) {
	node, err := s.fabric.UpdateNodeCapabilities(ctx, slug, in)
	return node, mapFabricError(err)
}

// RevokeNodesByOwner wipes node_token_hash and marks all personal compute nodes owned by userID offline.
func (s *Service) RevokeNodesByOwner(ctx context.Context, orgID, userID string) ([]string, error) {
	slugs, err := s.fabric.RevokeNodesByOwner(ctx, orgID, userID)
	return slugs, mapFabricError(err)
}

// DeleteNode revokes and removes a compute node by slug.
func (s *Service) DeleteNode(ctx context.Context, orgID, actorUserID, actorRole, slug string) error {
	return mapFabricError(s.fabric.DeleteNode(ctx, orgID, actorUserID, actorRole, slug))
}

// HeartbeatNode registers a compute node or renews its active heartbeat lease.
func (s *Service) HeartbeatNode(ctx context.Context, in HeartbeatNodeInput) (*ComputeNode, error) {
	node, err := s.fabric.HeartbeatNode(ctx, in)
	return node, mapFabricError(err)
}

// ListNodes returns compute nodes matching filter. Always returns a non-nil slice.
func (s *Service) ListNodes(ctx context.Context, filter ListNodesFilter) ([]ComputeNode, error) {
	nodes, err := s.fabric.ListNodes(ctx, filter)
	return nodes, mapFabricError(err)
}

// ReapExpiredNodes transitions all compute nodes whose lease has expired at the current UTC time to offline.
func (s *Service) ReapExpiredNodes(ctx context.Context) (int, error) {
	n, err := s.fabric.ReapExpiredNodes(ctx)
	return n, mapFabricError(err)
}

// ReapStaleNodes transitions all non-offline compute nodes whose `lease_expires_at <= now` to offline.
func (s *Service) ReapStaleNodes(ctx context.Context, now time.Time) ([]ComputeNode, error) {
	nodes, err := s.fabric.ReapStaleNodes(ctx, now)
	return nodes, mapFabricError(err)
}
