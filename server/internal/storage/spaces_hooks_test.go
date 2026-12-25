package storage

import (
	"context"
	"errors"
	"reflect"
	"sync"
	"testing"

	"github.com/google/uuid"

	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func newMockSpaceStore(existingSpaces map[string]bool, hasPlaceholder bool) (*PostgresStore, *[]string, *bool) {
	s := NewPostgresStore(nil)

	var deletedSpaces []string
	placeholderDeleted := false

	s.spaceExistsFn = func(_ context.Context, spaceID, orgID string) (bool, error) {
		return existingSpaces[orgID+":"+spaceID], nil
	}
	s.deleteSpaceRowFn = func(_ context.Context, spaceID, orgID string) error {
		key := orgID + ":" + spaceID
		if !existingSpaces[key] {
			return ErrNotFound
		}
		delete(existingSpaces, key)
		deletedSpaces = append(deletedSpaces, spaceID)
		return nil
	}
	s.reconcileRowFn = func(_ context.Context, _ string, _ string) (bool, error) {
		return hasPlaceholder && !placeholderDeleted, nil
	}
	s.reconcileDelFn = func(_ context.Context, _ string, _ string) error {
		placeholderDeleted = true
		return nil
	}
	return s, &deletedSpaces, &placeholderDeleted
}

func TestSpaceHooks_BareKernelZeroHooks(t *testing.T) {
	ctx := context.Background()
	orgID := uuid.NewString()
	spaceID := uuid.NewString()
	spaces := map[string]bool{
		orgID + ":" + spaceID: true,
	}
	store, deleted, placeholderDeleted := newMockSpaceStore(spaces, true)

	// (a) 0 hooks: DeleteSpace succeeds against core spaces table alone.
	if err := store.DeleteSpace(ctx, spaceID, orgID); err != nil {
		t.Fatalf("bare kernel DeleteSpace failed: %v", err)
	}
	if !reflect.DeepEqual(*deleted, []string{spaceID}) {
		t.Fatalf("expected deleted=[%s], got %v", spaceID, *deleted)
	}
	// Deleting again returns ErrNotFound cleanly.
	if err := store.DeleteSpace(ctx, spaceID, orgID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on second delete, got %v", err)
	}

	// (b) 0 hooks: ReconcilePlaceholderPersonalSpace deletes placeholder cleanly.
	store.ReconcilePlaceholderPersonalSpace(ctx, orgID)
	if !*placeholderDeleted {
		t.Fatalf("expected bare kernel ReconcilePlaceholderPersonalSpace to delete placeholder")
	}
}

func TestSpaceHooks_InvocationOrderAndBlockingGuards(t *testing.T) {
	ctx := context.Background()
	orgID := uuid.NewString()
	spaceID := uuid.NewString()

	t.Run("reconcile guards run in registration order and block when in use", func(t *testing.T) {
		store, _, placeholderDeleted := newMockSpaceStore(map[string]bool{}, true)
		var order []string

		store.RegisterSpaceInUseGuard("kb", func(_ context.Context, sid string) (bool, error) {
			if sid != PlaceholderPersonalSpaceID {
				t.Errorf("unexpected spaceID %q, want %q", sid, PlaceholderPersonalSpaceID)
			}
			order = append(order, "kb")
			return false, nil
		})
		store.RegisterSpaceInUseGuard("conversations", func(_ context.Context, _ string) (bool, error) {
			order = append(order, "conversations")
			return true, nil
		})
		store.RegisterSpaceInUseGuard("tables", func(_ context.Context, _ string) (bool, error) {
			order = append(order, "tables")
			return false, nil
		})

		store.ReconcilePlaceholderPersonalSpace(ctx, orgID)
		if *placeholderDeleted {
			t.Fatalf("expected in-use guard to block placeholder personal space deletion")
		}
		wantOrder := []string{"kb", "conversations"}
		if !reflect.DeepEqual(order, wantOrder) {
			t.Fatalf("guard invocation order = %v, want %v (short-circuit on inUse=true)", order, wantOrder)
		}
	})

	t.Run("reconcile guard error fails safe without deleting", func(t *testing.T) {
		store, _, placeholderDeleted := newMockSpaceStore(map[string]bool{}, true)
		var secondCalled bool

		store.RegisterSpaceInUseGuard("projects", func(_ context.Context, _ string) (bool, error) {
			return false, errors.New("db timeout")
		})
		store.RegisterSpaceInUseGuard("meetings", func(_ context.Context, _ string) (bool, error) {
			secondCalled = true
			return false, nil
		})

		store.ReconcilePlaceholderPersonalSpace(ctx, orgID)
		if *placeholderDeleted {
			t.Fatalf("expected guard error to fail safe and preserve placeholder space")
		}
		if secondCalled {
			t.Fatalf("expected subsequent guard not to run after earlier guard error")
		}
	})

	t.Run("reconcile succeeds in FIFO order when all guards report not in use", func(t *testing.T) {
		store, _, placeholderDeleted := newMockSpaceStore(map[string]bool{}, true)
		var order []string

		for _, name := range []string{"kb", "conversations", "tables", "projects"} {
			n := name
			store.RegisterSpaceInUseGuard(n, func(_ context.Context, _ string) (bool, error) {
				order = append(order, n)
				return false, nil
			})
		}
		store.ReconcilePlaceholderPersonalSpace(ctx, orgID)
		if !*placeholderDeleted {
			t.Fatalf("expected placeholder space to be deleted when all guards return false")
		}
		want := []string{"kb", "conversations", "tables", "projects"}
		if !reflect.DeepEqual(order, want) {
			t.Fatalf("guard order = %v, want %v", order, want)
		}
	})

	t.Run("reconcile skips guards when placeholder space does not exist", func(t *testing.T) {
		store, _, _ := newMockSpaceStore(map[string]bool{}, false)
		called := false
		store.RegisterSpaceInUseGuard("kb", func(_ context.Context, _ string) (bool, error) {
			called = true
			return false, nil
		})
		store.ReconcilePlaceholderPersonalSpace(ctx, orgID)
		if called {
			t.Fatalf("expected guards not to be invoked when placeholder space is absent")
		}
	})

	t.Run("delete hooks run in FIFO order and veto aborts deletion", func(t *testing.T) {
		spaces := map[string]bool{orgID + ":" + spaceID: true}
		store, deleted, _ := newMockSpaceStore(spaces, false)
		var order []string
		errVeto := errors.New("active lock")

		store.RegisterSpaceDeleteHook("first", func(_ context.Context, sid, oid string) error {
			if sid != spaceID || oid != orgID {
				t.Errorf("unexpected args (%q, %q)", sid, oid)
			}
			order = append(order, "first")
			return nil
		})
		store.RegisterSpaceDeleteHook("second", func(_ context.Context, _, _ string) error {
			order = append(order, "second")
			return errVeto
		})
		store.RegisterSpaceDeleteHook("third", func(_ context.Context, _, _ string) error {
			order = append(order, "third")
			return nil
		})

		err := store.DeleteSpace(ctx, spaceID, orgID)
		if !errors.Is(err, errVeto) {
			t.Fatalf("expected veto error %v, got %v", errVeto, err)
		}
		if len(*deleted) != 0 {
			t.Fatalf("expected spaces row NOT to be deleted after hook veto, got deleted=%v", *deleted)
		}
		if !reflect.DeepEqual(order, []string{"first", "second"}) {
			t.Fatalf("delete hook order = %v, want [first second]", order)
		}
	})

	t.Run("delete validators run before destructive hooks and prevent partial deletion", func(t *testing.T) {
		spaces := map[string]bool{orgID + ":" + spaceID: true}
		store, deleted, _ := newMockSpaceStore(spaces, false)
		var order []string
		errBlocked := errors.New("policy veto")

		store.RegisterSpaceDeleteHook("destructive-cleanup", func(_ context.Context, _, _ string) error {
			order = append(order, "hook")
			return nil
		})
		unsubV1 := store.RegisterSpaceDeleteValidator("v1-pass", func(_ context.Context, _, _ string) error {
			order = append(order, "v1")
			return nil
		})
		unsubV2 := store.RegisterSpaceDeleteValidator("v2-veto", func(_ context.Context, _, _ string) error {
			order = append(order, "v2")
			return errBlocked
		})
		defer unsubV1()

		if !reflect.DeepEqual(store.RegisteredSpaceDeleteValidators(), []string{"v1-pass", "v2-veto"}) {
			t.Fatalf("unexpected validators: %v", store.RegisteredSpaceDeleteValidators())
		}

		err := store.DeleteSpace(ctx, spaceID, orgID)
		if !errors.Is(err, errBlocked) {
			t.Fatalf("expected validator veto error %v, got %v", errBlocked, err)
		}
		if len(*deleted) != 0 {
			t.Fatalf("expected space NOT deleted after validator veto, got %v", *deleted)
		}
		if !reflect.DeepEqual(order, []string{"v1", "v2"}) {
			t.Fatalf("expected destructive hook NOT to run after validator veto; order=%v", order)
		}

		// Once v2-veto unregisters, validator v1 passes and cleanup hook + delete succeed.
		unsubV2()
		order = nil
		if err := store.DeleteSpace(ctx, spaceID, orgID); err != nil {
			t.Fatalf("DeleteSpace after removing veto validator failed: %v", err)
		}
		if !reflect.DeepEqual(order, []string{"v1", "hook"}) {
			t.Fatalf("expected [v1 hook], got %v", order)
		}
	})

	t.Run("delete hooks do not run for nonexistent or foreign-org space", func(t *testing.T) {
		spaces := map[string]bool{orgID + ":" + spaceID: true}
		store, _, _ := newMockSpaceStore(spaces, false)
		called := false
		store.RegisterSpaceDeleteHook("cleanup", func(_ context.Context, _, _ string) error {
			called = true
			return nil
		})

		otherOrg := uuid.NewString()
		if err := store.DeleteSpace(ctx, spaceID, otherOrg); !errors.Is(err, ErrNotFound) {
			t.Fatalf("expected ErrNotFound for foreign org, got %v", err)
		}
		if called {
			t.Fatalf("expected delete hook NOT to run for foreign-org space")
		}
	})
}

func TestSpaceHooks_CordisScopeLIFODisposal(t *testing.T) {
	ctx := context.Background()
	orgID := uuid.NewString()
	spaceID := uuid.NewString()

	spaces := map[string]bool{orgID + ":" + spaceID: true}
	store, deleted, placeholderDeleted := newMockSpaceStore(spaces, true)

	c := extruntime.NewContainer()
	defer func() { _ = c.Shutdown(ctx) }()

	var disposeOrder []string

	// Scope 1: non-blocking guard.
	scopeA := c.RootScope().Fork("plugin:kb", extsdk.ScopeLevelHost)
	unsubGuardA := store.RegisterSpaceInUseGuard("kb", func(_ context.Context, _ string) (bool, error) {
		return false, nil
	})
	scopeA.Defer(func(context.Context) error {
		unsubGuardA()
		disposeOrder = append(disposeOrder, "guardA")
		return nil
	})

	// Scope 2: blocking guard + vetoing delete hook.
	scopeB := c.RootScope().Fork("plugin:override", extsdk.ScopeLevelHost)
	unsubGuardB := store.RegisterSpaceInUseGuard("projects", func(_ context.Context, _ string) (bool, error) {
		return true, nil
	})
	scopeB.Defer(func(context.Context) error {
		unsubGuardB()
		disposeOrder = append(disposeOrder, "guardB")
		return nil
	})
	unsubDelB := store.RegisterSpaceDeleteHook("projects", func(_ context.Context, _, _ string) error {
		return errors.New("busy")
	})
	scopeB.Defer(func(context.Context) error {
		unsubDelB()
		disposeOrder = append(disposeOrder, "deleteB")
		return nil
	})

	// While both scopes are active: guardB blocks reconcile, deleteB blocks DeleteSpace.
	store.ReconcilePlaceholderPersonalSpace(ctx, orgID)
	if *placeholderDeleted {
		t.Fatalf("expected scopeB guard to block reconcile")
	}
	if err := store.DeleteSpace(ctx, spaceID, orgID); err == nil {
		t.Fatalf("expected scopeB delete hook to veto DeleteSpace")
	}

	// Dispose scopeB -> strict LIFO order (deleteB -> guardB).
	if err := scopeB.Dispose(ctx); err != nil {
		t.Fatalf("scopeB.Dispose: %v", err)
	}
	wantDisposeB := []string{"deleteB", "guardB"}
	if !reflect.DeepEqual(disposeOrder, wantDisposeB) {
		t.Fatalf("scopeB LIFO dispose order = %v, want %v", disposeOrder, wantDisposeB)
	}
	// Idempotency check: calling unsub functions again is safe and does not affect scopeA.
	unsubGuardB()
	unsubDelB()

	if !reflect.DeepEqual(store.RegisteredSpaceInUseGuards(), []string{"kb"}) {
		t.Fatalf("expected only [kb] guard left, got %v", store.RegisteredSpaceInUseGuards())
	}
	if len(store.RegisteredSpaceDeleteHooks()) != 0 {
		t.Fatalf("expected 0 delete hooks left, got %v", store.RegisteredSpaceDeleteHooks())
	}

	// Now both reconcile and DeleteSpace succeed cleanly!
	store.ReconcilePlaceholderPersonalSpace(ctx, orgID)
	if !*placeholderDeleted {
		t.Fatalf("expected reconcile to succeed after scopeB disposal")
	}
	if err := store.DeleteSpace(ctx, spaceID, orgID); err != nil {
		t.Fatalf("expected DeleteSpace to succeed after scopeB disposal, got %v", err)
	}
	if !reflect.DeepEqual(*deleted, []string{spaceID}) {
		t.Fatalf("expected deleted=[%s], got %v", spaceID, *deleted)
	}

	// Dispose scopeA -> zero hooks remain.
	if err := scopeA.Dispose(ctx); err != nil {
		t.Fatalf("scopeA.Dispose: %v", err)
	}
	if len(store.RegisteredSpaceInUseGuards()) != 0 {
		t.Fatalf("expected 0 guards after all scopes disposed, got %v", store.RegisteredSpaceInUseGuards())
	}
}

func TestSpaceHooks_ConcurrentRaceSafe(t *testing.T) {
	ctx := context.Background()
	orgID := uuid.NewString()
	spaceID := uuid.NewString()

	store := NewPostgresStore(nil)
	store.spaceExistsFn = func(_ context.Context, _, _ string) (bool, error) { return true, nil }
	store.deleteSpaceRowFn = func(_ context.Context, _, _ string) error { return nil }
	store.reconcileRowFn = func(_ context.Context, _, _ string) (bool, error) { return true, nil }
	store.reconcileDelFn = func(_ context.Context, _, _ string) error { return nil }

	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 25; j++ {
				u2 := store.RegisterSpaceInUseGuard("g", func(_ context.Context, _ string) (bool, error) { return false, nil })
				u3 := store.RegisterSpaceDeleteHook("d", func(_ context.Context, _, _ string) error { return nil })

				store.ReconcilePlaceholderPersonalSpace(ctx, orgID)
				_ = store.DeleteSpace(ctx, spaceID, orgID)

				u3()
				u2()
			}
		}()
	}
	wg.Wait()
}

func TestSpaceHooks_PG17_BareKernelDeleteAndReconcile(t *testing.T) {
	pool := openTestPG(t)
	ctx := context.Background()

	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	store := NewPostgresStore(pool)

	// Create an isolated temp space and delete it with 0 Layer 3 hooks registered.
	var orgID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM organizations ORDER BY created_at ASC LIMIT 1`).Scan(&orgID); err != nil {
		t.Fatalf("lookup default org: %v", err)
	}
	slug := "bare-kernel-" + uuid.NewString()[:8]
	sp, err := store.CreateSpace(ctx, CreateSpaceInput{
		OrgID: orgID,
		Slug:  slug,
		Name:  "Bare Kernel Test Space",
		Kind:  "department",
	})
	if err != nil {
		t.Fatalf("CreateSpace: %v", err)
	}

	var hookRan bool
	unsub := store.RegisterSpaceDeleteHook("verify", func(_ context.Context, sid, oid string) error {
		if sid == sp.ID && oid == orgID {
			hookRan = true
		}
		return nil
	})
	unsub() // Unregister before deleting so bare kernel runs with 0 hooks!

	if err := store.DeleteSpace(ctx, sp.ID, orgID); err != nil {
		t.Fatalf("bare-kernel DeleteSpace failed: %v", err)
	}
	if hookRan {
		t.Fatalf("expected unregistered delete hook not to run")
	}
	if _, err := store.GetSpaceDetail(ctx, sp.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected deleted space to return ErrNotFound, got %v", err)
	}

	// Verify atomic rollback: if Hook 1 deletes rows via SpaceDeleteTxFromContext and Hook 2 vetoes,
	// both the space row and the child grant row remain intact (zero half-deleted state).
	sp2, err := store.CreateSpace(ctx, CreateSpaceInput{
		OrgID: orgID,
		Slug:  "atomic-veto-" + uuid.NewString()[:8],
		Name:  "Atomic Veto Space",
		Kind:  "department",
	})
	if err != nil {
		t.Fatalf("CreateSpace sp2: %v", err)
	}
	t.Cleanup(func() {
		_, _ = pool.Exec(context.Background(), `DELETE FROM spaces WHERE id = $1::uuid`, sp2.ID)
	})
	if _, err := pool.Exec(ctx, `
		INSERT INTO space_grants (space_id, subject_type, subject_id, permission)
		VALUES ($1::uuid, 'org', $2::uuid, 'read')
	`, sp2.ID, orgID); err != nil {
		t.Fatalf("insert space_grant: %v", err)
	}

	errLateVeto := errors.New("late hook veto")
	unsubH1 := store.RegisterSpaceDeleteHook("cleanup-tx", func(hCtx context.Context, sid, _ string) error {
		tx := SpaceDeleteTxFromContext(hCtx)
		if tx == nil {
			return errors.New("expected non-nil tx in SpaceDeleteTxFromContext")
		}
		_, err := tx.Exec(hCtx, `DELETE FROM space_grants WHERE space_id = $1::uuid`, sid)
		return err
	})
	defer unsubH1()
	unsubH2 := store.RegisterSpaceDeleteHook("late-veto", func(_ context.Context, _, _ string) error {
		return errLateVeto
	})
	defer unsubH2()

	if err := store.DeleteSpace(ctx, sp2.ID, orgID); !errors.Is(err, errLateVeto) {
		t.Fatalf("expected errLateVeto, got %v", err)
	}
	var grantCount int
	if err := pool.QueryRow(ctx, `SELECT COUNT(*) FROM space_grants WHERE space_id = $1::uuid`, sp2.ID).Scan(&grantCount); err != nil {
		t.Fatalf("count space_grants after rollback: %v", err)
	}
	if grantCount != 1 {
		t.Fatalf("expected space_grants row to be rolled back intact, got count=%d", grantCount)
	}
	if _, err := store.GetSpaceDetail(ctx, sp2.ID); err != nil {
		t.Fatalf("expected space sp2 to remain intact after veto rollback, got %v", err)
	}
}
