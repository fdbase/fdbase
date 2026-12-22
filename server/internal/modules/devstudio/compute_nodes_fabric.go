package devstudio

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const (
	NodeScopePersonal = "personal"
	NodeScopeOrg      = "org"
)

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
	Kind          string         `json:"kind,omitempty"`           // Defaults to electron_local
	RuntimeDriver string         `json:"runtime_driver,omitempty"` // Defaults to process
	Transport     string         `json:"transport,omitempty"`      // Defaults to reverse_ws
	MaxSlots      int            `json:"max_slots,omitempty"`
	Labels        map[string]any `json:"labels,omitempty"`
	Capabilities  map[string]any `json:"capabilities,omitempty"`
}

// EnrollComputeNodeResult returns the enrolled ComputeNode alongside the one-time plaintext
// `fdbnode_...` token (only its SHA-256 digest is persisted in `compute_nodes.node_token_hash`).
type EnrollComputeNodeResult struct {
	Node      *ComputeNode `json:"node"`
	NodeToken string       `json:"node_token"`
	WSPath    string       `json:"ws_path"`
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

func isAdminOrOwnerRole(role string) bool {
	switch strings.ToLower(strings.TrimSpace(role)) {
	case "admin", "owner":
		return true
	default:
		return false
	}
}

func generateNodeToken() (rawToken string, hash []byte, err error) {
	var buf [32]byte
	if _, err := rand.Read(buf[:]); err != nil {
		return "", nil, fmt.Errorf("devstudio: generate random node token: %w", err)
	}
	rawToken = NodeTokenPrefix + hex.EncodeToString(buf[:])
	sum := sha256.Sum256([]byte(rawToken))
	return rawToken, sum[:], nil
}

// EnrollComputeNode registers a compute node and mints a dedicated `fdbnode_...` token whose
// SHA-256 hash is stored in `compute_nodes.node_token_hash`.
// Regular members may enroll personal nodes bound to their own user ID; only Admin/Owner may
// enroll organization-wide shared nodes (owner_user_id IS NULL) or re-enroll another user's node.
func (s *Service) EnrollComputeNode(ctx context.Context, in EnrollComputeNodeInput) (*EnrollComputeNodeResult, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}

	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	actorUserID := strings.TrimSpace(in.ActorUserID)
	if actorUserID != "" {
		if _, err := uuid.Parse(actorUserID); err != nil {
			return nil, fmt.Errorf("%w: invalid actor_user_id", ErrInvalidInput)
		}
	}

	slug := strings.ToLower(strings.TrimSpace(in.Slug))
	if err := validateResourceSlug(slug); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}

	scope := strings.ToLower(strings.TrimSpace(in.Scope))
	if scope != "" && scope != NodeScopePersonal && scope != NodeScopeOrg {
		return nil, fmt.Errorf("%w: unsupported node scope %q (expected personal or org)", ErrInvalidInput, in.Scope)
	}

	ownerUserID := strings.TrimSpace(in.OwnerUserID)
	if ownerUserID != "" {
		if _, err := uuid.Parse(ownerUserID); err != nil {
			return nil, fmt.Errorf("%w: invalid owner_user_id", ErrInvalidInput)
		}
	}

	isAdmin := isAdminOrOwnerRole(in.ActorRole)
	switch scope {
	case NodeScopeOrg:
		if !isAdmin {
			return nil, fmt.Errorf("%w: only admin or owner may enroll organization-shared compute nodes", ErrPermissionDenied)
		}
		ownerUserID = ""
	case NodeScopePersonal:
		if ownerUserID == "" {
			ownerUserID = actorUserID
		}
		if ownerUserID == "" {
			return nil, fmt.Errorf("%w: personal compute node enrollment requires actor_user_id", ErrInvalidInput)
		}
		if !isAdmin && ownerUserID != actorUserID {
			return nil, fmt.Errorf("%w: members can only enroll personal nodes for themselves", ErrPermissionDenied)
		}
	default:
		if ownerUserID == "" {
			if isAdmin && actorUserID == "" {
				// Admin without explicit actor user enrolls an org node.
				ownerUserID = ""
			} else if actorUserID != "" {
				ownerUserID = actorUserID
			} else {
				return nil, fmt.Errorf("%w: actor_user_id or admin scope is required", ErrInvalidInput)
			}
		} else if !isAdmin && ownerUserID != actorUserID {
			return nil, fmt.Errorf("%w: members can only enroll personal nodes for themselves", ErrPermissionDenied)
		}
	}

	// Prevent non-admin members from hijacking an existing org node or another user's personal node.
	var existingOrgID, existingOwnerID string
	checkErr := s.pool.QueryRow(ctx, `
		SELECT org_id::text, COALESCE(owner_user_id::text, '')
		FROM compute_nodes
		WHERE slug = $1
	`, slug).Scan(&existingOrgID, &existingOwnerID)
	if checkErr == nil {
		if existingOrgID != orgID {
			return nil, fmt.Errorf("%w: compute node slug %q already belongs to another organization", ErrConflict, slug)
		}
		if !isAdmin && (existingOwnerID == "" || existingOwnerID != actorUserID) {
			return nil, fmt.Errorf("%w: compute node %q is owned by another user or organization", ErrPermissionDenied, slug)
		}
	} else if !errors.Is(checkErr, pgx.ErrNoRows) {
		return nil, mapPGError(checkErr, "compute_node")
	}

	kind := strings.TrimSpace(in.Kind)
	if kind == "" {
		kind = NodeKindElectronLocal
	}
	if !IsValidNodeKind(kind) {
		return nil, fmt.Errorf("%w: unsupported compute node kind %q", ErrInvalidInput, kind)
	}

	driver := strings.TrimSpace(in.RuntimeDriver)
	if driver == "" {
		driver = RuntimeDriverProcess
	}
	if !IsValidRuntimeDriver(driver) {
		return nil, fmt.Errorf("%w: unsupported runtime_driver %q", ErrInvalidInput, driver)
	}

	transport := strings.TrimSpace(in.Transport)
	if transport == "" {
		transport = NodeTransportReverseWS
	}
	if !IsValidNodeTransport(transport) {
		return nil, fmt.Errorf("%w: unsupported transport %q", ErrInvalidInput, transport)
	}

	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = slug
	}
	maxSlots := in.MaxSlots
	if maxSlots <= 0 {
		maxSlots = 4
	}

	labels := in.Labels
	if labels == nil {
		labels = map[string]any{}
	}
	caps := in.Capabilities
	if caps == nil {
		caps = map[string]any{}
	}
	labelsJSON, err := json.Marshal(labels)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal labels: %v", ErrInvalidInput, err)
	}
	capsJSON, err := json.Marshal(caps)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal capabilities: %v", ErrInvalidInput, err)
	}

	rawToken, tokenHash, err := generateNodeToken()
	if err != nil {
		return nil, err
	}

	now := time.Now().UTC()
	leaseExpires := now.Add(DefaultComputeLeaseTTL)

	row := s.pool.QueryRow(ctx, `
		INSERT INTO compute_nodes (
			org_id, owner_user_id, slug, name, kind, runtime_driver, transport,
			node_token_hash, labels, capabilities, installed_agents, local_models,
			max_slots, active_slots, endpoint_url, status, lease_expires_at, last_heartbeat_at
		) VALUES (
			$1::uuid, NULLIF($2, '')::uuid, $3, $4, $5, $6, $7,
			$8, $9::jsonb, $10::jsonb, '[]'::jsonb, '[]'::jsonb,
			$11, 0, '', 'offline', $12, $13
		)
		ON CONFLICT (slug) DO UPDATE SET
			owner_user_id = EXCLUDED.owner_user_id,
			name = EXCLUDED.name,
			kind = EXCLUDED.kind,
			runtime_driver = EXCLUDED.runtime_driver,
			transport = EXCLUDED.transport,
			node_token_hash = EXCLUDED.node_token_hash,
			labels = EXCLUDED.labels,
			capabilities = EXCLUDED.capabilities,
			max_slots = EXCLUDED.max_slots,
			updated_at = now()
		RETURNING `+computeNodeSelectCols+`
	`, orgID, ownerUserID, slug, name, kind, driver, transport,
		tokenHash, string(labelsJSON), string(capsJSON), maxSlots, leaseExpires, now)

	node, err := scanComputeNode(row)
	if err != nil {
		return nil, mapPGError(err, "compute_node")
	}

	return &EnrollComputeNodeResult{
		Node:      node,
		NodeToken: rawToken,
		WSPath:    fmt.Sprintf("/api/v1/compute-nodes/%s/ws", node.Slug),
	}, nil
}

// VerifyNodeToken authenticates a raw `fdbnode_...` token against `compute_nodes.node_token_hash`
// using SHA-256 lookup + constant-time hash comparison. When slug is non-empty, it also enforces
// exact slug binding so one node's token cannot impersonate another slug.
func (s *Service) VerifyNodeToken(ctx context.Context, slug, rawToken string) (*ComputeNode, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	rawToken = strings.TrimSpace(rawToken)
	if !strings.HasPrefix(rawToken, NodeTokenPrefix) || len(rawToken) <= len(NodeTokenPrefix)+16 {
		return nil, ErrInvalidNodeToken
	}

	sum := sha256.Sum256([]byte(rawToken))
	expectedHash := sum[:]

	var (
		storedHash  []byte
		ownerStatus string
		node        ComputeNode
		labelsRaw   []byte
		capsRaw     []byte
		agentsRaw   []byte
		modelsRaw   []byte
	)

	err := s.pool.QueryRow(ctx, `
		SELECT cn.node_token_hash, COALESCE(u.status, ''),
		       cn.id::text, cn.org_id::text, COALESCE(cn.owner_user_id::text, ''), cn.slug, cn.name, cn.kind,
		       cn.runtime_driver, cn.transport, (cn.node_token_hash IS NOT NULL), cn.labels, cn.capabilities,
		       cn.installed_agents, cn.local_models, cn.max_slots, cn.active_slots, cn.endpoint_url,
		       cn.status, cn.lease_expires_at, cn.last_heartbeat_at, cn.created_at, cn.updated_at
		FROM compute_nodes cn
		LEFT JOIN users u ON u.id = cn.owner_user_id
		WHERE cn.node_token_hash = $1
	`, expectedHash).Scan(
		&storedHash, &ownerStatus,
		&node.ID, &node.OrgID, &node.OwnerUserID, &node.Slug, &node.Name, &node.Kind, &node.RuntimeDriver,
		&node.Transport, &node.HasNodeToken, &labelsRaw, &capsRaw, &agentsRaw, &modelsRaw,
		&node.MaxSlots, &node.ActiveSlots, &node.EndpointURL,
		&node.Status, &node.LeaseExpiresAt, &node.LastHeartbeatAt, &node.CreatedAt, &node.UpdatedAt,
	)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrInvalidNodeToken
		}
		return nil, mapPGError(err, "compute_node")
	}

	if subtle.ConstantTimeCompare(storedHash, expectedHash) != 1 {
		return nil, ErrInvalidNodeToken
	}

	// Personal compute nodes MUST be rejected immediately if their owning user is disabled or deleted.
	if node.OwnerUserID != "" && ownerStatus != "active" {
		return nil, ErrInvalidNodeToken
	}

	wantSlug := strings.ToLower(strings.TrimSpace(slug))
	if wantSlug != "" && !strings.EqualFold(node.Slug, wantSlug) {
		return nil, ErrInvalidNodeToken
	}

	node.Labels = map[string]any{}
	if len(labelsRaw) > 0 {
		_ = json.Unmarshal(labelsRaw, &node.Labels)
	}
	node.Capabilities = map[string]any{}
	if len(capsRaw) > 0 {
		_ = json.Unmarshal(capsRaw, &node.Capabilities)
	}
	node.InstalledAgents = make([]InstalledAgentInfo, 0)
	if len(agentsRaw) > 0 {
		_ = json.Unmarshal(agentsRaw, &node.InstalledAgents)
	}
	node.LocalModels = make([]LocalModelServerInfo, 0)
	if len(modelsRaw) > 0 {
		_ = json.Unmarshal(modelsRaw, &node.LocalModels)
	}
	return &node, nil
}

// GetNodeBySlug fetches a single compute node by slug (optionally scoped to orgID).
func (s *Service) GetNodeBySlug(ctx context.Context, orgID, slug string) (*ComputeNode, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	slug = strings.ToLower(strings.TrimSpace(slug))
	if slug == "" {
		return nil, fmt.Errorf("%w: slug is required", ErrInvalidInput)
	}
	orgID = strings.TrimSpace(orgID)
	var row pgx.Row
	if orgID != "" {
		row = s.pool.QueryRow(ctx, `
			SELECT `+computeNodeSelectCols+`
			FROM compute_nodes
			WHERE org_id = $1::uuid AND slug = $2
		`, orgID, slug)
	} else {
		row = s.pool.QueryRow(ctx, `
			SELECT `+computeNodeSelectCols+`
			FROM compute_nodes
			WHERE slug = $1
		`, slug)
	}
	node, err := scanComputeNode(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, mapPGError(err, "compute_node")
	}
	return node, nil
}

// UpdateNodeCapabilities updates a connected compute node's reported installed_agents,
// local_models, transport, slots, and heartbeat lease in PostgreSQL.
func (s *Service) UpdateNodeCapabilities(ctx context.Context, slug string, in UpdateNodeCapabilitiesInput) (*ComputeNode, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	slug = strings.ToLower(strings.TrimSpace(slug))
	if slug == "" {
		return nil, fmt.Errorf("%w: slug is required", ErrInvalidInput)
	}

	transport := strings.TrimSpace(in.Transport)
	if transport == "" {
		transport = NodeTransportReverseWS
	}
	if !IsValidNodeTransport(transport) {
		return nil, fmt.Errorf("%w: unsupported transport %q", ErrInvalidInput, transport)
	}

	status := strings.TrimSpace(in.Status)
	if status == "" {
		status = NodeStatusOnline
	}
	if !IsValidNodeStatus(status) {
		return nil, fmt.Errorf("%w: unsupported node status %q", ErrInvalidInput, status)
	}

	agents := in.InstalledAgents
	if agents == nil {
		agents = []InstalledAgentInfo{}
	}
	agentsJSON, err := json.Marshal(agents)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal installed_agents: %v", ErrInvalidInput, err)
	}

	models := in.LocalModels
	if models == nil {
		models = []LocalModelServerInfo{}
	}
	modelsJSON, err := json.Marshal(models)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal local_models: %v", ErrInvalidInput, err)
	}

	capsProvided := in.Capabilities != nil
	caps := in.Capabilities
	if caps == nil {
		caps = map[string]any{}
	}
	capsJSON, err := json.Marshal(caps)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal capabilities: %v", ErrInvalidInput, err)
	}

	ttl := in.LeaseTTL
	if ttl <= 0 {
		ttl = DefaultComputeLeaseTTL
	}
	now := time.Now().UTC()
	leaseExpires := now.Add(ttl)

	connNodeProvided := in.ConnectedControlNode != nil
	connNodeVal := ""
	if in.ConnectedControlNode != nil {
		connNodeVal = strings.TrimSpace(*in.ConnectedControlNode)
	}
	clearIfNode := strings.TrimSpace(in.ClearIfControlNode)

	row := s.pool.QueryRow(ctx, `
		UPDATE compute_nodes
		SET name = CASE WHEN $2 <> '' THEN $2 ELSE name END,
		    kind = CASE WHEN $3 <> '' THEN $3 ELSE kind END,
		    transport = $4,
		    capabilities = CASE WHEN $5 THEN $6::jsonb ELSE capabilities END,
		    installed_agents = $7::jsonb,
		    local_models = $8::jsonb,
		    max_slots = CASE WHEN $9 > 0 THEN $9 ELSE max_slots END,
		    active_slots = $10,
		    status = CASE
		        WHEN $14 AND $15 = '' AND $16 <> '' AND COALESCE(labels->>'connected_control_node', '') <> '' AND labels->>'connected_control_node' <> $16
		            THEN status
		        ELSE $11
		    END,
		    labels = CASE
		        WHEN NOT $14 THEN labels
		        WHEN $15 <> '' THEN jsonb_set(COALESCE(labels, '{}'::jsonb), '{connected_control_node}', to_jsonb($15::text), true)
		        WHEN $16 <> '' AND COALESCE(labels->>'connected_control_node', '') <> '' AND labels->>'connected_control_node' <> $16 THEN labels
		        ELSE COALESCE(labels, '{}'::jsonb) - 'connected_control_node'
		    END,
		    lease_expires_at = $12,
		    last_heartbeat_at = $13,
		    updated_at = now()
		WHERE slug = $1
		RETURNING `+computeNodeSelectCols+`
	`, slug, strings.TrimSpace(in.Name), strings.TrimSpace(in.Kind), transport,
		capsProvided, string(capsJSON), string(agentsJSON), string(modelsJSON),
		in.MaxSlots, in.ActiveSlots, status, leaseExpires, now,
		connNodeProvided, connNodeVal, clearIfNode)

	node, err := scanComputeNode(row)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return nil, ErrNotFound
		}
		return nil, mapPGError(err, "compute_node")
	}
	return node, nil
}

// RevokeNodesByOwner wipes node_token_hash and marks all personal compute nodes owned by
// userID as offline, returning the revoked node slugs so callers can disconnect active WS sessions.
func (s *Service) RevokeNodesByOwner(ctx context.Context, orgID, userID string) ([]string, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	userID = strings.TrimSpace(userID)
	if _, err := uuid.Parse(userID); err != nil {
		return nil, fmt.Errorf("%w: invalid owner_user_id", ErrInvalidInput)
	}
	orgID = strings.TrimSpace(orgID)

	var (
		rows pgx.Rows
		err  error
	)
	if orgID != "" {
		if _, err := uuid.Parse(orgID); err != nil {
			return nil, fmt.Errorf("%w: invalid org_id", ErrInvalidInput)
		}
		rows, err = s.pool.Query(ctx, `
			UPDATE compute_nodes
			SET node_token_hash = NULL,
				status = 'offline',
				active_slots = 0,
				labels = COALESCE(labels, '{}'::jsonb) - 'connected_control_node',
				updated_at = now()
			WHERE org_id = $1::uuid AND owner_user_id = $2::uuid
			RETURNING slug
		`, orgID, userID)
	} else {
		rows, err = s.pool.Query(ctx, `
			UPDATE compute_nodes
			SET node_token_hash = NULL,
				status = 'offline',
				active_slots = 0,
				labels = COALESCE(labels, '{}'::jsonb) - 'connected_control_node',
				updated_at = now()
			WHERE owner_user_id = $1::uuid
			RETURNING slug
		`, userID)
	}
	if err != nil {
		return nil, mapPGError(err, "compute_node")
	}
	defer rows.Close()

	slugs := make([]string, 0)
	for rows.Next() {
		var slug string
		if scanErr := rows.Scan(&slug); scanErr != nil {
			return nil, scanErr
		}
		slugs = append(slugs, slug)
	}
	return slugs, rows.Err()
}

// DeleteNode revokes and removes a compute node by slug.
// Personal nodes may be deleted by their owner or an org admin/owner; org-wide nodes require admin/owner.
func (s *Service) DeleteNode(ctx context.Context, orgID, actorUserID, actorRole, slug string) error {
	if s == nil || s.pool == nil {
		return ErrDatabaseRequired
	}
	orgID = strings.TrimSpace(orgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	slug = strings.ToLower(strings.TrimSpace(slug))
	if slug == "" {
		return fmt.Errorf("%w: slug is required", ErrInvalidInput)
	}

	var existingOwnerID string
	err := s.pool.QueryRow(ctx, `
		SELECT COALESCE(owner_user_id::text, '')
		FROM compute_nodes
		WHERE org_id = $1::uuid AND slug = $2
	`, orgID, slug).Scan(&existingOwnerID)
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		return mapPGError(err, "compute_node")
	}

	isAdmin := isAdminOrOwnerRole(actorRole)
	if !isAdmin {
		if existingOwnerID == "" || existingOwnerID != strings.TrimSpace(actorUserID) {
			return fmt.Errorf("%w: only node owner or org admin may delete compute node %q", ErrPermissionDenied, slug)
		}
	}

	tag, err := s.pool.Exec(ctx, `
		DELETE FROM compute_nodes
		WHERE org_id = $1::uuid AND slug = $2
	`, orgID, slug)
	if err != nil {
		return mapPGError(err, "compute_node")
	}
	if tag.RowsAffected() == 0 {
		return ErrNotFound
	}
	return nil
}
