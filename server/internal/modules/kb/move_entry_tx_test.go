package kb

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

type failingRewriteChunkIndex struct {
	contracts.ChunkIndexStore
	err error
}

func (f *failingRewriteChunkIndex) RewriteRelPath(_ context.Context, _, _, _, _, _ string) error {
	return f.err
}

func (f *failingRewriteChunkIndex) RewriteRelPathSubtree(_ context.Context, _, _, _, _ string) error {
	return f.err
}

func TestMoveEntry_CommitFailureCompensatesDiskRename_PG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}

	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug: %v", err)
	}
	spaceRoot, err := EnsureSpaceRoot(tk.DataDir, sp.Slug, sp.Name, "")
	if err != nil {
		t.Fatalf("EnsureSpaceRoot: %v", err)
	}

	vfs, err := NewVFSService(VFSConfig{
		DataDir:   tk.DataDir,
		Pool:      tk.Pool,
		EventBus:  tk.EventBus,
		BlobStore: tk.BlobStore,
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })

	t.Run("file move commit failure restores file to original disk path", func(t *testing.T) {
		const (
			srcRel  = "docs/keep-me.md"
			dstRel  = "archive/fail-commit-file.md"
			payload = "# Keep Me On Commit Failure"
		)
		if _, err := vfs.WriteFile(ctx, sp.Slug, srcRel, []byte(payload), "text/markdown", tk.Owner.User.ID); err != nil {
			t.Fatalf("WriteFile: %v", err)
		}

		// A DEFERRABLE INITIALLY DEFERRED constraint trigger lets UPDATE succeed and
		// handle.root.Rename run on disk, then aborts tx.Commit(ctx) inside PostgreSQL!
		if _, err := tk.Pool.Exec(ctx, `
			CREATE OR REPLACE FUNCTION test_fail_kb_file_move_commit() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				IF NEW.rel_path = 'archive/fail-commit-file.md' THEN
					RAISE EXCEPTION 'simulated deferred commit failure for file move';
				END IF;
				RETURN NEW;
			END;
			$$;
			CREATE CONSTRAINT TRIGGER trg_test_fail_kb_file_move_commit
				AFTER UPDATE ON space_files
				DEFERRABLE INITIALLY DEFERRED
				FOR EACH ROW EXECUTE FUNCTION test_fail_kb_file_move_commit();
		`); err != nil {
			t.Fatalf("install deferred constraint trigger: %v", err)
		}
		defer func() {
			_, _ = tk.Pool.Exec(ctx, `DROP TRIGGER IF EXISTS trg_test_fail_kb_file_move_commit ON space_files`)
			_, _ = tk.Pool.Exec(ctx, `DROP FUNCTION IF EXISTS test_fail_kb_file_move_commit()`)
		}()

		if _, err := vfs.MoveEntry(ctx, sp.Slug, srcRel, dstRel, tk.Owner.User.ID); err == nil {
			t.Fatalf("expected MoveEntry to fail on deferred tx.Commit error")
		}

		// File MUST remain at original path on disk (compensated reverse rename) and NOT at dstRel.
		srcDisk := filepath.Join(spaceRoot, filepath.FromSlash(srcRel))
		dstDisk := filepath.Join(spaceRoot, filepath.FromSlash(dstRel))
		gotBytes, err := os.ReadFile(srcDisk)
		if err != nil {
			t.Fatalf("expected file restored at original disk path %s after commit failure, got err: %v", srcDisk, err)
		}
		if string(gotBytes) != payload {
			t.Fatalf("restored file content = %q, want %q", string(gotBytes), payload)
		}
		if _, err := os.Lstat(dstDisk); !os.IsNotExist(err) {
			t.Fatalf("expected destination disk path %s not to exist after rollback compensation, err=%v", dstDisk, err)
		}

		// PG row must also remain at srcRel.
		var pgPath string
		if err := tk.Pool.QueryRow(ctx, `
			SELECT rel_path FROM space_files WHERE space_id = $1::uuid AND rel_path = $2 AND deleted_at IS NULL
		`, sp.ID, srcRel).Scan(&pgPath); err != nil {
			t.Fatalf("expected PG space_files row still at %q: %v", srcRel, err)
		}
	})

	t.Run("folder move commit failure restores folder to original disk path", func(t *testing.T) {
		const (
			srcFolder = "proj_src"
			dstFolder = "proj_dst_fail"
			childRel  = "proj_src/notes.md"
			payload   = "# Folder Child Content"
		)
		if _, err := vfs.CreateFolder(ctx, sp.Slug, srcFolder); err != nil {
			t.Fatalf("CreateFolder: %v", err)
		}
		if _, err := vfs.WriteFile(ctx, sp.Slug, childRel, []byte(payload), "text/markdown", tk.Owner.User.ID); err != nil {
			t.Fatalf("WriteFile: %v", err)
		}

		if _, err := tk.Pool.Exec(ctx, `
			CREATE OR REPLACE FUNCTION test_fail_kb_folder_move_commit() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				IF NEW.rel_path = 'proj_dst_fail' THEN
					RAISE EXCEPTION 'simulated deferred commit failure for folder move';
				END IF;
				RETURN NEW;
			END;
			$$;
			CREATE CONSTRAINT TRIGGER trg_test_fail_kb_folder_move_commit
				AFTER UPDATE ON space_folders
				DEFERRABLE INITIALLY DEFERRED
				FOR EACH ROW EXECUTE FUNCTION test_fail_kb_folder_move_commit();
		`); err != nil {
			t.Fatalf("install deferred folder trigger: %v", err)
		}
		defer func() {
			_, _ = tk.Pool.Exec(ctx, `DROP TRIGGER IF EXISTS trg_test_fail_kb_folder_move_commit ON space_folders`)
			_, _ = tk.Pool.Exec(ctx, `DROP FUNCTION IF EXISTS test_fail_kb_folder_move_commit()`)
		}()

		if _, err := vfs.MoveEntry(ctx, sp.Slug, srcFolder, dstFolder, tk.Owner.User.ID); err == nil {
			t.Fatalf("expected folder MoveEntry to fail on deferred tx.Commit error")
		}

		srcChildDisk := filepath.Join(spaceRoot, filepath.FromSlash(childRel))
		dstFolderDisk := filepath.Join(spaceRoot, filepath.FromSlash(dstFolder))
		gotBytes, err := os.ReadFile(srcChildDisk)
		if err != nil {
			t.Fatalf("expected folder child restored at %s after commit failure, got err: %v", srcChildDisk, err)
		}
		if string(gotBytes) != payload {
			t.Fatalf("restored folder child content = %q, want %q", string(gotBytes), payload)
		}
		if _, err := os.Lstat(dstFolderDisk); !os.IsNotExist(err) {
			t.Fatalf("expected destination folder %s not to exist after rollback compensation, err=%v", dstFolderDisk, err)
		}
	})
}

func TestMoveEntry_RewriteRelPathFailureDoesNotSkipMovedEvent_PG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}

	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug: %v", err)
	}
	if _, err := EnsureSpaceRoot(tk.DataDir, sp.Slug, sp.Name, ""); err != nil {
		t.Fatalf("EnsureSpaceRoot: %v", err)
	}

	var mu sync.Mutex
	var movedEvents []drivers.Event
	sub, err := tk.EventBus.Subscribe("vfs.entry.moved", func(_ context.Context, ev drivers.Event) {
		mu.Lock()
		movedEvents = append(movedEvents, ev)
		mu.Unlock()
	})
	if err != nil {
		t.Fatalf("subscribe vfs.entry.moved: %v", err)
	}
	defer sub.Unsubscribe()

	vfs, err := NewVFSService(VFSConfig{
		DataDir:   tk.DataDir,
		Pool:      tk.Pool,
		EventBus:  tk.EventBus,
		BlobStore: tk.BlobStore,
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })
	vfs.SetChunkIndex(&failingRewriteChunkIndex{err: errors.New("rag index temporarily unavailable")})

	if _, err := vfs.WriteFile(ctx, sp.Slug, "docs/a.md", []byte("alpha"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	if _, err := vfs.WriteFile(ctx, sp.Slug, "dirA/b.md", []byte("beta"), "text/markdown", tk.Owner.User.ID); err != nil {
		t.Fatalf("WriteFile dirA/b.md: %v", err)
	}

	resFile, err := vfs.MoveEntry(ctx, sp.Slug, "docs/a.md", "docs/a-moved.md", tk.Owner.User.ID)
	if err != nil || !resFile.Moved {
		t.Fatalf("MoveEntry(file) should succeed cleanly when post-commit RewriteRelPath fails, got res=%+v err=%v", resFile, err)
	}
	resFolder, err := vfs.MoveEntry(ctx, sp.Slug, "dirA", "dirB", tk.Owner.User.ID)
	if err != nil || !resFolder.Moved {
		t.Fatalf("MoveEntry(folder) should succeed cleanly when post-commit RewriteRelPathSubtree fails, got res=%+v err=%v", resFolder, err)
	}

	mu.Lock()
	count := len(movedEvents)
	mu.Unlock()
	if count != 2 {
		t.Fatalf("expected 2 vfs.entry.moved events despite RewriteRelPath failure, got %d", count)
	}
}
