package compute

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
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

// Config configures the Layer 1 compute node Service.
type Config struct {
	Pool     *pgxpool.Pool
	EventBus drivers.EventBus
}

// Service manages compute node enrollment, token verification, capability updates,
// heartbeat leases, listing, ownership revocation, and stale lease reaping.
type Service struct {
	pool *pgxpool.Pool
	bus  drivers.EventBus
}

// NewService constructs a compute node Service.
func NewService(cfg Config) *Service {
	return &Service{
		pool: cfg.Pool,
		bus:  cfg.EventBus,
	}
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
		return "", nil, fmt.Errorf("compute: generate random node token: %w", err)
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
		kind = NodeKindDesktopLocal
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

	populateNodeJSON(&node, labelsRaw, capsRaw, agentsRaw, modelsRaw)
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

// HeartbeatNode registers a compute node or renews its active heartbeat lease.
func (s *Service) HeartbeatNode(ctx context.Context, in HeartbeatNodeInput) (*ComputeNode, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	orgID := strings.TrimSpace(in.OrgID)
	if _, err := uuid.Parse(orgID); err != nil {
		return nil, fmt.Errorf("%w: valid org_id is required", ErrInvalidInput)
	}
	slug := strings.TrimSpace(in.Slug)
	if err := validateResourceSlug(slug); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrInvalidInput, err)
	}
	if !IsValidNodeKind(in.Kind) {
		return nil, fmt.Errorf("%w: unsupported compute node kind %q", ErrInvalidInput, in.Kind)
	}
	driver := strings.TrimSpace(in.RuntimeDriver)
	if driver == "" {
		driver = RuntimeDriverProcess
	}
	if !IsValidRuntimeDriver(driver) {
		return nil, fmt.Errorf("%w: unsupported runtime_driver %q", ErrInvalidInput, driver)
	}

	status := strings.TrimSpace(in.Status)
	if status == "" {
		status = NodeStatusOnline
	}
	if !IsValidNodeStatus(status) {
		return nil, fmt.Errorf("%w: unsupported node status %q", ErrInvalidInput, status)
	}

	transportProvided := strings.TrimSpace(in.Transport) != ""
	transport := strings.TrimSpace(in.Transport)
	if transport == "" {
		transport = NodeTransportHeartbeatOnly
	}
	if !IsValidNodeTransport(transport) {
		return nil, fmt.Errorf("%w: unsupported node transport %q", ErrInvalidInput, transport)
	}

	ownerUserID := strings.TrimSpace(in.OwnerUserID)
	if ownerUserID != "" {
		if _, err := uuid.Parse(ownerUserID); err != nil {
			return nil, fmt.Errorf("%w: invalid owner_user_id", ErrInvalidInput)
		}
	}

	maxSlots := in.MaxSlots
	if maxSlots <= 0 {
		maxSlots = 4
	}
	activeSlots := in.ActiveSlots
	if activeSlots < 0 {
		activeSlots = 0
	}
	if activeSlots > maxSlots {
		activeSlots = maxSlots
	}

	name := strings.TrimSpace(in.Name)
	if name == "" {
		name = slug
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

	agentsProvided := in.InstalledAgents != nil
	agentsSlice := in.InstalledAgents
	if agentsSlice == nil {
		agentsSlice = []InstalledAgentInfo{}
	}
	agentsJSON, err := json.Marshal(agentsSlice)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal installed_agents: %v", ErrInvalidInput, err)
	}

	modelsProvided := in.LocalModels != nil
	modelsSlice := in.LocalModels
	if modelsSlice == nil {
		modelsSlice = []LocalModelServerInfo{}
	}
	modelsJSON, err := json.Marshal(modelsSlice)
	if err != nil {
		return nil, fmt.Errorf("%w: marshal local_models: %v", ErrInvalidInput, err)
	}

	now := in.Now.UTC()
	if now.IsZero() {
		now = time.Now().UTC()
	}
	ttl := in.LeaseTTL
	if ttl <= 0 {
		ttl = DefaultComputeLeaseTTL
	}
	leaseExpires := now.Add(ttl)

	row := s.pool.QueryRow(ctx, `
		INSERT INTO compute_nodes (
			org_id, owner_user_id, slug, name, kind, runtime_driver, transport,
			labels, capabilities, installed_agents, local_models,
			max_slots, active_slots, endpoint_url, status, lease_expires_at, last_heartbeat_at
		) VALUES (
			$1::uuid, NULLIF($2, '')::uuid, $3, $4, $5, $6, $7,
			$8::jsonb, $9::jsonb, $10::jsonb, $11::jsonb,
			$12, $13, $14, $15, $16, $17
		)
		ON CONFLICT (slug) DO UPDATE SET
			owner_user_id = COALESCE(EXCLUDED.owner_user_id, compute_nodes.owner_user_id),
			name = EXCLUDED.name,
			kind = EXCLUDED.kind,
			runtime_driver = EXCLUDED.runtime_driver,
			transport = CASE WHEN $18 THEN EXCLUDED.transport ELSE compute_nodes.transport END,
			labels = EXCLUDED.labels,
			capabilities = EXCLUDED.capabilities,
			installed_agents = CASE WHEN $19 THEN EXCLUDED.installed_agents ELSE compute_nodes.installed_agents END,
			local_models = CASE WHEN $20 THEN EXCLUDED.local_models ELSE compute_nodes.local_models END,
			max_slots = EXCLUDED.max_slots,
			active_slots = EXCLUDED.active_slots,
			endpoint_url = EXCLUDED.endpoint_url,
			status = EXCLUDED.status,
			lease_expires_at = EXCLUDED.lease_expires_at,
			last_heartbeat_at = EXCLUDED.last_heartbeat_at,
			updated_at = now()
		RETURNING `+computeNodeSelectCols+`
	`, orgID, ownerUserID, slug, name, in.Kind, driver, transport,
		string(labelsJSON), string(capsJSON), string(agentsJSON), string(modelsJSON),
		maxSlots, activeSlots, strings.TrimSpace(in.EndpointURL), status, leaseExpires, now,
		transportProvided, agentsProvided, modelsProvided)

	node, err := scanComputeNode(row)
	if err != nil {
		return nil, mapPGError(err, "compute_node")
	}
	return node, nil
}

// ListNodes returns compute nodes matching filter. Always returns a non-nil slice.
func (s *Service) ListNodes(ctx context.Context, filter ListNodesFilter) ([]ComputeNode, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	limit := clampLimit(filter.Limit, 50, 200)

	args := make([]any, 0, 4)
	conds := []string{"1=1"}
	if orgID := strings.TrimSpace(filter.OrgID); orgID != "" {
		args = append(args, orgID)
		conds = append(conds, fmt.Sprintf("org_id = $%d::uuid", len(args)))
	}
	if ownerID := strings.TrimSpace(filter.OwnerUserID); ownerID != "" {
		args = append(args, ownerID)
		if filter.IncludeOrgWide {
			conds = append(conds, fmt.Sprintf("(owner_user_id = $%d::uuid OR owner_user_id IS NULL)", len(args)))
		} else {
			conds = append(conds, fmt.Sprintf("owner_user_id = $%d::uuid", len(args)))
		}
	}
	if kind := strings.TrimSpace(filter.Kind); kind != "" {
		args = append(args, kind)
		conds = append(conds, fmt.Sprintf("kind = $%d", len(args)))
	}
	if status := strings.TrimSpace(filter.Status); status != "" {
		args = append(args, status)
		conds = append(conds, fmt.Sprintf("status = $%d", len(args)))
	}
	args = append(args, limit)

	q := fmt.Sprintf(`
		SELECT %s
		FROM compute_nodes
		WHERE %s
		ORDER BY status ASC, last_heartbeat_at DESC
		LIMIT $%d
	`, computeNodeSelectCols, strings.Join(conds, " AND "), len(args))

	rows, err := s.pool.Query(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("compute: list compute_nodes: %w", err)
	}
	defer rows.Close()

	out := make([]ComputeNode, 0)
	for rows.Next() {
		node, err := scanComputeNode(rows)
		if err != nil {
			return nil, fmt.Errorf("compute: scan compute_node: %w", err)
		}
		out = append(out, *node)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("compute: iterate compute_nodes: %w", err)
	}
	return out, nil
}

// ReapExpiredNodes transitions all compute nodes whose lease has expired at the current UTC time
// to `offline` and returns the count of reaped nodes. Designed for background supervisor sweeps.
func (s *Service) ReapExpiredNodes(ctx context.Context) (int, error) {
	reaped, err := s.ReapStaleNodes(ctx, time.Now().UTC())
	if err != nil {
		return 0, err
	}
	return len(reaped), nil
}

// ReapStaleNodes transitions all non-offline compute nodes whose `lease_expires_at <= now`
// to `offline` and reclaims their `active_slots` back to 0.
func (s *Service) ReapStaleNodes(ctx context.Context, now time.Time) ([]ComputeNode, error) {
	if s == nil || s.pool == nil {
		return nil, ErrDatabaseRequired
	}
	if now.IsZero() {
		now = time.Now().UTC()
	} else {
		now = now.UTC()
	}

	rows, err := s.pool.Query(ctx, `
		UPDATE compute_nodes
		SET status = 'offline',
		    active_slots = 0,
		    updated_at = $1
		WHERE status <> 'offline'
		  AND lease_expires_at <= $1
		RETURNING `+computeNodeSelectCols+`
	`, now)
	if err != nil {
		return nil, fmt.Errorf("compute: reap stale compute_nodes: %w", err)
	}
	defer rows.Close()

	reaped := make([]ComputeNode, 0)
	for rows.Next() {
		node, err := scanComputeNode(rows)
		if err != nil {
			return nil, fmt.Errorf("compute: scan reaped compute_node: %w", err)
		}
		reaped = append(reaped, *node)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("compute: iterate reaped compute_nodes: %w", err)
	}

	for _, node := range reaped {
		s.emitEvent(ctx, EventComputeNodeReaped, node.OrgID, "",
			fmt.Sprintf("fdb://org/compute/node/%s", node.Slug),
			map[string]any{"node_id": node.ID, "slug": node.Slug, "kind": node.Kind})
	}
	return reaped, nil
}

// --- internal helpers ---

type rowScanner interface {
	Scan(dest ...any) error
}

const computeNodeSelectCols = `id::text, org_id::text, COALESCE(owner_user_id::text, ''), slug, name, kind, runtime_driver, transport,
	(node_token_hash IS NOT NULL), labels, capabilities, installed_agents, local_models,
	max_slots, active_slots, endpoint_url, status, lease_expires_at, last_heartbeat_at, created_at, updated_at`

func scanComputeNode(r rowScanner) (*ComputeNode, error) {
	var (
		node      ComputeNode
		labelsRaw []byte
		capsRaw   []byte
		agentsRaw []byte
		modelsRaw []byte
	)
	if err := r.Scan(
		&node.ID, &node.OrgID, &node.OwnerUserID, &node.Slug, &node.Name, &node.Kind, &node.RuntimeDriver,
		&node.Transport, &node.HasNodeToken, &labelsRaw, &capsRaw, &agentsRaw, &modelsRaw,
		&node.MaxSlots, &node.ActiveSlots, &node.EndpointURL,
		&node.Status, &node.LeaseExpiresAt, &node.LastHeartbeatAt, &node.CreatedAt, &node.UpdatedAt,
	); err != nil {
		return nil, err
	}
	populateNodeJSON(&node, labelsRaw, capsRaw, agentsRaw, modelsRaw)
	return &node, nil
}

func populateNodeJSON(node *ComputeNode, labelsRaw, capsRaw, agentsRaw, modelsRaw []byte) {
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
}

func clampLimit(limit, def, max int) int {
	if limit <= 0 {
		return def
	}
	if limit > max {
		return max
	}
	return limit
}

func mapPGError(err error, entity string) error {
	if err == nil {
		return nil
	}
	if errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("%w: %s", ErrNotFound, entity)
	}
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505":
			return fmt.Errorf("%w: %s already exists (%s)", ErrConflict, entity, pgErr.ConstraintName)
		case "23503":
			return fmt.Errorf("%w: foreign key violation on %s (%s)", ErrInvalidInput, entity, pgErr.ConstraintName)
		case "23514":
			return fmt.Errorf("%w: constraint violation on %s (%s)", ErrInvalidInput, entity, pgErr.ConstraintName)
		}
	}
	return fmt.Errorf("compute: %s: %w", entity, err)
}

func (s *Service) emitEvent(ctx context.Context, evtType, orgID, spaceID, subjectURI string, data map[string]any) {
	if s == nil || s.bus == nil {
		return
	}
	raw, _ := json.Marshal(data)
	_ = s.bus.Publish(ctx, drivers.Event{
		SpecVersion: "1.0",
		ID:          uuid.NewString(),
		Type:        evtType,
		Source:      "fdbase/platform/compute",
		OrgID:       orgID,
		SpaceID:     spaceID,
		SubjectURI:  subjectURI,
		Time:        time.Now().UTC(),
		Data:        raw,
	})
}
