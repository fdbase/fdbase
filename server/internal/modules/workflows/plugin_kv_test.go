package workflows

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestPluginKVPGIsolationCapsTTLAndPurge(t *testing.T) {
	fx := openIsolatedWorkflowsPG(t)
	ctx := context.Background()

	svc := NewService(fx.pool, nil, nil)
	svc.SetVault(fx.vault)

	baseNow := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)
	curNow := baseNow
	svc.nowFn = func() time.Time { return curNow }

	// Create a second space in the same org to verify strict space isolation.
	space2ID := uuid.NewString()
	if _, err := fx.pool.Exec(ctx, `
		INSERT INTO spaces (id, org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, $3::uuid, 'team', $4, 'Second Space', '/tmp/space2')
	`, space2ID, fx.orgID, fx.userID, "space-two-"+space2ID[:8]); err != nil {
		t.Fatalf("insert second space: %v", err)
	}

	// 1. Set + Get + Upsert round-trip.
	entry, err := svc.PluginKVSet(ctx, fx.orgID, fx.spaceID, "ext-dify-runtime", "cursor", []byte("v1"), 10*time.Minute)
	if err != nil {
		t.Fatalf("PluginKVSet v1 failed: %v", err)
	}
	if string(entry.Value) != "v1" || entry.ExpiresAt == nil {
		t.Fatalf("unexpected entry: %+v", entry)
	}

	got, found, err := svc.PluginKVGet(ctx, fx.orgID, fx.spaceID, "ext-dify-runtime", "cursor")
	if err != nil || !found || string(got.Value) != "v1" {
		t.Fatalf("PluginKVGet v1 mismatch: got=%+v found=%v err=%v", got, found, err)
	}

	// Upsert overwrites cleanly.
	if _, err := svc.PluginKVSet(ctx, fx.orgID, fx.spaceID, "ext-dify-runtime", "cursor", []byte("v2"), 5*time.Minute); err != nil {
		t.Fatalf("PluginKVSet upsert v2 failed: %v", err)
	}
	got, found, err = svc.PluginKVGet(ctx, fx.orgID, fx.spaceID, "ext-dify-runtime", "cursor")
	if err != nil || !found || string(got.Value) != "v2" {
		t.Fatalf("PluginKVGet v2 mismatch: got=%+v found=%v err=%v", got, found, err)
	}

	// 2. Strict space, org-null, and plugin_slug isolation.
	if _, found, err := svc.PluginKVGet(ctx, fx.orgID, space2ID, "ext-dify-runtime", "cursor"); err != nil || found {
		t.Fatalf("expected space isolation miss for space2, found=%v err=%v", found, err)
	}
	if _, found, err := svc.PluginKVGet(ctx, fx.orgID, "", "ext-dify-runtime", "cursor"); err != nil || found {
		t.Fatalf("expected org-wide isolation miss, found=%v err=%v", found, err)
	}
	if _, found, err := svc.PluginKVGet(ctx, fx.orgID, fx.spaceID, "other-plugin", "cursor"); err != nil || found {
		t.Fatalf("expected plugin_slug isolation miss, found=%v err=%v", found, err)
	}

	// Org-wide (spaceID == "") works independently without colliding with space-scoped keys.
	if _, err := svc.PluginKVSet(ctx, fx.orgID, "", "ext-dify-runtime", "cursor", []byte("org-val"), 0); err != nil {
		t.Fatalf("PluginKVSet org-wide failed: %v", err)
	}
	gotOrg, found, err := svc.PluginKVGet(ctx, fx.orgID, "", "ext-dify-runtime", "cursor")
	if err != nil || !found || string(gotOrg.Value) != "org-val" {
		t.Fatalf("PluginKVGet org-wide mismatch: got=%+v found=%v err=%v", gotOrg, found, err)
	}

	// 3. Single-value 1 MiB hard cap.
	exactMax := bytes.Repeat([]byte("a"), MaxPluginKVValueBytes)
	if _, err := svc.PluginKVSet(ctx, fx.orgID, fx.spaceID, "ext-dify-runtime", "exact-1mib", exactMax, 0); err != nil {
		t.Fatalf("expected exact 1 MiB value to succeed, got %v", err)
	}
	oversized := bytes.Repeat([]byte("b"), MaxPluginKVValueBytes+1)
	if _, err := svc.PluginKVSet(ctx, fx.orgID, fx.spaceID, "ext-dify-runtime", "too-big", oversized, 0); !errors.Is(err, ErrPluginKVTooLarge) {
		t.Fatalf("expected ErrPluginKVTooLarge for 1 MiB + 1, got %v", err)
	}

	// 4. Delete.
	deleted, err := svc.PluginKVDelete(ctx, fx.orgID, fx.spaceID, "ext-dify-runtime", "exact-1mib")
	if err != nil || !deleted {
		t.Fatalf("PluginKVDelete expected deleted=true, got %v err=%v", deleted, err)
	}
	deletedAgain, err := svc.PluginKVDelete(ctx, fx.orgID, fx.spaceID, "ext-dify-runtime", "exact-1mib")
	if err != nil || deletedAgain {
		t.Fatalf("PluginKVDelete second call expected false, got %v err=%v", deletedAgain, err)
	}

	// 5. TTL expiration + PluginKVPurgeExpired.
	if _, err := svc.PluginKVSet(ctx, fx.orgID, fx.spaceID, "ext-dify-runtime", "short-1", []byte("exp1"), 30*time.Second); err != nil {
		t.Fatalf("PluginKVSet short-1: %v", err)
	}
	if _, err := svc.PluginKVSet(ctx, fx.orgID, fx.spaceID, "ext-dify-runtime", "short-2", []byte("exp2"), 45*time.Second); err != nil {
		t.Fatalf("PluginKVSet short-2: %v", err)
	}
	curNow = baseNow.Add(1 * time.Minute)
	if _, found, err := svc.PluginKVGet(ctx, fx.orgID, fx.spaceID, "ext-dify-runtime", "short-1"); err != nil || found {
		t.Fatalf("expected expired key short-1 to be hidden on Get, found=%v err=%v", found, err)
	}

	purged1, err := svc.PluginKVPurgeExpired(ctx, 1)
	if err != nil || purged1 != 1 {
		t.Fatalf("PluginKVPurgeExpired(limit=1) = %d, err=%v; want 1", purged1, err)
	}
	purgedRest, err := svc.PluginKVPurgeExpired(ctx, 0)
	if err != nil || purgedRest != 1 {
		t.Fatalf("PluginKVPurgeExpired(limit=0) = %d, err=%v; want 1", purgedRest, err)
	}
	// Non-expiring org-wide key must remain intact.
	if gotOrg, found, err := svc.PluginKVGet(ctx, fx.orgID, "", "ext-dify-runtime", "cursor"); err != nil || !found || string(gotOrg.Value) != "org-val" {
		t.Fatalf("non-expiring org-wide key should survive purge: got=%+v found=%v err=%v", gotOrg, found, err)
	}
}

func TestRefreshOAuth2CredentialPG_CacheRotateAndZeroSecretLeak(t *testing.T) {
	fx := openIsolatedWorkflowsPG(t)
	ctx := context.Background()

	svc := NewService(fx.pool, nil, nil)
	svc.SetVault(fx.vault)

	baseNow := time.Date(2026, 7, 1, 12, 0, 0, 0, time.UTC)
	curNow := baseNow
	svc.nowFn = func() time.Time { return curNow }

	var upstreamHits atomic.Int32
	oauthSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		if err := r.ParseForm(); err != nil {
			http.Error(w, "bad form", http.StatusBadRequest)
			return
		}
		if r.FormValue("grant_type") != "refresh_token" || r.FormValue("client_secret") != "top-secret-client" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token":  "fresh_access_token_xyz",
			"token_type":    "Bearer",
			"expires_in":    1800,
			"refresh_token": "rotated_refresh_token_999",
			"scope":         "channels:read chat:write",
		})
	}))
	defer oauthSrv.Close()

	cred, err := svc.CreateCredential(ctx, CreateCredentialInput{
		OrgID:   fx.orgID,
		SpaceID: fx.spaceID,
		Slug:    "slack-oauth",
		Name:    "Slack OAuth2",
		Kind:    CredentialKindOAuth2,
		Secret: json.RawMessage(`{
			"access_token": "cached_access_token_111",
			"refresh_token": "initial_refresh_token_000",
			"client_id": "cid-123",
			"client_secret": "top-secret-client"
		}`),
		OAuthMeta: json.RawMessage(`{
			"token_url": "` + oauthSrv.URL + `",
			"expires_at": "` + baseNow.Add(10*time.Minute).Format(time.RFC3339) + `",
			"scope": "channels:read"
		}`),
		CreatedBy: fx.userID,
	})
	if err != nil {
		t.Fatalf("CreateCredential oauth2: %v", err)
	}

	// 1. Token still valid (> 60s remaining) and force=false -> served from cache without upstream call.
	tok, err := svc.RefreshOAuth2Credential(ctx, fx.orgID, fx.spaceID, cred.ID, false, oauthSrv.Client())
	if err != nil {
		t.Fatalf("cached RefreshOAuth2Credential failed: %v", err)
	}
	if tok.AccessToken != "cached_access_token_111" || upstreamHits.Load() != 0 {
		t.Fatalf("expected cached token with 0 upstream hits, got tok=%+v hits=%d", tok, upstreamHits.Load())
	}

	// 2. Force refresh (e.g. upstream returned 401) -> refreshes via L1 and rotates secrets in Vault.
	refreshed, err := svc.RefreshOAuth2Credential(ctx, fx.orgID, fx.spaceID, cred.ID, true, oauthSrv.Client())
	if err != nil {
		t.Fatalf("forced RefreshOAuth2Credential failed: %v", err)
	}
	if refreshed.AccessToken != "fresh_access_token_xyz" || upstreamHits.Load() != 1 {
		t.Fatalf("unexpected refreshed token: %+v hits=%d", refreshed, upstreamHits.Load())
	}
	rawResult, _ := json.Marshal(refreshed)
	if strings.Contains(string(rawResult), "top-secret-client") || strings.Contains(string(rawResult), "rotated_refresh_token_999") {
		t.Fatalf("OAuth2RefreshedToken leaked secret fields: %s", rawResult)
	}

	// Verify oauth_meta_json in DB contains no plaintext secrets, while Vault secret rotated refresh_token.
	creds, err := svc.ListCredentials(ctx, fx.orgID, fx.spaceID, "")
	if err != nil || len(creds) != 1 {
		t.Fatalf("ListCredentials: len=%d err=%v", len(creds), err)
	}
	metaStr := string(creds[0].OAuthMeta)
	if strings.Contains(metaStr, "fresh_access_token_xyz") || strings.Contains(metaStr, "rotated_refresh_token_999") || strings.Contains(metaStr, "top-secret-client") {
		t.Fatalf("oauth_meta_json leaked plaintext token/secret: %s", metaStr)
	}
	resolved, err := svc.ResolveCredentialForDomain(ctx, fx.orgID, fx.spaceID, cred.ID, oauthSrv.URL)
	if err != nil {
		t.Fatalf("ResolveCredentialForDomain: %v", err)
	}
	if resolved.Secret["refresh_token"] != "rotated_refresh_token_999" || resolved.Secret["access_token"] != "fresh_access_token_xyz" {
		t.Fatalf("Vault secret was not rotated cleanly: %+v", resolved.Secret)
	}

	// 3. Domain allowlist blocks unauthorized token_url.
	restrictedCred, err := svc.CreateCredential(ctx, CreateCredentialInput{
		OrgID:          fx.orgID,
		SpaceID:        fx.spaceID,
		Slug:           "restricted-oauth",
		Name:           "Restricted OAuth",
		Kind:           CredentialKindOAuth2,
		AllowedDomains: []string{"oauth.trusted.example"},
		Secret:         json.RawMessage(`{"refresh_token":"rt","token_url":"` + oauthSrv.URL + `"}`),
		CreatedBy:      fx.userID,
	})
	if err != nil {
		t.Fatalf("CreateCredential restricted: %v", err)
	}
	if _, err := svc.RefreshOAuth2Credential(ctx, fx.orgID, fx.spaceID, restrictedCred.ID, true, oauthSrv.Client()); !errors.Is(err, ErrCredentialDomainDenied) {
		t.Fatalf("expected ErrCredentialDomainDenied for disallowed token_url, got %v", err)
	}
}

func TestPluginKVValidationUnit(t *testing.T) {
	orgID := uuid.NewString()
	spaceID := uuid.NewString()

	if _, _, _, _, err := validatePluginKVScope(orgID, spaceID, "ext-dify-runtime", "session:key"); err != nil {
		t.Fatalf("expected valid scope, got %v", err)
	}
	if _, _, _, _, err := validatePluginKVScope("bad-org", "", "ext-dify-runtime", "k"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid org_id, got %v", err)
	}
	if _, _, _, _, err := validatePluginKVScope(orgID, "bad-space", "ext-dify-runtime", "k"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid space_id, got %v", err)
	}
	if _, _, _, _, err := validatePluginKVScope(orgID, spaceID, "BAD_SLUG", "k"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad plugin_slug, got %v", err)
	}
	if _, _, _, _, err := validatePluginKVScope(orgID, spaceID, "ext-dify-runtime", "bad\x00key"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for NUL byte in key, got %v", err)
	}
	if _, _, _, _, err := validatePluginKVScope(orgID, spaceID, "ext-dify-runtime", strings.Repeat("k", MaxPluginKVKeyLength+1)); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for oversized key, got %v", err)
	}

	var nilSvc *Service
	if _, _, err := nilSvc.PluginKVGet(context.Background(), orgID, spaceID, "ext-dify", "k"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on nil service Get, got %v", err)
	}
	if _, err := nilSvc.PluginKVSet(context.Background(), orgID, spaceID, "ext-dify", "k", []byte("v"), 0); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on nil service Set, got %v", err)
	}
	if _, err := nilSvc.PluginKVDelete(context.Background(), orgID, spaceID, "ext-dify", "k"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on nil service Delete, got %v", err)
	}
	if _, err := nilSvc.PluginKVPurgeExpired(context.Background(), 10); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on nil service Purge, got %v", err)
	}
}
