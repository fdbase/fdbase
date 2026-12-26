package manifest

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"testing"
	"time"
)

func mustGenEd25519(t *testing.T) (ed25519.PublicKey, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	return pub, priv
}

func TestTUFLiteVerifier_DelegationsRoleScopingAndRevocations(t *testing.T) {
	rootPub, rootPriv := mustGenEd25519(t)
	t15Pub, t15Priv := mustGenEd25519(t)
	t2Pub, t2Priv := mustGenEd25519(t)
	pubPub, pubPriv := mustGenEd25519(t)
	revokedPub, revokedPriv := mustGenEd25519(t)

	now := time.Date(2026, 12, 26, 0, 0, 0, 0, time.UTC)

	rootBody := TUFRootSigned{
		SchemaVersion: 1,
		Version:       1,
		ExpiresAt:     now.Add(365 * 24 * time.Hour).Format(time.RFC3339),
		Delegations: map[TUFRole][]TUFDelegatedKey{
			TUFRoleTier15FirstParty: {
				{
					KeyID:        KeyIDFromEd25519PublicKey(t15Pub),
					PublicKeyB64: base64.StdEncoding.EncodeToString(t15Pub),
					Role:         TUFRoleTier15FirstParty,
					ExpiresAt:    now.Add(180 * 24 * time.Hour).Format(time.RFC3339),
				},
			},
			TUFRoleTier2Official: {
				{
					KeyID:        KeyIDFromEd25519PublicKey(t2Pub),
					PublicKeyB64: base64.StdEncoding.EncodeToString(t2Pub),
					Role:         TUFRoleTier2Official,
				},
				{
					KeyID:        KeyIDFromEd25519PublicKey(revokedPub),
					PublicKeyB64: base64.StdEncoding.EncodeToString(revokedPub),
					Role:         TUFRoleTier2Official,
				},
			},
			TUFRoleTier2VerifiedPublisher: {
				{
					KeyID:        KeyIDFromEd25519PublicKey(pubPub),
					PublicKeyB64: base64.StdEncoding.EncodeToString(pubPub),
					Role:         TUFRoleTier2VerifiedPublisher,
					SlugPrefixes: []string{"com.acme."},
				},
			},
		},
	}
	rootRaw, _ := json.Marshal(rootBody)
	rootDoc := &TUFRootDocument{
		Signed:     rootRaw,
		Signatures: []OfficialSignatureDocument{SignOfficialDocument(rootPriv, rootRaw)},
	}

	revBody := TUFRevocationsSigned{
		SchemaVersion: 1,
		Version:       1,
		RevokedKeyIDs: []string{KeyIDFromEd25519PublicKey(revokedPub)},
		RevokedPackages: []TUFRevokedPackage{
			{Slug: "ext-bad", Version: "1.0.0", Reason: "compromised release"},
		},
	}
	revRaw, _ := json.Marshal(revBody)
	revDoc := &TUFRevocationsDocument{
		Signed:     revRaw,
		Signatures: []OfficialSignatureDocument{SignOfficialDocument(rootPriv, revRaw)},
	}

	v, err := NewTUFLiteVerifier([]ed25519.PublicKey{rootPub}, rootDoc, revDoc, func() time.Time { return now })
	if err != nil {
		t.Fatalf("NewTUFLiteVerifier: %v", err)
	}

	payload := []byte(`{"fdbase-extension.json":"abc"}`)

	// 1. Backwards compatibility: direct root signature passes for tier15-first-party.
	rootSig, _ := json.Marshal(SignOfficialDocument(rootPriv, payload))
	if _, err := v.Verify(TUFRoleTier15FirstParty, "plugin-tables-pro", "1.0.0", "sha1", payload, rootSig); err != nil {
		t.Fatalf("direct root signature failed: %v", err)
	}

	// 2. Delegated tier15-first-party key verifies tier15 plugin.
	t15Sig, _ := json.Marshal(SignOfficialDocument(t15Priv, payload))
	if kid, err := v.Verify(TUFRoleTier15FirstParty, "plugin-tables-pro", "1.0.0", "sha1", payload, t15Sig); err != nil || kid != KeyIDFromEd25519PublicKey(t15Pub) {
		t.Fatalf("delegated tier15 verification failed: kid=%q err=%v", kid, err)
	}

	// 3. Cross-role escalation: tier2-official key MUST NOT sign tier15-first-party!
	t2Sig, _ := json.Marshal(SignOfficialDocument(t2Priv, payload))
	if _, err := v.Verify(TUFRoleTier15FirstParty, "plugin-tables-pro", "1.0.0", "sha1", payload, t2Sig); !errors.Is(err, ErrTUFRoleMismatch) {
		t.Fatalf("expected ErrTUFRoleMismatch for tier2 key signing tier15, got %v", err)
	}

	// 4. Verified publisher key succeeds for com.acme.* and fails for ext-pm!
	pubSig, _ := json.Marshal(SignOfficialDocument(pubPriv, payload))
	if _, err := v.Verify(TUFRoleTier2VerifiedPublisher, "com.acme.crm", "1.0.0", "sha2", payload, pubSig); err != nil {
		t.Fatalf("verified publisher com.acme.crm failed: %v", err)
	}
	if _, err := v.Verify(TUFRoleTier2VerifiedPublisher, "ext-pm", "1.0.0", "sha2", payload, pubSig); !errors.Is(err, ErrTUFRoleMismatch) {
		t.Fatalf("expected ErrTUFRoleMismatch for publisher signing ext-pm, got %v", err)
	}

	// 5. Revoked key is rejected.
	revSig, _ := json.Marshal(SignOfficialDocument(revokedPriv, payload))
	if _, err := v.Verify(TUFRoleTier2Official, "ext-pm", "1.0.0", "sha3", payload, revSig); !errors.Is(err, ErrTUFKeyRevoked) {
		t.Fatalf("expected ErrTUFKeyRevoked, got %v", err)
	}

	// 6. Revoked package version is rejected even with valid official key.
	if _, err := v.Verify(TUFRoleTier2Official, "ext-bad", "1.0.0", "sha4", payload, t2Sig); !errors.Is(err, ErrTUFPackageRevoked) {
		t.Fatalf("expected ErrTUFPackageRevoked, got %v", err)
	}

	// 7. Expired root.json is rejected at verifier construction time.
	_, err = NewTUFLiteVerifier([]ed25519.PublicKey{rootPub}, rootDoc, revDoc, func() time.Time { return now.Add(400 * 24 * time.Hour) })
	if !errors.Is(err, ErrTUFRootExpired) {
		t.Fatalf("expected ErrTUFRootExpired, got %v", err)
	}
}
