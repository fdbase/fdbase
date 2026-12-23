package storage

import (
	"context"
	"errors"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func newMockSpaceStore(existingSpaces map[string]bool, hasPlaceholder bool) (*PostgresStore, *[]string, *bool) {
	s := NewPostgresStore(nil)
	s.SetExplicitHooksOnly(true)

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

	// (a) 0 hooks: SpaceFileLookup returns absent cleanly.
	if store.HasSpaceFileLookup() {
		t.Fatalf("expected HasSpaceFileLookup=false on bare kernel")
	}
	if p, ok := store.ResolveSpaceFilePathByID(ctx, spaceID, uuid.NewString()); ok || p != "" {
		t.Fatalf("bare kernel ResolveSpaceFilePathByID = (%q, %v), want (\"\", false)", p, ok)
	}
	if meta, ok := store.LookupSpaceFile(ctx, spaceID, "README.md"); ok || meta != nil {
		t.Fatalf("bare kernel LookupSpaceFile = (%+v, %v), want (nil, false)", meta, ok)
	}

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

	// (a) 0 hooks: ReconcilePlaceholderPersonalSpace deletes placeholder cleanly.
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
	fileID := uuid.NewString()

	spaces := map[string]bool{orgID + ":" + spaceID: true}
	store, deleted, placeholderDeleted := newMockSpaceStore(spaces, true)

	c := extruntime.NewContainer()
	defer func() { _ = c.Shutdown(ctx) }()

	var disposeOrder []string

	// Scope 1: base KB lookup + non-blocking guard + non-vetoing delete hook.
	scopeA := c.RootScope().Fork("plugin:kb", extsdk.ScopeLevelHost)
	unsubLookupA := store.RegisterSpaceFileLookup(SpaceFileLookupFuncs{
		ResolvePathByID: func(_ context.Context, _, _ string) (string, bool) {
			return "docs/base.md", true
		},
		LookupFile: func(_ context.Context, _, res string) (*SpaceFileMeta, bool) {
			return &SpaceFileMeta{ID: fileID, RelPath: "docs/base.md"}, true
		},
	})
	scopeA.Defer(func(context.Context) error {
		unsubLookupA()
		disposeOrder = append(disposeOrder, "lookupA")
		return nil
	})
	unsubGuardA := store.RegisterSpaceInUseGuard("kb", func(_ context.Context, _ string) (bool, error) {
		return false, nil
	})
	scopeA.Defer(func(context.Context) error {
		unsubGuardA()
		disposeOrder = append(disposeOrder, "guardA")
		return nil
	})

	// Scope 2: child/override lookup + blocking guard + vetoing delete hook.
	scopeB := c.RootScope().Fork("plugin:override", extsdk.ScopeLevelHost)
	unsubLookupB := store.RegisterSpaceFileLookup(SpaceFileLookupFuncs{
		ResolvePathByID: func(_ context.Context, _, _ string) (string, bool) {
			return "docs/override.md", true
		},
	})
	scopeB.Defer(func(context.Context) error {
		unsubLookupB()
		disposeOrder = append(disposeOrder, "lookupB")
		return nil
	})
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

	// While both scopes are active: override lookup wins, guardB blocks reconcile, deleteB blocks DeleteSpace.
	if got, ok := store.ResolveSpaceFilePathByID(ctx, spaceID, fileID); !ok || got != "docs/override.md" {
		t.Fatalf("expected override lookup, got (%q, %v)", got, ok)
	}
	store.ReconcilePlaceholderPersonalSpace(ctx, orgID)
	if *placeholderDeleted {
		t.Fatalf("expected scopeB guard to block reconcile")
	}
	if err := store.DeleteSpace(ctx, spaceID, orgID); err == nil {
		t.Fatalf("expected scopeB delete hook to veto DeleteSpace")
	}

	// Dispose scopeB -> strict LIFO order (deleteB -> guardB -> lookupB), restoring scopeA lookup!
	if err := scopeB.Dispose(ctx); err != nil {
		t.Fatalf("scopeB.Dispose: %v", err)
	}
	wantDisposeB := []string{"deleteB", "guardB", "lookupB"}
	if !reflect.DeepEqual(disposeOrder, wantDisposeB) {
		t.Fatalf("scopeB LIFO dispose order = %v, want %v", disposeOrder, wantDisposeB)
	}
	// Idempotency check: calling unsub functions again is safe and does not affect scopeA.
	unsubLookupB()
	unsubGuardB()
	unsubDelB()

	if got, ok := store.ResolveSpaceFilePathByID(ctx, spaceID, fileID); !ok || got != "docs/base.md" {
		t.Fatalf("expected scopeA lookup restored after scopeB dispose, got (%q, %v)", got, ok)
	}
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

	// Dispose scopeA -> LIFO (guardA -> lookupA), zero hooks remain.
	if err := scopeA.Dispose(ctx); err != nil {
		t.Fatalf("scopeA.Dispose: %v", err)
	}
	if store.HasSpaceFileLookup() {
		t.Fatalf("expected no SpaceFileLookup after scopeA disposal")
	}
	if p, ok := store.ResolveSpaceFilePathByID(ctx, spaceID, fileID); ok || p != "" {
		t.Fatalf("expected (\"\", false) after all lookups disposed, got (%q, %v)", p, ok)
	}
	if len(store.RegisteredSpaceInUseGuards()) != 0 {
		t.Fatalf("expected 0 guards after all scopes disposed, got %v", store.RegisteredSpaceInUseGuards())
	}
}

func TestSpaceFileLookup_BehaviorRegisteredVsAbsent(t *testing.T) {
	ctx := context.Background()
	spaceID := uuid.NewString()
	fileID := uuid.NewString()

	store := NewPostgresStore(nil)
	store.SetExplicitHooksOnly(true)

	// Absent -> clean empty returns.
	if p, ok := store.ResolveSpaceFilePathByID(ctx, spaceID, fileID); ok || p != "" {
		t.Fatalf("absent ResolveSpaceFilePathByID = (%q, %v), want (\"\", false)", p, ok)
	}
	if meta, ok := store.LookupSpaceFile(ctx, spaceID, fileID); ok || meta != nil {
		t.Fatalf("absent LookupSpaceFile = (%+v, %v), want (nil, false)", meta, ok)
	}

	var resolveCalls atomic.Int32
	unsub := store.RegisterSpaceFileLookup(SpaceFileLookupFuncs{
		ResolvePathByID: func(_ context.Context, sid, cand string) (string, bool) {
			resolveCalls.Add(1)
			if sid == spaceID && cand == fileID {
				return "specs/v1.md", true
			}
			return "", false
		},
		LookupFile: func(_ context.Context, sid, res string) (*SpaceFileMeta, bool) {
			if sid == spaceID && (res == fileID || res == "specs/v1.md") {
				return &SpaceFileMeta{
					ID:        fileID,
					RelPath:   "specs/v1.md",
					MimeType:  "text/markdown",
					SizeBytes: 128,
				}, true
			}
			return nil, false
		},
	})
	defer unsub()

	// Non-UUID candidate must be rejected before hitting the hook.
	if p, ok := store.ResolveSpaceFilePathByID(ctx, spaceID, "specs/v1.md"); ok || p != "" {
		t.Fatalf("non-UUID ResolveSpaceFilePathByID = (%q, %v), want (\"\", false)", p, ok)
	}
	if resolveCalls.Load() != 0 {
		t.Fatalf("expected hook not called for non-UUID candidate, calls=%d", resolveCalls.Load())
	}

	// Valid UUID with surrounding spaces trims cleanly and delegates to hook.
	if p, ok := store.ResolveSpaceFilePathByID(ctx, spaceID, "  "+fileID+"  "); !ok || p != "specs/v1.md" {
		t.Fatalf("registered ResolveSpaceFilePathByID = (%q, %v), want (\"specs/v1.md\", true)", p, ok)
	}

	// LookupSpaceFile by UUID and by rel_path both delegate cleanly.
	meta, ok := store.LookupSpaceFile(ctx, spaceID, fileID)
	if !ok || meta == nil || meta.RelPath != "specs/v1.md" || meta.SizeBytes != 128 {
		t.Fatalf("registered LookupSpaceFile(uuid) = (%+v, %v)", meta, ok)
	}
	meta2, ok2 := store.LookupSpaceFile(ctx, spaceID, "specs/v1.md")
	if !ok2 || meta2 == nil || meta2.ID != fileID {
		t.Fatalf("registered LookupSpaceFile(path) = (%+v, %v)", meta2, ok2)
	}

	// Unregister restores absent state cleanly.
	unsub()
	if meta3, ok3 := store.LookupSpaceFile(ctx, spaceID, fileID); ok3 || meta3 != nil {
		t.Fatalf("expected (nil, false) after unregister, got (%+v, %v)", meta3, ok3)
	}
}

func TestSpaceHooks_ConcurrentRaceSafe(t *testing.T) {
	ctx := context.Background()
	orgID := uuid.NewString()
	spaceID := uuid.NewString()
	fileID := uuid.NewString()

	store := NewPostgresStore(nil)
	store.SetExplicitHooksOnly(true)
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
				u1 := store.RegisterSpaceFileLookup(SpaceFileLookupFuncs{
					ResolvePathByID: func(_ context.Context, _, _ string) (string, bool) { return "a.md", true },
					LookupFile: func(_ context.Context, _, _ string) (*SpaceFileMeta, bool) {
						return &SpaceFileMeta{RelPath: "a.md"}, true
					},
				})
				u2 := store.RegisterSpaceInUseGuard("g", func(_ context.Context, _ string) (bool, error) { return false, nil })
				u3 := store.RegisterSpaceDeleteHook("d", func(_ context.Context, _, _ string) error { return nil })

				_, _ = store.ResolveSpaceFilePathByID(ctx, spaceID, fileID)
				_, _ = store.LookupSpaceFile(ctx, spaceID, fileID)
				store.ReconcilePlaceholderPersonalSpace(ctx, orgID)
				_ = store.DeleteSpace(ctx, spaceID, orgID)

				u3()
				u2()
				u1()
			}
		}()
	}
	wg.Wait()
}

func TestSpaceHooks_GlobalFactoriesAndExplicitOnly(t *testing.T) {
	ctx := context.Background()
	orgID := uuid.NewString()
	spaceID := uuid.NewString()
	fileID := uuid.NewString()

	dummyPool := &pgxpool.Pool{}
	spaces := map[string]bool{orgID + ":" + spaceID: true}
	store := NewPostgresStore(dummyPool)
	placeholderDeleted := false
	store.spaceExistsFn = func(_ context.Context, sid, oid string) (bool, error) {
		return spaces[oid+":"+sid], nil
	}
	store.deleteSpaceRowFn = func(_ context.Context, sid, oid string) error {
		delete(spaces, oid+":"+sid)
		return nil
	}
	store.reconcileRowFn = func(_ context.Context, _, _ string) (bool, error) { return !placeholderDeleted, nil }
	store.reconcileDelFn = func(_ context.Context, _, _ string) error { placeholderDeleted = true; return nil }

	unsubLookup := RegisterSpaceFileLookupFactory(func(pool *pgxpool.Pool) SpaceFileLookup {
		if pool != dummyPool {
			t.Errorf("unexpected pool passed to SpaceFileLookupFactory")
		}
		return SpaceFileLookupFuncs{
			ResolvePathByID: func(_ context.Context, _, _ string) (string, bool) { return "global/doc.md", true },
			LookupFile: func(_ context.Context, _, _ string) (*SpaceFileMeta, bool) {
				return &SpaceFileMeta{RelPath: "global/doc.md"}, true
			},
		}
	})
	defer unsubLookup()

	unsubGuard := RegisterSpaceInUseGuardFactory("global-brick", func(_ *pgxpool.Pool) SpaceInUseGuard {
		return func(_ context.Context, _ string) (bool, error) { return true, nil }
	})
	defer unsubGuard()

	var globalDeleteCalled bool
	unsubDel := RegisterSpaceDeleteHookFactory("global-brick", func(_ *pgxpool.Pool) SpaceDeleteHook {
		return func(_ context.Context, _, _ string) error {
			globalDeleteCalled = true
			return nil
		}
	})
	defer unsubDel()

	// Default (explicitHooksOnly=false): global factories are active.
	if p, ok := store.ResolveSpaceFilePathByID(ctx, spaceID, fileID); !ok || p != "global/doc.md" {
		t.Fatalf("expected global factory lookup, got (%q, %v)", p, ok)
	}
	store.ReconcilePlaceholderPersonalSpace(ctx, orgID)
	if placeholderDeleted {
		t.Fatalf("expected global guard factory to block reconcile")
	}

	// SetExplicitHooksOnly(true): global factories are bypassed cleanly.
	store.SetExplicitHooksOnly(true)
	if p, ok := store.ResolveSpaceFilePathByID(ctx, spaceID, fileID); ok || p != "" {
		t.Fatalf("expected explicit-only store to ignore global lookup factory, got (%q, %v)", p, ok)
	}
	store.ReconcilePlaceholderPersonalSpace(ctx, orgID)
	if !placeholderDeleted {
		t.Fatalf("expected explicit-only store with 0 explicit guards to reconcile placeholder space")
	}

	// Switch back to explicitHooksOnly=false and verify DeleteSpace invokes global delete factory.
	store.SetExplicitHooksOnly(false)
	if err := store.DeleteSpace(ctx, spaceID, orgID); err != nil {
		t.Fatalf("DeleteSpace with global delete hook failed: %v", err)
	}
	if !globalDeleteCalled {
		t.Fatalf("expected global delete hook factory to run")
	}

	// Unregister all global factories -> idempotent and leaves clean 0-factory state.
	unsubDel()
	unsubGuard()
	unsubLookup()
	unsubLookup()
	if store.HasSpaceFileLookup() {
		t.Fatalf("expected no active lookup after unregistering global factory")
	}
}

func TestSpaceHooks_PG17_BareKernelDeleteAndReconcile(t *testing.T) {
	pool := openTestPG(t)
	ctx := context.Background()

	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("Migrate: %v", err)
	}

	store := NewPostgresStore(pool)
	store.SetExplicitHooksOnly(true)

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
}
