package kbconnectors_test

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	extwire "github.com/realchendahuang/fdbase/server/internal/ext/wire"
	"github.com/realchendahuang/fdbase/server/internal/modules/kbconnectors"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk/wireclient"
)

type mockConnectorState struct {
	mu                 sync.Mutex
	slug               string
	egressDomains      []string
	reauthRequired     bool
	pages              map[string]extsdk.ConnectorSyncDeltaOutput
	aclMappings        []extsdk.ExternalACLSubjectMapping
	seenSecrets        map[string]string
	lastProbeCount     int
	liveSearchDocTitle string
}

func startMockConnectorSidecar(
	t *testing.T,
	transport string,
	endpoint string,
	token string,
	state *mockConnectorState,
) (cancel func()) {
	t.Helper()
	trKind := extsdk.TransportReverseWS
	if transport == string(extsdk.TransportStreamableHTTP) {
		trKind = extsdk.TransportStreamableHTTP
	}

	manifest := &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase." + state.slug,
		Slug:          state.slug,
		Version:       "1.0.0",
		Name:          map[string]string{"en": "Mock KB Connector", "zh-CN": "模拟知识库连接器"},
		Description:   map[string]string{"en": "Mock connector for wire v2 tests", "zh-CN": "测试用连接器"},
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:        extsdk.TierSidecar,
			Transport:   trKind,
			Endpoint:    endpoint,
			Healthcheck: "/healthz",
		},
		ConfigSchema: map[string]any{
			"type": "object",
			"properties": map[string]any{
				"app_secret": map[string]any{"type": "string", "x-secret": true},
			},
		},
		Provides: []string{extsdk.CapKBConnectorV1},
		Permissions: extsdk.Permissions{
			RequiredRole:  extsdk.RoleMember,
			Scopes:        []string{"space:read"},
			EgressDomains: state.egressDomains,
		},
	}

	client := wireclient.New(wireclient.Config{
		Slug:              state.slug,
		Version:           "1.0.0",
		Transport:         transport,
		Endpoint:          endpoint,
		Token:             token,
		HeartbeatInterval: -1,
		Manifest:          manifest,
		Capabilities: []string{
			extsdk.CapabilityKBConnector,
			wireclient.MethodToolList,
			wireclient.MethodToolInvoke,
			wireclient.MethodSearchQuery,
			wireclient.MethodResourceResolve,
			wireclient.MethodPluginHealth,
		},
		SearchProvider:    "ext:" + state.slug,
		ResourceProviders: []string{"ext:" + state.slug},
	})

	client.HandleTools(extsdk.ConnectorToolSpecs(state.slug), func(_ context.Context, inv extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
		state.mu.Lock()
		defer state.mu.Unlock()
		switch inv.ToolName {
		case extsdk.ToolConnectorHealthProbe:
			var in extsdk.ConnectorHealthProbeInput
			_ = json.Unmarshal(inv.Arguments, &in)
			state.seenSecrets = in.Secrets
			state.lastProbeCount++
			out := extsdk.ConnectorHealthProbeOutput{
				OK:                 !state.reauthRequired,
				Status:             extsdk.ConnectorStatusReady,
				ReauthRequired:     state.reauthRequired,
				RateLimitRemaining: 95,
				WebhookActive:      true,
				CheckedAt:          time.Now().UTC(),
			}
			if state.reauthRequired {
				out.Status = extsdk.ConnectorStatusReauthRequired
				out.Message = "upstream token expired: " + in.Secrets["app_secret"]
			}
			raw, _ := json.Marshal(out)
			return &extsdk.ToolResult{Data: raw}, nil

		case extsdk.ToolConnectorSyncDelta:
			var in extsdk.ConnectorSyncDeltaInput
			_ = json.Unmarshal(inv.Arguments, &in)
			state.seenSecrets = in.Secrets
			out := state.pages[in.Cursor]
			raw, _ := json.Marshal(out)
			return &extsdk.ToolResult{Data: raw}, nil

		case extsdk.ToolConnectorResolveACL:
			out := extsdk.ConnectorResolveACLOutput{
				Mappings: state.aclMappings,
			}
			raw, _ := json.Marshal(out)
			return &extsdk.ToolResult{Data: raw}, nil

		default:
			return nil, &wireclient.RPCError{Code: wireclient.CodeMethodNotFound, Message: "unknown tool"}
		}
	}).HandleSearch("ext:"+state.slug, func(_ context.Context, _ extsdk.Principal, q extsdk.SearchQuery) (*extsdk.SearchResponse, error) {
		state.mu.Lock()
		title := state.liveSearchDocTitle
		state.mu.Unlock()
		if title == "" {
			title = "Federated Live Wiki Page"
		}
		return &extsdk.SearchResponse{
			Hits: []extsdk.SearchHit{
				{
					URI:       "fdb://org-all/ext:" + state.slug + "/doc/live_page_1",
					Title:     title,
					Snippet:   "Live query matched: " + q.Query,
					Kind:      "doc",
					Provider:  "ext:" + state.slug,
					SpaceSlug: "org-all",
					Score:     0.98,
				},
			},
			TotalHint: 1,
		}, nil
	}).HandleResource([]string{"ext:" + state.slug}, func(_ context.Context, _ extsdk.Principal, rawURI string) (*extsdk.ResolvedResource, error) {
		return &extsdk.ResolvedResource{
			URI:       rawURI,
			Title:     "Federated Live Wiki Page",
			Kind:      "doc",
			Provider:  "ext:" + state.slug,
			SpaceSlug: "org-all",
			MimeType:  "text/markdown",
			Summary:   "Resolved live over ext/wire v2",
		}, nil
	})

	runCtx, runCancel := context.WithCancel(context.Background())
	doneCh := make(chan struct{})
	go func() {
		defer close(doneCh)
		_ = client.Run(runCtx)
	}()

	select {
	case <-client.Ready():
	case <-time.After(5 * time.Second):
		runCancel()
		<-doneCh
		t.Fatalf("mock connector %q failed to complete plugin.register over %s", state.slug, transport)
	}

	return func() {
		runCancel()
		<-doneCh
	}
}

// TestWireV2_IncrementalSync_ACLMirror_AttachmentStream_And_LIFOTeardown verifies the full
// end-to-end flow over BOTH Reverse WS and Streamable HTTP transports:
//   - plugin.register with cap.kb.connector/v1
//   - paginated connector.sync_delta (cursor advancement, tombstone deletion, zero-Base64 AttachmentRef stream)
//   - connector.resolve_acl + space_grants intersection -> allowed_principals TEXT[]
//   - L2 CloudEvents resource.upserted & resource.deleted emission
//   - Cordis Scope LIFO cleanup on sidecar disconnect while synced data sovereignty remains intact
func TestWireV2_IncrementalSync_ACLMirror_AttachmentStream_And_LIFOTeardown(t *testing.T) {
	for _, transport := range []string{string(extsdk.TransportReverseWS), string(extsdk.TransportStreamableHTTP)} {
		t.Run(transport, func(t *testing.T) {
			ctx := context.Background()
			tk := testkernel.NewTestKernel(t)
			if err := kbconnectors.Migrate(ctx, tk.Pool); err != nil {
				t.Fatalf("kbconnectors.Migrate: %v", err)
			}

			// Create a dedicated test space with controlled grants (Alice + Engineering dept; NOT Carol).
			sp, err := tk.Store.CreateSpace(ctx, storage.CreateSpaceInput{
				OrgID:   tk.Org.ID,
				OwnerID: tk.Owner.User.ID,
				Slug:    "wiki-sync",
				Name:    "Wiki Sync Space",
				Kind:    "department",
			})
			if err != nil {
				t.Fatalf("CreateSpace: %v", err)
			}

			// Create Engineering department with external_dept_id = "od_eng".
			var engDeptID string
			if err := tk.Pool.QueryRow(ctx, `
				INSERT INTO departments (org_id, name, external_dept_id)
				VALUES ($1::uuid, 'Engineering', 'od_eng')
				RETURNING id::text
			`, tk.Org.ID).Scan(&engDeptID); err != nil {
				t.Fatalf("insert department: %v", err)
			}

			// Create Alice (space grant + external feishu identity), Bob (space grant ONLY, no doc ACL),
			// Carol (external feishu identity ONLY, NO space grant), Dave (Engineering dept member).
			alice := tk.CreateUser(t, "alice_conn", "alice@conn.test", "Pass1234!A", "member")
			bob := tk.CreateUser(t, "bob_conn", "bob@conn.test", "Pass1234!B", "member")
			carol := tk.CreateUser(t, "carol_conn", "carol@conn.test", "Pass1234!C", "member")
			dave := tk.CreateUser(t, "dave_conn", "dave@conn.test", "Pass1234!D", "member")

			if _, err := tk.Pool.Exec(ctx, `UPDATE users SET department_id = $2::uuid WHERE id = $1::uuid`, dave.User.ID, engDeptID); err != nil {
				t.Fatalf("assign dave dept: %v", err)
			}
			for _, grant := range []struct {
				typ string
				id  string
			}{
				{"user", alice.User.ID},
				{"user", bob.User.ID},
				{"department", engDeptID},
			} {
				if _, err := tk.Pool.Exec(ctx, `
					INSERT INTO space_grants (space_id, subject_type, subject_id, permission)
					VALUES ($1::uuid, $2, $3::uuid, 'read')
				`, sp.ID, grant.typ, grant.id); err != nil {
					t.Fatalf("insert space_grant: %v", err)
				}
			}
			for _, ident := range []struct {
				uid   string
				extID string
			}{
				{alice.User.ID, "ou_alice"},
				{carol.User.ID, "ou_carol"},
			} {
				if _, err := tk.Pool.Exec(ctx, `
					INSERT INTO user_identities (user_id, provider, tenant_key, external_uid)
					VALUES ($1::uuid, 'feishu', 'tenant_1', $2)
				`, ident.uid, ident.extID); err != nil {
					t.Fatalf("insert user_identity: %v", err)
				}
			}

			// Attachment stream server (served via custom resolver mapping "docs.feishu.test" -> 127.0.0.1 for happy-path streaming).
			attBytes := []byte("%PDF-1.7 fake enterprise architecture diagram stream payload")
			attSum := sha256.Sum256(attBytes)
			attSHA := hex.EncodeToString(attSum[:])
			attSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/pdf")
				_, _ = w.Write(attBytes)
			}))
			defer attSrv.Close()
			attPort := strings.TrimPrefix(attSrv.URL, "http://127.0.0.1:")

			// Wire v2 Hub bound to Cordis Container (bridged to EventBus like BootDaemon) & Registry.
			container := extruntime.NewContainer(extruntime.WithDriverEventBus(tk.EventBus))
			reg := registry.New()
			var mounted, unmounted atomic.Int32
			hub := extwire.NewHub(extwire.HubOptions{})
			hub.BindRuntime(extwire.BindOptions{
				Container: container,
				Registry:  reg,
				OnMount:   func(string, *extruntime.Scope, *extwire.RegisterParams) { mounted.Add(1) },
				OnUnmount: func(string) { unmounted.Add(1) },
			})
			defer func() { _ = hub.Close() }()

			const wireToken = "kb-conn-wire-secret"
			authFn := func(r *http.Request) (string, error) {
				if extwire.ExtractPluginToken(r) != wireToken {
					return "", extwire.ErrUnauthorized
				}
				return "", nil
			}
			var wireSrv *httptest.Server
			var endpoint string
			if transport == string(extsdk.TransportReverseWS) {
				wireSrv = httptest.NewServer(extwire.WSHandler(hub, authFn, extwire.PeerOptions{}))
				endpoint = "ws" + strings.TrimPrefix(wireSrv.URL, "http")
			} else {
				wireSrv = httptest.NewServer(extwire.HTTPStreamHandler(hub, authFn, extwire.PeerOptions{}))
				endpoint = wireSrv.URL
			}
			defer wireSrv.Close()

			// Track emitted CloudEvents on BOTH Cordis Container (via EventBusBridge) and drivers.EventBus directly.
			var evMu sync.Mutex
			var upsertedEvents []extsdk.ConnectorResourceUpsertedPayload
			var deletedEvents []extsdk.ConnectorResourceDeletedPayload
			var busEvents []drivers.Event
			subBus, err := tk.EventBus.Subscribe("resource.*", func(_ context.Context, evt drivers.Event) {
				evMu.Lock()
				busEvents = append(busEvents, evt)
				evMu.Unlock()
			})
			if err != nil {
				t.Fatalf("EventBus.Subscribe: %v", err)
			}
			defer subBus.Unsubscribe()
			container.RootScope().OnEvent(extsdk.EventResourceUpserted, func(_ context.Context, evt *extsdk.DomainEvent) error {
				var p extsdk.ConnectorResourceUpsertedPayload
				if err := json.Unmarshal(evt.Data, &p); err == nil {
					evMu.Lock()
					upsertedEvents = append(upsertedEvents, p)
					evMu.Unlock()
				}
				return nil
			})
			container.RootScope().OnEvent(extsdk.EventResourceDeleted, func(_ context.Context, evt *extsdk.DomainEvent) error {
				var p extsdk.ConnectorResourceDeletedPayload
				if err := json.Unmarshal(evt.Data, &p); err == nil {
					evMu.Lock()
					deletedEvents = append(deletedEvents, p)
					evMu.Unlock()
				}
				return nil
			})

			state := &mockConnectorState{
				slug:          "ext-conn-feishu-docs",
				egressDomains: []string{"docs.feishu.test"},
				pages: map[string]extsdk.ConnectorSyncDeltaOutput{
					"": {
						Items: []extsdk.ExternalDocDelta{
							{
								ExternalID:      "doc_alice_carol",
								ExternalRev:     "rev_1",
								Title:           "Confidential Roadmap",
								RelPath:         "strategy/roadmap.md",
								ExternalURL:     "https://docs.feishu.test/wiki/doc_alice_carol",
								ContentMarkdown: "# Confidential Roadmap\n\nQ4 priorities.",
								Attachments: []extsdk.ConnectorAttachmentRef{
									{
										StreamURL: "http://docs.feishu.test:" + attPort + "/files/arch.pdf",
										Filename:  "arch.pdf",
										MimeType:  "application/pdf",
										SizeBytes: int64(len(attBytes)),
										SHA256:    attSHA,
									},
								},
								ACLPrincipals: []string{"ext_user:feishu:ou_alice", "ext_user:feishu:ou_carol"},
								UpdatedAt:     time.Now().UTC(),
							},
							{
								ExternalID:      "doc_obsolete",
								ExternalRev:     "rev_1",
								Title:           "Obsolete Draft",
								RelPath:         "drafts/old.md",
								ContentMarkdown: "To be deleted on page 2.",
								ACLPrincipals:   []string{"ext_user:feishu:ou_alice"},
							},
						},
						NextCursor: "cursor_page_2",
						HasMore:    true,
					},
					"cursor_page_2": {
						Items: []extsdk.ExternalDocDelta{
							{
								ExternalID:      "doc_eng_only",
								ExternalRev:     "rev_1",
								Title:           "Engineering Runbook",
								RelPath:         "eng/runbook.md",
								ExternalURL:     "https://docs.feishu.test/wiki/doc_eng_only",
								ContentMarkdown: "# Engineering Runbook\n\nOn-call escalation.",
								ACLPrincipals:   []string{"ext_dept:feishu:od_eng"},
							},
							{
								ExternalID:      "doc_unmapped_secret",
								ExternalRev:     "rev_1",
								Title:           "Unmapped Executive Memo",
								RelPath:         "exec/memo.md",
								ContentMarkdown: "Nobody unmapped may see this.",
								ACLPrincipals:   []string{"ext_user:feishu:ou_unknown_exec"},
							},
						},
						DeletedExternalIDs: []string{"doc_obsolete"},
						NextCursor:         "cursor_final",
						HasMore:            false,
					},
				},
				aclMappings: []extsdk.ExternalACLSubjectMapping{
					{ExternalPrincipal: "ext_user:feishu:ou_alice", SubjectType: "user", Provider: "feishu", TenantKey: "tenant_1", ExternalID: "ou_alice"},
					{ExternalPrincipal: "ext_user:feishu:ou_carol", SubjectType: "user", Provider: "feishu", TenantKey: "tenant_1", ExternalID: "ou_carol"},
					{ExternalPrincipal: "ext_dept:feishu:od_eng", SubjectType: "department", Provider: "feishu", ExternalID: "od_eng"},
				},
			}

			stopSidecar := startMockConnectorSidecar(t, transport, endpoint, wireToken, state)

			// Wait for Cordis Scope mount.
			deadline := time.Now().Add(3 * time.Second)
			for mounted.Load() == 0 && time.Now().Before(deadline) {
				time.Sleep(10 * time.Millisecond)
			}
			if mounted.Load() != 1 {
				t.Fatalf("expected mock connector mounted in Cordis Scope")
			}

			// Service configured with test resolver ONLY for docs.feishu.test -> 127.0.0.1 so AttachmentRef streaming works.
			svc := kbconnectors.NewService(kbconnectors.ServiceConfig{
				Pool:      tk.Pool,
				Vault:     tk.Vault,
				BlobStore: tk.BlobStore,
				WireHub:   hub,
				Container: container,
				EventBus:  tk.EventBus,
				NetsecPolicy: &netsec.Policy{
					AllowLoopback: true,
					DisableProxy:  true,
					LookupNetIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
						if host == "docs.feishu.test" {
							return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
						}
						return nil, errors.New("unexpected host lookup: " + host)
					},
				},
			})

			// Create binding with Vault-encrypted secret.
			binding, err := svc.CreateBinding(ctx, kbconnectors.CreateBindingInput{
				OrgID:         tk.Org.ID,
				SpaceID:       sp.ID,
				SpaceSlug:     sp.Slug,
				PluginSlug:    state.slug,
				Name:          "Feishu Engineering Wiki",
				RootRef:       "wiki_root_001",
				SyncMode:      extsdk.ConnectorSyncModeMirrorIndex,
				ACLMirrorMode: extsdk.ConnectorACLMirrorIntersection,
				EgressDomains: []string{"docs.feishu.test"},
				Secrets:       map[string]string{"app_secret": "cli_super_secret_token_999"},
				CreatedBy:     tk.Owner.User.ID,
			})
			if err != nil {
				t.Fatalf("CreateBinding: %v", err)
			}

			// Assert Vault encryption & zero secret leakage in JSON/DB.
			rawJSON, _ := json.Marshal(binding)
			if strings.Contains(string(rawJSON), "cli_super_secret_token_999") {
				t.Fatalf("Binding JSON leaked plaintext secret: %s", string(rawJSON))
			}
			if !binding.HasCredentials || len(binding.SecretKeys) != 1 || binding.SecretKeys[0] != "app_secret" {
				t.Fatalf("unexpected Binding secret metadata: has=%v keys=%v", binding.HasCredentials, binding.SecretKeys)
			}
			var dbCredEnc string
			if err := tk.Pool.QueryRow(ctx, `SELECT credentials_enc FROM kb_connector_bindings WHERE id = $1::uuid`, binding.ID).Scan(&dbCredEnc); err != nil {
				t.Fatalf("query credentials_enc: %v", err)
			}
			if !strings.HasPrefix(dbCredEnc, "enc:v1:") || strings.Contains(dbCredEnc, "cli_super_secret_token_999") {
				t.Fatalf("expected Vault enc:v1 ciphertext in DB, got %q", dbCredEnc)
			}

			// Execute incremental sync across 2 pages.
			run, err := svc.SyncBinding(ctx, binding.ID, "manual")
			if err != nil {
				t.Fatalf("SyncBinding failed: %v", err)
			}
			if run.Status != "succeeded" || run.Stats.PagesFetched != 2 || run.Stats.Upserted != 4 || run.Stats.Deleted != 1 || run.Stats.AttachmentsStored != 1 {
				t.Fatalf("unexpected sync run stats: %+v", run)
			}

			// Verify cursor advanced to cursor_final.
			reloaded, err := svc.GetBinding(ctx, binding.ID)
			if err != nil {
				t.Fatalf("GetBinding: %v", err)
			}
			if reloaded.SyncCursor != "cursor_final" || reloaded.Status != extsdk.ConnectorStatusReady {
				t.Fatalf("expected cursor_final/ready, got cursor=%q status=%q", reloaded.SyncCursor, reloaded.Status)
			}

			// Verify AttachmentRef binary stream was persisted to BlobStore.
			attBlobKey := "blobs/" + tk.Org.ID + "/" + attSHA[:2] + "/" + attSHA
			if info, err := tk.BlobStore.Stat(ctx, attBlobKey); err != nil || info.SizeBytes != int64(len(attBytes)) {
				t.Fatalf("expected streamed attachment in BlobStore (%s): info=%+v err=%v", attBlobKey, info, err)
			}

			// Verify L2 CloudEvents resource.upserted & resource.deleted carried canonical URI, allowed_principals, blob_key.
			evMu.Lock()
			upCnt := len(upsertedEvents)
			delCnt := len(deletedEvents)
			var roadmapEv *extsdk.ConnectorResourceUpsertedPayload
			for i := range upsertedEvents {
				if upsertedEvents[i].ExternalID == "doc_alice_carol" {
					roadmapEv = &upsertedEvents[i]
				}
			}
			evMu.Unlock()
			if upCnt != 4 || delCnt != 1 || roadmapEv == nil {
				t.Fatalf("expected 4 resource.upserted + 1 resource.deleted events, got up=%d del=%d", upCnt, delCnt)
			}
			// Verify drivers.EventBus received CloudEvents with non-empty ID and canonical SubjectURI (#101 contract).
			evMu.Lock()
			gotBusEvents := append([]drivers.Event(nil), busEvents...)
			evMu.Unlock()
			if len(gotBusEvents) != 5 {
				t.Fatalf("expected 5 EventBus resource.* events, got %d", len(gotBusEvents))
			}
			for _, be := range gotBusEvents {
				if strings.TrimSpace(be.ID) == "" {
					t.Fatalf("EventBus event missing CloudEvents ID: %+v", be)
				}
				if be.SpecVersion != drivers.CloudEventsSpecVersion {
					t.Fatalf("EventBus event unexpected specversion %q", be.SpecVersion)
				}
				if !strings.HasPrefix(be.SubjectURI, "fdb://wiki-sync/ext:ext-conn-feishu-docs/doc/") {
					t.Fatalf("EventBus event missing/invalid SubjectURI: %+v", be)
				}
			}
			wantURI := "fdb://wiki-sync/ext:ext-conn-feishu-docs/doc/doc_alice_carol"
			if roadmapEv.URI != wantURI || roadmapEv.BlobKey == "" {
				t.Fatalf("unexpected resource.upserted payload: %+v", roadmapEv)
			}
			// Intersection: ONLY Alice (Carol lacks space_grants; Bob lacks external doc ACL).
			if len(roadmapEv.AllowedPrincipals) != 1 || roadmapEv.AllowedPrincipals[0] != "user:"+alice.User.ID {
				t.Fatalf("expected allowed_principals=[user:%s], got %v", alice.User.ID, roadmapEv.AllowedPrincipals)
			}

			// Verify strict external ACL isolation in retrieval (`allowed_principals && $caller_principals`):
			// 1) Alice sees doc_alice_carol (NOT deleted doc_obsolete, NOT doc_eng_only, NOT unmapped).
			aliceHits, err := svc.SearchMirroredDocuments(ctx, extsdk.Principal{OrgID: tk.Org.ID, UserID: alice.User.ID}, extsdk.SearchQuery{SpaceSlugs: []string{sp.Slug}})
			if err != nil {
				t.Fatalf("alice search: %v", err)
			}
			if len(aliceHits.Hits) != 1 || aliceHits.Hits[0].URI != wantURI {
				t.Fatalf("alice expected only roadmap hit, got %+v", aliceHits.Hits)
			}

			// 2) Bob has Space read grant but NO external doc ACL -> MUST get 0 hits (0 leakage!).
			bobHits, err := svc.SearchMirroredDocuments(ctx, extsdk.Principal{OrgID: tk.Org.ID, UserID: bob.User.ID}, extsdk.SearchQuery{SpaceSlugs: []string{sp.Slug}})
			if err != nil {
				t.Fatalf("bob search: %v", err)
			}
			if len(bobHits.Hits) != 0 {
				t.Fatalf("ACL LEAK: bob without external doc permission got %d hits: %+v", len(bobHits.Hits), bobHits.Hits)
			}

			// 3) Carol is in external doc ACL but NOT in Space grants -> MUST get 0 hits (0 leakage!).
			carolHits, err := svc.SearchMirroredDocuments(ctx, extsdk.Principal{OrgID: tk.Org.ID, UserID: carol.User.ID}, extsdk.SearchQuery{SpaceSlugs: []string{sp.Slug}})
			if err != nil {
				t.Fatalf("carol search: %v", err)
			}
			if len(carolHits.Hits) != 0 {
				t.Fatalf("ACL LEAK: carol without space_grant got %d hits: %+v", len(carolHits.Hits), carolHits.Hits)
			}

			// 4) Dave is in Engineering dept (both space_grants & external ACL) -> sees ONLY Engineering Runbook.
			daveHits, err := svc.SearchMirroredDocuments(ctx, extsdk.Principal{OrgID: tk.Org.ID, UserID: dave.User.ID}, extsdk.SearchQuery{SpaceSlugs: []string{sp.Slug}})
			if err != nil {
				t.Fatalf("dave search: %v", err)
			}
			wantEngURI := "fdb://wiki-sync/ext:ext-conn-feishu-docs/doc/doc_eng_only"
			if len(daveHits.Hits) != 1 || daveHits.Hits[0].URI != wantEngURI {
				t.Fatalf("dave expected only eng runbook hit, got %+v", daveHits.Hits)
			}

			// 5) Verify ResolveMirroredDocument rejects unauthorized Bob, cross-Org, and empty OrgID, and resolves for Alice.
			parsedRoadmapURI, _ := extsdk.ParseURI(wantURI)
			if _, err := svc.ResolveMirroredDocument(ctx, extsdk.Principal{OrgID: tk.Org.ID, UserID: bob.User.ID}, parsedRoadmapURI); !errors.Is(err, kbconnectors.ErrAccessDenied) {
				t.Fatalf("expected ErrAccessDenied for bob resolving roadmap, got %v", err)
			}
			if _, err := svc.ResolveMirroredDocument(ctx, extsdk.Principal{OrgID: uuid.NewString(), UserID: alice.User.ID}, parsedRoadmapURI); !errors.Is(err, kbconnectors.ErrAccessDenied) {
				t.Fatalf("expected ErrAccessDenied for cross-org principal resolving roadmap, got %v", err)
			}
			if crossOrgHits, err := svc.SearchMirroredDocuments(ctx, extsdk.Principal{OrgID: uuid.NewString(), UserID: alice.User.ID}, extsdk.SearchQuery{SpaceSlugs: []string{sp.Slug}}); err != nil || len(crossOrgHits.Hits) != 0 {
				t.Fatalf("expected 0 hits for cross-org search, got %+v err=%v", crossOrgHits, err)
			}
			if emptyDocs, err := svc.ListDocuments(ctx, binding.ID, nil, 50); err != nil || len(emptyDocs) != 0 {
				t.Fatalf("expected ListDocuments(nil) fail-closed with 0 docs, got %d err=%v", len(emptyDocs), err)
			}
			if emptyDocs, err := svc.ListDocuments(ctx, binding.ID, []string{}, 50); err != nil || len(emptyDocs) != 0 {
				t.Fatalf("expected ListDocuments([]) fail-closed with 0 docs, got %d err=%v", len(emptyDocs), err)
			}
			if res, err := svc.ResolveMirroredDocument(ctx, extsdk.Principal{OrgID: tk.Org.ID, UserID: alice.User.ID}, parsedRoadmapURI); err != nil || res.Title != "Confidential Roadmap" {
				t.Fatalf("expected alice to resolve roadmap, got res=%+v err=%v", res, err)
			}

			// Register MirrorResourceResolver as wildcard fallback on Container (same as slices_vertical.go).
			container.RootScope().RegisterResolver(nil, &kbconnectors.MirrorResourceResolver{Service: svc})

			// 6) Verify reauth_required probe transitions status and scrubs secret from last_error.
			state.mu.Lock()
			state.reauthRequired = true
			state.mu.Unlock()
			probeOut, err := svc.ProbeBinding(ctx, binding.ID)
			if err != nil || !probeOut.ReauthRequired {
				t.Fatalf("expected ProbeBinding reauth_required=true, got out=%+v err=%v", probeOut, err)
			}
			if strings.Contains(probeOut.Message, "cli_super_secret_token_999") {
				t.Fatalf("ProbeBinding returned response leaked plaintext secret: %q", probeOut.Message)
			}
			afterProbe, _ := svc.GetBinding(ctx, binding.ID)
			if afterProbe.Status != extsdk.ConnectorStatusReauthRequired {
				t.Fatalf("expected binding status=reauth_required, got %q", afterProbe.Status)
			}
			if strings.Contains(afterProbe.LastError, "cli_super_secret_token_999") {
				t.Fatalf("last_error leaked plaintext secret: %q", afterProbe.LastError)
			}

			// 7) Disconnect sidecar -> verify Cordis Scope LIFO teardown removes all runtime mounts
			//    while already-synced data sovereignty in PG + BlobStore remains 100% intact!
			if _, ok := container.Tools().Lookup(extsdk.ToolConnectorSyncDelta); !ok {
				t.Fatalf("expected connector.sync_delta mounted in Cordis ToolRegistry before disconnect")
			}
			if !container.Search().Has("ext:" + state.slug) {
				t.Fatalf("expected RemoteSearchProvider mounted before disconnect")
			}

			stopSidecar()

			unmountDeadline := time.Now().Add(3 * time.Second)
			for unmounted.Load() == 0 && time.Now().Before(unmountDeadline) {
				time.Sleep(10 * time.Millisecond)
			}
			if unmounted.Load() != 1 {
				t.Fatalf("expected Cordis Scope unmount after sidecar disconnect")
			}
			if _, ok := container.Tools().Lookup(extsdk.ToolConnectorSyncDelta); ok {
				t.Fatalf("Cordis LIFO leak: connector.sync_delta still registered after disconnect")
			}
			if container.Search().Has("ext:" + state.slug) {
				t.Fatalf("Cordis LIFO leak: RemoteSearchProvider still registered after disconnect")
			}
			// Data sovereignty check: Alice can STILL retrieve & resolve mirrored documents via Container.Resolvers()
			// (wildcard MirrorResourceResolver fallback) after sidecar disconnect, while Bob remains blocked!
			postDisconnectHits, err := svc.SearchMirroredDocuments(ctx, extsdk.Principal{OrgID: tk.Org.ID, UserID: alice.User.ID}, extsdk.SearchQuery{SpaceSlugs: []string{sp.Slug}})
			if err != nil || len(postDisconnectHits.Hits) != 1 {
				t.Fatalf("data sovereignty lost after sidecar disconnect: hits=%+v err=%v", postDisconnectHits, err)
			}
			resolvedViaContainer, err := container.Resolvers().Resolve(ctx, extsdk.Principal{OrgID: tk.Org.ID, UserID: alice.User.ID}, parsedRoadmapURI)
			if err != nil || resolvedViaContainer == nil || resolvedViaContainer.Title != "Confidential Roadmap" {
				t.Fatalf("Container.Resolvers().Resolve wildcard MirrorResourceResolver failed for alice: res=%+v err=%v", resolvedViaContainer, err)
			}
			if _, err := container.Resolvers().Resolve(ctx, extsdk.Principal{OrgID: tk.Org.ID, UserID: bob.User.ID}, parsedRoadmapURI); !errors.Is(err, kbconnectors.ErrAccessDenied) {
				t.Fatalf("Container.Resolvers().Resolve expected ErrAccessDenied for bob, got %v", err)
			}
		})
	}
}

// TestSecurity_SSRF_And_EgressDomains_HardBlocked verifies production netsec + egressDomains
// guards unconditionally block non-allowlisted hosts, loopback, RFC1918 LAN, and cloud metadata IPs.
func TestSecurity_SSRF_And_EgressDomains_HardBlocked(t *testing.T) {
	ctx := context.Background()
	svc := kbconnectors.NewService(kbconnectors.ServiceConfig{}) // Strict default production netsec.Policy!
	allow := []string{"open.feishu.cn", "*.atlassian.net"}

	cases := []struct {
		name    string
		url     string
		wantErr error
	}{
		{"non-allowlisted public domain", "https://evil.example.com/secret.pdf", kbconnectors.ErrEgressBlocked},
		{"suffix spoofing domain", "https://open.feishu.cn.evil.com/file.pdf", kbconnectors.ErrEgressBlocked},
		{"loopback IPv4", "http://127.0.0.1:8080/api/v1/health", kbconnectors.ErrSSRFBlocked},
		{"localhost hostname", "http://localhost:8080/internal", kbconnectors.ErrSSRFBlocked},
		{"AWS/GCP metadata IP", "http://169.254.169.254/latest/meta-data/", kbconnectors.ErrSSRFBlocked},
		{"Aliyun metadata IP", "http://100.100.100.200/latest/meta-data/", kbconnectors.ErrSSRFBlocked},
		{"RFC1918 private LAN", "http://10.0.0.1/admin", kbconnectors.ErrSSRFBlocked},
		{"RFC1918 192.168", "http://192.168.1.10/secret", kbconnectors.ErrSSRFBlocked},
		{"GCP metadata hostname", "http://metadata.google.internal/computeMetadata/v1/", kbconnectors.ErrSSRFBlocked},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, _, err := svc.FetchAndStoreAttachment(ctx, "org-sec", extsdk.ConnectorAttachmentRef{
				StreamURL: tc.url,
				Filename:  "test.pdf",
			}, allow)
			if !errors.Is(err, tc.wantErr) {
				t.Fatalf("FetchAndStoreAttachment(%q) err = %v, want %v", tc.url, err, tc.wantErr)
			}
		})
	}
}

// TestFederatedLiveMode_WireV2_SearchAndResolve verifies that federated_live bindings validate
// connectivity without mirroring payloads while RemoteSearchProvider & RemoteResourceResolver
// serve real-time queries over ext/wire v2.
func TestFederatedLiveMode_WireV2_SearchAndResolve(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := kbconnectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kbconnectors.Migrate: %v", err)
	}
	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug: %v", err)
	}

	container := extruntime.NewContainer()
	hub := extwire.NewHub(extwire.HubOptions{})
	hub.BindRuntime(extwire.BindOptions{Container: container, Registry: registry.New()})
	defer func() { _ = hub.Close() }()

	wireSrv := httptest.NewServer(extwire.WSHandler(hub, func(r *http.Request) (string, error) { return "", nil }, extwire.PeerOptions{}))
	defer wireSrv.Close()

	state := &mockConnectorState{
		slug:               "ext-conn-confluence",
		egressDomains:      []string{"*.atlassian.net"},
		liveSearchDocTitle: "Confluence Live Architecture ADR",
	}
	stop := startMockConnectorSidecar(t, string(extsdk.TransportReverseWS), "ws"+strings.TrimPrefix(wireSrv.URL, "http"), "tok", state)
	defer stop()

	svc := kbconnectors.NewService(kbconnectors.ServiceConfig{
		Pool:      tk.Pool,
		Vault:     tk.Vault,
		BlobStore: tk.BlobStore,
		WireHub:   hub,
		Container: container,
	})
	b, err := svc.CreateBinding(ctx, kbconnectors.CreateBindingInput{
		OrgID:         tk.Org.ID,
		SpaceID:       sp.ID,
		SpaceSlug:     sp.Slug,
		PluginSlug:    state.slug,
		Name:          "Confluence Live",
		RootRef:       "ENG",
		SyncMode:      extsdk.ConnectorSyncModeFederatedLive,
		ACLMirrorMode: extsdk.ConnectorACLMirrorIntersection,
		Secrets:       map[string]string{"api_token": "conf_live_tok"},
	})
	if err != nil {
		t.Fatalf("CreateBinding: %v", err)
	}
	run, err := svc.SyncBinding(ctx, b.ID, "manual")
	if err != nil || run.Status != "succeeded" || run.Stats.Upserted != 0 {
		t.Fatalf("federated_live sync unexpected: run=%+v err=%v", run, err)
	}

	// Real-time federated search via Cordis SearchRegistry -> Wire v2 RemoteSearchProvider.
	resp, err := container.Search().Search(ctx, extsdk.Principal{UserID: tk.Owner.User.ID}, extsdk.SearchQuery{Query: "ADR"})
	if err != nil || len(resp.Hits) != 1 || resp.Hits[0].Title != "Confluence Live Architecture ADR" {
		t.Fatalf("federated live search unexpected: resp=%+v err=%v", resp, err)
	}

	// Real-time federated resource resolution via Cordis ResolverRegistry -> Wire v2 RemoteResourceResolver.
	uri, _ := extsdk.ParseURI(resp.Hits[0].URI)
	resolved, err := container.Resolvers().Resolve(ctx, extsdk.Principal{UserID: tk.Owner.User.ID}, uri)
	if err != nil || resolved.Title != "Federated Live Wiki Page" {
		t.Fatalf("federated live resolve unexpected: res=%+v err=%v", resolved, err)
	}
}

// TestKBConnector_LocalOnlySpaceIsolation_And_CustomSlugWildcardResolver verifies:
//   - CreateBinding, SyncBinding, and ProbeBinding are hard-blocked with ErrLocalOnlyBlocked in local_only spaces.
//   - Wildcard MirrorResourceResolver resolves non-`ext-conn-` custom connector slugs via Container.Resolvers().Resolve.
func TestKBConnector_LocalOnlySpaceIsolation_And_CustomSlugWildcardResolver(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := kbconnectors.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kbconnectors.Migrate: %v", err)
	}

	// 1) Air-gapped local_only space blocks CreateBinding immediately.
	localSpace, err := tk.Store.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   tk.Org.ID,
		OwnerID: tk.Owner.User.ID,
		Slug:    "airgap-vault",
		Name:    "Airgap Vault",
		Kind:    "department",
	})
	if err != nil {
		t.Fatalf("CreateSpace local_only: %v", err)
	}
	if _, err := tk.Pool.Exec(ctx, `UPDATE spaces SET model_policy = 'local_only' WHERE id = $1::uuid`, localSpace.ID); err != nil {
		t.Fatalf("set local_only policy: %v", err)
	}

	container := extruntime.NewContainer(extruntime.WithDriverEventBus(tk.EventBus))
	hub := extwire.NewHub(extwire.HubOptions{})
	hub.BindRuntime(extwire.BindOptions{Container: container, Registry: registry.New()})
	defer func() { _ = hub.Close() }()

	svc := kbconnectors.NewService(kbconnectors.ServiceConfig{
		Pool:      tk.Pool,
		Vault:     tk.Vault,
		BlobStore: tk.BlobStore,
		WireHub:   hub,
		Container: container,
		EventBus:  tk.EventBus,
	})
	container.RootScope().RegisterResolver(nil, &kbconnectors.MirrorResourceResolver{Service: svc})

	if _, err := svc.CreateBinding(ctx, kbconnectors.CreateBindingInput{
		OrgID:      tk.Org.ID,
		SpaceID:    localSpace.ID,
		SpaceSlug:  localSpace.Slug,
		PluginSlug: "ext-conn-notion",
		Name:       "Forbidden Cloud Wiki",
		RootRef:    "page-1",
	}); !errors.Is(err, kbconnectors.ErrLocalOnlyBlocked) {
		t.Fatalf("CreateBinding in local_only space want ErrLocalOnlyBlocked, got %v", err)
	}

	// 2) Create binding in cloud_allowed space with a custom non-`ext-conn-` plugin slug, insert a mirrored doc,
	//    verify Container.Resolvers().Resolve resolves it, then flip space to local_only and verify Sync/Probe fail closed.
	cloudSpace, err := tk.Store.CreateSpace(ctx, storage.CreateSpaceInput{
		OrgID:   tk.Org.ID,
		OwnerID: tk.Owner.User.ID,
		Slug:    "custom-docs",
		Name:    "Custom Docs",
		Kind:    "department",
	})
	if err != nil {
		t.Fatalf("CreateSpace cloud_allowed: %v", err)
	}
	binding, err := svc.CreateBinding(ctx, kbconnectors.CreateBindingInput{
		OrgID:      tk.Org.ID,
		SpaceID:    cloudSpace.ID,
		SpaceSlug:  cloudSpace.Slug,
		PluginSlug: "acme-custom-wiki",
		Name:       "Acme Wiki",
		RootRef:    "root-1",
	})
	if err != nil {
		t.Fatalf("CreateBinding in cloud_allowed space: %v", err)
	}

	if _, err := tk.Pool.Exec(ctx, `
		INSERT INTO kb_connector_documents
			(org_id, binding_id, space_id, external_id, external_rev, title, rel_path, external_url, blob_key, mime_type, allowed_principals)
		VALUES ($1::uuid, $2::uuid, $3::uuid, 'doc_custom_1', 'r1', 'Custom Wiki Guide', 'guide.md', 'https://wiki.acme.test/1', 'blobs/k1', 'text/markdown', $4::text[])
	`, tk.Org.ID, binding.ID, cloudSpace.ID, []string{"user:" + tk.Owner.User.ID}); err != nil {
		t.Fatalf("insert mirrored custom doc: %v", err)
	}

	customURI, err := extsdk.ParseURI("fdb://custom-docs/ext:acme-custom-wiki/doc/doc_custom_1")
	if err != nil {
		t.Fatalf("ParseURI: %v", err)
	}
	res, err := container.Resolvers().Resolve(ctx, extsdk.Principal{OrgID: tk.Org.ID, UserID: tk.Owner.User.ID}, customURI)
	if err != nil || res == nil || res.Title != "Custom Wiki Guide" {
		t.Fatalf("expected wildcard MirrorResourceResolver to resolve custom slug URI, got res=%+v err=%v", res, err)
	}

	// Flip space to local_only -> SyncBinding and ProbeBinding must be blocked with ErrLocalOnlyBlocked.
	if _, err := tk.Pool.Exec(ctx, `UPDATE spaces SET model_policy = 'local_only' WHERE id = $1::uuid`, cloudSpace.ID); err != nil {
		t.Fatalf("flip space to local_only: %v", err)
	}
	if _, err := svc.SyncBinding(ctx, binding.ID, "manual"); !errors.Is(err, kbconnectors.ErrLocalOnlyBlocked) {
		t.Fatalf("SyncBinding after flipping space to local_only want ErrLocalOnlyBlocked, got %v", err)
	}
	if _, err := svc.ProbeBinding(ctx, binding.ID); !errors.Is(err, kbconnectors.ErrLocalOnlyBlocked) {
		t.Fatalf("ProbeBinding after flipping space to local_only want ErrLocalOnlyBlocked, got %v", err)
	}
}

// TestSecurity_AttachmentQueryRedaction_And_EmptyManifestEgressFailClosed verifies:
//   - FetchAndStoreAttachment errors strip presigned URL query strings before returning/persisting.
//   - A connector whose manifest declares empty egressDomains fails closed even if binding specifies domains.
func TestSecurity_AttachmentQueryRedaction_And_EmptyManifestEgressFailClosed(t *testing.T) {
	ctx := context.Background()

	// 1) Presigned query string redaction on FetchAndStoreAttachment transport failure.
	testPolicy := netsec.Policy{
		AllowLoopback: true,
		DisableProxy:  true,
		LookupNetIP: func(_ context.Context, _, _ string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("127.0.0.1")}, nil
		},
	}
	// Open and immediately close a listener so connection is refused with a *url.Error carrying the full URL.
	closedSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	closedPort := strings.TrimPrefix(closedSrv.URL, "http://127.0.0.1:")
	closedSrv.Close()

	svc := kbconnectors.NewService(kbconnectors.ServiceConfig{NetsecPolicy: &testPolicy})
	_, _, err := svc.FetchAndStoreAttachment(ctx, "org-1", extsdk.ConnectorAttachmentRef{
		StreamURL: "http://files.acme.test:" + closedPort + "/doc.pdf?X-Amz-Signature=super_secret_presigned_sig&token=tok_xyz",
		Filename:  "doc.pdf",
		MimeType:  "application/pdf",
	}, []string{"files.acme.test"})
	if err == nil {
		t.Fatalf("expected transport error against closed server")
	}
	if strings.Contains(err.Error(), "super_secret_presigned_sig") || strings.Contains(err.Error(), "tok_xyz") {
		t.Fatalf("FetchAndStoreAttachment error leaked presigned URL query params: %v", err)
	}
	if !strings.Contains(err.Error(), "[REDACTED]") {
		t.Fatalf("expected [REDACTED] query placeholder in sanitized error, got: %v", err)
	}

	// 2) Fail-closed when manifest declares empty egressDomains (binding cannot widen).
	_, err = svc.ValidateOutboundURL("https://open.feishu.cn/open-apis/drive/v1/files", []string{})
	if !errors.Is(err, kbconnectors.ErrEgressBlocked) {
		t.Fatalf("expected ErrEgressBlocked for empty allowlist, got %v", err)
	}
}
