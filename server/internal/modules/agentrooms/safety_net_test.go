package agentrooms

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

type stubChunkStore struct {
	contracts.ChunkIndexStore
	mu      sync.Mutex
	records []contracts.ChunkRecord
	err     error
}

func (s *stubChunkStore) UpsertChunk(_ context.Context, rec contracts.ChunkRecord) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.err != nil {
		return "", s.err
	}
	s.records = append(s.records, rec)
	return "chk-" + rec.SourceURI, nil
}

func TestTestKernelIsolated_AgentRooms_Lifecycle_Profiles_AndCrossTablePin(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// Verify EmbeddedMigrations & isolated migrations (conversations + agentrooms).
	if files := EmbeddedMigrations(); len(files) == 0 {
		t.Fatalf("expected embedded migrations for agentrooms")
	}
	if err := conversations.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("conversations.Migrate: %v", err)
	}

	var observedMu sync.Mutex
	var observed []RoomMessage

	mod := NewModule(
		tk.Pool,
		WithConversationRoomBridge(conversations.NewPGRoomBridge(tk.Pool)),
		WithEventBus(tk.EventBus),
		WithMaxImportBytes(64*1024),
		WithMessageObserver(func(_ context.Context, msg RoomMessage) {
			observedMu.Lock()
			observed = append(observed, msg)
			observedMu.Unlock()
		}),
	)
	mod.SetMigrationPool(tk.Pool)

	// Module Init (skip_migrate + real migrate) / Start / Health / Stop / nil guards
	var nilMod *Module
	if err := nilMod.Init(ctx, nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for nil module Init")
	}
	if err := nilMod.Start(ctx); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for nil module Start")
	}
	if err := nilMod.Stop(ctx); err != nil {
		t.Fatalf("expected nil from nil module Stop")
	}
	if nilMod.Service() != nil || nilMod.Health(ctx).Healthy {
		t.Fatalf("expected nil Service and unhealthy status for nil module")
	}

	if err := mod.Init(ctx, map[string]any{"skip_migrate": true}); err != nil {
		t.Fatalf("Init skip_migrate: %v", err)
	}
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("Init migrate: %v", err)
	}
	if st := mod.Health(ctx); !st.Healthy || st.State != "stopped" {
		t.Fatalf("expected healthy stopped before Start, got %+v", st)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("Start: %v", err)
	}
	if st := mod.Health(ctx); !st.Healthy || st.State != "ready" {
		t.Fatalf("expected healthy ready after Start, got %+v", st)
	}
	t.Cleanup(func() { _ = mod.Stop(context.Background()) })

	svc := mod.Service()
	if svc == nil || svc.Orchestrator() == nil {
		t.Fatalf("expected non-nil Service and Orchestrator")
	}
	var nilSvc *Service
	if nilSvc.Orchestrator() != nil || !nilSvc.StopRoom("x").AllStopped {
		t.Fatalf("unexpected nil service behavior")
	}

	// Create normal space + local_only space via TestKernel
	sp := tk.CreateSpace(t, "ar-any", "AR Any Space")
	localSp := tk.CreateSpace(t, "ar-local", "AR Local Only", testkernel.WithSpaceModelPolicy(SpaceModelPolicyLocalOnly))
	orgID := tk.Org.ID

	// Profiles CRUD & validation matrix
	p1, err := svc.CreateProfile(ctx, CreateProfileInput{
		OrgID:        orgID,
		SpaceID:      sp.ID,
		Slug:         "researcher",
		Name:         "Researcher",
		Kind:         AgentKindInternal,
		Engine:       EnginePi,
		ModelAlias:   "default",
		PersonaMD:    "You are a thorough researcher.",
		Capabilities: json.RawMessage(`{"role":"analyst"}`),
		CreatedBy:    tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateProfile p1: %v", err)
	}
	pMod, err := svc.CreateProfile(ctx, CreateProfileInput{
		OrgID:        orgID,
		SpaceID:      sp.ID,
		Slug:         "moderator",
		Name:         "Moderator",
		Kind:         AgentKindInternal,
		Capabilities: json.RawMessage(`{"role":"moderator"}`),
		CreatedBy:    tk.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateProfile pMod: %v", err)
	}
	pExt, err := svc.CreateProfile(ctx, CreateProfileInput{
		OrgID:   orgID,
		SpaceID: sp.ID,
		Slug:    "ext-coder",
		Name:    "External Coder",
		Kind:    AgentKindExternalACP,
		Engine:  EngineACPCodex,
	})
	if err != nil {
		t.Fatalf("CreateProfile pExt: %v", err)
	}

	// local_only space blocks external agent creation
	if _, err := svc.CreateProfile(ctx, CreateProfileInput{
		OrgID:   orgID,
		SpaceID: localSp.ID,
		Slug:    "blocked-ext",
		Name:    "Blocked External",
		Kind:    AgentKindExternalACP,
		Engine:  EngineACPCodex,
	}); !errors.Is(err, ErrExternalAgentBlocked) {
		t.Fatalf("expected ErrExternalAgentBlocked on local_only space, got %v", err)
	}

	// local_only space allows internal agent, then blocks updating it to external!
	pLocal, err := svc.CreateProfile(ctx, CreateProfileInput{
		OrgID:   orgID,
		SpaceID: localSp.ID,
		Slug:    "local-only-ai",
		Name:    "Local AI",
		Kind:    AgentKindInternal,
	})
	if err != nil {
		t.Fatalf("CreateProfile local internal: %v", err)
	}
	extKind := AgentKindExternalMCP
	if _, err := svc.UpdateProfile(ctx, orgID, pLocal.ID, UpdateProfileInput{Kind: &extKind}); !errors.Is(err, ErrExternalAgentBlocked) {
		t.Fatalf("expected ErrExternalAgentBlocked updating local_only profile to external_mcp, got %v", err)
	}

	// GetProfile & GetProfileBySlug (valid + error cases)
	gotID, err := svc.GetProfile(ctx, "", p1.ID)
	if err != nil || gotID.Slug != "researcher" {
		t.Fatalf("GetProfile without orgID failed: %+v err=%v", gotID, err)
	}
	if _, err := svc.GetProfile(ctx, orgID, "bad-uuid"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for GetProfile bad id")
	}
	if _, err := svc.GetProfile(ctx, "bad-org", p1.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for GetProfile bad org")
	}
	if _, err := svc.GetProfile(ctx, orgID, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for GetProfile missing id")
	}

	gotSlug, err := svc.GetProfileBySlug(ctx, orgID, "RESEARCHER")
	if err != nil || gotSlug.ID != p1.ID {
		t.Fatalf("GetProfileBySlug failed: %+v err=%v", gotSlug, err)
	}
	if _, err := svc.GetProfileBySlug(ctx, "bad", "researcher"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for GetProfileBySlug bad org")
	}
	if _, err := svc.GetProfileBySlug(ctx, orgID, "  "); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for GetProfileBySlug empty slug")
	}
	if _, err := svc.GetProfileBySlug(ctx, orgID, "no-such"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for GetProfileBySlug missing")
	}

	// UpdateProfile full field coverage + validation errors
	emptyName := "  "
	if _, err := svc.UpdateProfile(ctx, orgID, p1.ID, UpdateProfileInput{Name: &emptyName}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty name")
	}
	badKind := "bogus"
	if _, err := svc.UpdateProfile(ctx, orgID, p1.ID, UpdateProfileInput{Kind: &badKind}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad kind")
	}
	badEngine := "INVALID ENGINE!"
	if _, err := svc.UpdateProfile(ctx, orgID, p1.ID, UpdateProfileInput{Engine: &badEngine}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad engine")
	}
	badBilling := "free-lunch"
	if _, err := svc.UpdateProfile(ctx, orgID, p1.ID, UpdateProfileInput{BillingMode: &badBilling}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad billing")
	}
	badStatus := "deleted"
	if _, err := svc.UpdateProfile(ctx, orgID, p1.ID, UpdateProfileInput{Status: &badStatus}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad status")
	}
	if _, err := svc.UpdateProfile(ctx, orgID, p1.ID, UpdateProfileInput{NodeSelector: json.RawMessage(`{bad`)}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid node_selector")
	}
	if _, err := svc.UpdateProfile(ctx, orgID, p1.ID, UpdateProfileInput{Capabilities: json.RawMessage(`{bad`)}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid capabilities")
	}
	if _, err := svc.UpdateProfile(ctx, orgID, p1.ID, UpdateProfileInput{ToolScope: json.RawMessage(`{bad`)}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid tool_scope")
	}
	if _, err := svc.UpdateProfile(ctx, orgID, p1.ID, UpdateProfileInput{DefaultPolicy: json.RawMessage(`{bad`)}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid default_policy")
	}
	if _, err := svc.UpdateProfile(ctx, "bad-org", p1.ID, UpdateProfileInput{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad org")
	}
	if _, err := svc.UpdateProfile(ctx, orgID, "bad-id", UpdateProfileInput{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad id")
	}

	newName := "Lead Researcher"
	newAlias := "claude-sonnet"
	newPersona := "Updated persona"
	newAvatar := "avatar://lead"
	newBilling := BillingModeBYOS
	newEngine := EnginePi
	newStatus := ProfileStatusActive
	updP1, err := svc.UpdateProfile(ctx, orgID, p1.ID, UpdateProfileInput{
		Name:          &newName,
		Engine:        &newEngine,
		BillingMode:   &newBilling,
		ModelAlias:    &newAlias,
		PersonaMD:     &newPersona,
		AvatarRef:     &newAvatar,
		NodeSelector:  json.RawMessage(`{"node_slug":"gpu-1"}`),
		Capabilities:  json.RawMessage(`{"role":"analyst"}`),
		ToolScope:     json.RawMessage(`{"allow":["kb.search"]}`),
		DefaultPolicy: json.RawMessage(`{"max_rounds":3}`),
		Status:        &newStatus,
	})
	if err != nil || updP1.Name != newName || updP1.BillingMode != BillingModeBYOS || updP1.ModelAlias != newAlias {
		t.Fatalf("UpdateProfile failed: %+v err=%v", updP1, err)
	}

	// ListProfiles filters & invalid input
	if _, err := svc.ListProfiles(ctx, ListProfilesFilter{OrgID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for ListProfiles bad org")
	}
	if _, err := svc.ListProfiles(ctx, ListProfilesFilter{OrgID: orgID, SpaceID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for ListProfiles bad space")
	}
	listed, err := svc.ListProfiles(ctx, ListProfilesFilter{OrgID: orgID, SpaceID: sp.ID, IncludeOrgWide: true, Kind: AgentKindInternal, Status: ProfileStatusActive})
	if err != nil || len(listed) != 2 {
		t.Fatalf("expected 2 internal active profiles in sp, got %d err=%v", len(listed), err)
	}

	// DisableProfile & DeleteProfile (with & without orgID + errors)
	if _, err := svc.DisableProfile(ctx, "", pExt.ID); err != nil {
		t.Fatalf("DisableProfile without orgID: %v", err)
	}
	if _, err := svc.DisableProfile(ctx, orgID, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for DisableProfile missing")
	}
	if err := svc.DeleteProfile(ctx, "bad", pExt.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for DeleteProfile bad org")
	}
	if err := svc.DeleteProfile(ctx, orgID, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for DeleteProfile bad id")
	}
	if err := svc.DeleteProfile(ctx, orgID, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for DeleteProfile missing")
	}
	if err := svc.DeleteProfile(ctx, orgID, pExt.ID); err != nil {
		t.Fatalf("DeleteProfile pExt: %v", err)
	}
	// Delete without orgID using pLocal after creating a temporary one
	pTmp, _ := svc.CreateProfile(ctx, CreateProfileInput{OrgID: orgID, Slug: "tmp-del", Name: "Tmp", Kind: AgentKindInternal})
	if err := svc.DeleteProfile(ctx, "", pTmp.ID); err != nil {
		t.Fatalf("DeleteProfile without orgID: %v", err)
	}

	// Cross-table behavior pinning: create a real conversation via conversations.PGStore, then drive PGConversationBridge + Service.RunRoomTurn!
	convStore := conversations.NewPGStore(tk.Pool)
	conv, err := convStore.CreateConversation(ctx, conversations.CreateConversationInput{
		OrgID:   orgID,
		SpaceID: sp.ID,
		Kind:    conversations.KindGroup,
		Mode:    ModeModerator,
		Title:   "Multi-Agent Strategy Room",
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}

	// Exercise PGConversationBridge directly (SetMessageObserver, AppendMessage, ListMessages, UpdateLastSeq, error paths)
	pgBridge := NewPGConversationBridge(conversations.NewPGRoomBridge(tk.Pool))
	pgBridge.SetMessageObserver(func(_ context.Context, msg RoomMessage) {
		observedMu.Lock()
		observed = append(observed, msg)
		observedMu.Unlock()
	})
	if _, err := pgBridge.AppendMessage(ctx, AppendRoomMessageInput{ConversationID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for PGConversationBridge.AppendMessage bad id")
	}
	if _, err := pgBridge.AppendMessage(ctx, AppendRoomMessageInput{ConversationID: uuid.NewString(), ContentMD: "x"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for PGConversationBridge.AppendMessage missing conv")
	}
	if _, err := pgBridge.ListMessages(ctx, "bad", 0, 10); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for PGConversationBridge.ListMessages bad id")
	}
	if err := pgBridge.UpdateLastSeq(ctx, "bad", 5); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for PGConversationBridge.UpdateLastSeq bad id")
	}
	if err := pgBridge.UpdateLastSeq(ctx, conv.ID, 0); err != nil {
		t.Fatalf("UpdateLastSeq(0): %v", err)
	}

	// RunRoomTurn auto-resolving OrgID/SpaceID/SpaceModelPolicy/Mode/Agents from PG17 conversations JOIN spaces!
	turnRes, err := svc.RunRoomTurn(ctx, RoomTurnInput{
		ConversationID:        conv.ID,
		TriggerSenderType:     "user",
		TriggerContent:        "Please review our Q4 architecture plan @researcher",
		PersistTriggerMessage: true,
	})
	if err != nil {
		t.Fatalf("Service.RunRoomTurn (PG auto-resolve): %v", err)
	}
	if turnRes.Mode != ModeModerator || len(turnRes.Outputs) == 0 || turnRes.LastSeq < 2 {
		t.Fatalf("unexpected RunRoomTurn result: mode=%s outputs=%d lastSeq=%d", turnRes.Mode, len(turnRes.Outputs), turnRes.LastSeq)
	}
	msgs, err := pgBridge.ListMessages(ctx, conv.ID, 0, 50)
	if err != nil || len(msgs) < 2 {
		t.Fatalf("PGConversationBridge.ListMessages expected >=2, got %d err=%v", len(msgs), err)
	}
	if !svc.StopRoom(conv.ID).AllStopped {
		t.Fatalf("expected StopRoom AllStopped=true")
	}
	observedMu.Lock()
	obsCount := len(observed)
	observedMu.Unlock()
	if obsCount < 2 {
		t.Fatalf("expected MessageObserver to fire on persisted messages, got %d", obsCount)
	}

	// Verify PromoteMessageToKBDefault with SetChunkIndex + KBChunkIndexerFunc + nil indexer no-op
	chunkStore := &stubChunkStore{}
	svc.SetChunkIndex(chunkStore)
	promRes, err := svc.PromoteMessageToKBDefault(ctx, conv.ID, msgs[1].Seq)
	if err != nil || promRes.ChunkID == "" || promRes.SpaceID != sp.ID {
		t.Fatalf("PromoteMessageToKBDefault with ChunkStore failed: %+v err=%v", promRes, err)
	}
	// Custom KBChunkIndexerFunc
	fnRes, err := svc.PromoteMessageToKB(ctx, conv.ID, msgs[1].Seq, KBChunkIndexerFunc(func(_ context.Context, in KBChunkInput) (string, error) {
		return "fn-chunk-1", nil
	}))
	if err != nil || fnRes.ChunkID != "fn-chunk-1" {
		t.Fatalf("PromoteMessageToKB with func failed: %+v err=%v", fnRes, err)
	}
	// Detach chunk index -> no-op returns empty ChunkID cleanly
	svc.SetChunkIndex(nil)
	noopRes, err := svc.PromoteMessageToKBDefault(ctx, conv.ID, msgs[1].Seq)
	if err != nil || noopRes.ChunkID != "" {
		t.Fatalf("expected no-op promote with nil indexer, got %+v err=%v", noopRes, err)
	}

	// Verify PGKBIndexer direct validation errors
	pgIdx := NewPGKBIndexer(tk.Pool)
	if _, err := pgIdx.UpsertChunk(ctx, KBChunkInput{SpaceID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad space_id")
	}
	if _, err := pgIdx.UpsertChunk(ctx, KBChunkInput{SpaceID: sp.ID, SourceURI: "not-a-uri"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad source_uri")
	}
	if cid, err := pgIdx.UpsertChunk(ctx, KBChunkInput{SpaceID: sp.ID, SourceURI: "fdb://space/s/file/a"}); err != nil || cid != "" {
		t.Fatalf("expected empty chunkID when store nil, got %q err=%v", cid, err)
	}

	// Verify ImportHistory max-bytes ceiling + unsupported format + valid import
	if _, err := svc.ImportHistory(ctx, ImportInput{
		OrgID: orgID, SpaceID: sp.ID, SpaceSlug: sp.Slug, OwnerID: tk.Owner.User.ID,
		Format: FormatWhatsAppTXT, RawText: strings.Repeat("a", 70*1024),
	}); !errors.Is(err, ErrImportTooLarge) {
		t.Fatalf("expected ErrImportTooLarge, got %v", err)
	}
	if _, err := svc.ImportHistory(ctx, ImportInput{
		OrgID: orgID, SpaceID: sp.ID, SpaceSlug: sp.Slug, OwnerID: tk.Owner.User.ID,
		Format: "unknown_fmt", RawText: "hello",
	}); !errors.Is(err, ErrUnsupportedFormat) {
		t.Fatalf("expected ErrUnsupportedFormat, got %v", err)
	}

	// Also verify local_only space auto-filters external profiles in RunRoomTurn
	localConv, err := convStore.CreateConversation(ctx, conversations.CreateConversationInput{
		OrgID: orgID, SpaceID: localSp.ID, Kind: conversations.KindGroup, Mode: ModeRoundRobin,
		Title: "Local Room",
	})
	if err != nil {
		t.Fatalf("CreateConversation local: %v", err)
	}
	localTurn, err := svc.RunRoomTurn(ctx, RoomTurnInput{
		ConversationID:        localConv.ID,
		TriggerSenderType:     "user",
		TriggerContent:        "Analyze locally",
		PersistTriggerMessage: true,
	})
	if err != nil || len(localTurn.Outputs) != 1 || localTurn.Outputs[0].AgentID != pLocal.ID {
		t.Fatalf("expected local_only room turn to run only pLocal, got %+v err=%v", localTurn, err)
	}
	_ = pMod
}

func TestOrchestrator_Helpers_AndRealExecutor(t *testing.T) {
	ctx := context.Background()

	// MemoryConversationBridge SetMessageObserver, ListMessages limit/afterSeq, UpdateLastSeq
	mem := NewMemoryConversationBridge()
	var seen int
	mem.SetMessageObserver(func(_ context.Context, _ RoomMessage) { seen++ })
	m1, _ := mem.AppendMessage(ctx, AppendRoomMessageInput{ConversationID: "c1", SenderType: "user", ContentMD: "hi"})
	m2, _ := mem.AppendMessage(ctx, AppendRoomMessageInput{ConversationID: "c1", SenderType: "agent", SenderSlug: "alpha", ContentMD: "r1"})
	_, _ = mem.AppendMessage(ctx, AppendRoomMessageInput{ConversationID: "c1", SenderType: "agent", SenderSlug: "beta", ContentMD: "r2"})
	if seen != 3 || m1.Seq != 1 || m2.Seq != 2 {
		t.Fatalf("unexpected MemoryConversationBridge seq/observer: seen=%d", seen)
	}
	sliced, _ := mem.ListMessages(ctx, "c1", 1, 1)
	if len(sliced) != 1 || sliced[0].Seq != 2 {
		t.Fatalf("expected 1 message after seq 1 with limit 1, got %+v", sliced)
	}
	_ = mem.UpdateLastSeq(ctx, "c1", 10)
	m4, _ := mem.AppendMessage(ctx, AppendRoomMessageInput{ConversationID: "c1", ContentMD: "after jump"})
	if m4.Seq != 11 {
		t.Fatalf("expected seq 11 after UpdateLastSeq(10), got %d", m4.Seq)
	}

	// Orchestrator helper functions
	agents := []AgentProfile{
		{ID: "a1", Slug: "alpha", Name: "Alpha", Capabilities: json.RawMessage(`{"role":"analyst"}`)},
		{ID: "a2", Slug: "beta", Name: "Beta", Capabilities: json.RawMessage(`{"moderator":true}`)},
		{ID: "a3", Slug: "gamma", Name: "Gamma"},
	}
	rot := rotateRoundRobin(agents, []RoomMessage{{SenderType: "agent", SenderSlug: "alpha"}})
	if rot[0].Slug != "beta" || rot[2].Slug != "alpha" {
		t.Fatalf("rotateRoundRobin failed: %+v", rot)
	}
	if len(rotateRoundRobin(agents[:1], nil)) != 1 {
		t.Fatalf("rotateRoundRobin single agent failed")
	}
	pro, con, judge := pickDebateRoles(agents, "")
	if pro == nil || con == nil || judge == nil || judge.Slug != "beta" {
		t.Fatalf("pickDebateRoles with capability moderator failed: pro=%v con=%v judge=%v", pro, con, judge)
	}
	pro2, con2, judge2 := pickDebateRoles([]AgentProfile{{ID: "1", Slug: "p"}, {ID: "2", Slug: "c"}}, "")
	if pro2 == nil || con2 == nil || judge2 != nil {
		t.Fatalf("pickDebateRoles 2 agents failed")
	}
	if p0, c0, j0 := pickDebateRoles(nil, ""); p0 != nil || c0 != nil || j0 != nil {
		t.Fatalf("pickDebateRoles empty failed")
	}
	if hasCapabilityRole(json.RawMessage(`not-json`), "moderator") || !hasCapabilityRole(json.RawMessage(`{"moderator":true}`), "moderator") {
		t.Fatalf("hasCapabilityRole mismatch")
	}
	if isSupportedOrchestrationMode("unknown") {
		t.Fatalf("expected unknown mode unsupported")
	}
	if truncateSingleLine("  hello   world  ", 5) != "hello..." {
		t.Fatalf("truncateSingleLine mismatch: %q", truncateSingleLine("  hello   world  ", 5))
	}
	if countTrailingAgentMessages([]RoomMessage{{SenderType: "user"}, {SenderType: "agent"}, {SenderType: "agent"}}) != 2 {
		t.Fatalf("countTrailingAgentMessages mismatch")
	}

	// RealTurnExecutor full paths
	var nilExec *RealTurnExecutor
	if resp, err := nilExec.ExecuteTurn(ctx, AgentTurnRequest{Agent: agents[0], Prompt: "hi"}); err != nil || resp.ContentMD == "" {
		t.Fatalf("nil RealTurnExecutor should delegate to DeterministicTurnExecutor")
	}
	canceledCtx, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := NewRealTurnExecutor(RealTurnExecutorConfig{}).ExecuteTurn(canceledCtx, AgentTurnRequest{}); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled")
	}

	// Runner fails with non-context error -> falls through to gateway -> succeeds & clamps BYOS cost to 0 + extracts moderator mentions
	exec1 := NewRealTurnExecutor(RealTurnExecutorConfig{
		RunWithRunner: func(_ context.Context, _ AgentTurnRequest, _ string) (AgentTurnResponse, error) {
			return AgentTurnResponse{}, errors.New("runner unavailable")
		},
		CompleteWithGateway: func(_ context.Context, _ AgentTurnRequest, _, _ string) (AgentTurnResponse, error) {
			return AgentTurnResponse{ContentMD: "Let @alpha and @gamma weigh in.", CostCents: 50}, nil
		},
		MaxHistoryMessages: 2,
	})
	resp1, err := exec1.ExecuteTurn(ctx, AgentTurnRequest{
		Agent:    AgentProfile{Slug: "mod", Name: "Mod", BillingMode: BillingModeBYOS, PersonaMD: "Lead"},
		Mode:     ModeModerator,
		StepRole: StepRoleModeratorDispatch,
		Prompt:   "Plan",
		History: []RoomMessage{
			{SenderType: "user", ContentMD: "m1"},
			{SenderType: "agent", SenderSlug: "alpha", ContentMD: "m2"},
			{SenderType: "agent", SenderSlug: "gamma", ContentMD: "m3"},
		},
		PriorOutputs: []AgentOutput{{AgentName: "Alpha", AgentSlug: "alpha", StepRole: StepRoleResponder, ContentMD: "prev"}},
	})
	if err != nil || resp1.CostCents != 0 || len(resp1.AssignedAgents) != 2 {
		t.Fatalf("unexpected RealTurnExecutor response: %+v err=%v", resp1, err)
	}

	// Runner error without gateway + AllowFallback=true vs false
	execFB := NewRealTurnExecutor(RealTurnExecutorConfig{
		RunWithRunner: func(_ context.Context, _ AgentTurnRequest, _ string) (AgentTurnResponse, error) {
			return AgentTurnResponse{}, errors.New("boom")
		},
		AllowFallback: true,
	})
	if r, err := execFB.ExecuteTurn(ctx, AgentTurnRequest{Agent: agents[0], Prompt: "hi"}); err != nil || r.ContentMD == "" {
		t.Fatalf("expected fallback on runner error, got %+v err=%v", r, err)
	}
	execNoFB := NewRealTurnExecutor(RealTurnExecutorConfig{
		CompleteWithGateway: func(_ context.Context, _ AgentTurnRequest, _, _ string) (AgentTurnResponse, error) {
			return AgentTurnResponse{}, errors.New("gw fail")
		},
		AllowFallback: false,
	})
	if _, err := execNoFB.ExecuteTurn(ctx, AgentTurnRequest{Agent: agents[0], Prompt: "hi"}); err == nil {
		t.Fatalf("expected gateway error without fallback")
	}
	execNone := NewRealTurnExecutor(RealTurnExecutorConfig{AllowFallback: false})
	if _, err := execNone.ExecuteTurn(ctx, AgentTurnRequest{Agent: agents[0], Prompt: "hi"}); !errors.Is(err, ErrRunnerNotApplicable) {
		t.Fatalf("expected ErrRunnerNotApplicable when no backend & no fallback, got %v", err)
	}

	// ExtractTargetNodeSlug + BuildAgentSystemPrompt roles
	if ExtractTargetNodeSlug(nil) != "" || ExtractTargetNodeSlug(json.RawMessage(`{bad`)) != "" || ExtractTargetNodeSlug(json.RawMessage(`{"compute_node_slug":"gpu-2"}`)) != "gpu-2" || ExtractTargetNodeSlug(json.RawMessage(`{"other":1}`)) != "" {
		t.Fatalf("ExtractTargetNodeSlug failed")
	}
	for _, role := range []string{StepRoleModeratorDispatch, StepRoleModeratorSynthesis, StepRoleJudge, StepRolePro, StepRoleCon} {
		if sp := BuildAgentSystemPrompt(AgentTurnRequest{Agent: agents[0], StepRole: role}); sp == "" {
			t.Fatalf("empty system prompt for role %s", role)
		}
	}

	// Profile & import utility helpers
	if defaultEngineForKind(AgentKindExternalACP) != EngineACPOpenCode ||
		defaultEngineForKind(AgentKindExternalMCP) != EngineMCP ||
		defaultEngineForKind(AgentKindWebhookBot) != EngineWebhook ||
		defaultEngineForKind(AgentKindInternal) != EnginePi {
		t.Fatalf("defaultEngineForKind mismatch")
	}
	if isValidAgentKind("nope") || isValidBillingMode("nope") || isSupportedImportFormat("nope") {
		t.Fatalf("expected invalid enum checks to be false")
	}
	if NormalizeContactKey("", "Alice@Example.com") == "" {
		t.Fatalf("NormalizeContactKey empty prefix failed")
	}
	if parseFlexibleTimestamp("").IsZero() || parseFlexibleTimestamp("1700000000").Unix() != 1700000000 || parseFlexibleTimestamp("1700000000000").Unix() != 1700000000 || parseFlexibleTimestamp("1700000000.5").Unix() != 1700000000 || parseFlexibleTimestamp("not-a-time").IsZero() {
		t.Fatalf("parseFlexibleTimestamp checks failed")
	}
	if parseSlackTS("").IsZero() || parseSlackTS("not-num").IsZero() || parseSlackTS("1700000000.1234567899").Unix() != 1700000000 {
		t.Fatalf("parseSlackTS checks failed")
	}
	if deterministicMessageID("wa", "th", time.Unix(1700000000, 0), "alice", "hi", 1) == "" {
		t.Fatalf("deterministicMessageID empty")
	}
	if resolveThreadKey("wa", "", "", "   ") == "" {
		t.Fatalf("resolveThreadKey fallback empty")
	}
	if firstNonEmpty("", "  ") != "" {
		t.Fatalf("firstNonEmpty empty failed")
	}
	if jsonAnyString(nil) != "" || jsonAnyString(" a ") != "a" || jsonAnyString(float64(42)) != "42" || jsonAnyString(float64(3.5)) != "3.5" || jsonAnyString(int64(7)) != "7" || jsonAnyString(int(8)) != "8" || jsonAnyString(json.Number("99")) != "99" || jsonAnyString(true) != "true" {
		t.Fatalf("jsonAnyString checks failed")
	}
}
