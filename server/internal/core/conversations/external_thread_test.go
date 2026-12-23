package conversations

import (
	"context"
	"sync"
	"testing"

	"github.com/google/uuid"
)

func TestPG17_EnsureExternalThreadConversation_IdempotentAndConcurrent(t *testing.T) {
	pool, orgID, _, spaceID := openTestPG(t)
	ctx := context.Background()

	store := NewPGStore(pool)
	svc := NewService(store, NewHub(0), nil, nil)

	threadKey := "slack:C-E2E:" + uuid.NewString()[:8]
	in := CreateConversationInput{
		OrgID:             orgID,
		SpaceID:           spaceID,
		Origin:            OriginChannel,
		SourceDriver:      "slack",
		ExternalThreadKey: threadKey,
		ContactKey:        "U-E2E-1",
		Title:             "Slack E2E Thread",
		Kind:              KindChannel,
		Mode:              ModeDirect,
	}

	first, err := svc.EnsureExternalThreadConversation(ctx, in)
	if err != nil {
		t.Fatalf("first EnsureExternalThreadConversation: %v", err)
	}
	cleanupConversation(t, pool, first.ID)

	// Second sequential call must reuse the exact same conversation without ErrConflict.
	second, err := svc.EnsureExternalThreadConversation(ctx, in)
	if err != nil {
		t.Fatalf("second EnsureExternalThreadConversation: %v", err)
	}
	if second.ID != first.ID {
		t.Fatalf("expected reused conversation ID %s, got %s", first.ID, second.ID)
	}

	// Concurrent callers racing on a brand-new external thread must all converge on one conversation ID.
	raceKey := "telegram:chat-race:" + uuid.NewString()[:8]
	raceIn := in
	raceIn.SourceDriver = "telegram"
	raceIn.ExternalThreadKey = raceKey

	const workers = 6
	var (
		wg  sync.WaitGroup
		mu  sync.Mutex
		ids = make([]string, 0, workers)
	)
	errCh := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			c, cErr := svc.EnsureExternalThreadConversation(ctx, raceIn)
			if cErr != nil {
				errCh <- cErr
				return
			}
			mu.Lock()
			ids = append(ids, c.ID)
			mu.Unlock()
		}()
	}
	wg.Wait()
	close(errCh)
	for cErr := range errCh {
		t.Fatalf("concurrent EnsureExternalThreadConversation failed: %v", cErr)
	}
	if len(ids) != workers {
		t.Fatalf("expected %d results, got %d", workers, len(ids))
	}
	cleanupConversation(t, pool, ids[0])
	for i := 1; i < len(ids); i++ {
		if ids[i] != ids[0] {
			t.Fatalf("concurrent EnsureExternalThreadConversation diverged: ids=%v", ids)
		}
	}
}
