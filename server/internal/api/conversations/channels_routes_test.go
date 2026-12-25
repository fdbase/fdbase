package conversations

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/compose/apibridge"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	modagentrooms "github.com/fdbase/fdbase/server/internal/modules/agentrooms"
	coreconv "github.com/fdbase/fdbase/server/internal/modules/conversations"
	"github.com/fdbase/fdbase/server/internal/platform/memory"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func setupChannelsAPITest(t *testing.T) (*testkernel.TestKernel, *Handler, *coreconv.PGStore, *coreconv.Service, *modagentrooms.Service) {
	t.Helper()
	h := &Handler{}
	tk := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(h))
	ctx := context.Background()

	if err := coreconv.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("conversations.Migrate: %v", err)
	}
	if err := modagentrooms.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("agentrooms.Migrate: %v", err)
	}

	pgStore := coreconv.NewPGStore(tk.Pool)
	hub := coreconv.NewHub(256 * 1024)
	adm := memory.NewAdmission(memory.Config{HostMemoryMB: 4096})
	convSvc := coreconv.NewService(pgStore, hub, adm, nil, coreconv.WithOwnerNode("node-c1-test"))
	t.Cleanup(func() { _ = convSvc.Close(context.Background()) })

	arSvc := modagentrooms.NewService(tk.Pool, modagentrooms.WithConversationRoomBridge(coreconv.NewPGRoomBridge(tk.Pool)))

	h.Auth = tk.Auth
	h.Store = tk.Store
	h.Gateway = tk.GatewayStore
	h.Audit = tk.Audit
	h.Conversations = convSvc
	h.AgentRooms = apibridge.NewAgentProfiles(arSvc)
	h.Compute = tk.Compute

	return tk, h, pgStore, convSvc, arSvc
}

func seedOtherOrgUser(t *testing.T, tk *testkernel.TestKernel) testkernel.TestActor {
	t.Helper()
	ctx := context.Background()
	orgID := uuid.NewString()
	orgSlug := "other-org-" + orgID[:8]
	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO organizations (id, slug, name) VALUES ($1::uuid, $2, 'Other Org')
	`, orgID, orgSlug); err != nil {
		t.Fatalf("seed second org: %v", err)
	}
	t.Cleanup(func() {
		_, _ = tk.Pool.Exec(context.Background(), `DELETE FROM organizations WHERE id = $1::uuid`, orgID)
	})

	uname := "crossorg-" + orgID[:6]
	email := "crossorg-" + orgID[:8] + "@testkernel.local"
	pass := "CrossOrgPass!2026"
	actorOwner := auth.User{
		ID:     uuid.NewString(),
		OrgID:  orgID,
		Role:   auth.RoleOwner,
		Status: auth.StatusActive,
	}
	u, err := tk.Auth.CreateUser(ctx, actorOwner, auth.CreateUserInput{
		OrgID:       orgID,
		Username:    uname,
		Email:       email,
		DisplayName: "Cross Org User",
		Role:        auth.RoleOwner,
		Password:    pass,
	})
	if err != nil {
		t.Fatalf("CreateUser in other org: %v", err)
	}
	loginRes, err := tk.Auth.Login(ctx, uname, pass, "127.0.0.1")
	if err != nil {
		t.Fatalf("Login other org: %v", err)
	}
	return testkernel.TestActor{
		User:   u,
		Cookie: &http.Cookie{Name: auth.SessionCookieName, Value: loginRes.SessionToken},
	}
}

func TestChannelsAPI_AntiIDOR_CrossOrg_Archive_PostingPolicy_PG17(t *testing.T) {
	tk, _, _, _, _ := setupChannelsAPITest(t)

	sp := tk.CreateSpace(t, "c1-acl-space", "C1 ACL Space")
	alice := tk.CreateUser(t, "c1alice", "c1alice@testkernel.local", "AlicePass!2026", "member")
	bob := tk.CreateUser(t, "c1bob", "c1bob@testkernel.local", "BobPass!2026", "member")
	carol := tk.CreateUser(t, "c1carol", "c1carol@testkernel.local", "CarolPass!2026", "member")
	outsider := tk.CreateUser(t, "c1outsider", "c1outsider@testkernel.local", "OutsiderPass!2026", "member")

	// Alice, Bob, Carol all have write permission in the SAME Space; Outsider has none.
	tk.GrantSpaceAccess(t, sp.Slug, alice.User.ID, "write")
	tk.GrantSpaceAccess(t, sp.Slug, bob.User.ID, "write")
	tk.GrantSpaceAccess(t, sp.Slug, carol.User.ID, "write")

	// Also seed a user from a completely different Org (even with RoleOwner in Org B).
	otherOrgOwner := seedOtherOrgUser(t, tk)

	// 1. Alice creates a private DM, a private channel (inviting Carol only), and a public moderators_only channel.
	resp, raw := tk.AuthRequest(t, alice, http.MethodPost, "/api/v1/conversations", map[string]any{
		"space_slug": sp.Slug,
		"title":      "Alice Private DM",
		"kind":       "dm",
		"visibility": "private",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create private DM expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var aliceDM coreconv.Conversation
	_ = json.Unmarshal(raw, &aliceDM)

	resp, raw = tk.AuthRequest(t, alice, http.MethodPost, "/api/v1/conversations", map[string]any{
		"space_slug":         sp.Slug,
		"title":              "Exec Private Channel",
		"kind":               "channel",
		"visibility":         "private",
		"initial_member_ids": []string{carol.User.ID},
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create private channel expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var privCh coreconv.Conversation
	_ = json.Unmarshal(raw, &privCh)
	if privCh.Mode != coreconv.ModeMention {
		t.Fatalf("channel default mode expected mention, got %q", privCh.Mode)
	}

	resp, raw = tk.AuthRequest(t, alice, http.MethodPost, "/api/v1/conversations", map[string]any{
		"space_slug":     sp.Slug,
		"title":          "Announcements",
		"kind":           "channel",
		"visibility":     "space",
		"posting_policy": "moderators_only",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create public channel expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var pubCh coreconv.Conversation
	_ = json.Unmarshal(raw, &pubCh)

	// 2. Anti-IDOR regression: Bob (same Space, write perm, NOT a member of aliceDM or privCh)
	// MUST be denied on ALL read/write/stream/join/read-cursor paths!
	resp, raw = tk.AuthRequest(t, bob, http.MethodGet, "/api/v1/conversations?space_slug="+sp.Slug, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("bob GET /conversations expected 200, got %d: %s", resp.StatusCode, raw)
	}
	if strings.Contains(string(raw), aliceDM.ID) || strings.Contains(string(raw), privCh.ID) {
		t.Fatalf("IDOR LEAK: bob's GET /conversations exposed private DM/channel: %s", raw)
	}
	if !strings.Contains(string(raw), pubCh.ID) {
		t.Fatalf("bob should see public space channel %s in GET /conversations: %s", pubCh.ID, raw)
	}

	for _, targetID := range []string{aliceDM.ID, privCh.ID} {
		// GET conversation -> 404
		resp, _ = tk.AuthRequest(t, bob, http.MethodGet, "/api/v1/conversations/"+targetID, nil)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("IDOR: bob GET /conversations/%s expected 404, got %d", targetID, resp.StatusCode)
		}
		// GET messages -> 404
		resp, _ = tk.AuthRequest(t, bob, http.MethodGet, "/api/v1/conversations/"+targetID+"/messages", nil)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("IDOR: bob GET /conversations/%s/messages expected 404, got %d", targetID, resp.StatusCode)
		}
		// POST messages -> 404
		resp, _ = tk.AuthRequest(t, bob, http.MethodPost, "/api/v1/conversations/"+targetID+"/messages", map[string]any{"content": "hijack"})
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("IDOR: bob POST /conversations/%s/messages expected 404, got %d", targetID, resp.StatusCode)
		}
		// GET events (SSE) -> 404
		resp, _ = tk.AuthRequest(t, bob, http.MethodGet, "/api/v1/conversations/"+targetID+"/events", nil)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("IDOR: bob GET /conversations/%s/events expected 404, got %d", targetID, resp.StatusCode)
		}
		// POST join on private channel/DM -> HARD REJECT 403
		resp, _ = tk.AuthRequest(t, bob, http.MethodPost, "/api/v1/conversations/"+targetID+"/join", nil)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("IDOR: bob POST /conversations/%s/join expected 403, got %d", targetID, resp.StatusCode)
		}
		// POST read -> 404
		resp, _ = tk.AuthRequest(t, bob, http.MethodPost, "/api/v1/conversations/"+targetID+"/read", map[string]any{"last_read_seq": 1})
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("IDOR: bob POST /conversations/%s/read expected 404, got %d", targetID, resp.StatusCode)
		}
		// GET participants -> 404
		resp, _ = tk.AuthRequest(t, bob, http.MethodGet, "/api/v1/conversations/"+targetID+"/participants", nil)
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("IDOR: bob GET /conversations/%s/participants expected 404, got %d", targetID, resp.StatusCode)
		}
	}

	// Outsider (no Space access) cannot list space or join public channel -> 403.
	resp, _ = tk.AuthRequest(t, outsider, http.MethodGet, "/api/v1/conversations?space_slug="+sp.Slug, nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider GET /conversations?space_slug expected 403, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, outsider, http.MethodPost, "/api/v1/conversations/"+pubCh.ID+"/join", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("outsider POST /join public channel expected 403, got %d", resp.StatusCode)
	}

	// 3. Cross-OrgID isolation: Owner from Org B is denied on ALL endpoints -> 404/403 (including POST /conversations by Org A space_slug or space_id)!
	for _, tc := range []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodPost, "/api/v1/conversations", map[string]any{"space_slug": sp.Slug, "title": "Cross-Org Slug Hijack", "kind": "channel", "visibility": "space"}},
		{http.MethodPost, "/api/v1/conversations", map[string]any{"space_id": sp.ID, "title": "Cross-Org SpaceID Hijack", "kind": "channel", "visibility": "space"}},
		{http.MethodGet, "/api/v1/conversations/" + pubCh.ID, nil},
		{http.MethodGet, "/api/v1/conversations/" + privCh.ID, nil},
		{http.MethodGet, "/api/v1/conversations/" + pubCh.ID + "/messages", nil},
		{http.MethodPost, "/api/v1/conversations/" + pubCh.ID + "/messages", map[string]any{"content": "cross org"}},
		{http.MethodGet, "/api/v1/conversations/" + pubCh.ID + "/events", nil},
		{http.MethodPost, "/api/v1/conversations/" + pubCh.ID + "/join", nil},
	} {
		resp, _ = tk.AuthRequest(t, otherOrgOwner, tc.method, tc.path, tc.body)
		if resp.StatusCode != http.StatusNotFound && resp.StatusCode != http.StatusForbidden {
			t.Fatalf("CROSS-ORG LEAK: %s %s expected 404/403, got %d", tc.method, tc.path, resp.StatusCode)
		}
	}

	// 4. Invited member Carol CAN access private channel, and loses access immediately after POST /leave!
	resp, _ = tk.AuthRequest(t, carol, http.MethodGet, "/api/v1/conversations/"+privCh.ID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("carol GET private channel expected 200, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, carol, http.MethodPost, "/api/v1/conversations/"+privCh.ID+"/messages", map[string]any{"content": "Carol checking in"})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("carol POST private channel expected 202, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, carol, http.MethodPost, "/api/v1/conversations/"+privCh.ID+"/leave", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("carol POST /leave expected 200, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, carol, http.MethodGet, "/api/v1/conversations/"+privCh.ID, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("carol GET private channel after leave expected 404, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, carol, http.MethodPost, "/api/v1/conversations/"+privCh.ID+"/join", nil)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("carol POST /join private channel after leave expected 403, got %d", resp.StatusCode)
	}

	// 5. Public channel join + moderators_only posting_policy enforcement.
	resp, raw = tk.AuthRequest(t, bob, http.MethodPost, "/api/v1/conversations/"+pubCh.ID+"/join", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("bob POST /join public channel expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var bobPart coreconv.Participant
	_ = json.Unmarshal(raw, &bobPart)

	// Bob (regular member) is blocked from posting in moderators_only channel -> 403!
	resp, _ = tk.AuthRequest(t, bob, http.MethodPost, "/api/v1/conversations/"+pubCh.ID+"/messages", map[string]any{"content": "unapproved post"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("regular member POST in moderators_only channel expected 403, got %d", resp.StatusCode)
	}

	// Alice (owner) CAN post -> 202.
	resp, _ = tk.AuthRequest(t, alice, http.MethodPost, "/api/v1/conversations/"+pubCh.ID+"/messages", map[string]any{"content": "Official announcement"})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("owner POST in moderators_only channel expected 202, got %d", resp.StatusCode)
	}

	// Bob cannot promote himself -> 403; Bob CAN update his own notification_level -> 200.
	resp, _ = tk.AuthRequest(t, bob, http.MethodPatch, "/api/v1/conversations/"+pubCh.ID+"/participants/"+bobPart.ID, map[string]any{"role": "moderator"})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("self-promotion expected 403, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, bob, http.MethodPatch, "/api/v1/conversations/"+pubCh.ID+"/participants/"+bobPart.ID, map[string]any{"notification_level": "mentions"})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"notification_level":"mentions"`) {
		t.Fatalf("self notification_level update expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// Alice promotes Bob to moderator -> Bob can now post -> 202!
	resp, _ = tk.AuthRequest(t, alice, http.MethodPatch, "/api/v1/conversations/"+pubCh.ID+"/participants/"+bobPart.ID, map[string]any{"role": "moderator"})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("owner promote bob expected 200, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, bob, http.MethodPost, "/api/v1/conversations/"+pubCh.ID+"/messages", map[string]any{"content": "Moderator update"})
	if resp.StatusCode != http.StatusAccepted {
		t.Fatalf("moderator POST in moderators_only channel expected 202, got %d", resp.StatusCode)
	}

	// 6. Archive channel -> POST /messages, POST /join, and metadata PATCH all return 409 CONFLICT, GET /messages still 200 read-only!
	resp, raw = tk.AuthRequest(t, alice, http.MethodPatch, "/api/v1/conversations/"+pubCh.ID, map[string]any{"status": "archived"})
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"archived_at"`) {
		t.Fatalf("archive channel expected 200 with archived_at, got %d: %s", resp.StatusCode, raw)
	}
	resp, _ = tk.AuthRequest(t, alice, http.MethodPost, "/api/v1/conversations/"+pubCh.ID+"/messages", map[string]any{"content": "post to archived"})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("POST /messages on archived channel expected 409, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, bob, http.MethodPatch, "/api/v1/conversations/"+pubCh.ID, map[string]any{"title": "mutated while archived"})
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("PATCH metadata on archived channel expected 409, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, carol, http.MethodPost, "/api/v1/conversations/"+pubCh.ID+"/join", nil)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("POST /join on archived channel expected 409, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, bob, http.MethodGet, "/api/v1/conversations/"+pubCh.ID+"/messages", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /messages on archived channel expected 200, got %d", resp.StatusCode)
	}
	// Owner unarchives channel -> 200 and metadata edits work again.
	resp, _ = tk.AuthRequest(t, alice, http.MethodPatch, "/api/v1/conversations/"+pubCh.ID, map[string]any{"status": "active", "title": "Announcements Reopened"})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("unarchive channel expected 200, got %d", resp.StatusCode)
	}

	// 7. Explicit skip_default_agent=false on kind='channel' attaches DefaultInternalAgentID.
	resp, raw = tk.AuthRequest(t, alice, http.MethodPost, "/api/v1/conversations", map[string]any{
		"space_slug":         sp.Slug,
		"title":              "Channel With Default Bot",
		"kind":               "channel",
		"visibility":         "space",
		"skip_default_agent": false,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create channel skip_default_agent=false expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var botCh coreconv.Conversation
	_ = json.Unmarshal(raw, &botCh)
	resp, raw = tk.AuthRequest(t, alice, http.MethodGet, "/api/v1/conversations/"+botCh.ID+"/participants", nil)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), coreconv.DefaultInternalAgentID) {
		t.Fatalf("expected DefaultInternalAgentID when skip_default_agent=false, got %d: %s", resp.StatusCode, raw)
	}
}

func TestChannelsAPI_Groups_ResidentAgentsLocalOnly_AndConcurrentReadCursor_PG17(t *testing.T) {
	tk, _, _, _, arSvc := setupChannelsAPITest(t)
	ctx := context.Background()

	localSp := tk.CreateSpace(t, "c1-local-space", "C1 Local Only Space", testkernel.WithSpaceModelPolicy(contracts.SpaceModelPolicyLocalOnly))
	otherSp := tk.CreateSpace(t, "c1-other-space", "C1 Other Space")

	alice := tk.CreateUser(t, "c1grp-alice", "c1grp-alice@testkernel.local", "AlicePass!2026", "member")
	bob := tk.CreateUser(t, "c1grp-bob", "c1grp-bob@testkernel.local", "BobPass!2026", "member")
	tk.GrantSpaceAccess(t, localSp.Slug, alice.User.ID, "write")
	tk.GrantSpaceAccess(t, localSp.Slug, bob.User.ID, "write")
	tk.GrantSpaceAccess(t, otherSp.Slug, alice.User.ID, "write")

	// Seed an internal agent (allowed in local_only) and an external_acp agent (blocked in local_only).
	internalProf, err := arSvc.CreateProfile(ctx, modagentrooms.CreateProfileInput{
		OrgID:       tk.Org.ID,
		SpaceID:     localSp.ID,
		Slug:        "local-assistant",
		Name:        "Local Assistant",
		Kind:        modagentrooms.AgentKindInternal,
		Engine:      modagentrooms.EnginePi,
		BillingMode: modagentrooms.BillingModeLocalFree,
	})
	if err != nil {
		t.Fatalf("CreateProfile internal: %v", err)
	}
	externalProf, err := arSvc.CreateProfile(ctx, modagentrooms.CreateProfileInput{
		OrgID:       tk.Org.ID,
		Slug:        "cloud-claude",
		Name:        "Cloud Claude",
		Kind:        modagentrooms.AgentKindExternalACP,
		Engine:      "acp:claude",
		BillingMode: modagentrooms.BillingModeBYOS,
	})
	if err != nil {
		t.Fatalf("CreateProfile external: %v", err)
	}

	// 1. Channel Groups CRUD + cross-space protection.
	resp, raw := tk.AuthRequest(t, alice, http.MethodPost, "/api/v1/spaces/"+localSp.Slug+"/channel-groups", map[string]any{
		"name":       "Product",
		"sort_order": 20,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST channel-groups expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var grpProduct coreconv.ConversationGroup
	_ = json.Unmarshal(raw, &grpProduct)

	resp, raw = tk.AuthRequest(t, alice, http.MethodPost, "/api/v1/spaces/"+localSp.Slug+"/channel-groups", map[string]any{
		"name":              "Core Systems",
		"sort_order":        5,
		"collapsed_default": true,
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("POST channel-groups #2 expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var grpCore coreconv.ConversationGroup
	_ = json.Unmarshal(raw, &grpCore)

	// Cross-space PATCH/DELETE on grpProduct using otherSp MUST return 404.
	resp, _ = tk.AuthRequest(t, alice, http.MethodPatch, "/api/v1/spaces/"+otherSp.Slug+"/channel-groups/"+grpProduct.ID, map[string]any{"name": "Hijack"})
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("cross-space PATCH channel group expected 404, got %d", resp.StatusCode)
	}
	resp, _ = tk.AuthRequest(t, alice, http.MethodDelete, "/api/v1/spaces/"+otherSp.Slug+"/channel-groups/"+grpProduct.ID, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("cross-space DELETE channel group expected 404, got %d", resp.StatusCode)
	}

	// List returns sorted order (Core Systems sort_order=5 before Product sort_order=20).
	resp, raw = tk.AuthRequest(t, bob, http.MethodGet, "/api/v1/spaces/"+localSp.Slug+"/channel-groups", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET channel-groups expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var listGroups struct {
		Items []coreconv.ConversationGroup `json:"items"`
	}
	_ = json.Unmarshal(raw, &listGroups)
	if len(listGroups.Items) != 2 || listGroups.Items[0].ID != grpCore.ID || listGroups.Items[1].ID != grpProduct.ID {
		t.Fatalf("expected sorted groups [Core, Product], got %+v", listGroups.Items)
	}

	// 2. Creating channel with external agent in local_only space MUST fail 403!
	resp, raw = tk.AuthRequest(t, alice, http.MethodPost, "/api/v1/conversations", map[string]any{
		"space_slug":         localSp.Slug,
		"group_id":           grpCore.ID,
		"title":              "Blocked External Agent Channel",
		"kind":               "channel",
		"visibility":         "space",
		"resident_agent_ids": []string{externalProf.ID},
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("external agent in local_only channel create expected 403, got %d: %s", resp.StatusCode, raw)
	}

	// Creating channel with internal agent succeeds and skips default assistant.
	resp, raw = tk.AuthRequest(t, alice, http.MethodPost, "/api/v1/conversations", map[string]any{
		"space_slug":         localSp.Slug,
		"group_id":           grpCore.ID,
		"title":              "Local Ops Channel",
		"topic":              "Air-gapped ops",
		"description_md":     "Only local models allowed.",
		"icon":               "shield",
		"kind":               "channel",
		"visibility":         "space",
		"resident_agent_ids": []string{internalProf.ID},
		"initial_member_ids": []string{bob.User.ID},
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create local channel expected 201, got %d: %s", resp.StatusCode, raw)
	}
	var ch coreconv.Conversation
	_ = json.Unmarshal(raw, &ch)
	if ch.GroupID != grpCore.ID || ch.Topic != "Air-gapped ops" || ch.Icon != "shield" || ch.MemberCount != 3 {
		t.Fatalf("unexpected created channel fields: %+v", ch)
	}

	// Binding external agent via POST /participants in local_only space MUST also fail 403!
	resp, raw = tk.AuthRequest(t, alice, http.MethodPost, "/api/v1/conversations/"+ch.ID+"/participants", map[string]any{
		"subject_type": "agent",
		"subject_id":   externalProf.ID,
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("POST /participants external agent in local_only expected 403, got %d: %s", resp.StatusCode, raw)
	}

	// Verify participants list contains alice (owner), bob (member), internalProf (agent), and NO DefaultInternalAgentID.
	resp, raw = tk.AuthRequest(t, bob, http.MethodGet, "/api/v1/conversations/"+ch.ID+"/participants", nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /participants expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var partsResp struct {
		Items []coreconv.Participant `json:"items"`
	}
	_ = json.Unmarshal(raw, &partsResp)
	if len(partsResp.Items) != 3 {
		t.Fatalf("expected 3 participants (alice, bob, internalProf), got %d: %+v", len(partsResp.Items), partsResp.Items)
	}
	for _, p := range partsResp.Items {
		if p.SubjectID == coreconv.DefaultInternalAgentID {
			t.Fatalf("channel must NOT auto-attach DefaultInternalAgentID")
		}
	}

	// 3. Alice posts 12 messages (2 mentioning Bob), then 10 concurrent goroutines call HTTP POST /read out of order!
	for i := 1; i <= 12; i++ {
		payload := map[string]any{"content": fmt.Sprintf("Ops update #%d", i)}
		if i == 4 || i == 10 {
			payload["mentions"] = []string{bob.User.ID}
		}
		resp, raw = tk.AuthRequest(t, alice, http.MethodPost, "/api/v1/conversations/"+ch.ID+"/messages", payload)
		if resp.StatusCode != http.StatusAccepted {
			t.Fatalf("POST message #%d expected 202, got %d: %s", i, resp.StatusCode, raw)
		}
	}

	// Verify GET /conversations/unread-summary?space_id=... reports unread_count=12, unread_mentions_count=2 for Bob.
	resp, raw = tk.AuthRequest(t, bob, http.MethodGet, "/api/v1/conversations/unread-summary?space_id="+localSp.ID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /unread-summary expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var unreadBefore coreconv.UnreadSummary
	_ = json.Unmarshal(raw, &unreadBefore)
	if unreadBefore.TotalUnread != 12 || unreadBefore.TotalUnreadMentions != 2 {
		t.Fatalf("expected unread=12 mentions=2, got %+v", unreadBefore)
	}

	// Verify GET /conversations?space_slug=... also returns enriched unread_count/unread_mentions_count/my_role/member_count.
	resp, raw = tk.AuthRequest(t, bob, http.MethodGet, "/api/v1/conversations?space_slug="+localSp.Slug, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /conversations expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var convList struct {
		Items []coreconv.Conversation `json:"items"`
	}
	_ = json.Unmarshal(raw, &convList)
	if len(convList.Items) != 1 || convList.Items[0].UnreadCount != 12 || convList.Items[0].UnreadMentionsCount != 2 || convList.Items[0].MyRole != coreconv.ParticipantRoleMember {
		t.Fatalf("unexpected enriched list item: %+v", convList.Items)
	}

	// 10 concurrent goroutines calling POST /read with out-of-order seqs (5, 12, 8, 3, ...).
	seqs := []int64{5, 12, 8, 3, 2, 11, 6, 12, 1, 9}
	start := make(chan struct{})
	var wg sync.WaitGroup
	errCh := make(chan string, len(seqs))
	for _, s := range seqs {
		wg.Add(1)
		go func(seq int64) {
			defer wg.Done()
			<-start
			r, b := tk.AuthRequest(t, bob, http.MethodPost, "/api/v1/conversations/"+ch.ID+"/read", map[string]any{
				"last_read_seq": seq,
			})
			if r.StatusCode != http.StatusOK {
				errCh <- fmt.Sprintf("POST /read seq=%d got %d: %s", seq, r.StatusCode, b)
			}
		}(s)
	}
	close(start)
	wg.Wait()
	close(errCh)
	for msg := range errCh {
		t.Fatal(msg)
	}

	// Final regressive read seq=3 must still return last_read_seq=12.
	resp, raw = tk.AuthRequest(t, bob, http.MethodPost, "/api/v1/conversations/"+ch.ID+"/read", map[string]any{"last_read_seq": 3})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("regressive POST /read expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var readRes coreconv.MarkReadResult
	_ = json.Unmarshal(raw, &readRes)
	if readRes.LastReadSeq != 12 {
		t.Fatalf("expected converged last_read_seq=12, got %d", readRes.LastReadSeq)
	}

	// Unread summary must now be 0 unread, 0 mentions.
	resp, raw = tk.AuthRequest(t, bob, http.MethodGet, "/api/v1/conversations/unread-summary?space_id="+localSp.ID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /unread-summary after read expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var unreadAfter coreconv.UnreadSummary
	_ = json.Unmarshal(raw, &unreadAfter)
	if unreadAfter.TotalUnread != 0 || unreadAfter.TotalUnreadMentions != 0 {
		t.Fatalf("expected 0 unread after reading seq=12, got %+v", unreadAfter)
	}

	// Delete group -> channel remains intact with group_id="".
	resp, _ = tk.AuthRequest(t, alice, http.MethodDelete, "/api/v1/spaces/"+localSp.Slug+"/channel-groups/"+grpCore.ID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("DELETE channel group expected 200, got %d", resp.StatusCode)
	}
	resp, raw = tk.AuthRequest(t, alice, http.MethodGet, "/api/v1/conversations/"+ch.ID, nil)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET channel after group delete expected 200, got %d: %s", resp.StatusCode, raw)
	}
	var chAfter coreconv.Conversation
	_ = json.Unmarshal(raw, &chAfter)
	if chAfter.GroupID != "" {
		t.Fatalf("expected channel group_id cleared after group deletion, got %q", chAfter.GroupID)
	}
}
