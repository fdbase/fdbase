package channels

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/fdbase/fdbase/server/internal/ext/bridge"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

type safetyInboundSink struct {
	mu     sync.Mutex
	events []InboundRecordInput
}

func (s *safetyInboundSink) RecordInbound(_ context.Context, in InboundRecordInput) (InboundRecordResult, error) {
	s.mu.Lock()
	s.events = append(s.events, in)
	s.mu.Unlock()
	return InboundRecordResult{ConversationID: "conv-1", MessageSeq: 1}, nil
}

type safetyApprovalDecider struct{}

func (safetyApprovalDecider) DecideByShortID(_ context.Context, shortID, actor, decision, note string) (ApprovalDecisionResult, error) {
	return ApprovalDecisionResult{ApprovalID: shortID, Status: decision, DecidedBy: actor, DecisionNote: note}, nil
}

func TestTestKernelIsolated_Migrate_StoreCRUD_AndSupportBundle(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// Verify EmbeddedMigrations & idempotent Migrate on isolated Layer 1+2 DB.
	files := EmbeddedMigrations()
	if len(files) == 0 {
		t.Fatalf("expected embedded migrations for mod-channels, got none")
	}
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("Migrate(1st): %v", err)
	}
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("Migrate(2nd idempotent): %v", err)
	}

	store := NewStore(tk.Pool, tk.Vault)
	orgID := tk.Org.ID

	// Nil/empty LastCheck guards
	var nilStore *Store
	nilStore.RecordLastCheck("x", ChannelTestResult{OK: true})
	if nilStore.LastCheck("x") != nil || store.LastCheck("") != nil || store.LastCheck("missing") != nil {
		t.Fatalf("expected nil LastCheck for nil store / empty / missing channel")
	}

	// Store validation errors
	if _, err := store.Create(ctx, CreateChannelInput{OrgID: "bad-uuid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad org_id, got %v", err)
	}
	if _, err := store.Create(ctx, CreateChannelInput{OrgID: orgID, Kind: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad kind, got %v", err)
	}
	if _, err := store.Create(ctx, CreateChannelInput{OrgID: orgID, Kind: KindOfficialBuiltin, Driver: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad driver, got %v", err)
	}
	if _, err := store.Create(ctx, CreateChannelInput{OrgID: orgID, Kind: KindOfficialBuiltin, Driver: DriverFeishuLarkWS, Transport: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad transport, got %v", err)
	}
	if _, err := store.Create(ctx, CreateChannelInput{OrgID: orgID, Kind: KindOfficialBuiltin, Driver: DriverFeishuLarkWS, Transport: TransportBuiltin, Slug: "INVALID SLUG!"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad slug, got %v", err)
	}
	if _, err := store.Create(ctx, CreateChannelInput{OrgID: orgID, Kind: KindOfficialBuiltin, Driver: DriverFeishuLarkWS, Transport: TransportBuiltin, Slug: "ok-slug", RiskLevel: "bad-risk"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad risk_level, got %v", err)
	}
	if _, err := store.Create(ctx, CreateChannelInput{OrgID: orgID, Kind: KindOfficialBuiltin, Driver: DriverFeishuLarkWS, Transport: TransportBuiltin, Slug: "ok-slug", ManifestJSON: json.RawMessage(`[1,2]`)}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for array manifest_json, got %v", err)
	}
	if _, err := store.Create(ctx, CreateChannelInput{OrgID: orgID, Kind: KindOfficialBuiltin, Driver: DriverFeishuLarkWS, Transport: TransportBuiltin, Slug: "ok-slug", ManifestJSON: json.RawMessage(`{bad`)}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid manifest_json, got %v", err)
	}

	// Vault-required guards
	noVaultStore := NewStore(tk.Pool, nil)
	if _, err := noVaultStore.Create(ctx, CreateChannelInput{
		OrgID: orgID, Kind: KindOfficialPlugin, Driver: DriverPlugin, Transport: TransportWebhook,
		Slug: "no-vault-cred", Name: "No Vault", Credentials: map[string]any{"k": "v"},
	}); !errors.Is(err, ErrVaultRequired) {
		t.Fatalf("expected ErrVaultRequired for credentials without vault, got %v", err)
	}
	if _, err := noVaultStore.Create(ctx, CreateChannelInput{
		OrgID: orgID, Kind: KindOfficialPlugin, Driver: DriverPlugin, Transport: TransportWebhook,
		Slug: "no-vault-wh", Name: "No Vault WH", WebhookSecret: "sec-123",
	}); !errors.Is(err, ErrVaultRequired) {
		t.Fatalf("expected ErrVaultRequired for webhook_secret without vault, got %v", err)
	}

	// Create 2 channels (one enabled with secret + endpoint URL containing sensitive query token, one disabled)
	ch1, err := store.Create(ctx, CreateChannelInput{
		OrgID:             orgID,
		Kind:              KindExternalPlugin,
		Driver:            DriverPlugin,
		Transport:         TransportWebhook,
		Slug:              "hook-one",
		Name:              "", // defaults to slug
		PluginEndpointURL: "https://hooks.example.com/in?token=super_secret_query_token_999",
		Credentials:       map[string]any{"api_key": "k-secret-value"},
		WebhookSecret:     "whsec-1234567890",
		RiskLevel:         RiskOfficialAPI,
		RiskAck:           true,
		Enabled:           true,
	})
	if err != nil {
		t.Fatalf("Create ch1: %v", err)
	}
	if ch1.Name != "hook-one" || !ch1.HasCredentials || !ch1.HasWebhookSecret || ch1.RiskAckAt == nil {
		t.Fatalf("unexpected ch1 fields: %+v", ch1)
	}

	ch2, err := store.Create(ctx, CreateChannelInput{
		OrgID:     orgID,
		Kind:      KindOfficialBuiltin,
		Driver:    DriverFeishuLarkWS,
		Transport: TransportBuiltin,
		Slug:      "feishu-disabled",
		Name:      "Feishu Disabled",
		Enabled:   false,
	})
	if err != nil {
		t.Fatalf("Create ch2: %v", err)
	}

	// Duplicate slug -> ErrConflict
	if _, err := store.Create(ctx, CreateChannelInput{
		OrgID: orgID, Kind: KindOfficialBuiltin, Driver: DriverFeishuLarkWS, Transport: TransportBuiltin,
		Slug: "feishu-disabled", Name: "Dup",
	}); !errors.Is(err, ErrConflict) {
		t.Fatalf("expected ErrConflict for duplicate slug, got %v", err)
	}

	// GetBySlug & validation errors
	gotSlug, err := store.GetBySlug(ctx, orgID, "HOOK-ONE")
	if err != nil || gotSlug.ID != ch1.ID {
		t.Fatalf("GetBySlug failed: %+v err=%v", gotSlug, err)
	}
	if _, err := store.GetBySlug(ctx, "bad", "hook-one"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad orgID, got %v", err)
	}
	if _, err := store.GetBySlug(ctx, orgID, "  "); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty slug, got %v", err)
	}
	if _, err := store.GetBySlug(ctx, orgID, "no-such-slug"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound, got %v", err)
	}
	if _, err := store.Get(ctx, "bad", ch1.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for Get bad org")
	}
	if _, err := store.Get(ctx, orgID, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for Get bad id")
	}
	if _, err := store.GetSecrets(ctx, "bad", ch1.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for GetSecrets bad org")
	}
	if _, err := store.GetSecrets(ctx, orgID, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for GetSecrets bad id")
	}
	if _, err := store.GetSecretsBySlug(ctx, ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for GetSecretsBySlug empty")
	}
	if _, err := store.FindBySlugAnyOrg(ctx, ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for FindBySlugAnyOrg empty")
	}
	if _, err := store.List(ctx, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for List bad org")
	}

	// ListEnabled: both org-scoped and cross-org
	enabledOrg, err := store.ListEnabled(ctx, orgID)
	if err != nil || len(enabledOrg) != 1 || enabledOrg[0].ID != ch1.ID {
		t.Fatalf("ListEnabled(orgID) expected [ch1], got %+v err=%v", enabledOrg, err)
	}
	enabledAll, err := store.ListEnabled(ctx, "")
	if err != nil || len(enabledAll) != 1 || enabledAll[0].ID != ch1.ID {
		t.Fatalf("ListEnabled(all) expected [ch1], got %+v err=%v", enabledAll, err)
	}
	if _, err := store.ListEnabled(ctx, "not-a-uuid"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for ListEnabled bad org")
	}

	// Update: full matrix of fields + validation errors
	emptyName := "   "
	if _, err := store.Update(ctx, UpdateChannelInput{OrgID: orgID, ID: ch1.ID, Name: &emptyName}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty name update, got %v", err)
	}
	badRisk := "invalid"
	if _, err := store.Update(ctx, UpdateChannelInput{OrgID: orgID, ID: ch2.ID, RiskLevel: &badRisk}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid risk_level update, got %v", err)
	}
	unofficial := RiskUnofficialBridge
	if _, err := store.Update(ctx, UpdateChannelInput{OrgID: orgID, ID: ch2.ID, RiskLevel: &unofficial}); !errors.Is(err, ErrRiskAckRequired) {
		t.Fatalf("expected ErrRiskAckRequired updating to unofficial_bridge without risk_ack, got %v", err)
	}
	badManifest := json.RawMessage(`[]`)
	if _, err := store.Update(ctx, UpdateChannelInput{OrgID: orgID, ID: ch2.ID, ManifestJSON: &badManifest}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid manifest_json update, got %v", err)
	}
	if _, err := noVaultStore.Update(ctx, UpdateChannelInput{OrgID: orgID, ID: ch2.ID, Credentials: map[string]any{"a": "b"}}); !errors.Is(err, ErrVaultRequired) {
		t.Fatalf("expected ErrVaultRequired updating credentials without vault, got %v", err)
	}
	newWh := "whsec-new"
	if _, err := noVaultStore.Update(ctx, UpdateChannelInput{OrgID: orgID, ID: ch2.ID, WebhookSecret: &newWh}); !errors.Is(err, ErrVaultRequired) {
		t.Fatalf("expected ErrVaultRequired updating webhook_secret without vault, got %v", err)
	}
	if _, err := store.Update(ctx, UpdateChannelInput{OrgID: "bad", ID: ch2.ID}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for Update bad org")
	}
	if _, err := store.Update(ctx, UpdateChannelInput{OrgID: orgID, ID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for Update bad id")
	}
	if _, err := store.Update(ctx, UpdateChannelInput{OrgID: orgID, ID: uuid.NewString()}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for Update missing id")
	}

	// Successful Update: clear credentials, rotate & clear webhook_secret, update manifest/endpoint/name/risk_ack/enabled
	newName := "Hook One Updated"
	newEndpoint := "https://bot:supersecretpass@hooks.example.com/v2?key=sk-1234567890abcdefghijklmnop"
	newManifest := json.RawMessage(`{"version":"1.0"}`)
	ackTrue := true
	enabledTrue := true
	updated1, err := store.Update(ctx, UpdateChannelInput{
		OrgID:             orgID,
		ID:                ch1.ID,
		Name:              &newName,
		PluginEndpointURL: &newEndpoint,
		ManifestJSON:      &newManifest,
		ClearCredentials:  true,
		WebhookSecret:     &newWh,
		RiskLevel:         &unofficial,
		RiskAck:           &ackTrue,
		Enabled:           &enabledTrue,
	})
	if err != nil {
		t.Fatalf("Update ch1: %v", err)
	}
	if updated1.Name != newName || updated1.HasCredentials || !updated1.HasWebhookSecret || updated1.RiskLevel != RiskUnofficialBridge {
		t.Fatalf("unexpected updated1: %+v", updated1)
	}
	// Clear webhook secret by setting empty string & set new credentials
	emptyWh := ""
	updated2, err := store.Update(ctx, UpdateChannelInput{
		OrgID:         orgID,
		ID:            ch1.ID,
		Credentials:   map[string]any{"token": "rotated-tok"},
		WebhookSecret: &emptyWh,
	})
	if err != nil || !updated2.HasCredentials || updated2.HasWebhookSecret {
		t.Fatalf("expected credentials set and webhook secret cleared, got %+v err=%v", updated2, err)
	}

	// Scan without vault (redacted fallback, and decrypt returns ErrVaultRequired)
	noVaultCh, err := noVaultStore.Get(ctx, orgID, ch1.ID)
	if err != nil || noVaultCh.CredentialsMasked != "encrypted" {
		t.Fatalf("expected CredentialsMasked='encrypted' without vault, got %+v err=%v", noVaultCh, err)
	}
	if _, err := noVaultStore.GetSecrets(ctx, orgID, ch1.ID); !errors.Is(err, ErrVaultRequired) {
		t.Fatalf("expected ErrVaultRequired from noVaultStore.GetSecrets, got %v", err)
	}

	// SupportBundleSectionProvider: nil pool, specific org, and all orgs
	nilProv := NewSupportBundleSectionProvider(nil)
	nilData, err := nilProv(ctx, orgID)
	if err != nil {
		t.Fatalf("nil pool support bundle provider: %v", err)
	}
	if entries, ok := nilData.([]SanitizedChannelEntry); !ok || len(entries) != 0 {
		t.Fatalf("expected empty []SanitizedChannelEntry for nil pool, got %#v", nilData)
	}

	// Register into TestKernel's real SupportBundleService and verify sanitized export!
	prov := NewSupportBundleSectionProvider(tk.Pool)
	tk.SupportBundle.RegisterSectionProvider(SupportBundleSectionFilename, prov)

	orgData, err := prov(ctx, orgID)
	if err != nil {
		t.Fatalf("org support bundle provider: %v", err)
	}
	entries := orgData.([]SanitizedChannelEntry)
	if len(entries) != 2 {
		t.Fatalf("expected 2 sanitized channel entries, got %d", len(entries))
	}
	rawJSON, _ := json.Marshal(entries)
	if strings.Contains(string(rawJSON), "rotated-tok") || strings.Contains(string(rawJSON), "supersecretpass") || strings.Contains(string(rawJSON), "sk-1234567890abcdefghijklmnop") {
		t.Fatalf("support bundle leaked secret material: %s", rawJSON)
	}
	if !strings.Contains(string(rawJSON), "[REDACTED_CREDENTIALS]") {
		t.Fatalf("expected support bundle to redact URL userinfo credentials: %s", rawJSON)
	}
	allData, err := prov(ctx, "")
	if err != nil || len(allData.([]SanitizedChannelEntry)) != 2 {
		t.Fatalf("all-org support bundle provider failed: %v", err)
	}

	// Ensure SupportBundleService includes channels_sanitized.json in the generated ZIP!
	var zipBuf bytes.Buffer
	if err := tk.SupportBundle.Generate(ctx, &zipBuf, orgID); err != nil {
		t.Fatalf("SupportBundle.Generate: %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(zipBuf.Bytes()), int64(zipBuf.Len()))
	if err != nil {
		t.Fatalf("zip.NewReader: %v", err)
	}
	foundSection := false
	for _, f := range zr.File {
		if f.Name == SupportBundleSectionFilename {
			foundSection = true
			break
		}
	}
	if !foundSection {
		t.Fatalf("expected support bundle zip to include %s", SupportBundleSectionFilename)
	}

	// Delete error paths & success
	if err := store.Delete(ctx, "bad", ch2.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for Delete bad org")
	}
	if err := store.Delete(ctx, orgID, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for Delete bad id")
	}
	if err := store.Delete(ctx, orgID, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for Delete missing id")
	}
	if err := store.Delete(ctx, orgID, ch2.ID); err != nil {
		t.Fatalf("Delete ch2: %v", err)
	}
}

func TestStoreHelperFunctions(t *testing.T) {
	if MaskSecret("") != "" || MaskSecret("abc") != "****" || MaskSecret("abcdef") != "***ef" || MaskSecret("1234567890") != "***7890" {
		t.Fatalf("unexpected MaskSecret outputs")
	}
	if maskCredentialsJSON([]byte(`not-json`)) != "configured" || maskCredentialsJSON([]byte(`{}`)) != "configured" {
		t.Fatalf("unexpected maskCredentialsJSON fallback")
	}
	if mapPGError(nil) != nil {
		t.Fatalf("expected nil from mapPGError(nil)")
	}
	if !errors.Is(mapPGError(pgx.ErrNoRows), ErrNotFound) {
		t.Fatalf("expected ErrNotFound for pgx.ErrNoRows")
	}
	if !errors.Is(mapPGError(&pgconn.PgError{Code: "23505", ConstraintName: "uq"}), ErrConflict) {
		t.Fatalf("expected ErrConflict for 23505")
	}
	if !errors.Is(mapPGError(&pgconn.PgError{Code: "23514", Message: "chk"}), ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for 23514")
	}
	if IsValidKind("x") || IsValidDriver("x") || IsValidTransport("x") || IsValidRiskLevel("x") {
		t.Fatalf("expected invalid enum checks to return false")
	}
}

func TestService_Gateway_TestChannel_AndSendCardToChannel(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	store := NewStore(tk.Pool, tk.Vault)
	svc := NewService(ServiceConfig{
		Store:             store,
		EventBus:          tk.EventBus,
		OutboundNetPolicy: &netsec.Policy{AllowLoopback: true, DisableProxy: true},
	})
	t.Cleanup(func() { _ = svc.Hub().Close() })

	if svc.Store() != store {
		t.Fatalf("Store() mismatch")
	}

	sink := &safetyInboundSink{}
	svc.SetInboundSink(sink)
	svc.SetApprovalDecider(safetyApprovalDecider{})
	svc.SetDefaultThread("custom-drv", "chat-default")
	svc.SetDefaultThread("", "ignored")

	// Helper coverage: parseActionCallbackToken, extractBearerOrPluginToken
	if dec, id, ok := parseActionCallbackToken("apv:ok:123"); !ok || dec != "approved" || id != "123" {
		t.Fatalf("parseActionCallbackToken apv:ok failed")
	}
	if dec, id, ok := parseActionCallbackToken("apv:no:123"); !ok || dec != "rejected" || id != "123" {
		t.Fatalf("parseActionCallbackToken apv:no failed")
	}
	if dec, id, ok := parseActionCallbackToken("approve:456"); !ok || dec != "approved" || id != "456" {
		t.Fatalf("parseActionCallbackToken approve failed")
	}
	if dec, id, ok := parseActionCallbackToken("reject:456"); !ok || dec != "rejected" || id != "456" {
		t.Fatalf("parseActionCallbackToken reject failed")
	}
	if _, _, ok := parseActionCallbackToken("invalid"); ok {
		t.Fatalf("expected invalid token to fail")
	}
	if extractBearerOrPluginToken(nil) != "" {
		t.Fatalf("expected empty token for nil request")
	}
	qReq := httptest.NewRequest(http.MethodGet, "/ws?token=qtok123", nil)
	if got := extractBearerOrPluginToken(qReq); got != "qtok123" {
		t.Fatalf("expected query token qtok123, got %q", got)
	}

	// TestChannel matrix across transports
	orgID := tk.Org.ID
	var nilSvc *Service
	if _, err := nilSvc.TestChannel(ctx, orgID, uuid.NewString()); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for nil service TestChannel")
	}

	// 1) Disabled channel
	chDisabled, _ := store.Create(ctx, CreateChannelInput{
		OrgID: orgID, Kind: KindExternalPlugin, Driver: DriverPlugin, Transport: TransportReverseWS,
		Slug: "ch-disabled", Name: "Disabled", Enabled: false,
	})
	tr, err := svc.TestChannel(ctx, orgID, chDisabled.ID)
	if err != nil || tr.OK || tr.Status != "disabled" {
		t.Fatalf("TestChannel disabled: %+v err=%v", tr, err)
	}

	// 2) ReverseWS waiting_connection
	chWS, _ := store.Create(ctx, CreateChannelInput{
		OrgID: orgID, Kind: KindExternalPlugin, Driver: DriverPlugin, Transport: TransportReverseWS,
		Slug: "ch-ws-wait", Name: "WS Wait", WebhookSecret: "sec-1", Enabled: true,
	})
	tr, err = svc.TestChannel(ctx, orgID, chWS.ID)
	if err != nil || tr.OK || tr.Status != "waiting_connection" {
		t.Fatalf("TestChannel reverse_ws waiting: %+v err=%v", tr, err)
	}

	// 3) Webhook: invalid URL, missing secret, and ready
	chWHBadURL, _ := store.Create(ctx, CreateChannelInput{
		OrgID: orgID, Kind: KindExternalPlugin, Driver: DriverPlugin, Transport: TransportWebhook,
		Slug: "ch-wh-badurl", Name: "WH BadURL", PluginEndpointURL: "ftp://invalid", WebhookSecret: "s1", Enabled: true,
	})
	tr, err = svc.TestChannel(ctx, orgID, chWHBadURL.ID)
	if err != nil || tr.OK || tr.Status != "invalid_config" {
		t.Fatalf("TestChannel webhook bad URL: %+v err=%v", tr, err)
	}

	chWHNoSec, _ := store.Create(ctx, CreateChannelInput{
		OrgID: orgID, Kind: KindExternalPlugin, Driver: DriverPlugin, Transport: TransportWebhook,
		Slug: "ch-wh-nosec", Name: "WH NoSec", PluginEndpointURL: "https://example.com/hook", Enabled: true,
	})
	tr, err = svc.TestChannel(ctx, orgID, chWHNoSec.ID)
	if err != nil || tr.OK || tr.Status != "missing_secret" {
		t.Fatalf("TestChannel webhook missing secret: %+v err=%v", tr, err)
	}

	// Live webhook target for SendCardToChannel (200 and 500)
	var whStatus = http.StatusOK
	var whSigSeen string
	whServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		whSigSeen = r.Header.Get(bridge.HeaderSignature)
		w.WriteHeader(whStatus)
	}))
	t.Cleanup(whServer.Close)

	chWHReady, _ := store.Create(ctx, CreateChannelInput{
		OrgID: orgID, Kind: KindExternalPlugin, Driver: DriverPlugin, Transport: TransportWebhook,
		Slug: "ch-wh-ready", Name: "WH Ready", PluginEndpointURL: whServer.URL, WebhookSecret: "whsec-ready", Enabled: true,
	})
	tr, err = svc.TestChannel(ctx, orgID, chWHReady.ID)
	if err != nil || !tr.OK || tr.Status != "ready" {
		t.Fatalf("TestChannel webhook ready: %+v err=%v", tr, err)
	}

	// 4) Legacy builtin row in PG reports migrated_to_plugin cleanly without crashing
	chLegacyBuiltin, _ := store.Create(ctx, CreateChannelInput{
		OrgID: orgID, Kind: KindOfficialBuiltin, Driver: DriverFeishuLarkWS, Transport: TransportBuiltin,
		Slug: "ch-feishu-legacy", Name: "Feishu Legacy", Enabled: true,
		Credentials: map[string]any{"app_id": "cli_1", "app_secret": "sec_1"},
	})
	tr, err = svc.TestChannel(ctx, orgID, chLegacyBuiltin.ID)
	if err != nil || tr.OK || tr.Status != "migrated_to_plugin" {
		t.Fatalf("expected migrated_to_plugin for legacy builtin row, got %+v err=%v", tr, err)
	}

	// SendCardToChannel paths: nil card, empty slug, DB webhook 200 & 500, disabled, offline WS, missing, legacy builtin
	card := &extsdk.AbstractCardIR{
		CardID:       "apv_test1",
		Title:        "Approve Deploy",
		Summary:      "Deploy v2",
		FallbackText: "Deploy v2",
	}
	if _, err := svc.SendCardToChannel(ctx, orgID, "ch-wh-ready", "", nil); !errors.Is(err, bridge.ErrNilCard) {
		t.Fatalf("expected ErrNilCard, got %v", err)
	}
	if _, err := svc.SendCardToChannel(ctx, orgID, "", "", card); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty slug, got %v", err)
	}

	resWH, err := svc.SendCardToChannel(ctx, orgID, "ch-wh-ready", "thread-1", card)
	if err != nil || !resWH.OK || whSigSeen == "" {
		t.Fatalf("SendCardToChannel webhook 200 failed: %+v err=%v sig=%q", resWH, err, whSigSeen)
	}
	whStatus = http.StatusInternalServerError
	resWH500, err := svc.SendCardToChannel(ctx, orgID, "ch-wh-ready", "thread-1", card)
	if err != nil || resWH500.OK || !strings.Contains(resWH500.Error, "HTTP 500") {
		t.Fatalf("expected webhook 500 failure, got %+v err=%v", resWH500, err)
	}

	resDis, _ := svc.SendCardToChannel(ctx, orgID, "ch-disabled", "", card)
	if resDis.OK || !strings.Contains(resDis.Error, "disabled") {
		t.Fatalf("expected disabled error, got %+v", resDis)
	}
	resWSOff, _ := svc.SendCardToChannel(ctx, orgID, "ch-ws-wait", "", card)
	if resWSOff.OK || !strings.Contains(resWSOff.Error, "offline") {
		t.Fatalf("expected reverse_ws offline error, got %+v", resWSOff)
	}
	resMiss, _ := svc.SendCardToChannel(ctx, orgID, "no-such-slug", "", card)
	if resMiss.OK || !strings.Contains(resMiss.Error, "not found") {
		t.Fatalf("expected not found error, got %+v", resMiss)
	}
	resLegacy, _ := svc.SendCardToChannel(ctx, orgID, "ch-feishu-legacy", "", card)
	if resLegacy.OK || !strings.Contains(resLegacy.Error, "fdbase/plugins/channel-*") {
		t.Fatalf("expected external plugin migration hint for legacy builtin row, got %+v", resLegacy)
	}

	// System notice dedupe & failure-release behavior over Reverse WS
	failSvc := NewService(ServiceConfig{})
	t.Cleanup(func() { _ = failSvc.Hub().Close() })
	_ = startMockReverseWSPlugin(t, failSvc, "broken", "t1", nil, "boom")
	notice := SystemNotice{
		Kind:      "update_available",
		Severity:  "info",
		Title:     "Update Available",
		Summary:   "v2.0 ready",
		NoticeKey: "upd-v2",
	}
	resN, dedup, err := failSvc.BroadcastSystemNoticeCard(ctx, notice)
	if err != nil || dedup || len(resN) != 1 || resN[0].OK {
		t.Fatalf("expected failed system notice broadcast without dedupe lock, got res=%+v dedup=%v err=%v", resN, dedup, err)
	}
	if failSvc.HasSentSystemNotice("upd-v2") {
		t.Fatalf("expected failed broadcast to release dedupe key")
	}

	okSvc := NewService(ServiceConfig{})
	t.Cleanup(func() { _ = okSvc.Hub().Close() })
	_ = startMockReverseWSPlugin(t, okSvc, "ok", "t1", nil, "")
	_, dedup, err = okSvc.BroadcastSystemNoticeCard(ctx, notice)
	if err != nil || dedup || !okSvc.HasSentSystemNotice("upd-v2") {
		t.Fatalf("expected HasSentSystemNotice=true after successful broadcast")
	}
	okSvc.ResetSystemNoticeDedupe("upd-v2")
	if okSvc.HasSentSystemNotice("upd-v2") {
		t.Fatalf("expected ResetSystemNoticeDedupe(key) to clear key")
	}
	_, _, _ = okSvc.BroadcastSystemNoticeCard(ctx, notice)
	okSvc.ResetSystemNoticeDedupe("")
	if okSvc.HasSentSystemNotice("upd-v2") {
		t.Fatalf("expected ResetSystemNoticeDedupe('') to clear all keys")
	}
}
