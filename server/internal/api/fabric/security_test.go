package fabric

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/platform/compute"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/ha"
)

type stubRemoteBridge struct {
	nodes []drivers.OnlineComputeNode
}

func (s *stubRemoteBridge) IsNodeOnline(slug string) bool {
	for _, n := range s.nodes {
		if strings.EqualFold(n.Slug, slug) {
			return true
		}
	}
	return false
}
func (s *stubRemoteBridge) ListOnlineNodes() []drivers.OnlineComputeNode { return s.nodes }
func (s *stubRemoteBridge) DispatchRun(context.Context, drivers.RemoteDispatchRequest, func(drivers.RunEvent), drivers.HITLApprovalFunc) (drivers.RunResult, error) {
	return drivers.RunResult{}, nil
}
func (s *stubRemoteBridge) CancelRun(context.Context, string, string, string) error { return nil }

func TestInternalClusterEndpoints_FailClosedWhenSecretEmpty(t *testing.T) {
	// Zero-value ControlBus has ClusterSecret() == "" (non-nil HA without configured secret).
	emptySecretBus := &ha.ControlBus{}
	hub := bridge.NewComputeNodeWSHub()
	defer func() { _ = hub.Close() }()

	h := &Handler{
		HA:             emptySecretBus,
		ComputeNodeHub: hub,
	}
	r := chi.NewRouter()
	h.RegisterRaw(r, nil)

	for _, path := range []string{
		ha.InternalNodeDispatchPath,
		ha.InternalNodeCancelPath,
		ha.InternalNodeLocalLLMPath,
	} {
		req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"node_slug":"victim-node","run_id":"r1"}`))
		req.Header.Set("Content-Type", "application/json")
		rec := httptest.NewRecorder()
		r.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized && rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("POST %s with empty ClusterSecret MUST fail closed (401 or 503), got %d: %s", path, rec.Code, rec.Body.String())
		}
	}
}

func TestInternalClusterEndpoints_TamperedBodyAndReplayRejected(t *testing.T) {
	// Verify body tampering and identical-body replay are rejected when secret is configured.
	secret := "fabric-cluster-secret-01"
	payload := `{"node_slug":"node-a","run_id":"run-1"}`
	req := httptest.NewRequest(http.MethodPost, "http://10.0.0.1:8080"+ha.InternalNodeCancelPath,
		strings.NewReader(payload))
	ha.SignRequest(req, "peer-1", secret, time.Now().UTC())

	// Tampered body must be rejected.
	tampered := req.Clone(req.Context())
	tampered.Body = io.NopCloser(strings.NewReader(`{"node_slug":"node-evil","run_id":"run-1"}`))
	if _, ok := ha.VerifyRequest(tampered, secret, time.Now().UTC(), ha.DefaultSignatureMaxSkew); ok {
		t.Fatalf("expected tampered internal node cancel body rejected")
	}

	// Valid request accepted once, then identical-body replay MUST be rejected by replay cache.
	if nodeID, ok := ha.VerifyRequest(req, secret, time.Now().UTC(), ha.DefaultSignatureMaxSkew); !ok || nodeID != "peer-1" {
		t.Fatalf("expected valid signed request accepted once, got (%q, %v)", nodeID, ok)
	}
	replay := req.Clone(req.Context())
	replay.Body = io.NopCloser(strings.NewReader(payload))
	if _, ok := ha.VerifyRequest(replay, secret, time.Now().UTC(), ha.DefaultSignatureMaxSkew); ok {
		t.Fatalf("expected replayed internal node cancel request with identical body rejected")
	}
}

func TestListRuntimes_FailClosedOnDBError(t *testing.T) {
	// Simulate an authenticated user while Compute.ListNodes fails (nil PG pool -> ErrDatabaseRequired).
	reg := conversations.NewRunnerRegistry(conversations.WithNodeBridge(&stubRemoteBridge{
		nodes: []drivers.OnlineComputeNode{
			{
				Slug: "other-org-secret-node",
				Name: "Other Org Secret Node",
				InstalledAgents: []drivers.RemoteInstalledAgent{
					{ID: "opencode", DisplayName: "OpenCode", Available: true, AuthReady: true},
				},
			},
		},
	}))

	h := &Handler{
		Auth:           auth.NewService(nil, nil),
		Compute:        compute.NewService(compute.Config{}), // nil pool -> ListNodes returns error
		RunnerRegistry: reg,
		LocalModelProbe: func(context.Context) []conversations.RemoteLocalModel {
			return []conversations.RemoteLocalModel{}
		},
	}

	r := chi.NewRouter()
	api := humachi.New(r, huma.DefaultConfig("Test", "1.0.0"))
	h.RegisterHuma(api)

	req := httptest.NewRequest(http.MethodGet, "/api/v1/runtimes", nil)
	ctx := auth.WithPrincipal(req.Context(), auth.Principal{
		Org:  auth.Organization{ID: "00000000-0000-0000-0000-000000000010"},
		User: auth.User{ID: "00000000-0000-0000-0000-000000000020", Role: auth.RoleMember, Status: auth.StatusActive},
	})
	req = req.WithContext(ctx)

	rec := httptest.NewRecorder()
	r.ServeHTTP(rec, req)

	if rec.Code == http.StatusOK {
		// Even if a handler ever returned 200, it must NEVER leak other-org-secret-node;
		// failing closed with 5xx is strictly required on DB error.
		var body map[string]any
		_ = json.Unmarshal(rec.Body.Bytes(), &body)
		t.Fatalf("GET /api/v1/runtimes MUST fail closed on ListNodes DB error, got 200: %s", rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "other-org-secret-node") {
		t.Fatalf("GET /api/v1/runtimes leaked remote compute node on DB error: %s", rec.Body.String())
	}
}
