package extsdk_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestDomainEventDataSchemaV1DefaultAndValidation(t *testing.T) {
	if extsdk.EventDataSchemaV1 != "fdbase.event/v1" {
		t.Fatalf("expected EventDataSchemaV1=%q, got %q", "fdbase.event/v1", extsdk.EventDataSchemaV1)
	}

	evt, err := extsdk.NewDomainEvent(
		"evt-schema-1",
		extsdk.EventBaseRecordUpserted,
		"fdbase://core/tables",
		"org-1",
		"sp-1",
		"fdb://sales/tables/record/orders/rec-1",
		extsdk.BaseRecordUpsertedPayload{
			TableID:   "tbl-1",
			TableSlug: "orders",
			SpaceID:   "sp-1",
			SpaceSlug: "sales",
			RecordID:  "rec-1",
		},
	)
	if err != nil {
		t.Fatalf("NewDomainEvent failed: %v", err)
	}
	if evt.DataSchema != extsdk.EventDataSchemaV1 {
		t.Fatalf("expected default DataSchema=%q, got %q", extsdk.EventDataSchemaV1, evt.DataSchema)
	}

	raw, err := json.Marshal(evt)
	if err != nil {
		t.Fatalf("marshal DomainEvent: %v", err)
	}
	if !strings.Contains(string(raw), `"dataschema":"fdbase.event/v1"`) {
		t.Fatalf("expected JSON to include dataschema attribute, got: %s", string(raw))
	}

	var decoded extsdk.DomainEvent
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal DomainEvent: %v", err)
	}
	if decoded.DataSchema != extsdk.EventDataSchemaV1 {
		t.Fatalf("round-tripped DataSchema=%q, want %q", decoded.DataSchema, extsdk.EventDataSchemaV1)
	}
	if err := decoded.Validate(); err != nil {
		t.Fatalf("decoded.Validate(): %v", err)
	}

	// Backward compatibility: empty DataSchema still validates cleanly.
	decoded.DataSchema = ""
	if err := decoded.Validate(); err != nil {
		t.Fatalf("empty DataSchema should remain valid for backward compatibility: %v", err)
	}

	// Malformed DataSchema with whitespace/newlines must be rejected.
	decoded.DataSchema = "fdbase.event/v1\nX-Bad: 1"
	if err := decoded.Validate(); err == nil {
		t.Fatalf("expected whitespace/newline DataSchema to fail Validate()")
	}
}

func TestStandard11CloudEventsTypedPayloadsRoundTrip(t *testing.T) {
	all := extsdk.StandardEventTypes()
	if len(all) != 11 {
		t.Fatalf("expected exactly 11 standard event types, got %d: %v", len(all), all)
	}
	seen := make(map[string]bool, len(all))
	for _, et := range all {
		if seen[et] {
			t.Fatalf("duplicate standard event type %q", et)
		}
		seen[et] = true
	}

	now := time.Now().UTC().Truncate(time.Second)

	t.Run(extsdk.EventVFSFileUpserted, func(t *testing.T) {
		in := extsdk.VFSFileUpsertedPayload{
			FileID:    "file-1",
			SpaceID:   "sp-1",
			SpaceSlug: "eng",
			RelPath:   "docs/spec.md",
			Path:      "docs/spec.md",
			Filename:  "spec.md",
			SizeBytes: 1024,
			MimeType:  "text/markdown",
			SHA256:    "abc123",
			VersionNo: 2,
			ActorID:   "usr-1",
		}
		evt, err := extsdk.NewDomainEvent("e-1", extsdk.EventVFSFileUpserted, "/core/kb/vfs", "org-1", "sp-1", "fdb://eng/vfs/file/file-1", in)
		if err != nil {
			t.Fatalf("NewDomainEvent: %v", err)
		}
		got, err := extsdk.DecodeEventData[extsdk.VFSFileUpsertedPayload](evt)
		if err != nil {
			t.Fatalf("DecodeEventData: %v", err)
		}
		if got != in {
			t.Fatalf("mismatch:\ngot:  %+v\nwant: %+v", got, in)
		}
	})

	t.Run(extsdk.EventVFSFileDeleted, func(t *testing.T) {
		in := extsdk.VFSFileDeletedPayload{
			FileID:          "file-2",
			SpaceID:         "sp-1",
			SpaceSlug:       "eng",
			RelPath:         "docs/sub",
			Kind:            "folder",
			TrashBatchID:    "batch-1",
			DeletedCount:    3,
			DeletedFileIDs:  []string{"file-2", "file-3"},
			DeletedFileURIs: []string{"fdb://eng/vfs/file/file-2", "fdb://eng/vfs/file/file-3"},
			DeletedRelPaths: []string{"docs/sub/a.md", "docs/sub/b.md"},
			ActorID:         "usr-1",
		}
		evt, err := extsdk.NewDomainEvent("e-2", extsdk.EventVFSFileDeleted, "/core/kb/vfs", "org-1", "sp-1", "fdb://eng/vfs/folder/docs/sub", in)
		if err != nil {
			t.Fatalf("NewDomainEvent: %v", err)
		}
		got, err := extsdk.DecodeEventData[extsdk.VFSFileDeletedPayload](evt)
		if err != nil {
			t.Fatalf("DecodeEventData: %v", err)
		}
		if got.TrashBatchID != in.TrashBatchID || got.Kind != "folder" || len(got.DeletedFileURIs) != 2 || len(got.DeletedRelPaths) != 2 {
			t.Fatalf("unexpected decoded payload: %+v", got)
		}
	})

	t.Run(extsdk.EventKBSourceIndexed, func(t *testing.T) {
		in := extsdk.KBSourceIndexedPayload{
			SpaceID:       "sp-1",
			SpaceSlug:     "eng",
			SourceURI:     "fdb://eng/vfs/file/file-1",
			Provider:      "vfs",
			SourceKind:    "file",
			SourceRev:     "rev-1",
			ChunksIndexed: 12,
		}
		evt, err := extsdk.NewDomainEvent("e-3", extsdk.EventKBSourceIndexed, "/modules/refinery", "org-1", "sp-1", in.SourceURI, in)
		if err != nil {
			t.Fatalf("NewDomainEvent: %v", err)
		}
		got, err := extsdk.DecodeEventData[extsdk.KBSourceIndexedPayload](evt)
		if err != nil {
			t.Fatalf("DecodeEventData: %v", err)
		}
		if got != in {
			t.Fatalf("mismatch:\ngot:  %+v\nwant: %+v", got, in)
		}
	})

	t.Run(extsdk.EventBaseRecordUpserted, func(t *testing.T) {
		in := extsdk.BaseRecordUpsertedPayload{
			TableID:     "tbl-1",
			TableSlug:   "customer_feedback",
			SpaceID:     "sp-1",
			SpaceSlug:   "sales",
			RecordID:    "rec-1",
			Title:       "Invoice timeout",
			Op:          "create",
			Fields:      map[string]any{"priority": "high", "count": float64(3)},
			Data:        map[string]any{"priority": "high", "count": float64(3)},
			AutoNumber:  42,
			DataVersion: 1,
		}
		evt, err := extsdk.NewDomainEvent("e-4", extsdk.EventBaseRecordUpserted, "fdbase://core/tables", "org-1", "sp-1", "fdb://sales/tables/record/customer_feedback/rec-1", in)
		if err != nil {
			t.Fatalf("NewDomainEvent: %v", err)
		}
		got, err := extsdk.DecodeEventData[extsdk.BaseRecordUpsertedPayload](evt)
		if err != nil {
			t.Fatalf("DecodeEventData: %v", err)
		}
		if got.TableSlug != in.TableSlug || got.SpaceSlug != in.SpaceSlug || got.AutoNumber != 42 || got.Fields["priority"] != "high" || got.Data["priority"] != "high" {
			t.Fatalf("unexpected decoded payload: %+v", got)
		}
	})

	t.Run(extsdk.EventBaseFieldSchemaChanged, func(t *testing.T) {
		in := extsdk.BaseFieldSchemaChangedPayload{
			TableID:   "tbl-1",
			TableSlug: "orders",
			SpaceID:   "sp-1",
			SpaceSlug: "sales",
			FieldID:   "fld-1",
			FieldKey:  "fld_amount",
			FieldType: "currency",
			Action:    "updated",
			ActorID:   "usr-1",
		}
		evt, err := extsdk.NewDomainEvent("e-5", extsdk.EventBaseFieldSchemaChanged, "fdbase://core/tables", "org-1", "sp-1", "fdb://sales/tables/table/orders", in)
		if err != nil {
			t.Fatalf("NewDomainEvent: %v", err)
		}
		got, err := extsdk.DecodeEventData[extsdk.BaseFieldSchemaChangedPayload](evt)
		if err != nil {
			t.Fatalf("DecodeEventData: %v", err)
		}
		if got != in {
			t.Fatalf("mismatch:\ngot:  %+v\nwant: %+v", got, in)
		}
	})

	t.Run(extsdk.EventConvMessageCreated, func(t *testing.T) {
		in := extsdk.ConvMessageCreatedPayload{
			OrgID:          "org-1",
			SpaceID:        "sp-1",
			SpaceSlug:      "eng",
			ConversationID: "conv-1",
			MessageID:      101,
			Seq:            5,
			SenderType:     "agent",
			MessageKind:    "text",
			RunID:          "run-1",
			ContentPreview: "Hello world",
		}
		evt, err := extsdk.NewDomainEvent("e-6", extsdk.EventConvMessageCreated, "fdbase://core/conversations", "org-1", "sp-1", "fdb://eng/conv/msg/conv-1/5", in)
		if err != nil {
			t.Fatalf("NewDomainEvent: %v", err)
		}
		got, err := extsdk.DecodeEventData[extsdk.ConvMessageCreatedPayload](evt)
		if err != nil {
			t.Fatalf("DecodeEventData: %v", err)
		}
		if got != in {
			t.Fatalf("mismatch:\ngot:  %+v\nwant: %+v", got, in)
		}
	})

	t.Run(extsdk.EventAgentRunFinished, func(t *testing.T) {
		in := extsdk.AgentRunFinishedPayload{
			OrgID:          "org-1",
			SpaceID:        "sp-1",
			SpaceSlug:      "eng",
			ConversationID: "conv-1",
			RunID:          "run-1",
			Status:         "completed",
			Engine:         "pi",
			Model:          "claude-sonnet-4",
			ModelAlias:     "default",
			Mode:           "execute",
			AgentProfileID: "prof-1",
			MessageID:      102,
			Summary:        "Finished audit",
		}
		evt, err := extsdk.NewDomainEvent("e-7", extsdk.EventAgentRunFinished, "fdbase://core/conversations", "org-1", "sp-1", "fdb://eng/conv/run/conv-1/run-1", in)
		if err != nil {
			t.Fatalf("NewDomainEvent: %v", err)
		}
		got, err := extsdk.DecodeEventData[extsdk.AgentRunFinishedPayload](evt)
		if err != nil {
			t.Fatalf("DecodeEventData: %v", err)
		}
		if got != in {
			t.Fatalf("mismatch:\ngot:  %+v\nwant: %+v", got, in)
		}
	})

	t.Run(extsdk.EventApprovalCreated, func(t *testing.T) {
		exp := now.Add(time.Hour)
		in := extsdk.ApprovalCreatedPayload{
			ApprovalID:     "apv-1",
			OrgID:          "org-1",
			SpaceID:        "sp-1",
			SpaceSlug:      "ops",
			ConversationID: "conv-1",
			RunID:          "run-1",
			Kind:           "workflow_gate",
			Status:         "pending",
			RequestedBy:    "usr-1",
			ExpiresAt:      &exp,
		}
		evt, err := extsdk.NewDomainEvent("e-8", extsdk.EventApprovalCreated, "fdbase/core/approvals", "org-1", "sp-1", "fdb://ops/approvals/request/apv-1", in)
		if err != nil {
			t.Fatalf("NewDomainEvent: %v", err)
		}
		got, err := extsdk.DecodeEventData[extsdk.ApprovalCreatedPayload](evt)
		if err != nil {
			t.Fatalf("DecodeEventData: %v", err)
		}
		if got.ApprovalID != in.ApprovalID || got.Kind != in.Kind || got.ExpiresAt == nil || !got.ExpiresAt.Equal(exp) {
			t.Fatalf("unexpected decoded payload: %+v", got)
		}
	})

	t.Run(extsdk.EventApprovalDecided, func(t *testing.T) {
		dec := now
		in := extsdk.ApprovalDecidedPayload{
			ApprovalID:   "apv-1",
			OrgID:        "org-1",
			SpaceID:      "sp-1",
			SpaceSlug:    "ops",
			Kind:         "workflow_gate",
			Status:       "approved",
			Decision:     "approved",
			DecidedBy:    "usr-admin",
			DecisionNote: "looks good",
			DecidedAt:    &dec,
		}
		evt, err := extsdk.NewDomainEvent("e-9", extsdk.EventApprovalDecided, "fdbase/core/approvals", "org-1", "sp-1", "fdb://ops/approvals/request/apv-1", in)
		if err != nil {
			t.Fatalf("NewDomainEvent: %v", err)
		}
		got, err := extsdk.DecodeEventData[extsdk.ApprovalDecidedPayload](evt)
		if err != nil {
			t.Fatalf("DecodeEventData: %v", err)
		}
		if got.ApprovalID != in.ApprovalID || got.Decision != "approved" || got.DecidedAt == nil || !got.DecidedAt.Equal(dec) {
			t.Fatalf("unexpected decoded payload: %+v", got)
		}
	})

	t.Run(extsdk.EventSpaceDeleted, func(t *testing.T) {
		in := extsdk.SpaceDeletedPayload{
			OrgID:     "org-1",
			SpaceID:   "sp-1",
			SpaceSlug: "old-space",
			ActorID:   "usr-admin",
		}
		evt, err := extsdk.NewDomainEvent("e-10", extsdk.EventSpaceDeleted, "fdbase/core/spaces", "org-1", "sp-1", "fdb://old-space/core/space/sp-1", in)
		if err != nil {
			t.Fatalf("NewDomainEvent: %v", err)
		}
		got, err := extsdk.DecodeEventData[extsdk.SpaceDeletedPayload](evt)
		if err != nil {
			t.Fatalf("DecodeEventData: %v", err)
		}
		if got != in {
			t.Fatalf("mismatch:\ngot:  %+v\nwant: %+v", got, in)
		}
	})

	t.Run(extsdk.EventCoreAuthUserRevoked, func(t *testing.T) {
		in := extsdk.AuthUserRevokedPayload{
			OrgID:  "org-1",
			UserID: "usr-9",
			Reason: "user_disabled",
		}
		evt, err := extsdk.NewDomainEvent("e-11", extsdk.EventCoreAuthUserRevoked, "fdbase/core/auth", "org-1", "", "", in)
		if err != nil {
			t.Fatalf("NewDomainEvent: %v", err)
		}
		got, err := extsdk.DecodeEventData[extsdk.AuthUserRevokedPayload](evt)
		if err != nil {
			t.Fatalf("DecodeEventData: %v", err)
		}
		if got != in {
			t.Fatalf("mismatch:\ngot:  %+v\nwant: %+v", got, in)
		}
	})

	// DecodeEventData error guards.
	if _, err := extsdk.DecodeEventData[extsdk.SpaceDeletedPayload](nil); err == nil {
		t.Fatalf("expected error decoding nil event")
	}
	if _, err := extsdk.DecodeEventData[extsdk.SpaceDeletedPayload](&extsdk.DomainEvent{}); err == nil {
		t.Fatalf("expected error decoding empty event data")
	}
}
