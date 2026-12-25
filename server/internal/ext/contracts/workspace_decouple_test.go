package contracts

import (
	"context"
	"encoding/json"
	"errors"
	"testing"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestWorkspaceDecoupleContracts_FuncAdaptersAndPayloads(t *testing.T) {
	ctx := context.Background()

	// ContextPackContributorFunc nil-safety and invocation.
	var nilContrib ContextPackContributorFunc
	if md, err := nilContrib.BuildContextPackMarkdown(ctx, ContextPackRequest{}); err != nil || md != "" {
		t.Fatalf("nil ContextPackContributorFunc: got (%q, %v)", md, err)
	}
	contrib := ContextPackContributorFunc(func(_ context.Context, req ContextPackRequest) (string, error) {
		return "pack:" + req.ProjectID, nil
	})
	if md, err := contrib.BuildContextPackMarkdown(ctx, ContextPackRequest{ProjectID: "p-1"}); err != nil || md != "pack:p-1" {
		t.Fatalf("ContextPackContributorFunc: got (%q, %v)", md, err)
	}

	// SpaceAccessResolverFunc nil-safety and error propagation.
	var nilRes SpaceAccessResolverFunc
	if err := nilRes.CheckURIAccess(ctx, "fdb://s/projects/project/1", false); err != nil {
		t.Fatalf("nil SpaceAccessResolverFunc: got %v", err)
	}
	res := SpaceAccessResolverFunc(func(_ context.Context, rawURI string, write bool) error {
		if write {
			return ErrSynergyForbidden
		}
		return nil
	})
	if err := res.CheckURIAccess(ctx, "fdb://s/projects/project/1", true); !errors.Is(err, ErrSynergyForbidden) {
		t.Fatalf("SpaceAccessResolverFunc write: want ErrSynergyForbidden, got %v", err)
	}

	// Compile-time check: AgentProfileLookupBridge satisfies AgentProfileReader.
	var _ AgentProfileReader = (AgentProfileLookupBridge)(nil)

	// CloudEvents payload JSON roundtrip.
	notice := SystemUpdateNoticeEvent{
		NoticeKey:      "update:1.2.0:high",
		Kind:           "security_advisory",
		Severity:       "high",
		Title:          "Security Update",
		Summary:        "Patch CVE",
		CurrentVersion: "1.1.0",
		TargetVersion:  "1.2.0",
		CVEIDs:         []string{"CVE-2026-0001"},
	}
	rawNotice, err := json.Marshal(notice)
	if err != nil {
		t.Fatalf("marshal SystemUpdateNoticeEvent: %v", err)
	}
	var gotNotice SystemUpdateNoticeEvent
	if err := json.Unmarshal(rawNotice, &gotNotice); err != nil || gotNotice.NoticeKey != notice.NoticeKey || len(gotNotice.CVEIDs) != 1 {
		t.Fatalf("unmarshal SystemUpdateNoticeEvent: got %+v err=%v", gotNotice, err)
	}

	cardEvt := ApprovalCardRequestedEvent{
		ApprovalID: "apv-1",
		OrgID:      "org-1",
		SpaceID:    "sp-1",
		PublicURL:  "https://fdbase.example",
		Card: &extsdk.AbstractCardIR{
			CardID: "card-1",
			Title:  "Approve",
		},
	}
	rawCard, err := json.Marshal(cardEvt)
	if err != nil {
		t.Fatalf("marshal ApprovalCardRequestedEvent: %v", err)
	}
	var gotCard ApprovalCardRequestedEvent
	if err := json.Unmarshal(rawCard, &gotCard); err != nil || gotCard.Card == nil || gotCard.Card.CardID != "card-1" {
		t.Fatalf("unmarshal ApprovalCardRequestedEvent: got %+v err=%v", gotCard, err)
	}

	if EventSystemUpdateNotice != "system.update.notice" || EventApprovalCardRequested != "approval.card.requested" {
		t.Fatalf("unexpected CloudEvents type constants")
	}
}
