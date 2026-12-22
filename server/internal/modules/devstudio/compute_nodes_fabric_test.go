package devstudio

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestComputeNodesFabric_EnrollVerifyAndCapabilities(t *testing.T) {
	fx := openTestPG(t)
	pool, orgID, svc := fx.pool, fx.orgID, fx.svc
	ctx := context.Background()
	suffix := uuid.NewString()[:8]

	// Create two test users in the org for personal node ownership checks.
	var aliceID, bobID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, 'Alice', 'member', 'active')
		RETURNING id::text
	`, orgID, "alice_node_"+suffix, "alice-node-"+suffix+"@example.com").Scan(&aliceID); err != nil {
		t.Fatalf("insert alice: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, 'Bob', 'admin', 'active')
		RETURNING id::text
	`, orgID, "bob_node_"+suffix, "bob-node-"+suffix+"@example.com").Scan(&bobID); err != nil {
		t.Fatalf("insert bob: %v", err)
	}

	personalSlug := "alice-mac-" + suffix
	orgSlug := "org-h100-" + suffix

	// 1. Regular member MUST be denied org-wide enrollment.
	if _, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{
		OrgID:       orgID,
		ActorUserID: aliceID,
		ActorRole:   "member",
		Scope:       NodeScopeOrg,
		Slug:        "org-gpu-denied-" + suffix,
	}); !errors.Is(err, ErrPermissionDenied) {
		t.Fatalf("expected ErrPermissionDenied for member org enrollment, got %v", err)
	}

	// 2. Regular member CAN enroll a personal node bound to themselves.
	enrolled, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{
		OrgID:       orgID,
		ActorUserID: aliceID,
		ActorRole:   "member",
		Scope:       NodeScopePersonal,
		Slug:        personalSlug,
		Name:        "Alice MacBook Pro",
		Kind:        NodeKindElectronLocal,
		Transport:   NodeTransportReverseWS,
	})
	if err != nil {
		t.Fatalf("EnrollComputeNode personal failed: %v", err)
	}
	if !strings.HasPrefix(enrolled.NodeToken, NodeTokenPrefix) {
		t.Fatalf("expected token with prefix %q, got %q", NodeTokenPrefix, enrolled.NodeToken)
	}
	if enrolled.Node.OwnerUserID != aliceID || !enrolled.Node.HasNodeToken || enrolled.Node.Transport != NodeTransportReverseWS {
		t.Fatalf("unexpected enrolled personal node: %+v", enrolled.Node)
	}

	// 3. VerifyNodeToken succeeds with exact token & slug, rejects wrong token or wrong slug.
	verified, err := svc.VerifyNodeToken(ctx, personalSlug, enrolled.NodeToken)
	if err != nil {
		t.Fatalf("VerifyNodeToken failed: %v", err)
	}
	if verified.ID != enrolled.Node.ID || verified.OwnerUserID != aliceID {
		t.Fatalf("unexpected verified node: %+v", verified)
	}
	if _, err := svc.VerifyNodeToken(ctx, personalSlug, enrolled.NodeToken+"x"); !errors.Is(err, ErrInvalidNodeToken) {
		t.Fatalf("expected ErrInvalidNodeToken for bad token, got %v", err)
	}
	if _, err := svc.VerifyNodeToken(ctx, "other-slug-"+suffix, enrolled.NodeToken); !errors.Is(err, ErrInvalidNodeToken) {
		t.Fatalf("expected ErrInvalidNodeToken for mismatched slug, got %v", err)
	}

	// 4. Admin CAN enroll an organization-shared node (owner_user_id empty).
	orgNode, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{
		OrgID:       orgID,
		ActorUserID: bobID,
		ActorRole:   "admin",
		Scope:       NodeScopeOrg,
		Slug:        orgSlug,
		Name:        "Org GPU Cluster",
		Kind:        NodeKindRemoteGPU,
	})
	if err != nil {
		t.Fatalf("EnrollComputeNode org failed: %v", err)
	}
	if orgNode.Node.OwnerUserID != "" || !orgNode.Node.HasNodeToken {
		t.Fatalf("expected org node with empty owner_user_id, got %+v", orgNode.Node)
	}

	// 5. Regular member cannot hijack org node slug.
	if _, err := svc.EnrollComputeNode(ctx, EnrollComputeNodeInput{
		OrgID:       orgID,
		ActorUserID: aliceID,
		ActorRole:   "member",
		Scope:       NodeScopePersonal,
		Slug:        orgSlug,
	}); !errors.Is(err, ErrPermissionDenied) {
		t.Fatalf("expected ErrPermissionDenied hijacking org node, got %v", err)
	}

	// 6. Heartbeat updates installed_agents and local_models while preserving token & transport.
	hbNode, err := svc.HeartbeatNode(ctx, HeartbeatNodeInput{
		OrgID: orgID,
		Slug:  personalSlug,
		Name:  "Alice MacBook Pro",
		Kind:  NodeKindElectronLocal,
		InstalledAgents: []InstalledAgentInfo{
			{ID: "opencode", DisplayName: "OpenCode", Available: true, Version: "1.3.0", Protocol: "acp-stdio", AuthReady: true},
		},
		LocalModels: []LocalModelServerInfo{
			{Engine: "ollama", BaseURL: "http://127.0.0.1:11434", Protocol: "ollama", Status: "online", Models: []string{"qwen2.5:14b"}},
		},
		LeaseTTL: 30 * time.Second,
	})
	if err != nil {
		t.Fatalf("HeartbeatNode failed: %v", err)
	}
	if !hbNode.HasNodeToken || hbNode.Transport != NodeTransportReverseWS {
		t.Fatalf("expected heartbeat to preserve token and reverse_ws transport, got %+v", hbNode)
	}
	if len(hbNode.InstalledAgents) != 1 || hbNode.InstalledAgents[0].ID != "opencode" {
		t.Fatalf("expected installed_agents persisted, got %+v", hbNode.InstalledAgents)
	}
	if len(hbNode.LocalModels) != 1 || hbNode.LocalModels[0].Engine != "ollama" {
		t.Fatalf("expected local_models persisted, got %+v", hbNode.LocalModels)
	}

	// 7. UpdateNodeCapabilities updates agents/models and refreshes lease.
	updated, err := svc.UpdateNodeCapabilities(ctx, orgSlug, UpdateNodeCapabilitiesInput{
		InstalledAgents: []InstalledAgentInfo{
			{ID: "dsh", DisplayName: "DeepSeek Harness", Available: true, Version: "0.8.0"},
		},
		LocalModels: []LocalModelServerInfo{
			{Engine: "vllm", Status: "online", Models: []string{"deepseek-v3"}},
		},
	})
	if err != nil {
		t.Fatalf("UpdateNodeCapabilities failed: %v", err)
	}
	if updated.Status != NodeStatusOnline || len(updated.InstalledAgents) != 1 || len(updated.LocalModels) != 1 {
		t.Fatalf("unexpected UpdateNodeCapabilities result: %+v", updated)
	}

	// 8. ListNodes with OwnerUserID filter + IncludeOrgWide returns personal + org nodes.
	visible, err := svc.ListNodes(ctx, ListNodesFilter{
		OrgID:          orgID,
		OwnerUserID:    aliceID,
		IncludeOrgWide: true,
	})
	if err != nil {
		t.Fatalf("ListNodes failed: %v", err)
	}
	if len(visible) < 2 {
		t.Fatalf("expected at least 2 nodes (personal + org), got %d", len(visible))
	}

	// 9. Verify HA connected_control_node owner tracking and guarded ClearIfControlNode.
	nodeA := "ctrl-node-a"
	nodeB := "ctrl-node-b"
	clearVal := ""
	withA, err := svc.UpdateNodeCapabilities(ctx, orgSlug, UpdateNodeCapabilitiesInput{
		Status:               NodeStatusOnline,
		ConnectedControlNode: &nodeA,
	})
	if err != nil {
		t.Fatalf("set connected_control_node=node-a: %v", err)
	}
	if withA.Labels["connected_control_node"] != nodeA {
		t.Fatalf("expected connected_control_node=%q, got %v", nodeA, withA.Labels["connected_control_node"])
	}
	// Hand over to node-b.
	withB, err := svc.UpdateNodeCapabilities(ctx, orgSlug, UpdateNodeCapabilitiesInput{
		Status:               NodeStatusOnline,
		ConnectedControlNode: &nodeB,
	})
	if err != nil {
		t.Fatalf("set connected_control_node=node-b: %v", err)
	}
	if withB.Labels["connected_control_node"] != nodeB {
		t.Fatalf("expected connected_control_node=%q, got %v", nodeB, withB.Labels["connected_control_node"])
	}
	// Stale disconnect from node-a MUST NOT clear node-b or mark offline.
	afterStale, err := svc.UpdateNodeCapabilities(ctx, orgSlug, UpdateNodeCapabilitiesInput{
		Status:               NodeStatusOffline,
		ConnectedControlNode: &clearVal,
		ClearIfControlNode:   nodeA,
	})
	if err != nil {
		t.Fatalf("stale clear attempt failed: %v", err)
	}
	if afterStale.Status != NodeStatusOnline || afterStale.Labels["connected_control_node"] != nodeB {
		t.Fatalf("stale disconnect clobbered newer control node: status=%q labels=%+v", afterStale.Status, afterStale.Labels)
	}
	// Disconnect from current owner node-b clears label and marks offline.
	afterRealOff, err := svc.UpdateNodeCapabilities(ctx, orgSlug, UpdateNodeCapabilitiesInput{
		Status:               NodeStatusOffline,
		ConnectedControlNode: &clearVal,
		ClearIfControlNode:   nodeB,
	})
	if err != nil {
		t.Fatalf("owner clear failed: %v", err)
	}
	if afterRealOff.Status != NodeStatusOffline {
		t.Fatalf("expected offline status after owner disconnect, got %q", afterRealOff.Status)
	}
	if _, exists := afterRealOff.Labels["connected_control_node"]; exists {
		t.Fatalf("expected connected_control_node removed, got %+v", afterRealOff.Labels)
	}
}
