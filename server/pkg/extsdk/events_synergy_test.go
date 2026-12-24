package extsdk_test

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestSynergy16CloudEventsTypedPayloadsAndRoundTrip(t *testing.T) {
	all := extsdk.SynergyEventTypes()
	if len(all) != 16 {
		t.Fatalf("expected exactly 16 synergy event types, got %d: %v", len(all), all)
	}
	seen := make(map[string]bool, len(all))
	for _, et := range all {
		if seen[et] {
			t.Fatalf("duplicate synergy event type %q", et)
		}
		seen[et] = true
		if !extsdk.IsSynergyEventType(et) {
			t.Fatalf("IsSynergyEventType(%q) = false, want true", et)
		}
	}
	if extsdk.IsSynergyEventType("approval.created") {
		t.Fatal("approval.created must not be classified as a synergy event type")
	}

	now := time.Now().UTC().Truncate(time.Second)
	dueAt := now.Add(48 * time.Hour)

	cases := []struct {
		eventType  string
		source     string
		subjectURI string
		payload    any
		badPayload any
		check      func(t *testing.T, evt *extsdk.DomainEvent)
	}{
		// Track 1: Topic Channels (5)
		{
			eventType:  extsdk.EventConvChannelCreated,
			source:     "fdbase/ext-conversations",
			subjectURI: "fdb://trade/conversations/channel/conv-1",
			payload: extsdk.ConvChannelCreatedPayload{
				OrgID: "org-1", SpaceID: "sp-1", SpaceSlug: "trade",
				ConversationID: "conv-1", ChannelSlug: "trade-quotes", Title: "外贸询盘报价",
				Visibility: "space", ChannelGroup: "operations", ActorID: "usr-1", EventDepth: 1,
			},
			badPayload: extsdk.ConvChannelCreatedPayload{Visibility: "invalid"},
			check: func(t *testing.T, evt *extsdk.DomainEvent) {
				got, err := extsdk.DecodeEventData[extsdk.ConvChannelCreatedPayload](evt)
				if err != nil || got.ConversationID != "conv-1" || got.ChannelSlug != "trade-quotes" || got.EventDepth != 1 {
					t.Fatalf("unexpected decoded payload: %+v err=%v", got, err)
				}
			},
		},
		{
			eventType:  extsdk.EventConvThreadCreated,
			source:     "fdbase/ext-conversations",
			subjectURI: "fdb://trade/conversations/thread/conv-1/100",
			payload: extsdk.ConvThreadCreatedPayload{
				OrgID: "org-1", SpaceID: "sp-1", SpaceSlug: "trade",
				ConversationID: "conv-1", RootMessageID: 100, MessageID: 101,
				Title: "CIF Quote Margin Discussion", ActorID: "usr-1", EventDepth: 1,
			},
			badPayload: extsdk.ConvThreadCreatedPayload{ConversationID: "conv-1", RootMessageID: 0},
			check: func(t *testing.T, evt *extsdk.DomainEvent) {
				got, err := extsdk.DecodeEventData[extsdk.ConvThreadCreatedPayload](evt)
				if err != nil || got.RootMessageID != 100 || got.MessageID != 101 {
					t.Fatalf("unexpected decoded payload: %+v err=%v", got, err)
				}
			},
		},
		{
			eventType:  extsdk.EventConvThreadResolved,
			source:     "fdbase/ext-conversations",
			subjectURI: "fdb://trade/conversations/thread/conv-1/100",
			payload: extsdk.ConvThreadResolvedPayload{
				OrgID: "org-1", SpaceID: "sp-1", SpaceSlug: "trade",
				ConversationID: "conv-1", RootMessageID: 100,
				Summary: "Adopted 15% margin redline SOP", ResolutionURI: "fdb://trade/kb/doc/file-1",
				ActorID: "usr-1", EventDepth: 1,
			},
			badPayload: extsdk.ConvThreadResolvedPayload{ConversationID: "conv-1", RootMessageID: 100, ResolutionURI: "http://invalid"},
			check: func(t *testing.T, evt *extsdk.DomainEvent) {
				got, err := extsdk.DecodeEventData[extsdk.ConvThreadResolvedPayload](evt)
				if err != nil || got.ResolutionURI != "fdb://trade/kb/doc/file-1" {
					t.Fatalf("unexpected decoded payload: %+v err=%v", got, err)
				}
			},
		},
		{
			eventType:  extsdk.EventConvMentionCreated,
			source:     "fdbase/ext-conversations",
			subjectURI: "fdb://trade/conversations/thread/conv-1/100",
			payload: extsdk.ConvMentionCreatedPayload{
				OrgID: "org-1", SpaceID: "sp-1", SpaceSlug: "trade",
				ConversationID: "conv-1", MessageID: 105, RootMessageID: 100,
				MentionedUserIDs: []string{"usr-2", "usr-3"}, ActorID: "usr-1",
				Snippet: "@alice please verify quote", EventDepth: 1,
			},
			badPayload: extsdk.ConvMentionCreatedPayload{ConversationID: "conv-1", MessageID: 105},
			check: func(t *testing.T, evt *extsdk.DomainEvent) {
				got, err := extsdk.DecodeEventData[extsdk.ConvMentionCreatedPayload](evt)
				if err != nil || len(got.MentionedUserIDs) != 2 || got.MessageID != 105 {
					t.Fatalf("unexpected decoded payload: %+v err=%v", got, err)
				}
			},
		},
		{
			eventType:  extsdk.EventConvAgentMentioned,
			source:     "fdbase/ext-conversations",
			subjectURI: "fdb://trade/agentrooms/agent/quote-specialist",
			payload: extsdk.ConvAgentMentionedPayload{
				OrgID: "org-1", SpaceID: "sp-1", SpaceSlug: "trade",
				ConversationID: "conv-1", MessageID: 106, RootMessageID: 100,
				AgentSlug: "quote-specialist", AgentProfileID: "prof-1",
				ActorID: "usr-1", TriggerReason: "mention", Snippet: "@quote-specialist check margin", EventDepth: 1,
			},
			badPayload: extsdk.ConvAgentMentionedPayload{ConversationID: "conv-1", MessageID: 106},
			check: func(t *testing.T, evt *extsdk.DomainEvent) {
				got, err := extsdk.DecodeEventData[extsdk.ConvAgentMentionedPayload](evt)
				if err != nil || got.AgentSlug != "quote-specialist" || got.TriggerReason != "mention" {
					t.Fatalf("unexpected decoded payload: %+v err=%v", got, err)
				}
			},
		},

		// Track 2: Enterprise KB (9)
		{
			eventType:  extsdk.EventKBDocDraftCreated,
			source:     "fdbase/ext-vfs",
			subjectURI: "fdb://trade/kb/doc/file-1",
			payload: extsdk.KBDocDraftCreatedPayload{
				OrgID: "org-1", SpaceID: "sp-1", SpaceSlug: "trade",
				FileID: "file-1", DocURI: "fdb://trade/kb/doc/file-1", RelPath: "sops/margin.md",
				Title: "Margin Redline SOP", SourceURI: "fdb://trade/conversations/thread/conv-1/100",
				ACLLevel: "space", OwnerID: "usr-1", ActorID: "usr-1", EventDepth: 1,
			},
			badPayload: extsdk.KBDocDraftCreatedPayload{DocURI: "not-a-uri"},
			check: func(t *testing.T, evt *extsdk.DomainEvent) {
				got, err := extsdk.DecodeEventData[extsdk.KBDocDraftCreatedPayload](evt)
				if err != nil || got.FileID != "file-1" || got.SourceURI != "fdb://trade/conversations/thread/conv-1/100" {
					t.Fatalf("unexpected decoded payload: %+v err=%v", got, err)
				}
			},
		},
		{
			eventType:  extsdk.EventKBDocReviewRequested,
			source:     "fdbase/ext-vfs",
			subjectURI: "fdb://trade/kb/doc/file-1",
			payload: extsdk.KBDocReviewRequestedPayload{
				OrgID: "org-1", SpaceID: "sp-1", SpaceSlug: "trade",
				FileID: "file-1", DocURI: "fdb://trade/kb/doc/file-1", Title: "Margin Redline SOP",
				ApprovalID: "apv-1", ACLLevel: "restricted", OwnerID: "usr-1",
				ReviewerIDs: []string{"usr-rev"}, RequestedBy: "usr-1", Summary: "Ready for publish review", EventDepth: 1,
			},
			badPayload: extsdk.KBDocReviewRequestedPayload{},
			check: func(t *testing.T, evt *extsdk.DomainEvent) {
				got, err := extsdk.DecodeEventData[extsdk.KBDocReviewRequestedPayload](evt)
				if err != nil || got.ApprovalID != "apv-1" || got.ACLLevel != "restricted" {
					t.Fatalf("unexpected decoded payload: %+v err=%v", got, err)
				}
			},
		},
		{
			eventType:  extsdk.EventKBDocPublished,
			source:     "fdbase/ext-vfs",
			subjectURI: "fdb://trade/kb/doc/file-1#v2",
			payload: extsdk.KBDocPublishedPayload{
				OrgID: "org-1", SpaceID: "sp-1", SpaceSlug: "trade",
				FileID: "file-1", DocURI: "fdb://trade/kb/doc/file-1#v2", RelPath: "sops/margin.md",
				Title: "Margin Redline SOP", VersionNo: 2, SourceURI: "fdb://trade/conversations/thread/conv-1/100",
				ApprovalID: "apv-1", ACLLevel: "space", OwnerID: "usr-1", PublishedBy: "usr-admin",
				Summary: "Published v2", EventDepth: 2,
			},
			badPayload: extsdk.KBDocPublishedPayload{FileID: "file-1", VersionNo: -1},
			check: func(t *testing.T, evt *extsdk.DomainEvent) {
				got, err := extsdk.DecodeEventData[extsdk.KBDocPublishedPayload](evt)
				if err != nil || got.VersionNo != 2 || evt.EventDepth != 2 {
					t.Fatalf("unexpected decoded payload: %+v depth=%d err=%v", got, evt.EventDepth, err)
				}
			},
		},
		{
			eventType:  extsdk.EventKBDocDeprecated,
			source:     "fdbase/ext-vfs",
			subjectURI: "fdb://trade/kb/doc/file-1",
			payload: extsdk.KBDocDeprecatedPayload{
				OrgID: "org-1", SpaceID: "sp-1", SpaceSlug: "trade",
				FileID: "file-1", DocURI: "fdb://trade/kb/doc/file-1", Title: "Old SOP",
				ReplacementURI: "fdb://trade/kb/doc/file-2", Reason: "Superseded by v2026",
				ACLLevel: "space", OwnerID: "usr-1", ActorID: "usr-admin", EventDepth: 1,
			},
			badPayload: extsdk.KBDocDeprecatedPayload{FileID: "file-1", ReplacementURI: "bad"},
			check: func(t *testing.T, evt *extsdk.DomainEvent) {
				got, err := extsdk.DecodeEventData[extsdk.KBDocDeprecatedPayload](evt)
				if err != nil || got.ReplacementURI != "fdb://trade/kb/doc/file-2" {
					t.Fatalf("unexpected decoded payload: %+v err=%v", got, err)
				}
			},
		},
		{
			eventType:  extsdk.EventKBDocACLChanged,
			source:     "fdbase/ext-vfs",
			subjectURI: "fdb://trade/kb/doc/file-1",
			payload: extsdk.KBDocACLChangedPayload{
				OrgID: "org-1", SpaceID: "sp-1", SpaceSlug: "trade",
				FileID: "file-1", DocURI: "fdb://trade/kb/doc/file-1",
				PreviousACLLevel: "space", ACLLevel: "restricted",
				AllowedPrincipals: []string{"user:usr-1"}, ActorID: "usr-admin", EventDepth: 1,
			},
			badPayload: extsdk.KBDocACLChangedPayload{FileID: "file-1"},
			check: func(t *testing.T, evt *extsdk.DomainEvent) {
				got, err := extsdk.DecodeEventData[extsdk.KBDocACLChangedPayload](evt)
				if err != nil || got.ACLLevel != "restricted" || len(got.AllowedPrincipals) != 1 {
					t.Fatalf("unexpected decoded payload: %+v err=%v", got, err)
				}
			},
		},
		{
			eventType:  extsdk.EventKBDocReviewDue,
			source:     "fdbase/ext-vfs",
			subjectURI: "fdb://trade/kb/doc/file-1",
			payload: extsdk.KBDocReviewDuePayload{
				OrgID: "org-1", SpaceID: "sp-1", SpaceSlug: "trade",
				FileID: "file-1", DocURI: "fdb://trade/kb/doc/file-1", Title: "Margin SOP",
				ACLLevel: "space", OwnerID: "usr-1", ReviewerIDs: []string{"usr-2"},
				DueAt: &dueAt, DaysUntilDue: 2, EventDepth: 1,
			},
			badPayload: extsdk.KBDocReviewDuePayload{},
			check: func(t *testing.T, evt *extsdk.DomainEvent) {
				got, err := extsdk.DecodeEventData[extsdk.KBDocReviewDuePayload](evt)
				if err != nil || got.DueAt == nil || !got.DueAt.Equal(dueAt) || got.DaysUntilDue != 2 {
					t.Fatalf("unexpected decoded payload: %+v err=%v", got, err)
				}
			},
		},
		{
			eventType:  extsdk.EventKBDocReviewOverdue,
			source:     "fdbase/ext-vfs",
			subjectURI: "fdb://trade/kb/doc/file-1",
			payload: extsdk.KBDocReviewOverduePayload{
				OrgID: "org-1", SpaceID: "sp-1", SpaceSlug: "trade",
				FileID: "file-1", DocURI: "fdb://trade/kb/doc/file-1", Title: "Margin SOP",
				ACLLevel: "space", OwnerID: "usr-1", ReviewerIDs: []string{"usr-2"},
				DueAt: &now, OverdueDays: 5, EventDepth: 1,
			},
			badPayload: extsdk.KBDocReviewOverduePayload{FileID: "file-1", OverdueDays: -2},
			check: func(t *testing.T, evt *extsdk.DomainEvent) {
				got, err := extsdk.DecodeEventData[extsdk.KBDocReviewOverduePayload](evt)
				if err != nil || got.OverdueDays != 5 {
					t.Fatalf("unexpected decoded payload: %+v err=%v", got, err)
				}
			},
		},
		{
			eventType:  extsdk.EventKBGapDetected,
			source:     "fdbase/ext-vfs",
			subjectURI: "fdb://trade/kb/gap/gap-1",
			payload: extsdk.KBGapDetectedPayload{
				OrgID: "org-1", SpaceID: "sp-1", SpaceSlug: "trade",
				GapID: "gap-1", GapURI: "fdb://trade/kb/gap/gap-1",
				Query: "Incoterms DDP customs tariff", Topic: "customs", MissCount: 4,
				SourceURI: "fdb://trade/conversations/thread/conv-1/100", OwnerID: "usr-1", EventDepth: 1,
			},
			badPayload: extsdk.KBGapDetectedPayload{GapID: "gap-1"},
			check: func(t *testing.T, evt *extsdk.DomainEvent) {
				got, err := extsdk.DecodeEventData[extsdk.KBGapDetectedPayload](evt)
				if err != nil || got.GapID != "gap-1" || got.MissCount != 4 {
					t.Fatalf("unexpected decoded payload: %+v err=%v", got, err)
				}
			},
		},
		{
			eventType:  extsdk.EventKBSecurityInjectionFlagged,
			source:     "fdbase/ext-vfs",
			subjectURI: "fdb://trade/kb/doc/file-9",
			payload: extsdk.KBSecurityInjectionFlaggedPayload{
				OrgID: "org-1", SpaceID: "sp-1", SpaceSlug: "trade",
				FileID: "file-9", SourceURI: "fdb://trade/kb/doc/file-9",
				RuleID: "prompt_override_fence", Severity: "high",
				Summary: "Detected closing untrusted fence escape attempt", ActorID: "usr-9", EventDepth: 1,
			},
			badPayload: extsdk.KBSecurityInjectionFlaggedPayload{RuleID: "r1"},
			check: func(t *testing.T, evt *extsdk.DomainEvent) {
				got, err := extsdk.DecodeEventData[extsdk.KBSecurityInjectionFlaggedPayload](evt)
				if err != nil || got.RuleID != "prompt_override_fence" || got.Severity != "high" {
					t.Fatalf("unexpected decoded payload: %+v err=%v", got, err)
				}
			},
		},

		// Track 3: Generic External Resources (2, reusing v2.go constants)
		{
			eventType:  extsdk.EventResourceUpserted,
			source:     "fdbase/ext-reference",
			subjectURI: "fdb://trade/ext:erp/invoice/inv-42",
			payload: extsdk.ResourceUpsertedPayload{
				OrgID: "org-1", SpaceID: "sp-1", SpaceSlug: "trade",
				ResourceURI: "fdb://trade/ext:erp/invoice/inv-42",
				Provider: "ext:erp", Kind: "invoice", ResourceID: "inv-42",
				Title: "Invoice #42", Rev: "rev-3", Summary: "Updated total", ActorID: "usr-1", EventDepth: 1,
			},
			badPayload: extsdk.ResourceUpsertedPayload{ResourceURI: "bad://uri"},
			check: func(t *testing.T, evt *extsdk.DomainEvent) {
				got, err := extsdk.DecodeEventData[extsdk.ResourceUpsertedPayload](evt)
				if err != nil || got.ResourceURI != "fdb://trade/ext:erp/invoice/inv-42" || got.Rev != "rev-3" {
					t.Fatalf("unexpected decoded payload: %+v err=%v", got, err)
				}
			},
		},
		{
			eventType:  extsdk.EventResourceDeleted,
			source:     "fdbase/ext-reference",
			subjectURI: "fdb://trade/ext:erp/invoice/inv-42",
			payload: extsdk.ResourceDeletedPayload{
				OrgID: "org-1", SpaceID: "sp-1", SpaceSlug: "trade",
				ResourceURI: "fdb://trade/ext:erp/invoice/inv-42",
				Provider: "ext:erp", Kind: "invoice", ResourceID: "inv-42",
				Reason: "archived", ActorID: "usr-1", EventDepth: 1,
			},
			badPayload: extsdk.ResourceDeletedPayload{},
			check: func(t *testing.T, evt *extsdk.DomainEvent) {
				got, err := extsdk.DecodeEventData[extsdk.ResourceDeletedPayload](evt)
				if err != nil || got.Reason != "archived" {
					t.Fatalf("unexpected decoded payload: %+v err=%v", got, err)
				}
			},
		},
	}

	if len(cases) != len(all) {
		t.Fatalf("test cases count (%d) != SynergyEventTypes count (%d)", len(cases), len(all))
	}

	covered := make(map[string]bool, len(cases))
	for _, tc := range cases {
		covered[tc.eventType] = true
		t.Run(tc.eventType, func(t *testing.T) {
			evt, err := extsdk.NewDomainEvent("evt-"+tc.eventType, tc.eventType, tc.source, "org-1", "sp-1", tc.subjectURI, tc.payload)
			if err != nil {
				t.Fatalf("NewDomainEvent(%s): %v", tc.eventType, err)
			}
			if evt.DataSchema != extsdk.EventDataSchemaV1 {
				t.Fatalf("DataSchema = %q, want %q", evt.DataSchema, extsdk.EventDataSchemaV1)
			}
			if err := evt.ValidatePayload(); err != nil {
				t.Fatalf("ValidatePayload(%s): %v", tc.eventType, err)
			}

			raw, err := json.Marshal(evt)
			if err != nil {
				t.Fatalf("json.Marshal(%s): %v", tc.eventType, err)
			}
			var decoded extsdk.DomainEvent
			if err := json.Unmarshal(raw, &decoded); err != nil {
				t.Fatalf("json.Unmarshal(%s): %v", tc.eventType, err)
			}
			if decoded.DataSchema != extsdk.EventDataSchemaV1 {
				t.Fatalf("round-trip DataSchema = %q, want %q", decoded.DataSchema, extsdk.EventDataSchemaV1)
			}
			if err := decoded.ValidatePayload(); err != nil {
				t.Fatalf("round-trip ValidatePayload(%s): %v", tc.eventType, err)
			}
			tc.check(t, &decoded)

			// Negative payload test must fail ValidatePayload.
			badEvt, err := extsdk.NewDomainEvent("evt-bad-"+tc.eventType, tc.eventType, tc.source, "org-1", "sp-1", tc.subjectURI, tc.badPayload)
			if err != nil {
				t.Fatalf("NewDomainEvent(badPayload %s): %v", tc.eventType, err)
			}
			if err := badEvt.ValidatePayload(); err == nil {
				t.Fatalf("expected bad payload for %s to fail ValidatePayload()", tc.eventType)
			}
		})
	}

	for _, et := range all {
		if !covered[et] {
			t.Fatalf("synergy event type %q missing from test matrix", et)
		}
	}
}

func TestDomainEventPayloadSizeHardLimitAndDepth(t *testing.T) {
	if extsdk.MaxEventDataBytes != 7500 {
		t.Fatalf("MaxEventDataBytes = %d, want 7500", extsdk.MaxEventDataBytes)
	}
	if extsdk.MaxEventDepth != 3 {
		t.Fatalf("MaxEventDepth = %d, want 3", extsdk.MaxEventDepth)
	}

	// Build exact 7499-byte valid JSON payload: `{"s":"..."}` -> overhead = 8 bytes.
	okJSON := json.RawMessage(`{"s":"` + strings.Repeat("a", 7499-8) + `"}`)
	if len(okJSON) != 7499 {
		t.Fatalf("expected okJSON len 7499, got %d", len(okJSON))
	}
	evtOK, err := extsdk.NewDomainEvent("evt-size-ok", extsdk.EventKBDocPublished, "fdbase/ext-vfs", "org-1", "sp-1", "fdb://eng/kb/doc/f1", okJSON)
	if err != nil {
		t.Fatalf("expected 7499-byte payload to pass, got: %v", err)
	}
	if err := evtOK.Validate(); err != nil {
		t.Fatalf("expected 7499-byte Validate() to pass, got: %v", err)
	}

	// Exact 7500 bytes MUST be rejected (strictly < 7500 B).
	atLimitJSON := json.RawMessage(`{"s":"` + strings.Repeat("a", 7500-8) + `"}`)
	if len(atLimitJSON) != 7500 {
		t.Fatalf("expected atLimitJSON len 7500, got %d", len(atLimitJSON))
	}
	if _, err := extsdk.NewDomainEvent("evt-size-7500", extsdk.EventKBDocPublished, "fdbase/ext-vfs", "org-1", "sp-1", "fdb://eng/kb/doc/f1", atLimitJSON); !errors.Is(err, extsdk.ErrEventPayloadTooLarge) {
		t.Fatalf("expected ErrEventPayloadTooLarge for 7500-byte payload, got: %v", err)
	}

	// Oversized 8000 bytes MUST be rejected.
	overJSON := json.RawMessage(`{"s":"` + strings.Repeat("b", 8000) + `"}`)
	if _, err := extsdk.NewDomainEvent("evt-size-over", extsdk.EventKBDocPublished, "fdbase/ext-vfs", "org-1", "sp-1", "fdb://eng/kb/doc/f1", overJSON); !errors.Is(err, extsdk.ErrEventPayloadTooLarge) {
		t.Fatalf("expected ErrEventPayloadTooLarge for oversized payload, got: %v", err)
	}

	// Negative EventDepth must be rejected.
	if _, err := extsdk.NewDomainEventWithDepth("evt-neg-depth", extsdk.EventKBDocPublished, "fdbase/ext-vfs", "org-1", "sp-1", "fdb://eng/kb/doc/f1", -1, json.RawMessage(`{}`)); err == nil {
		t.Fatal("expected negative event_depth to fail Validate()")
	}

	// ExtractEventDepth picks max(envelope.EventDepth, payload.event_depth).
	evtEmbedded := &extsdk.DomainEvent{
		SpecVersion: extsdk.CloudEventsSpecVersion,
		ID:          "evt-depth-embed",
		Type:        extsdk.EventKBGapDetected,
		Source:      "fdbase/ext-vfs",
		EventDepth:  1,
		OccurredAt:  time.Now().UTC(),
		Data:        json.RawMessage(`{"gap_id":"g1","query":"q","event_depth":3}`),
	}
	if got := extsdk.ExtractEventDepth(evtEmbedded); got != 3 {
		t.Fatalf("ExtractEventDepth = %d, want 3", got)
	}
}

func TestExtendedSynergyURIsAndBacklinkRelations(t *testing.T) {
	// Standard 4 backlink relations.
	rels := extsdk.StandardSynergyBacklinkRelations()
	if len(rels) != 4 {
		t.Fatalf("expected 4 synergy backlink relations, got %d: %v", len(rels), rels)
	}
	wantRels := []string{"distilled_from", "governed_by", "closes_gap", "cited_in"}
	for i, w := range wantRels {
		if rels[i] != w || !extsdk.IsStandardBacklinkRelation(w) {
			t.Fatalf("relation[%d] = %q, want %q", i, rels[i], w)
		}
	}
	if !extsdk.IsStandardBacklinkRelation("references") {
		t.Fatal("references should be a standard backlink relation")
	}
	if extsdk.IsStandardBacklinkRelation("unknown_rel") {
		t.Fatal("unknown_rel must not be a standard backlink relation")
	}

	// Valid URI constructors & ParseURI parity.
	docURI, err := extsdk.KBDocURI("trade", "550e8400-e29b-41d4-a716-446655440000", "v3")
	if err != nil || docURI.Format() != "fdb://trade/kb/doc/550e8400-e29b-41d4-a716-446655440000#v3" {
		t.Fatalf("KBDocURI(v3) = (%q, %v)", docURI.Format(), err)
	}
	ver, sec, ok := extsdk.ParseKBDocAnchor(docURI.Anchor)
	if !ok || ver != 3 || sec != "" {
		t.Fatalf("ParseKBDocAnchor(v3) = (%d, %q, %v)", ver, sec, ok)
	}

	docSecURI, err := extsdk.KBDocURI("trade", "550e8400-e29b-41d4-a716-446655440000", "sec-margin-redline")
	if err != nil || docSecURI.Format() != "fdb://trade/kb/doc/550e8400-e29b-41d4-a716-446655440000#sec-margin-redline" {
		t.Fatalf("KBDocURI(sec) = (%q, %v)", docSecURI.Format(), err)
	}
	ver, sec, ok = extsdk.ParseKBDocAnchor(docSecURI.Anchor)
	if !ok || ver != 0 || sec != "margin-redline" {
		t.Fatalf("ParseKBDocAnchor(sec) = (%d, %q, %v)", ver, sec, ok)
	}

	colURI, err := extsdk.KBCollectionURI("trade", "incoterms-sops")
	if err != nil || colURI.Format() != "fdb://trade/kb/collection/incoterms-sops" {
		t.Fatalf("KBCollectionURI = (%q, %v)", colURI.Format(), err)
	}

	gapURI, err := extsdk.KBGapURI("trade", "gap-001")
	if err != nil || gapURI.Format() != "fdb://trade/kb/gap/gap-001" {
		t.Fatalf("KBGapURI = (%q, %v)", gapURI.Format(), err)
	}

	agentURI, err := extsdk.AgentProfileURI("trade", "quote-specialist")
	if err != nil || agentURI.Format() != "fdb://trade/agentrooms/agent/quote-specialist" {
		t.Fatalf("AgentProfileURI = (%q, %v)", agentURI.Format(), err)
	}

	// Negative cases: path traversal, percent-encoding bypass, malformed anchors, slash in agent slug.
	badURIs := []string{
		"fdb://trade/kb/doc/../etc/passwd",
		"fdb://trade/kb/doc/%2e%2e/secret",
		"fdb://trade/kb/collection/a/../../secret",
		"fdb://trade/kb/gap/..",
		"fdb://trade/agentrooms/agent/../admin",
	}
	for _, raw := range badURIs {
		if _, err := extsdk.ParseURI(raw); err == nil {
			t.Errorf("expected ParseURI(%q) to fail traversal validation", raw)
		}
	}
	for _, badAnchor := range []string{"v0", "v01", "v-1", "vabc", "sec-", "sec-../x", "unknown"} {
		if _, _, ok := extsdk.ParseKBDocAnchor(badAnchor); ok {
			t.Errorf("expected ParseKBDocAnchor(%q) to fail", badAnchor)
		}
		if _, err := extsdk.KBDocURI("trade", "file-1", badAnchor); err == nil {
			t.Errorf("expected KBDocURI with bad anchor %q to fail", badAnchor)
		}
	}
	if _, err := extsdk.AgentProfileURI("trade", "nested/slug"); err == nil {
		t.Error("expected AgentProfileURI with slash to fail")
	}
}
