package crypto

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"golang.org/x/crypto/argon2"
	"golang.org/x/sync/semaphore"
)

const (
	// Argon2id parameters locked by ARCHITECTURE.md §3.2 & TECH_STACK.md §2.2C:
	// m = 32 MiB (32768 KiB), t = 3 iterations, p = 2 lanes.
	// Combined with semaphore.NewWeighted(4), concurrent peak memory is hard-capped at 128 MiB.
	Argon2MemoryKiB      uint32 = 32 * 1024
	Argon2Time           uint32 = 3
	Argon2Threads        uint8  = 2
	Argon2KeyLen         uint32 = 32
	Argon2SaltLen               = 16
	Argon2MaxConcurrency int64  = 4

	// Defensive upper bounds when verifying stored PHC hashes against untrusted/corrupted inputs.
	maxVerifyMemoryKiB uint32 = 64 * 1024
	maxVerifyTime      uint32 = 10
	maxVerifyThreads   uint8  = 8
)

var (
	ErrEmptyPassword      = errors.New("crypto: password must not be empty")
	ErrInvalidPasswordPHC = errors.New("crypto: malformed argon2id PHC hash")
)

// PasswordHasher performs Argon2id hashing and verification under a strict concurrency
// semaphore to prevent authentication floods from OOM-killing the control plane.
type PasswordHasher struct {
	sem     *semaphore.Weighted
	memory  uint32
	time    uint32
	threads uint8
	keyLen  uint32
}

// NewPasswordHasher creates a PasswordHasher with locked Argon2id parameters (32 MiB, t=3, p=2)
// and maxConcurrency concurrent hashing slots (defaults to 4 => 128 MiB cap).
func NewPasswordHasher(maxConcurrency int64) *PasswordHasher {
	if maxConcurrency <= 0 {
		maxConcurrency = Argon2MaxConcurrency
	}
	return &PasswordHasher{
		sem:     semaphore.NewWeighted(maxConcurrency),
		memory:  Argon2MemoryKiB,
		time:    Argon2Time,
		threads: Argon2Threads,
		keyLen:  Argon2KeyLen,
	}
}

var defaultPasswordHasher = NewPasswordHasher(Argon2MaxConcurrency)

// HashPassword hashes password with the default 128 MiB-capped Argon2id hasher.
func HashPassword(ctx context.Context, password string) (string, error) {
	return defaultPasswordHasher.Hash(ctx, password)
}

// VerifyPassword verifies password against an Argon2id PHC string using the default hasher.
func VerifyPassword(ctx context.Context, password, encodedHash string) (bool, error) {
	return defaultPasswordHasher.Verify(ctx, password, encodedHash)
}

// Hash computes an Argon2id PHC string: $argon2id$v=19$m=32768,t=3,p=2$<salt>$<hash>.
func (h *PasswordHasher) Hash(ctx context.Context, password string) (string, error) {
	if password == "" {
		return "", ErrEmptyPassword
	}
	if err := h.sem.Acquire(ctx, 1); err != nil {
		return "", fmt.Errorf("crypto: acquire argon2 slot: %w", err)
	}
	defer h.sem.Release(1)

	salt := make([]byte, Argon2SaltLen)
	if _, err := rand.Read(salt); err != nil {
		return "", fmt.Errorf("crypto: generate salt: %w", err)
	}

	derived := argon2.IDKey([]byte(password), salt, h.time, h.memory, h.threads, h.keyLen)
	b64Salt := base64.RawStdEncoding.EncodeToString(salt)
	b64Hash := base64.RawStdEncoding.EncodeToString(derived)

	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s",
		argon2.Version, h.memory, h.time, h.threads, b64Salt, b64Hash), nil
}

// Verify checks password against an Argon2id PHC string in constant time.
func (h *PasswordHasher) Verify(ctx context.Context, password, encodedHash string) (bool, error) {
	if password == "" {
		return false, ErrEmptyPassword
	}
	mem, iter, threads, salt, expected, err := parseArgon2PHC(encodedHash)
	if err != nil {
		return false, err
	}

	if err := h.sem.Acquire(ctx, 1); err != nil {
		return false, fmt.Errorf("crypto: acquire argon2 slot: %w", err)
	}
	defer h.sem.Release(1)

	actual := argon2.IDKey([]byte(password), salt, iter, mem, threads, uint32(len(expected)))
	return subtle.ConstantTimeCompare(actual, expected) == 1, nil
}

func parseArgon2PHC(encoded string) (mem, iter uint32, threads uint8, salt, hash []byte, err error) {
	// Expected: $argon2id$v=19$m=32768,t=3,p=2$<salt>$<hash>
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[0] != "" || parts[1] != "argon2id" {
		return 0, 0, 0, nil, nil, ErrInvalidPasswordPHC
	}
	if parts[2] != fmt.Sprintf("v=%d", argon2.Version) {
		return 0, 0, 0, nil, nil, ErrInvalidPasswordPHC
	}

	var parsedM, parsedT, parsedP bool
	for _, kv := range strings.Split(parts[3], ",") {
		pair := strings.SplitN(kv, "=", 2)
		if len(pair) != 2 {
			return 0, 0, 0, nil, nil, ErrInvalidPasswordPHC
		}
		v, convErr := strconv.ParseUint(pair[1], 10, 32)
		if convErr != nil || v == 0 {
			return 0, 0, 0, nil, nil, ErrInvalidPasswordPHC
		}
		switch pair[0] {
		case "m":
			mem = uint32(v)
			parsedM = true
		case "t":
			iter = uint32(v)
			parsedT = true
		case "p":
			if v > 255 {
				return 0, 0, 0, nil, nil, ErrInvalidPasswordPHC
			}
			threads = uint8(v)
			parsedP = true
		default:
			return 0, 0, 0, nil, nil, ErrInvalidPasswordPHC
		}
	}
	if !parsedM || !parsedT || !parsedP {
		return 0, 0, 0, nil, nil, ErrInvalidPasswordPHC
	}
	if mem > maxVerifyMemoryKiB || iter > maxVerifyTime || threads > maxVerifyThreads {
		return 0, 0, 0, nil, nil, fmt.Errorf("%w: parameters exceed safe limits", ErrInvalidPasswordPHC)
	}

	salt, err = base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil || len(salt) < 8 {
		return 0, 0, 0, nil, nil, ErrInvalidPasswordPHC
	}
	hash, err = base64.RawStdEncoding.DecodeString(parts[5])
	if err != nil || len(hash) < 16 {
		return 0, 0, 0, nil, nil, ErrInvalidPasswordPHC
	}
	return mem, iter, threads, salt, hash, nil
}
