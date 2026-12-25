package updater

import (
	"encoding/json"
	"errors"
	"testing"
	"time"
)

func TestVerifyManifest_AirGapEnforcesSignedManifestTimestampInCertWindow_P3(t *testing.T) {
	kb := newTestKeyBundle(t)

	vAirGap := NewVerifier(VerifierConfig{
		RootKeys:     []RootKey{{ID: kb.rootID, PublicKey: kb.rootPub}},
		AllowExpired: true,
		Now:          func() time.Time { return kb.cert.NotAfter.Add(48 * time.Hour) },
	})

	// 1. Forged envelope signed_at INSIDE [NotBefore, NotAfter], but signed manifestBytes
	//    has published_at AFTER cert.NotAfter -> MUST be rejected!
	mAfter := sampleManifest(90, kb.now.Add(10*24*time.Hour), kb.releaseID)
	mAfter.PublishedAt = kb.cert.NotAfter.Add(2 * time.Hour)
	mAfter.GeneratedAt = time.Time{}
	mAfterBytes, err := json.Marshal(mAfter)
	if err != nil {
		t.Fatal(err)
	}
	sigForgedWindow, err := SignManifest(mAfterBytes, kb.releasePriv, kb.cert, kb.now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := vAirGap.VerifyManifest(mAfterBytes, sigForgedWindow); !errors.Is(err, ErrKeyCertExpired) {
		t.Fatalf("expected ErrKeyCertExpired when manifest published_at > cert.NotAfter despite valid envelope signed_at, got %v", err)
	}

	// 2. Manifest published_at BEFORE cert.NotBefore -> MUST be rejected!
	mBefore := sampleManifest(91, kb.now.Add(10*24*time.Hour), kb.releaseID)
	mBefore.PublishedAt = kb.cert.NotBefore.Add(-2 * time.Hour)
	mBefore.GeneratedAt = time.Time{}
	mBeforeBytes, _ := json.Marshal(mBefore)
	sigBefore, _ := SignManifest(mBeforeBytes, kb.releasePriv, kb.cert, kb.now)
	if _, err := vAirGap.VerifyManifest(mBeforeBytes, sigBefore); !errors.Is(err, ErrKeyCertExpired) {
		t.Fatalf("expected ErrKeyCertExpired when manifest published_at < cert.NotBefore, got %v", err)
	}

	// 3. Manifest missing both published_at and generated_at in air-gap mode -> fail closed!
	mMissingTS := sampleManifest(92, kb.now.Add(10*24*time.Hour), kb.releaseID)
	mMissingTS.PublishedAt = time.Time{}
	mMissingTS.GeneratedAt = time.Time{}
	mMissingTSBytes, _ := json.Marshal(mMissingTS)
	sigMissingTS, _ := SignManifest(mMissingTSBytes, kb.releasePriv, kb.cert, kb.now)
	if _, err := vAirGap.VerifyManifest(mMissingTSBytes, sigMissingTS); !errors.Is(err, ErrKeyCertExpired) {
		t.Fatalf("expected ErrKeyCertExpired when manifest has zero published_at/generated_at in air-gap mode, got %v", err)
	}

	// 4. Valid manifest with published_at inside [NotBefore, NotAfter] succeeds!
	mValid := sampleManifest(93, kb.now.Add(10*24*time.Hour), kb.releaseID)
	mValid.PublishedAt = kb.now
	mValidBytes, _ := json.Marshal(mValid)
	sigValid, _ := SignManifest(mValidBytes, kb.releasePriv, kb.cert, kb.now)
	if _, err := vAirGap.VerifyManifest(mValidBytes, sigValid); err != nil {
		t.Fatalf("expected valid air-gap manifest with published_at inside cert window to succeed, got %v", err)
	}
}
