package kb

import (
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestUploadLockReferenceCountingNoSplitRace(t *testing.T) {
	dataDir := t.TempDir()
	svc, err := NewVFSService(VFSConfig{DataDir: dataDir})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	defer func() { _ = svc.Close() }()

	// Verify Dual-UID directory permissions: zero world access bits on spaces/ and uploads/.
	for _, sub := range []string{"spaces", uploadsSubdir} {
		st, err := os.Stat(filepath.Join(dataDir, sub))
		if err != nil {
			t.Fatalf("stat %s: %v", sub, err)
		}
		if st.Mode().Perm()&0o007 != 0 {
			t.Errorf("%s permissions %04o must not grant world access (Dual-UID baseline)", sub, st.Mode().Perm())
		}
	}

	const uploadID = "11111111-1111-4111-8111-111111111111"
	var inCritical atomic.Int32
	var wg sync.WaitGroup

	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 20; j++ {
				unlock := svc.acquireUploadLock(uploadID)
				if cur := inCritical.Add(1); cur != 1 {
					t.Errorf("upload lock broken: %d goroutines in critical section simultaneously", cur)
				}
				time.Sleep(50 * time.Microsecond)
				inCritical.Add(-1)
				unlock()
				// Idempotent double-unlock must not corrupt refs.
				unlock()
			}
		}()
	}
	wg.Wait()

	svc.uploadsMu.Lock()
	remaining := len(svc.uploadLocks)
	svc.uploadsMu.Unlock()
	if remaining != 0 {
		t.Fatalf("expected uploadLocks map to be empty after all holders released, got %d", remaining)
	}
}
