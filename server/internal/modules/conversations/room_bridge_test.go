package conversations

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
)

func TestPGRoomBridge_MarkMessagePromoted_CrossConversationIsolation(t *testing.T) {
	pool, orgID, userID, spaceID := openTestPG(t)
	ctx := context.Background()
	bridge := NewPGRoomBridge(pool)

	// Nil / invalid argument guards.
	if err := (*PGRoomBridge)(nil).MarkMessagePromoted(ctx, uuid.NewString(), 1); !errors.Is(err, contracts.ErrRoomConversationInvalid) {
		t.Fatalf("nil bridge: want ErrRoomConversationInvalid, got %v", err)
	}
	if err := bridge.MarkMessagePromoted(ctx, "not-a-uuid", 1); !errors.Is(err, contracts.ErrRoomConversationInvalid) {
		t.Fatalf("invalid uuid: want ErrRoomConversationInvalid, got %v", err)
	}

	var convA, convB string
	slugA := "promo-a-" + uuid.NewString()[:8]
	slugB := "promo-b-" + uuid.NewString()[:8]
	if err := pool.QueryRow(ctx, `
		INSERT INTO conversations (org_id, space_id, origin, slug, title, kind, mode, visibility, status, owner_id)
		VALUES ($1::uuid, $2::uuid, 'native', $3, 'Promo Conv A', 'channel', 'direct', 'space', 'active', $4::uuid)
		RETURNING id::text
	`, orgID, spaceID, slugA, userID).Scan(&convA); err != nil {
		t.Fatalf("insert convA: %v", err)
	}
	cleanupConversation(t, pool, convA)

	if err := pool.QueryRow(ctx, `
		INSERT INTO conversations (org_id, space_id, origin, slug, title, kind, mode, visibility, status, owner_id)
		VALUES ($1::uuid, $2::uuid, 'native', $3, 'Promo Conv B', 'channel', 'direct', 'space', 'active', $4::uuid)
		RETURNING id::text
	`, orgID, spaceID, slugB, userID).Scan(&convB); err != nil {
		t.Fatalf("insert convB: %v", err)
	}
	cleanupConversation(t, pool, convB)

	msgB, err := bridge.AppendRoomMessage(ctx, contracts.AppendRoomBridgeMessageInput{
		ConversationID: convB,
		SenderType:     SenderUser,
		ContentMD:      "Confidential message in conversation B",
	})
	if err != nil {
		t.Fatalf("AppendRoomMessage(convB): %v", err)
	}

	// Cross-conversation promote (convA, msgB.ID) MUST fail with ErrRoomConversationNotFound
	// and leave BOTH conversation_messages.pinned and conversations.pinned_message_ids untouched.
	err = bridge.MarkMessagePromoted(ctx, convA, msgB.ID)
	if !errors.Is(err, contracts.ErrRoomConversationNotFound) {
		t.Fatalf("cross-conversation MarkMessagePromoted: want ErrRoomConversationNotFound, got %v", err)
	}

	var pinned bool
	if err := pool.QueryRow(ctx, `SELECT pinned FROM conversation_messages WHERE id = $1`, msgB.ID).Scan(&pinned); err != nil {
		t.Fatalf("query msgB pinned: %v", err)
	}
	if pinned {
		t.Fatalf("cross-conversation promote mutated msgB.pinned to true")
	}

	var pinnedA, pinnedB []int64
	if err := pool.QueryRow(ctx, `SELECT COALESCE(pinned_message_ids, '{}') FROM conversations WHERE id = $1::uuid`, convA).Scan(&pinnedA); err != nil {
		t.Fatalf("query convA pinned_message_ids: %v", err)
	}
	if len(pinnedA) != 0 {
		t.Fatalf("cross-conversation promote mutated convA.pinned_message_ids: %v", pinnedA)
	}
	if err := pool.QueryRow(ctx, `SELECT COALESCE(pinned_message_ids, '{}') FROM conversations WHERE id = $1::uuid`, convB).Scan(&pinnedB); err != nil {
		t.Fatalf("query convB pinned_message_ids: %v", err)
	}
	if len(pinnedB) != 0 {
		t.Fatalf("cross-conversation promote mutated convB.pinned_message_ids: %v", pinnedB)
	}

	// Valid same-conversation promote succeeds and is idempotent.
	if err := bridge.MarkMessagePromoted(ctx, convB, msgB.ID); err != nil {
		t.Fatalf("same-conversation MarkMessagePromoted #1: %v", err)
	}
	if err := bridge.MarkMessagePromoted(ctx, convB, msgB.ID); err != nil {
		t.Fatalf("same-conversation MarkMessagePromoted #2 (idempotent): %v", err)
	}

	if err := pool.QueryRow(ctx, `SELECT pinned FROM conversation_messages WHERE id = $1`, msgB.ID).Scan(&pinned); err != nil {
		t.Fatalf("query msgB pinned after valid promote: %v", err)
	}
	if !pinned {
		t.Fatalf("expected msgB.pinned=true after same-conversation promote")
	}
	if err := pool.QueryRow(ctx, `SELECT COALESCE(pinned_message_ids, '{}') FROM conversations WHERE id = $1::uuid`, convB).Scan(&pinnedB); err != nil {
		t.Fatalf("query convB pinned_message_ids after valid promote: %v", err)
	}
	if len(pinnedB) != 1 || pinnedB[0] != msgB.ID {
		t.Fatalf("expected convB.pinned_message_ids=[%d], got %v", msgB.ID, pinnedB)
	}
}
