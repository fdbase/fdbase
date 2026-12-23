package webhooks

import (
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
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

func TestWebhooksUnitEdgeCasesAndErrorMapping(t *testing.T) {
	// Service.Policy nil & custom.
	var nilSvc *Service
	if !nilSvc.Policy().DisableProxy {
		t.Fatalf("nil Service.Policy must default DisableProxy=true")
	}
	customPol := netsec.Policy{AllowLoopback: true, MaxRedirects: 1}
	svcNoDB := NewService(Config{Policy: &customPol, Timeout: 2 * time.Second})
	if !svcNoDB.Policy().AllowLoopback || svcNoDB.Policy().MaxRedirects != 1 {
		t.Fatalf("unexpected custom policy: %+v", svcNoDB.Policy())
	}

	// Database-required guards when pool is nil.
	ctx := context.Background()
	validOrg := uuid.NewString()
	validID := uuid.NewString()
	if _, err := svcNoDB.CreateEndpoint(ctx, CreateEndpointInput{OrgID: validOrg, URL: "https://example.com"}); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("CreateEndpoint nil pool: %v", err)
	}
	if _, err := svcNoDB.ListEndpoints(ctx, validOrg); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("ListEndpoints nil pool: %v", err)
	}
	if _, err := svcNoDB.UpdateEndpoint(ctx, validOrg, validID, UpdateEndpointInput{}); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("UpdateEndpoint nil pool: %v", err)
	}
	if err := svcNoDB.DeleteEndpoint(ctx, validOrg, validID); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("DeleteEndpoint nil pool: %v", err)
	}
	if _, err := svcNoDB.RotateEndpointSecret(ctx, validOrg, validID); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("RotateEndpointSecret nil pool: %v", err)
	}
	if _, err := svcNoDB.DeliverToEndpoint(ctx, validOrg, validID, "ev", "src", "id", []byte("{}"), ""); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("DeliverToEndpoint nil pool: %v", err)
	}
	if _, err := svcNoDB.RecordDelivery(ctx, RecordDeliveryInput{OrgID: validOrg}); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("RecordDelivery nil pool: %v", err)
	}
	if _, err := svcNoDB.ListDeliveries(ctx, ListDeliveriesFilter{OrgID: validOrg}); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("ListDeliveries nil pool: %v", err)
	}
	if _, err := svcNoDB.ReplayDelivery(ctx, validOrg, validID); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("ReplayDelivery nil pool: %v", err)
	}
	if _, err := svcNoDB.DispatchEvent(ctx, drivers.Event{Type: EventSystemUpdateAvailable}); !errors.Is(err, ErrDatabaseRequired) {
		t.Fatalf("DispatchEvent nil pool: %v", err)
	}

	// Vault-required & empty secret guards.
	if enc, err := svcNoDB.encryptWebhookSecret(validID, "   "); err != nil || enc != "" {
		t.Fatalf("empty secret encrypt should be no-op: (%q, %v)", enc, err)
	}
	if _, err := svcNoDB.encryptWebhookSecret(validID, "whsec_abc"); !errors.Is(err, ErrVaultRequired) {
		t.Fatalf("expected ErrVaultRequired on encrypt without vault, got %v", err)
	}
	if dec, err := svcNoDB.decryptWebhookSecret(validID, "  "); err != nil || dec != "" {
		t.Fatalf("empty secret decrypt should be no-op: (%q, %v)", dec, err)
	}
	if _, err := svcNoDB.decryptWebhookSecret(validID, "ciphertext"); !errors.Is(err, ErrVaultRequired) {
		t.Fatalf("expected ErrVaultRequired on decrypt without vault, got %v", err)
	}

	// SubscribeSystemUpdateEvents & DispatchEventToTargets error/failure paths.
	if _, err := nilSvc.SubscribeSystemUpdateEvents(drivers.NewMemoryEventBus()); err == nil {
		t.Fatalf("nil service SubscribeSystemUpdateEvents must fail")
	}
	if _, err := svcNoDB.SubscribeSystemUpdateEvents(nil); err == nil {
		t.Fatalf("nil bus SubscribeSystemUpdateEvents must fail")
	}
	if _, err := nilSvc.DispatchEventToTargets(ctx, nil, drivers.Event{Type: EventSystemUpdateAvailable}); err == nil {
		t.Fatalf("nil service DispatchEventToTargets must fail")
	}
	if _, err := svcNoDB.DispatchEventToTargets(ctx, nil, drivers.Event{}); err == nil {
		t.Fatalf("invalid event without type must fail")
	}
	if MatchesEventFilter([]string{"", "system.*"}, "") || MatchesEventFilter([]string{"", "order.created"}, "system.update.available") {
		t.Fatalf("unexpected MatchesEventFilter positive match")
	}

	// DispatchEventToTargets against HTTP 500 + SSRF blocked + closed port.
	errSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer errSrv.Close()
	strictNoDB := NewService(Config{Timeout: 500 * time.Millisecond})
	delsBlocked, err := strictNoDB.DispatchEventToTargets(ctx, []DirectWebhookTarget{
		{OrgID: validOrg, URL: errSrv.URL, Events: []string{"*"}, Enabled: true},
	}, drivers.Event{Type: EventSystemUpdateAvailable, Source: "fdbase/test", OrgID: validOrg, Data: json.RawMessage(`{"v":"1.0"}`)})
	if err != nil || len(delsBlocked) != 1 || delsBlocked[0].Status != "failed" || !strings.Contains(delsBlocked[0].Error, "ssrf") {
		t.Fatalf("expected SSRF-blocked target delivery failure, got (%+v, %v)", delsBlocked, err)
	}
	dels500, err := svcNoDB.DispatchEventToTargets(ctx, []DirectWebhookTarget{
		{OrgID: validOrg, URL: errSrv.URL, Events: []string{"system.update.*"}, Enabled: true},
		{OrgID: validOrg, URL: "http://127.0.0.1:1/unreachable", Events: []string{"*"}, Enabled: true},
	}, drivers.Event{Type: EventSystemUpdateCompleted, Source: "fdbase/test"})
	if err != nil || len(dels500) != 2 || dels500[0].ResponseStatus != 500 || dels500[0].Status != "failed" || dels500[1].Status != "failed" {
		t.Fatalf("expected HTTP 500 and dial-error delivery failures, got (%+v, %v)", dels500, err)
	}

	// clampLimit & mapPGError & nullableUUID.
	if clampLimit(0, 50, 200) != 50 || clampLimit(999, 50, 200) != 200 || clampLimit(25, 50, 200) != 25 {
		t.Fatalf("unexpected clampLimit behavior")
	}
	if _, err := nullableUUID("not-a-uuid"); err == nil {
		t.Fatalf("expected nullableUUID error for invalid uuid")
	}
	if mapPGError(nil, "e") != nil {
		t.Fatalf("mapPGError(nil) must return nil")
	}
	if !errors.Is(mapPGError(pgx.ErrNoRows, "e"), ErrNotFound) {
		t.Fatalf("expected ErrNotFound for pgx.ErrNoRows")
	}
	if !errors.Is(mapPGError(&pgconn.PgError{Code: "23505", ConstraintName: "uq"}, "e"), ErrConflict) {
		t.Fatalf("expected ErrConflict for 23505")
	}
	if !errors.Is(mapPGError(&pgconn.PgError{Code: "23503", ConstraintName: "fk"}, "e"), ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for 23503")
	}
	if !errors.Is(mapPGError(&pgconn.PgError{Code: "23514", ConstraintName: "chk"}, "e"), ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for 23514")
	}
	if err := mapPGError(errors.New("other"), "e"); err == nil || !strings.Contains(err.Error(), "other") {
		t.Fatalf("expected wrapped generic error, got %v", err)
	}
}

func TestPG17_WebhooksDispatchEventReplayAndValidation(t *testing.T) {
	pool, vault, orgID := openWebhooksTestPG(t)
	ctx := context.Background()

	var statusToReturn atomic.Int32
	statusToReturn.Store(http.StatusOK)
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(int(statusToReturn.Load()))
		_, _ = w.Write([]byte(`{"ack":true}`))
	}))
	defer srv.Close()

	svc := NewService(Config{Pool: pool, Vault: vault, AllowLoopback: true, Timeout: 2 * time.Second})

	// Input validation paths with live pool.
	if _, err := svc.CreateEndpoint(ctx, CreateEndpointInput{OrgID: "bad", URL: srv.URL}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad orgID, got %v", err)
	}
	if _, err := svc.CreateEndpoint(ctx, CreateEndpointInput{OrgID: orgID, SpaceID: "bad-space", URL: srv.URL}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad spaceID, got %v", err)
	}
	if _, err := svc.ListEndpoints(ctx, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for ListEndpoints bad orgID")
	}
	if _, err := svc.UpdateEndpoint(ctx, "bad", uuid.NewString(), UpdateEndpointInput{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for UpdateEndpoint bad orgID")
	}
	if _, err := svc.UpdateEndpoint(ctx, orgID, "bad", UpdateEndpointInput{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for UpdateEndpoint bad endpointID")
	}
	if _, err := svc.UpdateEndpoint(ctx, orgID, uuid.NewString(), UpdateEndpointInput{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing endpoint on UpdateEndpoint, got %v", err)
	}
	if _, err := svc.RotateEndpointSecret(ctx, "bad", uuid.NewString()); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for RotateEndpointSecret bad orgID")
	}
	if _, err := svc.RotateEndpointSecret(ctx, orgID, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for RotateEndpointSecret bad endpointID")
	}
	if _, err := svc.RotateEndpointSecret(ctx, orgID, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing endpoint on RotateEndpointSecret, got %v", err)
	}
	if _, err := svc.TestEndpoint(ctx, orgID, uuid.NewString(), map[string]any{"bad": make(chan int)}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for unmarshalable TestEndpoint payload, got %v", err)
	}
	if _, err := svc.DeliverToEndpoint(ctx, "bad", uuid.NewString(), "e", "s", "i", nil, ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for DeliverToEndpoint bad orgID")
	}
	if _, err := svc.DeliverToEndpoint(ctx, orgID, "bad", "e", "s", "i", nil, ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for DeliverToEndpoint bad endpointID")
	}
	if _, err := svc.RecordDelivery(ctx, RecordDeliveryInput{OrgID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for RecordDelivery bad orgID")
	}
	if _, err := svc.ListDeliveries(ctx, ListDeliveriesFilter{OrgID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for ListDeliveries bad orgID")
	}
	if _, err := svc.ListDeliveries(ctx, ListDeliveriesFilter{OrgID: orgID, EndpointID: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for ListDeliveries bad endpointID")
	}
	if _, err := svc.ReplayDelivery(ctx, "bad", uuid.NewString()); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for ReplayDelivery bad orgID")
	}
	if _, err := svc.ReplayDelivery(ctx, orgID, "bad"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for ReplayDelivery bad deliveryID")
	}
	if _, err := svc.ReplayDelivery(ctx, orgID, uuid.NewString()); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing delivery on ReplayDelivery, got %v", err)
	}

	// Create enabled endpoint with empty Name (defaults to URL host) and default "*" events.
	ep, err := svc.CreateEndpoint(ctx, CreateEndpointInput{
		OrgID: orgID,
		URL:   srv.URL + "/hook",
	})
	if err != nil || ep.Name == "" || len(ep.Events) != 1 || ep.Events[0] != "*" {
		t.Fatalf("CreateEndpoint defaults: (%+v, %v)", ep, err)
	}

	// UpdateEndpoint all fields (URL, Events, Description, Enabled) + invalid URL error.
	badURL := "ftp://nope"
	if _, err := svc.UpdateEndpoint(ctx, orgID, ep.ID, UpdateEndpointInput{URL: &badURL}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on bad updated URL, got %v", err)
	}
	newURL := srv.URL + "/hook-v2"
	newEvents := []string{"system.update.*"}
	newDesc := "updated description"
	enabledTrue := true
	upd, err := svc.UpdateEndpoint(ctx, orgID, ep.ID, UpdateEndpointInput{
		URL:         &newURL,
		Events:      &newEvents,
		Description: &newDesc,
		Enabled:     &enabledTrue,
	})
	if err != nil || upd.URL != newURL || upd.Description != newDesc || len(upd.Events) != 1 || upd.Events[0] != "system.update.*" {
		t.Fatalf("UpdateEndpoint full patch failed: (%+v, %v)", upd, err)
	}

	// TestEndpoint with nil payload uses default ping payload; also test HTTP 500 response recording.
	if del, err := svc.TestEndpoint(ctx, orgID, ep.ID, nil); err != nil || del.Status != "succeeded" {
		t.Fatalf("TestEndpoint nil payload: (%+v, %v)", del, err)
	}
	statusToReturn.Store(http.StatusBadGateway)
	if del502, err := svc.TestEndpoint(ctx, orgID, ep.ID, nil); err != nil || del502.Status != "failed" || del502.ResponseStatus != 502 {
		t.Fatalf("expected failed 502 delivery, got (%+v, %v)", del502, err)
	}
	statusToReturn.Store(http.StatusOK)

	// DispatchEvent: org-scoped, instance-wide (empty OrgID), invalid OrgID, and EventBus subscription!
	delsOrg, err := svc.DispatchEvent(ctx, drivers.Event{
		Type:   EventSystemUpdateAvailable,
		Source: "fdbase/test",
		OrgID:  orgID,
		Data:   json.RawMessage(`{"version":"0.9.0"}`),
	})
	if err != nil || len(delsOrg) != 1 || delsOrg[0].Status != "succeeded" {
		t.Fatalf("DispatchEvent org-scoped failed: (%+v, %v)", delsOrg, err)
	}
	delsGlobal, err := svc.DispatchEvent(ctx, drivers.Event{
		Type:   EventSystemUpdateVersionYanked,
		Source: "fdbase/test",
	})
	if err != nil || len(delsGlobal) != 1 || delsGlobal[0].Status != "succeeded" {
		t.Fatalf("DispatchEvent instance-wide failed: (%+v, %v)", delsGlobal, err)
	}
	if _, err := svc.DispatchEvent(ctx, drivers.Event{Type: EventSystemUpdateAvailable, Source: "fdbase/test", OrgID: "not-uuid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid event OrgID, got %v", err)
	}

	// Live EventBus subscription via SubscribeSystemUpdateEvents.
	bus := drivers.NewMemoryEventBus()
	sub, err := svc.SubscribeSystemUpdateEvents(bus)
	if err != nil {
		t.Fatalf("SubscribeSystemUpdateEvents: %v", err)
	}
	defer sub.Unsubscribe()
	beforeHits := hits.Load()
	_ = bus.Publish(ctx, drivers.Event{Type: "system.update.ignored_custom", Source: "fdbase/test"})
	_ = bus.Publish(ctx, drivers.Event{Type: EventSystemUpdateCompleted, Source: "fdbase/test", OrgID: orgID})
	if hits.Load() != beforeHits+1 {
		t.Fatalf("expected exactly 1 webhook hit from EventBus system.update.completed, got delta=%d", hits.Load()-beforeHits)
	}

	// Outbound delivery without EndpointID: replay with TargetURL succeeds, replay without TargetURL returns ErrInvalidInput.
	noEpWithURL, err := svc.RecordDelivery(ctx, RecordDeliveryInput{
		OrgID:              orgID,
		Direction:          "outbound",
		SourceKind:         "manual",
		EventType:          "custom.ping",
		TargetURL:          srv.URL + "/direct-replay",
		RequestBodyPreview: `{"direct":true}`,
		Status:             "weird-status", // defaults to "failed"
	})
	if err != nil || noEpWithURL.Status != "failed" {
		t.Fatalf("RecordDelivery direct: (%+v, %v)", noEpWithURL, err)
	}
	replayedDirect, err := svc.ReplayDelivery(ctx, orgID, noEpWithURL.ID)
	if err != nil || replayedDirect.Status != "succeeded" || replayedDirect.Attempt != 2 {
		t.Fatalf("ReplayDelivery without EndpointID failed: (%+v, %v)", replayedDirect, err)
	}

	noEpNoURL, err := svc.RecordDelivery(ctx, RecordDeliveryInput{
		OrgID:      orgID,
		Direction:  "outbound",
		SourceKind: "manual",
		EventType:  "custom.ping",
		Status:     "failed",
	})
	if err != nil {
		t.Fatalf("RecordDelivery without URL: %v", err)
	}
	if _, err := svc.ReplayDelivery(ctx, orgID, noEpNoURL.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput replaying delivery without TargetURL, got %v", err)
	}

	// ListDeliveries with Direction + Status + Limit filters.
	filtered, err := svc.ListDeliveries(ctx, ListDeliveriesFilter{
		OrgID:     orgID,
		Direction: "outbound",
		Status:    "succeeded",
		Limit:     10,
	})
	if err != nil || len(filtered) == 0 {
		t.Fatalf("ListDeliveries filtered failed: len=%d err=%v", len(filtered), err)
	}
}
