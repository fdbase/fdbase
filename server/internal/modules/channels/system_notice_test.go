package channels

import (
	"context"
	"strings"
	"testing"
)

func TestBroadcastSystemNoticeCard_FanoutAndDeduplication(t *testing.T) {
	svc := NewService(ServiceConfig{
		PublicBaseURL: "https://workspace.example.com",
	})
	t.Cleanup(func() { _ = svc.Hub().Close() })

	feishuPlug := startMockReverseWSPlugin(t, svc, "channel-feishu", "oc_admin_chat", nil, "")
	_ = startMockReverseWSPlugin(t, svc, "channel-wecom", "wecom_ops_group", nil, "")

	notice := SystemNotice{
		NoticeKey:      "security_advisory:0.5.0:CVE-2026-12345",
		Kind:           "security_advisory",
		Severity:       "critical",
		Title:          "FDBase Security Update 0.5.0",
		Summary:        "Fixes timing side-channel in webhook verification.",
		CurrentVersion: "0.3.0",
		TargetVersion:  "0.5.0",
		DeployMode:     "docker",
		MigrationRisk:  "backup_recommended",
		Highlights:     []string{"Added System & Version Hub", "Hardened PG17 backups"},
		CVEIDs:         []string{"CVE-2026-12345"},
	}

	// 1. First broadcast delivers structured AbstractCardIR to all connected channel plugins.
	results, deduped, err := svc.BroadcastSystemNoticeCard(context.Background(), notice)
	if err != nil {
		t.Fatalf("BroadcastSystemNoticeCard failed: %v", err)
	}
	if deduped {
		t.Fatalf("expected first broadcast not to be deduplicated")
	}
	if len(results) != 2 {
		t.Fatalf("expected 2 channel deliveries, got %d: %+v", len(results), results)
	}
	for _, r := range results {
		if !r.OK {
			t.Fatalf("expected channel %s delivery OK, got error: %s", r.Slug, r.Error)
		}
	}
	sent := feishuPlug.snapshot()
	if len(sent) != 1 || sent[0].Card == nil || sent[0].Card.Title != notice.Title {
		t.Fatalf("expected feishu plugin to receive card, got %+v", sent)
	}
	if !strings.Contains(sent[0].Card.FallbackText, "CVE-2026-12345") {
		t.Fatalf("expected CVE in FallbackText, got %q", sent[0].Card.FallbackText)
	}
	if sent[0].Card.FallbackURL != "https://workspace.example.com/settings?tab=system-update" {
		t.Fatalf("unexpected FallbackURL: %q", sent[0].Card.FallbackURL)
	}

	// 2. Duplicate call with same NoticeKey is cleanly deduplicated.
	feishuPlug.reset()
	res2, deduped2, err := svc.BroadcastSystemNoticeCard(context.Background(), notice)
	if err != nil || !deduped2 || len(res2) != 0 {
		t.Fatalf("expected duplicate notice to be skipped, got res=%+v deduped=%v err=%v", res2, deduped2, err)
	}
	if feishuPlug.count() != 0 {
		t.Fatalf("expected plugin NOT to be called again when deduplicated")
	}

	// 3. Force=true bypasses deduplication when explicitly requested.
	notice.Force = true
	res3, deduped3, err := svc.BroadcastSystemNoticeCard(context.Background(), notice)
	if err != nil || deduped3 || len(res3) != 2 {
		t.Fatalf("expected Force=true to re-deliver, got res=%+v deduped=%v err=%v", res3, deduped3, err)
	}
}
