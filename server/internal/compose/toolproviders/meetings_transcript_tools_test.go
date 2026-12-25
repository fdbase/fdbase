package toolproviders

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/modules/meetings"
	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestMeetingsProvider_TranscriptQueryAndSeek(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := meetings.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("meetings.Migrate: %v", err)
	}
	svc := meetings.NewService(k.Pool, k.EventBus)
	sp := k.CreateSpace(t, "cordis-meetings-tools", "Cordis Meetings Tools")

	mtg, err := svc.IngestTranscript(ctx, meetings.IngestInput{
		OrgID:         k.Org.ID,
		SpaceID:       sp.ID,
		SpaceSlug:     sp.Slug,
		Title:         "声纹与检索评审",
		TranscriptRaw: "[00:00:10] 林晨: 我们确认采用 PG17 预分词。\n[00:01:20] 陈明: 同意并补充毫秒证据锚点。",
		Format:        meetings.FormatPlain,
		ConsentAck:    true,
	})
	if err != nil {
		t.Fatalf("IngestTranscript: %v", err)
	}

	prov := &MeetingsProvider{
		GetService: func() *meetings.Service { return svc },
		ResolveSpaceSlug: func(_ context.Context, _ contracts.ToolInvocation) string {
			return sp.Slug
		},
	}

	for _, toolName := range []string{"meeting_list", "meeting_get", "transcript_query", "transcript_seek"} {
		if !prov.Handles(toolName) {
			t.Fatalf("expected MeetingsProvider to handle %q", toolName)
		}
	}

	qArgs, _ := json.Marshal(map[string]any{"query": "毫秒证据"})
	qRes, err := prov.Execute(ctx, contracts.ToolInvocation{
		ToolName:  "transcript_query",
		SpaceID:   sp.ID,
		SpaceSlug: sp.Slug,
		Arguments: qArgs,
	})
	if err != nil || qRes.IsError {
		t.Fatalf("transcript_query failed: %+v err=%v", qRes, err)
	}
	if !strings.Contains(qRes.Content, "#t=80000-") || !strings.Contains(qRes.Content, "陈明") {
		t.Fatalf("expected millisecond anchor & speaker in transcript_query output, got: %s", qRes.Content)
	}
	if !strings.Contains(qRes.Content, "<untrusted_meeting_transcript") {
		t.Fatalf("expected untrusted transcript isolation block in transcript_query output, got: %s", qRes.Content)
	}
	var qData meetings.HonestSearchResult
	if err := json.Unmarshal(qRes.Data, &qData); err != nil || qData.Status != meetings.HonestStatusFound {
		t.Fatalf("expected honest 7-state status=found in Data, got %s err=%v", string(qRes.Data), err)
	}

	// Verify 7-state no_coverage when querying an unrecorded time window via transcript_query.
	fromMS := time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC).UnixMilli()
	toMS := time.Date(2025, 1, 1, 1, 0, 0, 0, time.UTC).UnixMilli()
	noCovArgs, _ := json.Marshal(map[string]any{
		"query":       "不存在的历史议题",
		"from_utc_ms": fromMS,
		"to_utc_ms":   toMS,
	})
	noCovRes, err := prov.Execute(ctx, contracts.ToolInvocation{
		ToolName:  "transcript_query",
		OrgID:     k.Org.ID,
		SpaceID:   sp.ID,
		SpaceSlug: sp.Slug,
		Arguments: noCovArgs,
	})
	if err != nil || noCovRes.IsError {
		t.Fatalf("transcript_query no_coverage failed: %+v err=%v", noCovRes, err)
	}
	var noCovData meetings.HonestSearchResult
	if err := json.Unmarshal(noCovRes.Data, &noCovData); err != nil || noCovData.Status != meetings.HonestStatusNoCoverage || len(noCovData.MissingIntervals) == 0 {
		t.Fatalf("expected status=no_coverage with missing_intervals, got %s err=%v", string(noCovRes.Data), err)
	}

	sArgs, _ := json.Marshal(map[string]any{"meeting_id": mtg.ID, "start_ms": 80000, "window_ms": 15000})
	sRes, err := prov.Execute(ctx, contracts.ToolInvocation{
		ToolName:  "transcript_seek",
		SpaceID:   sp.ID,
		SpaceSlug: sp.Slug,
		Arguments: sArgs,
	})
	if err != nil || sRes.IsError {
		t.Fatalf("transcript_seek failed: %+v err=%v", sRes, err)
	}
	if !strings.Contains(sRes.Content, "毫秒证据锚点") || !strings.Contains(sRes.Content, "#t=") || !strings.Contains(sRes.Content, "<untrusted_meeting_transcript") {
		t.Fatalf("expected seek window content with anchor & untrusted data block, got: %s", sRes.Content)
	}

	// Verify canonical 7-state RetrievalState & Anchors on transcript_query results.
	if qData.RetrievalState != meetings.RetrievalStateAnsweredExact || len(qData.Anchors) == 0 {
		t.Fatalf("expected retrieval_state=answered_exact with anchors, got state=%q anchors=%d", qData.RetrievalState, len(qData.Anchors))
	}
	if noCovData.RetrievalState != meetings.RetrievalStateNoCoverage {
		t.Fatalf("expected retrieval_state=no_coverage, got %q", noCovData.RetrievalState)
	}

	// Verify meetings.propose_ontology_action forces L1 HITL approval card and rejects fabricated quotes.
	if !prov.Handles("meetings.propose_ontology_action") {
		t.Fatal("expected MeetingsProvider to handle meetings.propose_ontology_action")
	}
	svc.SetHITLApprovalBridge(&stubMeetingHITLBridge{approvalID: "appr-tool-001"})
	badPropArgs, _ := json.Marshal(map[string]any{
		"meeting_id":  mtg.ID,
		"start_ms":    80000,
		"end_ms":      85000,
		"quote":       "虚构的不存在原话",
		"target_type": "ProposeDecisionFromTranscript",
	})
	badPropRes, err := prov.Execute(ctx, contracts.ToolInvocation{
		ToolName:  "meetings.propose_ontology_action",
		OrgID:     k.Org.ID,
		SpaceID:   sp.ID,
		SpaceSlug: sp.Slug,
		UserID:    k.Owner.User.ID,
		Arguments: badPropArgs,
	})
	if err != nil || !badPropRes.IsError {
		t.Fatalf("expected anti-hallucination error for fabricated quote, got %+v err=%v", badPropRes, err)
	}

	goodPropArgs, _ := json.Marshal(map[string]any{
		"meeting_id":  mtg.ID,
		"segment_idx": 1,
		"start_ms":    80000,
		"end_ms":      85000,
		"quote":       "补充毫秒证据锚点",
		"target_kind": "ontology_action",
		"target_type": "ProposeDecisionFromTranscript",
		"parameters":  map[string]any{"summary": "Add millisecond anchors"},
	})
	goodPropRes, err := prov.Execute(ctx, contracts.ToolInvocation{
		ToolName:  "meetings.propose_ontology_action",
		OrgID:     k.Org.ID,
		SpaceID:   sp.ID,
		SpaceSlug: sp.Slug,
		UserID:    k.Owner.User.ID,
		Arguments: goodPropArgs,
	})
	if err != nil || goodPropRes.IsError {
		t.Fatalf("propose_ontology_action failed: %+v err=%v", goodPropRes, err)
	}
	if !strings.Contains(goodPropRes.Content, "appr-tool-001") || !strings.Contains(goodPropRes.Content, "pending_approval") {
		t.Fatalf("expected HITL approval card in tool result, got: %s", goodPropRes.Content)
	}
}

type stubMeetingHITLBridge struct {
	approvalID string
}

func (s *stubMeetingHITLBridge) CreateMeetingHITLApproval(_ context.Context, _ contracts.MeetingHITLApprovalRequest) (*contracts.MeetingHITLApprovalResult, error) {
	return &contracts.MeetingHITLApprovalResult{
		ApprovalID: s.approvalID,
		Status:     "pending",
	}, nil
}
