package crypto

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestArgon2HashAndVerify(t *testing.T) {
	ctx := context.Background()

	hash, err := HashPassword(ctx, "CorrectHorseBatteryStaple!2026")
	if err != nil {
		t.Fatalf("HashPassword: %v", err)
	}

	// Verify locked parameters: m=32768 (32 MiB), t=3, p=2
	if !strings.HasPrefix(hash, "$argon2id$v=19$m=32768,t=3,p=2$") {
		t.Fatalf("unexpected PHC header: %q", hash)
	}

	ok, err := VerifyPassword(ctx, "CorrectHorseBatteryStaple!2026", hash)
	if err != nil || !ok {
		t.Fatalf("expected valid password to verify, ok=%v err=%v", ok, err)
	}

	ok, err = VerifyPassword(ctx, "WrongPassword", hash)
	if err != nil || ok {
		t.Fatalf("expected wrong password to fail verification, ok=%v err=%v", ok, err)
	}

	if _, err := HashPassword(ctx, ""); !errors.Is(err, ErrEmptyPassword) {
		t.Fatalf("expected ErrEmptyPassword, got %v", err)
	}
}

func TestArgon2RejectsMalformedAndExcessiveMemoryPHC(t *testing.T) {
	ctx := context.Background()

	badHashes := []string{
		"",
		"not-a-phc",
		"$bcrypt$v=19$m=32768,t=3,p=2$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA",
		"$argon2id$v=99$m=32768,t=3,p=2$c2FsdHNhbHQ$aGFzaGhhc2hoYXNoaGFzaA",
		// Memory DoS attempt: 1 GiB
		"$argon2id$v=19$m=1048576,t=3,p=2$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNo",
	}
	for _, h := range badHashes {
		if _, err := VerifyPassword(ctx, "secret", h); !errors.Is(err, ErrInvalidPasswordPHC) {
			t.Fatalf("expected ErrInvalidPasswordPHC for %q, got %v", h, err)
		}
	}
}

func TestArgon2SemaphoreCapRespectsContext(t *testing.T) {
	// Use concurrency=1 hasher to deterministically verify semaphore queueing & cancellation.
	hasher := NewPasswordHasher(1)

	// Hold the single semaphore slot directly to simulate full concurrency saturation.
	if err := hasher.sem.Acquire(context.Background(), 1); err != nil {
		t.Fatalf("Acquire: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
	defer cancel()
	if _, err := hasher.Hash(ctx, "blocked-password"); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded when semaphore saturated, got %v", err)
	}
	hasher.sem.Release(1)

	// Concurrent verification under the default 4-slot cap succeeds cleanly.
	hash, err := hasher.Hash(context.Background(), "concurrent-pass")
	if err != nil {
		t.Fatalf("Hash: %v", err)
	}
	var wg sync.WaitGroup
	errs := make(chan error, 6)
	for range 6 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ok, err := VerifyPassword(context.Background(), "concurrent-pass", hash)
			if err != nil {
				errs <- err
			} else if !ok {
				errs <- errors.New("verify returned false")
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatalf("concurrent verify failed: %v", err)
	}
}
