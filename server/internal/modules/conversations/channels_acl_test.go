package conversations

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

func seedExtraTestUser(t *testing.T, pool *pgxpool.Pool, orgID, prefix string) string {
	t.Helper()
	uid := uuid.NewString()
	uname := fmt.Sprintf("%s-%s", prefix, uid[:8])
	email := uname + "@channels-test.local"
	_, err := pool.Exec(context.Background(), `
		INSERT INTO users (id, org_id, username, email, password_hash, display_name, role, status)
		VALUES ($1::uuid, $2::uuid, $3, $4, 'test-hash', $5, 'member', 'active')
	`, uid, orgID, uname, email, uname)
	if err != nil {
		t.Fatalf("seedExtraTestUser(%s): %v", prefix, err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM users WHERE id = $1::uuid`, uid)
	})
	return uid
}

func cleanupGroup(t *testing.T, pool *pgxpool.Pool, groupID string) {
	t.Helper()
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM conversation_groups WHERE id = $1::uuid`, groupID)
	})
}

func TestChannelMigrationIdempotencyAndDMBackwardCompat_PG17(t *testing.T) {
	pool, orgID, userID, spaceID := openTestPG(t)
	ctx := context.Background()

	// 1. Run Migrate() twice consecutively to prove strict idempotency.
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("first Migrate() failed: %v", err)
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("second Migrate() failed (not idempotent): %v", err)
	}

	// Verify both new tables exist.
	for _, tbl := range []string{"conversation_groups", "conversation_thread_reads"} {
		var reg *string
		if err := pool.QueryRow(ctx, `SELECT to_regclass($1)::text`, "public."+tbl).Scan(&reg); err != nil || reg == nil {
			t.Fatalf("expected table %q to exist after migration, got reg=%v err=%v", tbl, reg, err)
		}
	}

	// Verify all required CHECK constraints exist.
	for _, tc := range []struct {
		table string
		name  string
	}{
		{"conversations", "chk_conversations_posting_policy"},
		{"conversation_participants", "chk_conv_participants_notification_level"},
		{"conversation_messages", "chk_conv_messages_thread_status"},
	} {
		var exists bool
		err := pool.QueryRow(ctx, `
			SELECT EXISTS (
				SELECT 1 FROM pg_constraint
				WHERE conname = $1 AND conrelid = $2::regclass
			)
		`, tc.name, tc.table).Scan(&exists)
		if err != nil || !exists {
			t.Fatalf("expected constraint %s on %s to exist, err=%v", tc.name, tc.table, err)
		}
	}

	// Verify all required partial/GIN indexes exist.
	for _, idx := range []string{
		"idx_conversations_space_channels",
		"idx_conv_participants_user_active",
		"idx_conv_messages_timeline",
		"idx_conv_messages_thread",
		"idx_conv_messages_mentions_gin",
		"idx_agent_runs_thread",
	} {
		var reg *string
		if err := pool.QueryRow(ctx, `SELECT to_regclass($1)::text`, "public."+idx).Scan(&reg); err != nil || reg == nil {
			t.Fatalf("expected index %q to exist, err=%v", idx, err)
		}
	}

	// 2. Verify legacy DM backward compatibility (defaults + message append/read + default internal agent).
	store := NewPGStore(pool)
	dm, err := store.CreateConversation(ctx, CreateConversationInput{
		OrgID:   orgID,
		SpaceID: spaceID,
		OwnerID: userID,
		Title:   "Legacy DM Compat",
	})
	if err != nil {
		t.Fatalf("CreateConversation DM failed: %v", err)
	}
	cleanupConversation(t, pool, dm.ID)

	if dm.Kind != KindDM || dm.Mode != ModeDirect || dm.Visibility != VisibilityPrivate || dm.PostingPolicy != PostingPolicyEveryone {
		t.Fatalf("unexpected DM defaults: kind=%s mode=%s vis=%s posting=%s", dm.Kind, dm.Mode, dm.Visibility, dm.PostingPolicy)
	}
	dmParts, err := store.ListParticipants(ctx, dm.ID)
	if err != nil {
		t.Fatalf("ListParticipants DM: %v", err)
	}
	hasDefaultAgent := false
	for _, p := range dmParts {
		if p.SubjectType == SubjectAgent && p.SubjectID == DefaultInternalAgentID {
			hasDefaultAgent = true
		}
	}
	if !hasDefaultAgent {
		t.Fatalf("expected legacy DM to auto-attach DefaultInternalAgentID, got %+v", dmParts)
	}

	msg, err := store.AppendMessage(ctx, AppendMessageInput{
		ConversationID: dm.ID,
		SenderType:     SenderUser,
		ContentMD:      "Hello DM after 0002 migration",
	})
	if err != nil {
		t.Fatalf("AppendMessage DM: %v", err)
	}
	if msg.Seq != 1 || msg.ThreadStatus != ThreadStatusOpen || msg.ReplyCount != 0 {
		t.Fatalf("unexpected DM message fields: %+v", msg)
	}

	// Re-run Migrate() with live DM data and verify lossless read.
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("third Migrate() with live data failed: %v", err)
	}
	gotDM, err := store.GetConversation(ctx, dm.ID)
	if err != nil || gotDM.Title != "Legacy DM Compat" || gotDM.LastSeq != 1 {
		t.Fatalf("lossless DM read failed: got=%+v err=%v", gotDM, err)
	}

	// 3. Verify channel defaults: mode='mention', skip_default_agent=true, emits conv.channel.created.
	var emittedType, emittedURI string
	var emittedMu sync.Mutex
	svc := NewService(store, nil, nil, nil, WithEventEmitter(func(_ context.Context, eventType, _, _, subjectURI string, _ any) {
		emittedMu.Lock()
		emittedType = eventType
		emittedURI = subjectURI
		emittedMu.Unlock()
	}))
	ch, err := svc.CreateConversation(ctx, CreateConversationInput{
		OrgID:      orgID,
		SpaceID:    spaceID,
		OwnerID:    userID,
		Title:      "Engineering General",
		Kind:       KindChannel,
		Visibility: VisibilitySpace,
		Topic:      "Architecture & releases",
		Icon:       "hash",
	})
	if err != nil {
		t.Fatalf("CreateConversation channel failed: %v", err)
	}
	cleanupConversation(t, pool, ch.ID)

	if ch.Mode != ModeMention {
		t.Fatalf("channel default mode = %q, want %q", ch.Mode, ModeMention)
	}
	chParts, err := store.ListParticipants(ctx, ch.ID)
	if err != nil {
		t.Fatalf("ListParticipants channel: %v", err)
	}
	for _, p := range chParts {
		if p.SubjectType == SubjectAgent && p.SubjectID == DefaultInternalAgentID {
			t.Fatalf("channel must default to skip_default_agent=true (no DefaultInternalAgentID), got %+v", chParts)
		}
	}
	emittedMu.Lock()
	gotType, gotURI := emittedType, emittedURI
	emittedMu.Unlock()
	if gotType != EventDomainChannelCreated || gotURI == "" {
		t.Fatalf("expected emitted event %q with subject URI, got type=%q uri=%q", EventDomainChannelCreated, gotType, gotURI)
	}

	// 4. Verify explicit IncludeDefaultAgent=true attaches DefaultInternalAgentID on kind='channel'.
	chWithAgent, err := store.CreateConversation(ctx, CreateConversationInput{
		OrgID:               orgID,
		SpaceID:             spaceID,
		OwnerID:             userID,
		Title:               "Channel With Explicit Default Agent",
		Kind:                KindChannel,
		Visibility:          VisibilitySpace,
		IncludeDefaultAgent: true,
	})
	if err != nil {
		t.Fatalf("CreateConversation channel IncludeDefaultAgent=true: %v", err)
	}
	cleanupConversation(t, pool, chWithAgent.ID)
	withAgentParts, err := store.ListParticipants(ctx, chWithAgent.ID)
	if err != nil {
		t.Fatalf("ListParticipants channel with agent: %v", err)
	}
	foundDefault := false
	for _, p := range withAgentParts {
		if p.SubjectType == SubjectAgent && p.SubjectID == DefaultInternalAgentID {
			foundDefault = true
		}
	}
	if !foundDefault {
		t.Fatalf("expected DefaultInternalAgentID attached when IncludeDefaultAgent=true, got %+v", withAgentParts)
	}

	// 5. Verify cross-org CreateConversation fails closed with ErrNotFound for both space_id and space_slug.
	fakeOrgID := uuid.NewString()
	if _, err := store.CreateConversation(ctx, CreateConversationInput{
		OrgID:   fakeOrgID,
		SpaceID: spaceID,
		Title:   "Cross-Org SpaceID Attack",
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-org CreateConversation by space_id expected ErrNotFound, got %v", err)
	}
	if _, err := store.CreateConversation(ctx, CreateConversationInput{
		OrgID:     fakeOrgID,
		SpaceSlug: "org-all",
		Title:     "Cross-Org SpaceSlug Attack",
	}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("cross-org CreateConversation by space_slug expected ErrNotFound, got %v", err)
	}
}

func TestChannelGroups_Participants_AndStoreACL_PG17(t *testing.T) {
	pool, orgID, ownerID, spaceID := openTestPG(t)
	ctx := context.Background()
	store := NewPGStore(pool)

	bobID := seedExtraTestUser(t, pool, orgID, "bob")
	carolID := seedExtraTestUser(t, pool, orgID, "carol")

	// 1. Channel groups CRUD + ordering.
	g1, err := store.CreateConversationGroup(ctx, CreateConversationGroupInput{
		OrgID:     orgID,
		SpaceID:   spaceID,
		Name:      "Engineering",
		SortOrder: 20,
	})
	if err != nil {
		t.Fatalf("CreateConversationGroup g1: %v", err)
	}
	cleanupGroup(t, pool, g1.ID)

	g2, err := store.CreateConversationGroup(ctx, CreateConversationGroupInput{
		OrgID:            orgID,
		SpaceID:          spaceID,
		Slug:             "ops-alerts-" + uuid.NewString()[:6],
		Name:             "Ops Alerts",
		SortOrder:        10,
		CollapsedDefault: true,
	})
	if err != nil {
		t.Fatalf("CreateConversationGroup g2: %v", err)
	}
	cleanupGroup(t, pool, g2.ID)

	groups, err := store.ListConversationGroups(ctx, orgID, spaceID)
	if err != nil {
		t.Fatalf("ListConversationGroups: %v", err)
	}
	idx1, idx2 := -1, -1
	for i, g := range groups {
		if g.ID == g1.ID {
			idx1 = i
		}
		if g.ID == g2.ID {
			idx2 = i
		}
	}
	if idx2 < 0 || idx1 < 0 || idx2 >= idx1 {
		t.Fatalf("expected g2 (sort_order=10) before g1 (sort_order=20), got idx2=%d idx1=%d", idx2, idx1)
	}

	// Update group
	newOrder := 5
	newName := "Core Engineering"
	g1Upd, err := store.UpdateConversationGroup(ctx, g1.ID, UpdateConversationGroupInput{
		Name:      &newName,
		SortOrder: &newOrder,
	})
	if err != nil || g1Upd.Name != newName || g1Upd.SortOrder != 5 {
		t.Fatalf("UpdateConversationGroup failed: got=%+v err=%v", g1Upd, err)
	}

	// 2. Private channel with group_id + initial member carol; bob is NOT a member.
	privCh, err := store.CreateConversation(ctx, CreateConversationInput{
		OrgID:            orgID,
		SpaceID:          spaceID,
		GroupID:          g1.ID,
		OwnerID:          ownerID,
		Title:            "Secret Roadmap",
		Kind:             KindChannel,
		Visibility:       VisibilityPrivate,
		PostingPolicy:    PostingPolicyModeratorsOnly,
		InitialMemberIDs: []string{carolID},
	})
	if err != nil {
		t.Fatalf("CreateConversation private channel: %v", err)
	}
	cleanupConversation(t, pool, privCh.ID)

	// Deleting g1 sets conversations.group_id to NULL (ON DELETE SET NULL).
	if err := store.DeleteConversationGroup(ctx, g1.ID); err != nil {
		t.Fatalf("DeleteConversationGroup: %v", err)
	}
	refetched, err := store.GetConversation(ctx, privCh.ID)
	if err != nil || refetched.GroupID != "" {
		t.Fatalf("expected group_id cleared after group delete, got %q err=%v", refetched.GroupID, err)
	}

	// 3. Store-level Fail-Closed Private ACL in ListConversations.
	bobList, err := store.ListConversations(ctx, ListConversationsFilter{
		OrgID:             orgID,
		SpaceID:           spaceID,
		ViewerUserID:      bobID,
		EnforcePrivateACL: true,
	})
	if err != nil {
		t.Fatalf("ListConversations(bob): %v", err)
	}
	for _, c := range bobList {
		if c.ID == privCh.ID {
			t.Fatalf("ACL VIOLATION: non-member bob saw private channel %s", privCh.ID)
		}
	}

	carolList, err := store.ListConversations(ctx, ListConversationsFilter{
		OrgID:             orgID,
		SpaceID:           spaceID,
		ViewerUserID:      carolID,
		EnforcePrivateACL: true,
	})
	if err != nil {
		t.Fatalf("ListConversations(carol): %v", err)
	}
	foundCarol := false
	for _, c := range carolList {
		if c.ID == privCh.ID {
			foundCarol = true
			if c.MyRole != ParticipantRoleMember || c.MemberCount != 2 {
				t.Fatalf("unexpected carol metadata: my_role=%q member_count=%d", c.MyRole, c.MemberCount)
			}
		}
	}
	if !foundCarol {
		t.Fatalf("expected member carol to see private channel %s", privCh.ID)
	}

	// Carol leaves -> immediately invisible in ListConversations.
	if err := store.LeaveConversation(ctx, privCh.ID, carolID); err != nil {
		t.Fatalf("LeaveConversation: %v", err)
	}
	carolAfterLeave, err := store.ListConversations(ctx, ListConversationsFilter{
		OrgID:             orgID,
		SpaceID:           spaceID,
		ViewerUserID:      carolID,
		EnforcePrivateACL: true,
	})
	if err != nil {
		t.Fatalf("ListConversations(carol after leave): %v", err)
	}
	for _, c := range carolAfterLeave {
		if c.ID == privCh.ID {
			t.Fatalf("ACL VIOLATION: departed member carol still saw private channel %s", privCh.ID)
		}
	}

	// PreserveElevatedRole on re-join preserves owner role.
	ownerPart, err := store.UpsertParticipant(ctx, UpsertParticipantInput{
		ConversationID:       privCh.ID,
		SubjectType:          SubjectUser,
		SubjectID:            ownerID,
		Role:                 ParticipantRoleMember,
		PreserveElevatedRole: true,
	})
	if err != nil {
		t.Fatalf("UpsertParticipant preserve elevated role: %v", err)
	}
	if ownerPart.Role != ParticipantRoleOwner {
		t.Fatalf("expected owner role preserved on self-join, got %q", ownerPart.Role)
	}

	// Archive / Unarchive status transitions set/clear archived_at.
	archStatus := StatusArchived
	archived, err := store.UpdateConversation(ctx, privCh.ID, UpdateConversationInput{Status: &archStatus})
	if err != nil || archived.Status != StatusArchived || archived.ArchivedAt == nil {
		t.Fatalf("expected archived_at set on archive, got status=%q archived_at=%v err=%v", archived.Status, archived.ArchivedAt, err)
	}
	actStatus := StatusActive
	unarchived, err := store.UpdateConversation(ctx, privCh.ID, UpdateConversationInput{Status: &actStatus})
	if err != nil || unarchived.Status != StatusActive || unarchived.ArchivedAt != nil {
		t.Fatalf("expected archived_at cleared on unarchive, got status=%q archived_at=%v err=%v", unarchived.Status, unarchived.ArchivedAt, err)
	}
}

func TestChannelReadCursor_ConcurrentMonotonicAndUnreadSummary_PG17(t *testing.T) {
	pool, orgID, aliceID, spaceID := openTestPG(t)
	ctx := context.Background()
	store := NewPGStore(pool)

	bobID := seedExtraTestUser(t, pool, orgID, "reader-bob")

	ch, err := store.CreateConversation(ctx, CreateConversationInput{
		OrgID:            orgID,
		SpaceID:          spaceID,
		OwnerID:          aliceID,
		Title:            "Concurrent Read Cursor Channel",
		Kind:             KindChannel,
		Visibility:       VisibilitySpace,
		InitialMemberIDs: []string{bobID},
	})
	if err != nil {
		t.Fatalf("CreateConversation: %v", err)
	}
	cleanupConversation(t, pool, ch.ID)

	// Also create a private channel for alice ONLY to verify bob's unread summary excludes it.
	secretCh, err := store.CreateConversation(ctx, CreateConversationInput{
		OrgID:      orgID,
		SpaceID:    spaceID,
		OwnerID:    aliceID,
		Title:      "Alice Secret Channel",
		Kind:       KindChannel,
		Visibility: VisibilityPrivate,
	})
	if err != nil {
		t.Fatalf("CreateConversation secret: %v", err)
	}
	cleanupConversation(t, pool, secretCh.ID)
	if _, err := store.AppendMessage(ctx, AppendMessageInput{
		ConversationID: secretCh.ID,
		SenderType:     SenderUser,
		ContentMD:      "Top secret mentioning bob",
		Mentions:       []string{bobID},
	}); err != nil {
		t.Fatalf("AppendMessage secret: %v", err)
	}

	// Lookup alice's participant ID.
	alicePart, err := store.GetParticipantBySubject(ctx, ch.ID, SubjectUser, aliceID)
	if err != nil {
		t.Fatalf("GetParticipantBySubject alice: %v", err)
	}

	// Append 12 messages from alice; 3 of them mention bob (seqs 2, 7, 11).
	mentionSeqs := map[int]bool{2: true, 7: true, 11: true}
	for i := 1; i <= 12; i++ {
		var mentions []string
		if mentionSeqs[i] {
			mentions = []string{bobID}
		}
		if _, err := store.AppendMessage(ctx, AppendMessageInput{
			ConversationID:      ch.ID,
			SenderParticipantID: alicePart.ID,
			SenderType:          SenderUser,
			ContentMD:           fmt.Sprintf("Channel message #%d", i),
			Mentions:            mentions,
		}); err != nil {
			t.Fatalf("AppendMessage #%d: %v", i, err)
		}
	}

	// Before bob reads anything: bob should see 12 unread, 3 unread_mentions, and NEVER see secretCh.
	sumBefore, err := store.GetUnreadSummary(ctx, UnreadSummaryFilter{
		OrgID:             orgID,
		SpaceID:           spaceID,
		ViewerUserID:      bobID,
		EnforcePrivateACL: true,
	})
	if err != nil {
		t.Fatalf("GetUnreadSummary before: %v", err)
	}
	var foundCh *ConversationUnreadItem
	for i := range sumBefore.Items {
		item := &sumBefore.Items[i]
		if item.ConversationID == secretCh.ID {
			t.Fatalf("ACL VIOLATION: bob's unread-summary leaked private channel %s", secretCh.ID)
		}
		if item.ConversationID == ch.ID {
			foundCh = item
		}
	}
	if foundCh == nil {
		t.Fatalf("expected channel %s in bob's unread summary", ch.ID)
	}
	if foundCh.UnreadCount != 12 || foundCh.UnreadMentionsCount != 3 {
		t.Fatalf("expected unread=12 mentions=3, got unread=%d mentions=%d", foundCh.UnreadCount, foundCh.UnreadMentionsCount)
	}

	// 10 concurrent goroutines calling MarkConversationRead out of order (including 5, 12, 8, 3).
	seqs := []int64{5, 12, 8, 3, 1, 10, 7, 12, 4, 9}
	start := make(chan struct{})
	var wg sync.WaitGroup
	errCh := make(chan error, len(seqs))
	for _, seq := range seqs {
		wg.Add(1)
		go func(s int64) {
			defer wg.Done()
			<-start
			if _, rErr := store.MarkConversationRead(ctx, ch.ID, bobID, s); rErr != nil {
				errCh <- rErr
			}
		}(seq)
	}
	close(start)
	wg.Wait()
	close(errCh)
	for rErr := range errCh {
		t.Fatalf("concurrent MarkConversationRead failed: %v", rErr)
	}

	// Verify final converged cursor is strictly 12.
	bobPart, err := store.GetParticipantBySubject(ctx, ch.ID, SubjectUser, bobID)
	if err != nil {
		t.Fatalf("GetParticipantBySubject bob: %v", err)
	}
	if bobPart.LastReadSeq != 12 || bobPart.LastReadAt == nil {
		t.Fatalf("expected converged last_read_seq=12 with last_read_at, got seq=%d at=%v", bobPart.LastReadSeq, bobPart.LastReadAt)
	}

	// Regressive call with seq=3 MUST NOT move cursor backward.
	regRes, err := store.MarkConversationRead(ctx, ch.ID, bobID, 3)
	if err != nil {
		t.Fatalf("regressive MarkConversationRead: %v", err)
	}
	if regRes.LastReadSeq != 12 {
		t.Fatalf("cursor regressed: got %d, want 12", regRes.LastReadSeq)
	}

	// Unread summary for bob on ch must now be 0 unread, 0 mentions.
	sumAfter, err := store.GetUnreadSummary(ctx, UnreadSummaryFilter{
		OrgID:             orgID,
		SpaceID:           spaceID,
		ViewerUserID:      bobID,
		EnforcePrivateACL: true,
	})
	if err != nil {
		t.Fatalf("GetUnreadSummary after: %v", err)
	}
	for _, item := range sumAfter.Items {
		if item.ConversationID == ch.ID {
			if item.UnreadCount != 0 || item.UnreadMentionsCount != 0 || item.LastReadSeq != 12 {
				t.Fatalf("expected 0 unread & last_read_seq=12 after read, got %+v", item)
			}
		}
	}

	// Append 2 more messages (seq 13 normal, seq 14 mentioning bob) -> unread=2, mentions=1.
	_, _ = store.AppendMessage(ctx, AppendMessageInput{
		ConversationID:      ch.ID,
		SenderParticipantID: alicePart.ID,
		SenderType:          SenderUser,
		ContentMD:           "Follow up #13",
	})
	_, _ = store.AppendMessage(ctx, AppendMessageInput{
		ConversationID:      ch.ID,
		SenderParticipantID: alicePart.ID,
		SenderType:          SenderUser,
		ContentMD:           "Ping @bob #14",
		Mentions:            []string{bobID},
	})
	enriched, err := store.EnrichConversationForViewer(ctx, ch, bobID)
	if err != nil {
		t.Fatalf("EnrichConversationForViewer: %v", err)
	}
	if enriched.UnreadCount != 2 || enriched.UnreadMentionsCount != 1 {
		t.Fatalf("expected enriched unread=2 mentions=1, got unread=%d mentions=%d", enriched.UnreadCount, enriched.UnreadMentionsCount)
	}

	// Verify JSON serialization carries expected fields cleanly.
	raw, err := json.Marshal(enriched)
	if err != nil {
		t.Fatalf("marshal enriched conv: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal enriched conv: %v", err)
	}
	if decoded["unread_count"] != float64(2) || decoded["unread_mentions_count"] != float64(1) {
		t.Fatalf("unexpected JSON unread fields: %s", raw)
	}
	if errors.Is(err, ErrNotFound) {
		t.Fatalf("unreachable sentinel check")
	}
}
