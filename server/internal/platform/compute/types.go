// Package compute manages FDBase's Layer 1 heterogeneous compute node pool: enrollment with
// per-node authentication tokens, capability & local-model reporting, heartbeat leases,
// ownership-scoped revocation, and stale lease reaping.
package compute

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
)

const (
	// Compute node kinds stored in compute_nodes.kind.
	NodeKindEmbedded     = "embedded"
	NodeKindServer       = "server"
	NodeKindDesktopLocal = "desktop_local"
	NodeKindRemoteGPU    = "remote_gpu"
	NodeKindK8s          = "k8s"

	// Compute node runtime drivers stored in compute_nodes.runtime_driver.
	RuntimeDriverProcess = "process"
	RuntimeDriverDocker  = "docker"
	RuntimeDriverPodman  = "podman"
	RuntimeDriverRunsc   = "runsc"
	RuntimeDriverK8s     = "k8s"

	// Compute node lifecycle statuses stored in compute_nodes.status.
	NodeStatusOnline   = "online"
	NodeStatusDraining = "draining"
	NodeStatusOffline  = "offline"

	// Compute node transport modes matching chk_compute_nodes_transport CHECK constraint.
	NodeTransportHeartbeatOnly = "heartbeat_only"
	NodeTransportReverseWS     = "reverse_ws"
	NodeTransportNetmeshHTTP   = "netmesh_http"

	// Compute node enrollment scopes.
	NodeScopePersonal = "personal"
	NodeScopeOrg      = "org"

	// NodeTokenPrefix is the canonical prefix for per-node authentication tokens (`fdbnode_...`).
	NodeTokenPrefix = "fdbnode_"

	// DefaultComputeLeaseTTL is the default heartbeat lease duration for compute nodes.
	DefaultComputeLeaseTTL = 30 * time.Second
	// MinComputeLeaseTTL is the minimum allowed heartbeat lease duration.
	MinComputeLeaseTTL = 10 * time.Second
	// MaxComputeLeaseTTL is the maximum allowed heartbeat lease duration so nodes cannot bypass ReapExpiredNodes.
	MaxComputeLeaseTTL = 300 * time.Second

	// DefaultMaxNodesPerUser bounds personal compute nodes enrolled by a single user per org.
	DefaultMaxNodesPerUser = 16
	// DefaultMaxNodesPerOrg bounds total compute nodes enrolled by a single organization.
	DefaultMaxNodesPerOrg = 128

	// EventComputeNodeReaped is published when an expired compute node lease is reaped.
	EventComputeNodeReaped = "compute.node.reaped"
)

// Sentinel errors returned by compute.Service.
var (
	ErrNotFound         = errors.New("compute: not found")
	ErrInvalidInput     = errors.New("compute: invalid input")
	ErrConflict         = errors.New("compute: conflict")
	ErrPermissionDenied = errors.New("compute: permission denied")
	ErrQuotaExceeded    = errors.New("compute: compute node quota exceeded")
	ErrInvalidNodeToken = errors.New("compute: invalid or revoked compute node token")
	ErrDatabaseRequired = errors.New("compute: postgresql pool is required")
)

// InstalledAgentInfo describes a compliant BYOS/BYOK CLI agent discovered on a compute node.
type InstalledAgentInfo struct {
	ID           string   `json:"id"`
	DisplayName  string   `json:"display_name,omitempty"`
	Binary       string   `json:"binary,omitempty"`
	Available    bool     `json:"available"`
	Version      string   `json:"version,omitempty"`
	Protocol     string   `json:"protocol,omitempty"`
	AuthReady    bool     `json:"auth_ready"`
	Capabilities []string `json:"capabilities,omitempty"`
}

// LocalModelServerInfo describes a loopback inference engine (Ollama / LM Studio / MLX / vLLM)
// reported by a compute node.
type LocalModelServerInfo struct {
	Engine    string   `json:"engine"`
	BaseURL   string   `json:"base_url,omitempty"`
	ProbeURL  string   `json:"probe_url,omitempty"`
	Protocol  string   `json:"protocol,omitempty"`
	Status    string   `json:"status"`
	LatencyMs int64    `json:"latency_ms,omitempty"`
	Models    []string `json:"models"`
}

// ComputeNode represents a registered heterogeneous compute node in `compute_nodes`.
type ComputeNode struct {
	ID              string                 `json:"id"`
	OrgID           string                 `json:"org_id"`
	OwnerUserID     string                 `json:"owner_user_id,omitempty"`
	Slug            string                 `json:"slug"`
	Name            string                 `json:"name"`
	Kind            string                 `json:"kind"`
	RuntimeDriver   string                 `json:"runtime_driver"`
	Transport       string                 `json:"transport"`
	HasNodeToken    bool                   `json:"has_node_token"`
	Labels          map[string]any         `json:"labels"`
	Capabilities    map[string]any         `json:"capabilities"`
	InstalledAgents []InstalledAgentInfo   `json:"installed_agents"`
	LocalModels     []LocalModelServerInfo `json:"local_models"`
	MaxSlots        int                    `json:"max_slots"`
	ActiveSlots     int                    `json:"active_slots"`
	EndpointURL     string                 `json:"endpoint_url,omitempty"`
	Status          string                 `json:"status"`
	LeaseExpiresAt  time.Time              `json:"lease_expires_at"`
	LastHeartbeatAt time.Time              `json:"last_heartbeat_at"`
	CreatedAt       time.Time              `json:"created_at"`
	UpdatedAt       time.Time              `json:"updated_at"`
}

// EnrollComputeNodeInput defines parameters for issuing a dedicated per-node `fdbnode_...`
// authentication token and registering a personal or organization-shared compute node.
type EnrollComputeNodeInput struct {
	OrgID         string         `json:"org_id"`
	ActorUserID   string         `json:"actor_user_id"`
	ActorRole     string         `json:"actor_role"`              // "member" | "admin" | "owner"
	Scope         string         `json:"scope,omitempty"`         // "personal" | "org"
	OwnerUserID   string         `json:"owner_user_id,omitempty"` // Optional override (admin/owner only)
	Slug          string         `json:"slug"`
	Name          string         `json:"name,omitempty"`
	Kind          string         `json:"kind,omitempty"`           // Defaults to desktop_local
	RuntimeDriver string         `json:"runtime_driver,omitempty"` // Defaults to process
	Transport     string         `json:"transport,omitempty"`      // Defaults to reverse_ws
	MaxSlots      int            `json:"max_slots,omitempty"`
	Labels        map[string]any `json:"labels,omitempty"`
	Capabilities  map[string]any `json:"capabilities,omitempty"`
}

// EnrollComputeNodeResult returns the enrolled ComputeNode alongside the one-time plaintext
// `fdbnode_...` token (only its SHA-256 digest is persisted in `compute_nodes.node_token_hash`).
type EnrollComputeNodeResult struct {
	Node         *ComputeNode `json:"node"`
	NodeToken    string       `json:"node_token"`
	WSPath       string       `json:"ws_path"`
	TokenRotated bool         `json:"-"`
}

// UpdateNodeCapabilitiesInput updates a compute node's live discovered agents/models & lease.
type UpdateNodeCapabilitiesInput struct {
	Name            string                 `json:"name,omitempty"`
	Kind            string                 `json:"kind,omitempty"`
	Transport       string                 `json:"transport,omitempty"`
	Capabilities    map[string]any         `json:"capabilities,omitempty"`
	InstalledAgents []InstalledAgentInfo   `json:"installed_agents"`
	LocalModels     []LocalModelServerInfo `json:"local_models"`
	MaxSlots        int                    `json:"max_slots,omitempty"`
	ActiveSlots     int                    `json:"active_slots,omitempty"`
	// Status / lease
	Status   string        `json:"status,omitempty"`
	LeaseTTL time.Duration `json:"lease_ttl,omitempty"`
	// HA owner tracking: when non-nil, sets labels["connected_control_node"] (empty string removes it).
	ConnectedControlNode *string `json:"connected_control_node,omitempty"`
	// When non-empty and clearing ConnectedControlNode, only removes the label if it matches this node ID
	// so a stale disconnect from an older replica never clears a newer active connection.
	ClearIfControlNode string `json:"clear_if_control_node,omitempty"`
}

// HeartbeatNodeInput registers or renews a heterogeneous compute node's heartbeat lease.
type HeartbeatNodeInput struct {
	OrgID           string                 `json:"org_id"`
	OwnerUserID     string                 `json:"owner_user_id,omitempty"`
	Slug            string                 `json:"slug"`
	Name            string                 `json:"name,omitempty"`
	Kind            string                 `json:"kind"`                     // embedded | server | desktop_local | remote_gpu | k8s
	RuntimeDriver   string                 `json:"runtime_driver,omitempty"` // process | docker | podman | runsc | k8s
	Transport       string                 `json:"transport,omitempty"`      // heartbeat_only | reverse_ws | netmesh_http
	Labels          map[string]any         `json:"labels,omitempty"`
	Capabilities    map[string]any         `json:"capabilities,omitempty"`
	InstalledAgents []InstalledAgentInfo   `json:"installed_agents,omitempty"`
	LocalModels     []LocalModelServerInfo `json:"local_models,omitempty"`
	MaxSlots        int                    `json:"max_slots,omitempty"`
	ActiveSlots     int                    `json:"active_slots,omitempty"`
	EndpointURL     string                 `json:"endpoint_url,omitempty"`
	Status          string                 `json:"status,omitempty"` // online | draining
	LeaseTTL        time.Duration          `json:"lease_ttl,omitempty"`
	Now             time.Time              `json:"now,omitempty"`
}

// ListNodesFilter filters compute nodes returned by ListNodes.
type ListNodesFilter struct {
	OrgID          string
	OwnerUserID    string
	IncludeOrgWide bool
	Kind           string
	Status         string
	Limit          int
	NoLimit        bool
}

// ClampLeaseTTL bounds a requested compute node lease duration to [MinComputeLeaseTTL, MaxComputeLeaseTTL].
// Non-positive values fall back to DefaultComputeLeaseTTL.
func ClampLeaseTTL(ttl time.Duration) time.Duration {
	if ttl <= 0 {
		return DefaultComputeLeaseTTL
	}
	if ttl < MinComputeLeaseTTL {
		return MinComputeLeaseTTL
	}
	if ttl > MaxComputeLeaseTTL {
		return MaxComputeLeaseTTL
	}
	return ttl
}

// IsValidNodeKind checks whether kind is a supported compute_nodes.kind value.
func IsValidNodeKind(kind string) bool {
	switch kind {
	case NodeKindEmbedded, NodeKindServer, NodeKindDesktopLocal, NodeKindRemoteGPU, NodeKindK8s:
		return true
	default:
		return false
	}
}

// IsValidRuntimeDriver checks whether driver is a supported compute_nodes.runtime_driver value.
func IsValidRuntimeDriver(driver string) bool {
	switch driver {
	case RuntimeDriverProcess, RuntimeDriverDocker, RuntimeDriverPodman, RuntimeDriverRunsc, RuntimeDriverK8s:
		return true
	default:
		return false
	}
}

// IsValidNodeStatus checks whether status is a supported compute_nodes.status value.
func IsValidNodeStatus(status string) bool {
	switch status {
	case NodeStatusOnline, NodeStatusDraining, NodeStatusOffline:
		return true
	default:
		return false
	}
}

// IsValidNodeTransport checks whether transport is a supported compute_nodes.transport value.
func IsValidNodeTransport(transport string) bool {
	switch transport {
	case NodeTransportHeartbeatOnly, NodeTransportReverseWS, NodeTransportNetmeshHTTP:
		return true
	default:
		return false
	}
}

var reResourceSlug = regexp.MustCompile(`^[a-z][a-z0-9_-]{0,62}[a-z0-9]$|^[a-z]$`)

func validateResourceSlug(slug string) error {
	if !reResourceSlug.MatchString(slug) || strings.Contains(slug, "--") || strings.Contains(slug, "__") {
		return fmt.Errorf("invalid slug %q: must be lowercase alphanumeric with single '-' or '_'", slug)
	}
	return nil
}
