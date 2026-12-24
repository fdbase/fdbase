package tables

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestPublishRecordEvent_CanonicalEventTypePayloadAndURIFallback(t *testing.T) {
	ctx := context.Background()
	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })

	var captured []drivers.Event
	sub, err := bus.Subscribe(extsdk.EventBaseRecordUpserted, func(_ context.Context, ev drivers.Event) {
		captured = append(captured, ev)
	})
	if err != nil {
		t.Fatalf("subscribe: %v", err)
	}
	defer sub.Unsubscribe()

	// Pool-less store exercises graceful fallback when space_slug cannot be resolved from PG.
	store := NewStore(nil, WithEventBus(bus))
	spaceID := uuid.NewString()
	tblID := uuid.NewString()
	recID := uuid.NewString()
	orgID := uuid.NewString()

	// 1. With table_slug present, empty space_slug falls back to space_id.
	store.publishRecordEvent(ctx, Table{
		ID:      tblID,
		OrgID:   orgID,
		SpaceID: spaceID,
		Slug:    "customer_feedback",
	}, Record{
		ID:          recID,
		TableID:     tblID,
		SpaceID:     spaceID,
		AutoNumber:  7,
		DataVersion: 1,
		Data:        map[string]any{"title": "Export timeout", "priority": "high"},
	})

	// 2. With both table_slug and space_slug empty, falls back to IDs and still produces valid fdb:// URI.
	store.publishRecordEvent(ctx, Table{
		ID:      tblID,
		OrgID:   orgID,
		SpaceID: spaceID,
		Slug:    "",
	}, Record{
		ID:          recID,
		TableID:     tblID,
		SpaceID:     spaceID,
		AutoNumber:  8,
		DataVersion: 2,
		Data:        map[string]any{"name": "Updated row"},
	})

	if len(captured) != 2 {
		t.Fatalf("expected 2 %q events, got %d", extsdk.EventBaseRecordUpserted, len(captured))
	}

	ev1 := captured[0]
	if ev1.Type != extsdk.EventBaseRecordUpserted || ev1.SpecVersion != drivers.CloudEventsSpecVersion || ev1.ID == "" || ev1.Time.IsZero() {
		t.Fatalf("unexpected CloudEvents envelope: %+v", ev1)
	}
	wantURI1 := fmt.Sprintf("fdb://%s/tables/record/customer_feedback/%s", spaceID, recID)
	if ev1.SubjectURI != wantURI1 {
		t.Fatalf("SubjectURI=%q, want %q", ev1.SubjectURI, wantURI1)
	}
	if _, err := extsdk.ParseURI(ev1.SubjectURI); err != nil {
		t.Fatalf("SubjectURI %q failed extsdk.ParseURI: %v", ev1.SubjectURI, err)
	}
	var p1 extsdk.BaseRecordUpsertedPayload
	if err := json.Unmarshal(ev1.Data, &p1); err != nil {
		t.Fatalf("unmarshal payload 1: %v", err)
	}
	if p1.TableID != tblID || p1.TableSlug != "customer_feedback" || p1.SpaceID != spaceID || p1.RecordID != recID || p1.AutoNumber != 7 || p1.DataVersion != 1 || p1.Op != "create" {
		t.Fatalf("unexpected payload 1: %+v", p1)
	}
	if p1.Fields["priority"] != "high" || p1.Data["priority"] != "high" || p1.Title != "Export timeout" {
		t.Fatalf("expected fields/data/title populated, got %+v", p1)
	}

	ev2 := captured[1]
	wantURI2 := fmt.Sprintf("fdb://%s/tables/record/%s/%s", spaceID, tblID, recID)
	if ev2.SubjectURI != wantURI2 {
		t.Fatalf("fallback SubjectURI=%q, want %q", ev2.SubjectURI, wantURI2)
	}
	if _, err := extsdk.ParseURI(ev2.SubjectURI); err != nil {
		t.Fatalf("fallback SubjectURI %q failed extsdk.ParseURI: %v", ev2.SubjectURI, err)
	}
	var p2 extsdk.BaseRecordUpsertedPayload
	if err := json.Unmarshal(ev2.Data, &p2); err != nil {
		t.Fatalf("unmarshal payload 2: %v", err)
	}
	if p2.Op != "update" || p2.DataVersion != 2 || p2.Title != "Updated row" {
		t.Fatalf("unexpected payload 2: %+v", p2)
	}
}

func TestUpsertRecord_EmitsCanonicalBaseRecordUpsertedWithSpaceSlugPG17(t *testing.T) {
	env := setupPGTestEnv(t)
	ctx := context.Background()

	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })

	var captured []drivers.Event
	sub, err := bus.Subscribe(extsdk.EventBaseRecordUpserted, func(_ context.Context, ev drivers.Event) {
		captured = append(captured, ev)
	})
	if err != nil {
		t.Fatalf("subscribe: %v", err)
	}
	defer sub.Unsubscribe()

	store := NewStoreWithPools(env.pool, env.direct, WithEventBus(bus))
	tws, err := store.CreateTable(ctx, CreateTableInput{
		OrgID:     env.orgID,
		SpaceID:   env.spaceID,
		Slug:      "support_tickets",
		Name:      "Support Tickets",
		CreatedBy: env.userID,
		Fields: []AddFieldInput{
			{FieldKey: "title", Name: "Title", Type: FieldTypeText},
			{FieldKey: "priority", Name: "Priority", Type: FieldTypeText},
		},
	})
	if err != nil {
		t.Fatalf("CreateTable: %v", err)
	}

	rec, err := store.UpsertRecord(ctx, tws.Table.ID, Actor{Type: ActorUser, ID: env.userID}, UpsertRecordInput{
		Data: map[string]any{"title": "Gateway 502", "priority": "P0"},
	})
	if err != nil {
		t.Fatalf("UpsertRecord: %v", err)
	}

	if len(captured) != 1 {
		t.Fatalf("expected 1 %q event, got %d", extsdk.EventBaseRecordUpserted, len(captured))
	}
	ev := captured[0]
	wantURI := fmt.Sprintf("fdb://%s/tables/record/support_tickets/%s", env.slug, rec.ID)
	if ev.SubjectURI != wantURI {
		t.Fatalf("SubjectURI=%q, want %q", ev.SubjectURI, wantURI)
	}
	if _, err := extsdk.ParseURI(ev.SubjectURI); err != nil {
		t.Fatalf("SubjectURI %q invalid: %v", ev.SubjectURI, err)
	}
	var payload extsdk.BaseRecordUpsertedPayload
	if err := json.Unmarshal(ev.Data, &payload); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if payload.TableSlug != "support_tickets" || payload.SpaceSlug != env.slug || payload.TableID != tws.Table.ID || payload.SpaceID != env.spaceID || payload.RecordID != rec.ID {
		t.Fatalf("unexpected payload identity fields: %+v", payload)
	}
	if payload.Fields["priority"] != "P0" || payload.Data["title"] != "Gateway 502" {
		t.Fatalf("unexpected payload record fields: %+v", payload)
	}
}
