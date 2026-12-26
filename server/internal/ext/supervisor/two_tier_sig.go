package supervisor

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/fitout"
	"github.com/fdbase/fdbase/server/internal/platform/updater"
)

// VerifyPackageChecksumsSignature verifies signature.ed25519 over raw checksums.json using either:
//  1. Two-tier Root -> ReleaseKeyCert signature envelope (`updater.SignatureEnvelope`), enforcing
//     certificate validity windows and key revocation; or
//  2. Single-tier `fitout.SignatureDocument` for backwards compatibility with legacy `.fdbpkg` builds.
func VerifyPackageChecksumsSignature(
	checksumsRaw, sigRaw []byte,
	trustedKeys []ed25519.PublicKey,
	revokedKeyIDs []string,
) (*fitout.SignatureDocument, error) {
	trimmed := strings.TrimSpace(string(sigRaw))
	if trimmed == "" {
		return nil, ErrSignatureRequired
	}
	revSet := make(map[string]bool, len(revokedKeyIDs))
	for _, id := range revokedKeyIDs {
		if t := strings.TrimSpace(id); t != "" {
			revSet[t] = true
		}
	}

	if strings.HasPrefix(trimmed, "{") && strings.Contains(trimmed, `"key_cert"`) {
		var roots []updater.RootKey
		for _, pub := range trustedKeys {
			if len(pub) == ed25519.PublicKeySize {
				roots = append(roots, updater.RootKey{
					ID:        fitout.KeyIDFromPublicKey(pub),
					PublicKey: pub,
				})
			}
		}
		if len(roots) == 0 {
			roots = updater.DefaultRootKeys()
		} else {
			var probe struct {
				KeyCert *struct {
					RootKeyID string `json:"root_key_id"`
				} `json:"key_cert"`
			}
			if json.Unmarshal([]byte(trimmed), &probe) == nil && probe.KeyCert != nil && len(trustedKeys) == 1 && len(trustedKeys[0]) == ed25519.PublicKeySize {
				if rid := strings.TrimSpace(probe.KeyCert.RootKeyID); rid != "" {
					found := false
					for _, rk := range roots {
						if rk.ID == rid {
							found = true
							break
						}
					}
					if !found {
						roots = append(roots, updater.RootKey{ID: rid, PublicKey: trustedKeys[0]})
					}
				}
			}
		}
		v := updater.NewVerifier(updater.VerifierConfig{
			RootKeys:      roots,
			RevokedKeyIDs: revokedKeyIDs,
			Now:           func() time.Time { return time.Now().UTC() },
		})
		env, err := v.VerifyDetachedFile(checksumsRaw, []byte(trimmed))
		if err != nil {
			switch {
			case errors.Is(err, updater.ErrUnknownRootKey), errors.Is(err, updater.ErrRevokedKey):
				return nil, fmt.Errorf("%w: %v", ErrUntrustedKey, err)
			default:
				return nil, fmt.Errorf("%w: %v", ErrInvalidSignature, err)
			}
		}
		signedAt := ""
		if !env.SignedAt.IsZero() {
			signedAt = env.SignedAt.UTC().Format(time.RFC3339)
		}
		return &fitout.SignatureDocument{
			Algorithm:    fitout.SignatureAlgorithmEd25519,
			KeyID:        strings.TrimSpace(env.KeyID),
			SignatureB64: env.Signature,
			SignedAt:     signedAt,
		}, nil
	}

	doc, err := fitout.VerifyChecksumsSignature(checksumsRaw, sigRaw, trustedKeys)
	if err != nil {
		return nil, mapFitoutSigErr(err)
	}
	if doc != nil && revSet[strings.TrimSpace(doc.KeyID)] {
		return nil, fmt.Errorf("%w: signing key %q is revoked", ErrUntrustedKey, doc.KeyID)
	}
	return doc, nil
}

// ComparePluginSemver compares two semantic versions (e.g. "0.11.0" vs "0.12.0", optional leading "v").
// Returns -1 if a < b, 0 if a == b, +1 if a > b.
func ComparePluginSemver(a, b string) (int, bool) {
	majA, minA, patA, preA, okA := parseSimpleSemver(a)
	majB, minB, patB, preB, okB := parseSimpleSemver(b)
	if !okA || !okB {
		return 0, false
	}
	if majA != majB {
		if majA < majB {
			return -1, true
		}
		return 1, true
	}
	if minA != minB {
		if minA < minB {
			return -1, true
		}
		return 1, true
	}
	if patA != patB {
		if patA < patB {
			return -1, true
		}
		return 1, true
	}
	switch {
	case preA == "" && preB == "":
		return 0, true
	case preA == "" && preB != "":
		return 1, true
	case preA != "" && preB == "":
		return -1, true
	default:
		if preA < preB {
			return -1, true
		}
		if preA > preB {
			return 1, true
		}
		return 0, true
	}
}

func parseSimpleSemver(raw string) (maj, min, pat int, pre string, ok bool) {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "v")
	s = strings.TrimPrefix(s, "V")
	if idx := strings.IndexByte(s, '+'); idx >= 0 {
		s = s[:idx]
	}
	if idx := strings.IndexByte(s, '-'); idx >= 0 {
		pre = s[idx+1:]
		s = s[:idx]
	}
	parts := strings.Split(s, ".")
	if len(parts) < 2 || len(parts) > 3 {
		return 0, 0, 0, "", false
	}
	var err error
	maj, err = strconv.Atoi(parts[0])
	if err != nil || maj < 0 {
		return 0, 0, 0, "", false
	}
	min, err = strconv.Atoi(parts[1])
	if err != nil || min < 0 {
		return 0, 0, 0, "", false
	}
	if len(parts) == 3 {
		pat, err = strconv.Atoi(parts[2])
		if err != nil || pat < 0 {
			return 0, 0, 0, "", false
		}
	}
	return maj, min, pat, pre, true
}
