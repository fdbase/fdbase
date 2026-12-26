package extensions

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	extmanifest "github.com/fdbase/fdbase/server/internal/ext/manifest"
	"github.com/fdbase/fdbase/server/internal/platform/updater"
)

var (
	// ErrRegistryRollbackDetected is returned when a remote registry index.json presents a sequence
	// number lower than the previously verified high-water mark for that registry URL.
	ErrRegistryRollbackDetected = errors.New("registry: index sequence rollback detected")
	// ErrRegistryIndexExpired is returned when an online registry index.json has passed its expires_at deadline.
	ErrRegistryIndexExpired = errors.New("registry: index.json has expired (anti-freeze check)")
	// ErrRegistryRevokedKey is returned when the registry index or package was signed by a revoked key.
	ErrRegistryRevokedKey = errors.New("registry: signing key is revoked")
)

var (
	registrySeqMu        sync.Mutex
	registryHighWaterSeq = make(map[string]uint64)
)

func resetRegistrySupplyChainStateForTest() {
	registrySeqMu.Lock()
	clear(registryHighWaterSeq)
	registrySeqMu.Unlock()
}

// InvalidateCatalogSnapshotKeepSeqForTest clears the cached catalog snapshot while preserving
// monotonic sequence high-water marks so tests can deterministically exercise anti-rollback checks.
func InvalidateCatalogSnapshotKeepSeqForTest() {
	catalogSnap.Store(nil)
}

func isRegistrySecurityFailure(err error) bool {
	return errors.Is(err, ErrRegistryInvalidSignature) ||
		errors.Is(err, ErrRegistrySignatureMissing) ||
		errors.Is(err, ErrRegistryRollbackDetected) ||
		errors.Is(err, ErrRegistryIndexExpired) ||
		errors.Is(err, ErrRegistryRevokedKey)
}

func verifyRegistryIndexSignatureWithTwoTierSupport(indexPayload, sigRaw []byte, trustedKeys []ed25519.PublicKey, now time.Time) error {
	if len(trustedKeys) == 0 {
		return fmt.Errorf("%w: no trusted public keys", ErrRegistryInvalidPublicKey)
	}
	trimmed := strings.TrimSpace(string(sigRaw))
	if trimmed == "" {
		return fmt.Errorf("%w: empty signature", ErrRegistryInvalidSignature)
	}

	// Two-tier Root -> ReleaseKeyCert envelope (`updater.SignatureEnvelope`).
	if strings.HasPrefix(trimmed, "{") && strings.Contains(trimmed, `"key_cert"`) {
		var roots []updater.RootKey
		for _, pub := range trustedKeys {
			if len(pub) == ed25519.PublicKeySize {
				roots = append(roots, updater.RootKey{
					ID:        extmanifest.KeyIDFromEd25519PublicKey(pub),
					PublicKey: pub,
				})
			}
		}
		roots = append(roots, updater.DefaultRootKeys()...)

		var probe struct {
			KeyCert *struct {
				RootKeyID string `json:"root_key_id"`
			} `json:"key_cert"`
		}
		if json.Unmarshal([]byte(trimmed), &probe) == nil && probe.KeyCert != nil && len(trustedKeys) == 1 && len(trustedKeys[0]) == ed25519.PublicKeySize {
			if rid := strings.TrimSpace(probe.KeyCert.RootKeyID); rid != "" {
				already := false
				for _, rk := range roots {
					if rk.ID == rid {
						already = true
						break
					}
				}
				if !already {
					roots = append(roots, updater.RootKey{ID: rid, PublicKey: trustedKeys[0]})
				}
			}
		}

		// Extract revoked_key_ids from indexPayload (checked after envelope signature verification).
		var idxProbe struct {
			RevokedKeyIDs    []string `json:"revokedKeyIds"`
			RevokedKeyIDsAlt []string `json:"revoked_key_ids"`
		}
		_ = json.Unmarshal(indexPayload, &idxProbe)
		extraRevoked := append([]string(nil), idxProbe.RevokedKeyIDs...)
		extraRevoked = append(extraRevoked, idxProbe.RevokedKeyIDsAlt...)

		if now.IsZero() {
			now = time.Now().UTC()
		}
		v := updater.NewVerifier(updater.VerifierConfig{
			RootKeys: roots,
			Now:      func() time.Time { return now.UTC() },
		})
		if _, err := v.VerifyDetachedFileWithRevoked(indexPayload, []byte(trimmed), extraRevoked); err != nil {
			if errors.Is(err, updater.ErrRevokedKey) {
				return fmt.Errorf("%w: %v", ErrRegistryRevokedKey, err)
			}
			return fmt.Errorf("%w: %v", ErrRegistryInvalidSignature, err)
		}
		return nil
	}

	// Single-tier raw / base64 / hex Ed25519 detached signature.
	sig, err := decodeEd25519Signature(sigRaw)
	if err != nil {
		return err
	}
	for _, pub := range trustedKeys {
		if len(pub) == ed25519.PublicKeySize && ed25519.Verify(pub, indexPayload, sig) {
			return nil
		}
	}
	return ErrRegistryInvalidSignature
}

func validateAndAdvanceRegistryFreshness(regURL string, payload registryIndexPayload, now time.Time, allowExpired bool) error {
	if now.IsZero() {
		now = time.Now().UTC()
	}
	expRaw := strings.TrimSpace(payload.ExpiresAt)
	if expRaw == "" {
		expRaw = strings.TrimSpace(payload.ExpiresAtAlt)
	}
	if expRaw != "" && !allowExpired {
		expTime, err := time.Parse(time.RFC3339, expRaw)
		if err != nil {
			return fmt.Errorf("%w: malformed expires_at %q: %v", ErrRegistryIndexExpired, expRaw, err)
		}
		if now.UTC().After(expTime.UTC()) {
			return fmt.Errorf("%w: expired at %s (now %s)", ErrRegistryIndexExpired, expTime.UTC().Format(time.RFC3339), now.UTC().Format(time.RFC3339))
		}
	}
	if payload.Seq > 0 && strings.TrimSpace(regURL) != "" {
		key := strings.TrimSpace(regURL)
		registrySeqMu.Lock()
		prev := registryHighWaterSeq[key]
		if prev > 0 && payload.Seq < prev {
			registrySeqMu.Unlock()
			return fmt.Errorf("%w: seq %d < last_seen_seq %d", ErrRegistryRollbackDetected, payload.Seq, prev)
		}
		if payload.Seq > prev {
			registryHighWaterSeq[key] = payload.Seq
		}
		registrySeqMu.Unlock()
	}
	return nil
}
