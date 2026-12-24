package channels

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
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

type stubFeishuTransport struct {
	mu      sync.Mutex
	sent    []string
	patched []string
	sendErr error
}

func (s *stubFeishuTransport) SendInteractiveCard(_ context.Context, receiveID string, _ json.RawMessage) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sendErr != nil {
		return "", s.sendErr
	}
	s.sent = append(s.sent, receiveID)
	return "om_stub_123", nil
}

func (s *stubFeishuTransport) PatchInteractiveCard(_ context.Context, messageID string, _ json.RawMessage) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.patched = append(s.patched, messageID)
	return nil
}

type stubEmailTransport struct {
	mu      sync.Mutex
	sentTo  []string
	sendErr error
}

func (s *stubEmailTransport) SendMail(_ context.Context, to, _, _, _ string) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sendErr != nil {
		return "", s.sendErr
	}
	s.sentTo = append(s.sentTo, to)
	return "<msg-stub@example.com>", nil
}

type stubWeComTransport struct {
	mu      sync.Mutex
	sent    []string
	updated []string
	sendErr error
}

func (s *stubWeComTransport) SendTemplateCard(_ context.Context, target string, _ json.RawMessage) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.sendErr != nil {
		return "", s.sendErr
	}
	s.sent = append(s.sent, target)
	return "wc_stub_1", nil
}

func (s *stubWeComTransport) UpdateTemplateCard(_ context.Context, responseCode string, _ json.RawMessage) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.updated = append(s.updated, responseCode)
	return nil
}

type stubFailingBuiltinDriver struct {
	slug    string
	sendErr error
	onStart func(ctx context.Context, emit func(context.Context, DriverEvent)) error
}

func (d *stubFailingBuiltinDriver) DriverName() string { return d.slug }
func (d *stubFailingBuiltinDriver) Capability() bridge.CardCapability {
	return bridge.CardCapability{
		Tier:             bridge.TierPlaintextCommand,
		MaxCallbackBytes: extsdk.MaxCallbackTokenBytes,
	}
}
func (d *stubFailingBuiltinDriver) Start(ctx context.Context, emit func(context.Context, DriverEvent)) error {
	if d.onStart != nil {
		return d.onStart(ctx, emit)
	}
	<-ctx.Done()
	return ctx.Err()
}
func (d *stubFailingBuiltinDriver) Stop(_ context.Context) error { return nil }
func (d *stubFailingBuiltinDriver) SendCard(_ context.Context, _ string, _ *extsdk.AbstractCardIR) (string, error) {
	if d.sendErr != nil {
		return "", d.sendErr
	}
	return "stub-msg-1", nil
}
func (d *stubFailingBuiltinDriver) UpdateCard(_ context.Context, _, _ string, _ *extsdk.AbstractCardIR) error {
	return nil
}
func (d *stubFailingBuiltinDriver) Health() DriverHealth {
	return DriverHealth{Driver: d.slug, State: "running"}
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

func TestService_BuiltinsLifecycle_TestChannel_AndSendCardToChannel(t *testing.T) {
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

	if svc.Store() != store {
		t.Fatalf("Store() mismatch")
	}

	sink := &safetyInboundSink{}
	svc.SetInboundSink(sink)
	svc.SetApprovalDecider(safetyApprovalDecider{})
	svc.SetDefaultThread("custom-drv", "chat-default")
	svc.SetDefaultThread("", "ignored")

	// Start/Stop builtin supervised driver and emit a DriverEvent to exercise driverEventToPluginEvent
	emitted := make(chan struct{}, 1)
	drv := &stubFailingBuiltinDriver{
		slug: "custom-drv",
		onStart: func(dctx context.Context, emit func(context.Context, DriverEvent)) error {
			emit(dctx, DriverEvent{
				Driver:            "feishu",
				DeliveryID:        "drv-ev-1",
				Type:              EventTypeInboundMessage,
				ExternalThreadKey: "oc_123",
				SenderHandle:      "ou_1",
				ContentMarkdown:   "hello from supervised driver",
			})
			select {
			case emitted <- struct{}{}:
			default:
			}
			<-dctx.Done()
			return dctx.Err()
		},
	}
	svc.RegisterBuiltin("custom-drv", drv, "chat-default")
	runCtx, runCancel := context.WithCancel(ctx)
	if err := svc.StartBuiltins(runCtx); err != nil {
		t.Fatalf("StartBuiltins: %v", err)
	}
	select {
	case <-emitted:
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for driver emit")
	}
	health := svc.BuiltinHealth()
	if len(health) != 1 || health["custom-drv"].State != "running" {
		t.Fatalf("unexpected BuiltinHealth: %+v", health)
	}
	runCancel()
	if err := svc.StopBuiltins(ctx); err != nil {
		t.Fatalf("StopBuiltins: %v", err)
	}

	sink.mu.Lock()
	gotCount := len(sink.events)
	sink.mu.Unlock()
	if gotCount != 1 {
		t.Fatalf("expected 1 inbound event from supervised driver, got %d", gotCount)
	}

	// Helper coverage: parseActionCallbackToken, extractBearerOrPluginToken, transportLabel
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
	if transportLabel(true) != TransportBuiltin || transportLabel(false) != TransportReverseWS {
		t.Fatalf("unexpected transportLabel values")
	}

	// TestChannel matrix across transports and drivers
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

	// 4) Builtin channels: missing credentials, Feishu valid/invalid, WeCom legacy app_id/app_secret, Email valid/invalid
	chNoCred, _ := store.Create(ctx, CreateChannelInput{
		OrgID: orgID, Kind: KindOfficialBuiltin, Driver: DriverFeishuLarkWS, Transport: TransportBuiltin,
		Slug: "ch-feishu-nocred", Name: "NoCred", Enabled: true,
	})
	tr, _ = svc.TestChannel(ctx, orgID, chNoCred.ID)
	if tr.OK || tr.Status != "missing_credentials" {
		t.Fatalf("expected missing_credentials, got %+v", tr)
	}

	chFeishuOK, _ := store.Create(ctx, CreateChannelInput{
		OrgID: orgID, Kind: KindOfficialBuiltin, Driver: DriverFeishuLarkWS, Transport: TransportBuiltin,
		Slug: "ch-feishu-ok", Name: "Feishu OK", Enabled: true,
		Credentials: map[string]any{"app_id": "cli_1", "app_secret": "sec_1"},
	})
	tr, _ = svc.TestChannel(ctx, orgID, chFeishuOK.ID)
	if !tr.OK || tr.Status != "ready" {
		t.Fatalf("expected feishu ready, got %+v", tr)
	}

	chWeComLegacy, _ := store.Create(ctx, CreateChannelInput{
		OrgID: orgID, Kind: KindOfficialBuiltin, Driver: DriverWeComOpenWS, Transport: TransportBuiltin,
		Slug: "ch-wecom-legacy", Name: "WeCom Legacy", Enabled: true,
		Credentials: map[string]any{"app_id": "ww_corp", "app_secret": "ww_sec"},
	})
	tr, _ = svc.TestChannel(ctx, orgID, chWeComLegacy.ID)
	if !tr.OK || tr.Status != "ready" {
		t.Fatalf("expected wecom legacy ready, got %+v", tr)
	}

	chEmailLegacy, _ := store.Create(ctx, CreateChannelInput{
		OrgID: orgID, Kind: KindOfficialBuiltin, Driver: DriverEmailIMAPSMTP, Transport: TransportBuiltin,
		Slug: "ch-email-ok", Name: "Email OK", Enabled: true,
		Credentials: map[string]any{
			"app_id": "bot@example.com", "app_secret": "pass123",
			"imap_host": "imap.example.com", "imap_port": 993,
			"smtp_host": "smtp.example.com", "smtp_port": 587,
		},
	})
	tr, _ = svc.TestChannel(ctx, orgID, chEmailLegacy.ID)
	if !tr.OK || tr.Status != "ready" {
		t.Fatalf("expected email ready, got %+v", tr)
	}

	chEmailBad, _ := store.Create(ctx, CreateChannelInput{
		OrgID: orgID, Kind: KindOfficialBuiltin, Driver: DriverEmailOAuth2, Transport: TransportBuiltin,
		Slug: "ch-email-bad", Name: "Email Bad", Enabled: true,
		Credentials: map[string]any{"username": "u@example.com"},
	})
	tr, _ = svc.TestChannel(ctx, orgID, chEmailBad.ID)
	if tr.OK || tr.Status != "invalid_config" {
		t.Fatalf("expected email invalid_config, got %+v", tr)
	}

	// SendCardToChannel paths: nil card, empty slug, DB webhook 200 & 500, disabled, offline WS, missing endpoint, unsupported driver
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
	resEmailUnsup, _ := svc.SendCardToChannel(ctx, orgID, "ch-email-ok", "", card)
	if resEmailUnsup.OK || !strings.Contains(resEmailUnsup.Error, "not configured") {
		t.Fatalf("expected unsupported direct dispatch for email, got %+v", resEmailUnsup)
	}

	// SendCardToChannel via DB fallback for Feishu & WeCom hitting local httptest servers
	feishuSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(r.URL.Path, "tenant_access_token") {
			_, _ = w.Write([]byte(`{"code":0,"tenant_access_token":"t-tok","expire":7200}`))
			return
		}
		_, _ = w.Write([]byte(`{"code":0,"data":{"message_id":"om_live_1"}}`))
	}))
	t.Cleanup(feishuSrv.Close)
	_, _ = store.Create(ctx, CreateChannelInput{
		OrgID: orgID, Kind: KindOfficialBuiltin, Driver: DriverFeishuLarkWS, Transport: TransportBuiltin,
		Slug: "ch-feishu-live", Name: "Feishu Live", Enabled: true,
		Credentials: map[string]any{"app_id": "cli_x", "app_secret": "sec_x", "api_base_url": feishuSrv.URL, "default_receive_id": "oc_chat1"},
	})
	resFLive, err := svc.SendCardToChannel(ctx, "", "ch-feishu-live", "", card)
	if err != nil || !resFLive.OK || resFLive.ExternalMsgID != "om_live_1" {
		t.Fatalf("SendCardToChannel feishu DB fallback failed: %+v err=%v", resFLive, err)
	}

	wecomSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(r.URL.Path, "gettoken") {
			_, _ = w.Write([]byte(`{"errcode":0,"access_token":"wc-tok","expires_in":7200}`))
			return
		}
		_, _ = w.Write([]byte(`{"errcode":0,"msgid":"wc_msg_99"}`))
	}))
	t.Cleanup(wecomSrv.Close)
	_, _ = store.Create(ctx, CreateChannelInput{
		OrgID: orgID, Kind: KindOfficialBuiltin, Driver: DriverWeComApp, Transport: TransportBuiltin,
		Slug: "ch-wecom-live", Name: "WeCom Live", Enabled: true,
		Credentials: map[string]any{"app_id": "ww_x", "app_secret": "ww_sec", "agent_id": "10001", "api_base_url": wecomSrv.URL, "default_target": "@all"},
	})
	resWLive, err := svc.SendCardToChannel(ctx, orgID, "ch-wecom-live", "", card)
	if err != nil || !resWLive.OK || resWLive.ExternalMsgID != "wc_msg_99" {
		t.Fatalf("SendCardToChannel wecom DB fallback failed: %+v err=%v", resWLive, err)
	}

	// System notice dedupe & failure-release behavior
	failSvc := NewService(ServiceConfig{})
	failSvc.RegisterBuiltin("broken", &stubFailingBuiltinDriver{slug: "broken", sendErr: errors.New("boom")}, "t1")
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
	okSvc.RegisterBuiltin("ok", &stubFailingBuiltinDriver{slug: "ok"}, "t1")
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

func TestBuiltinDrivers_Feishu_WeCom_Email_AndTransports(t *testing.T) {
	ctx := context.Background()
	card := &extsdk.AbstractCardIR{
		CardID:       "apv_drv1",
		Title:        "Card Title",
		Summary:      "Card Summary",
		FallbackText: "Fallback",
	}

	// 1. Feishu driver lifecycle + ParseFeishuEvent
	if _, err := NewFeishuLarkWSDriver(FeishuConfig{}, nil); !errors.Is(err, ErrDriverConfigInvalid) {
		t.Fatalf("expected ErrDriverConfigInvalid for empty FeishuConfig")
	}
	ft := &stubFeishuTransport{}
	fd, err := NewFeishuLarkWSDriver(FeishuConfig{AppID: "cli_1", AppSecret: "sec_1"}, ft)
	if err != nil {
		t.Fatalf("NewFeishuLarkWSDriver: %v", err)
	}
	if fd.DriverName() != DriverFeishuLarkWS || fd.Health().State != "stopped" {
		t.Fatalf("unexpected Feishu driver metadata/health: %+v", fd.Health())
	}
	fctx, fcancel := context.WithCancel(ctx)
	done := make(chan error, 1)
	go func() { done <- fd.Start(fctx, nil) }()
	time.Sleep(20 * time.Millisecond)
	fcancel()
	<-done
	_ = fd.Stop(ctx)

	if _, err := fd.SendCard(ctx, "", card); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput when feishu target is empty, got %v", err)
	}
	if msgID, err := fd.SendCard(ctx, "oc_chat1", card); err != nil || msgID != "om_stub_123" {
		t.Fatalf("Feishu SendCard failed: %q err=%v", msgID, err)
	}
	if err := fd.UpdateCard(ctx, "oc_chat1", "om_stub_123", card); err != nil {
		t.Fatalf("Feishu UpdateCard failed: %v", err)
	}

	// ParseFeishuEvent: card.action.trigger, im.message.receive_v1, unsupported, malformed
	evCard, err := ParseFeishuEvent([]byte(`{"header":{"event_id":"ev1","event_type":"card.action.trigger"},"event":{"operator":{"open_id":"ou_1"},"action":{"value":{"card_id":"c1","action_id":"approve","callback_token":"apv:ok:1"}},"context":{"open_message_id":"om_1","open_chat_id":"oc_1"}}}`))
	if err != nil || evCard.Type != EventTypeCardAction || evCard.CallbackToken != "apv:ok:1" {
		t.Fatalf("ParseFeishuEvent card.action.trigger failed: %+v err=%v", evCard, err)
	}
	evMsg, err := ParseFeishuEvent([]byte(`{"header":{"event_id":"ev2","event_type":"im.message.receive_v1"},"event":{"sender":{"sender_id":{"open_id":"ou_2"}},"message":{"message_id":"om_2","chat_id":"oc_2","chat_type":"group","message_type":"text","content":"{\"text\":\"hello feishu\"}"}}}`))
	if err != nil || evMsg.Type != EventTypeInboundMessage || !evMsg.IsGroup || evMsg.ContentMarkdown != "hello feishu" {
		t.Fatalf("ParseFeishuEvent im.message.receive_v1 failed: %+v err=%v", evMsg, err)
	}
	if _, err := ParseFeishuEvent([]byte(`{"header":{"event_type":"unknown"}}`)); err == nil {
		t.Fatalf("expected error for unsupported feishu event_type")
	}
	if _, err := ParseFeishuEvent([]byte(`not-json`)); err == nil {
		t.Fatalf("expected error for malformed feishu JSON")
	}

	// 2. WeCom driver lifecycle + EffectiveLockKey + UpdateCard
	if _, err := NewWeComOpenWSDriver(WeComConfig{}, nil, nil); !errors.Is(err, ErrDriverConfigInvalid) {
		t.Fatalf("expected ErrDriverConfigInvalid for empty WeComConfig")
	}
	wcfg := WeComConfig{CorpID: "ww1", Secret: "s1"}
	if wcfg.EffectiveLockKey() != "im:wecom:openws:ww1" {
		t.Fatalf("unexpected default WeCom lock key: %q", wcfg.EffectiveLockKey())
	}
	wcfg.LockKey = "custom-lock"
	if wcfg.EffectiveLockKey() != "custom-lock" {
		t.Fatalf("unexpected custom WeCom lock key: %q", wcfg.EffectiveLockKey())
	}
	wt := &stubWeComTransport{}
	wd, err := NewWeComOpenWSDriver(wcfg, nil, wt)
	if err != nil {
		t.Fatalf("NewWeComOpenWSDriver: %v", err)
	}
	if err := wd.UpdateCard(ctx, "", "resp-code-1", card); err != nil {
		t.Fatalf("WeCom UpdateCard failed: %v", err)
	}
	_ = wd.Stop(ctx)

	// 3. EmailDriver + EmailConfig.Validate + ParseRawEmail multipart/attachments
	for _, bad := range []EmailConfig{
		{},
		{Username: "u@e.com"},
		{Username: "u@e.com", IMAPHost: "i", SMTPHost: "s", IMAPPort: -1, SMTPPort: 587},
		{Username: "u@e.com", IMAPHost: "i", SMTPHost: "s", IMAPPort: 993, SMTPPort: 587, Driver: DriverEmailIMAPSMTP},
		{Username: "u@e.com", IMAPHost: "i", SMTPHost: "s", IMAPPort: 993, SMTPPort: 587, Driver: DriverEmailOAuth2},
		{Username: "u@e.com", IMAPHost: "i", SMTPHost: "s", IMAPPort: 993, SMTPPort: 587, Driver: "unknown"},
	} {
		if err := bad.Validate(); !errors.Is(err, ErrDriverConfigInvalid) {
			t.Fatalf("expected ErrDriverConfigInvalid for %+v, got %v", bad, err)
		}
	}

	et := &stubEmailTransport{}
	ed, err := NewEmailDriver(EmailConfig{
		Driver: DriverEmailIMAPSMTP, Username: "bot@example.com", Password: "pw",
		IMAPHost: "imap.example.com", IMAPPort: 993, SMTPHost: "smtp.example.com", SMTPPort: 587,
		PWABaseURL: "https://app.example.com", PWASignSecret: "sign-sec",
	}, et)
	if err != nil {
		t.Fatalf("NewEmailDriver: %v", err)
	}
	if ed.DriverName() != DriverEmailIMAPSMTP || ed.Health().State != "stopped" {
		t.Fatalf("unexpected EmailDriver metadata/health")
	}
	ectx, ecancel := context.WithCancel(ctx)
	edone := make(chan error, 1)
	go func() { edone <- ed.Start(ectx, nil) }()
	time.Sleep(20 * time.Millisecond)
	ecancel()
	<-edone
	_ = ed.Stop(ctx)

	if _, err := ed.SendCard(ctx, "", card); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty recipient, got %v", err)
	}
	if err := ed.UpdateCard(ctx, "alice@example.com", "m1", card); err != nil {
		t.Fatalf("EmailDriver UpdateCard: %v", err)
	}
	if err := ed.UpdateCard(ctx, "", "m1", card); err != nil {
		t.Fatalf("EmailDriver UpdateCard empty threadKey should be nil: %v", err)
	}

	edNoTx, _ := NewEmailDriver(EmailConfig{
		Driver: DriverEmailOAuth2, Username: "bot@example.com", OAuthAccessToken: "tok",
		IMAPHost: "imap.example.com", IMAPPort: 993, SMTPHost: "smtp.example.com", SMTPPort: 587,
	}, nil)
	if _, err := edNoTx.SendCard(ctx, "a@b.com", card); !errors.Is(err, ErrDriverNotStarted) {
		t.Fatalf("expected ErrDriverNotStarted when transport is nil, got %v", err)
	}

	// ParseRawEmail with multipart/mixed containing text/plain, text/html, base64 attachment, and References
	attB64 := base64.StdEncoding.EncodeToString([]byte("hello attachment"))
	rawMail := strings.Join([]string{
		"From: Alice <alice@example.com>",
		"To: bot@example.com",
		"Subject: =?UTF-8?B?VGVzdCBTdWJqZWN0?=",
		"Message-ID: <msg-2@example.com>",
		"References: <root-1@example.com> <msg-1@example.com>",
		"Date: Mon, 02 Jan 2026 15:04:05 +0000",
		"Content-Type: multipart/mixed; boundary=\"bnd123\"",
		"",
		"--bnd123",
		"Content-Type: text/plain; charset=utf-8",
		"",
		"Plain body text",
		"--bnd123",
		"Content-Type: text/html; charset=utf-8",
		"",
		"<p>HTML body</p>",
		"--bnd123",
		"Content-Type: application/pdf; name=\"report.pdf\"",
		"Content-Disposition: attachment; filename=\"report.pdf\"",
		"Content-Transfer-Encoding: base64",
		"",
		attB64,
		"--bnd123--",
		"",
	}, "\r\n")
	parsed, err := ParseRawEmail([]byte(rawMail))
	if err != nil {
		t.Fatalf("ParseRawEmail multipart: %v", err)
	}
	if parsed.ThreadKey != "root-1@example.com" || parsed.Subject != "Test Subject" || parsed.TextBody != "Plain body text" || parsed.HTMLBody != "<p>HTML body</p>" || len(parsed.Attachments) != 1 || parsed.Attachments[0].FileName != "report.pdf" {
		t.Fatalf("unexpected ParsedEmail: %+v", parsed)
	}

	// Transport helpers: FeishuAPITransport SetClock, SendTextMessage, inferFeishuReceiveIDType, WeCom SetClock, OAuth2 Invalidate
	feishuSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if strings.Contains(r.URL.Path, "tenant_access_token") {
			_, _ = w.Write([]byte(`{"code":0,"tenant_access_token":"t1","expire":7200}`))
			return
		}
		_, _ = w.Write([]byte(`{"code":0,"data":{"message_id":"om_txt_1"}}`))
	}))
	t.Cleanup(feishuSrv.Close)
	fapi := NewFeishuAPITransport(FeishuConfig{AppID: "a", AppSecret: "b", APIBaseURL: feishuSrv.URL}, feishuSrv.Client())
	fapi.SetClock(func() time.Time { return time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC) })
	if mid, err := fapi.SendTextMessage(ctx, "ou_user1", "hi"); err != nil || mid != "om_txt_1" {
		t.Fatalf("SendTextMessage failed: %q err=%v", mid, err)
	}
	if inferFeishuReceiveIDType("oc_1") != "chat_id" || inferFeishuReceiveIDType("ou_1") != "open_id" || inferFeishuReceiveIDType("on_1") != "union_id" || inferFeishuReceiveIDType("a@b.com") != "email" {
		t.Fatalf("unexpected inferFeishuReceiveIDType results")
	}
	wapi := NewHTTPWeComTransport(WeComConfig{CorpID: "c", Secret: "s"}, nil)
	wapi.SetClock(func() time.Time { return time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC) })

	oauthTS, err := NewOAuth2TokenSource(XOAUTH2TokenConfig{ProviderPreset: "microsoft365", StaticAccessToken: "static-tok"})
	if err != nil {
		t.Fatalf("NewOAuth2TokenSource: %v", err)
	}
	oauthTS.Invalidate()
	if _, err := NewOAuth2TokenSource(XOAUTH2TokenConfig{}); !errors.Is(err, ErrXOAUTH2AuthFailed) {
		t.Fatalf("expected ErrXOAUTH2AuthFailed for empty XOAUTH2TokenConfig")
	}
}
