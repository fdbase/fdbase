package meetings

import (
	"context"
	"errors"
	"strings"
	"testing"
)

func TestParseTranscriptBracketTimestampAutoFallback(t *testing.T) {
	raw := "[00:00:12] Alice: Let's lock Q4 enterprise pricing tiers.\n[00:01:05] Bob: Action: Bob will share the updated quote matrix by Friday."

	for _, format := range []string{"", FormatAuto, FormatMarkdown, FormatPlain} {
		parsed, err := ParseTranscript(raw, format)
		if err != nil {
			t.Fatalf("ParseTranscript(format=%q) failed on bracket timestamp transcript: %v", format, err)
		}
		if len(parsed.Segments) != 2 {
			t.Fatalf("format=%q: expected 2 segments, got %d (%+v)", format, len(parsed.Segments), parsed.Segments)
		}
		if parsed.Segments[0].Timestamp != "00:00:12" || parsed.Segments[0].Speaker != "Alice" {
			t.Fatalf("format=%q: unexpected seg[0]: %+v", format, parsed.Segments[0])
		}
		if parsed.Segments[1].Timestamp != "00:01:05" || parsed.Segments[1].Speaker != "Bob" {
			t.Fatalf("format=%q: unexpected seg[1]: %+v", format, parsed.Segments[1])
		}
		if !strings.Contains(parsed.Markdown, "<!-- anchor: t=00:00:12 -->") ||
			!strings.Contains(parsed.Markdown, "<!-- anchor: t=00:01:05 -->") {
			t.Fatalf("format=%q: missing canonical timestamp anchors in markdown:\n%s", format, parsed.Markdown)
		}
	}

	// Bracket speaker without timestamp still parses cleanly under auto format.
	bracketSpk, err := ParseTranscript("[Alice] Welcome everyone to the weekly sync.", FormatAuto)
	if err != nil || len(bracketSpk.Segments) != 1 || bracketSpk.Segments[0].Speaker != "Alice" {
		t.Fatalf("expected bracket speaker fallback to succeed, got parsed=%+v err=%v", bracketSpk, err)
	}

	// Explicit FormatJSON still rejects malformed JSON with ErrInvalidInput.
	if _, err := ParseTranscript(raw, FormatJSON); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for explicit FormatJSON with non-JSON text, got %v", err)
	}
}

func TestPG17MeetingsEnhancerFallbackAndActionItemToggle(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	svc := NewService(fx.pool, nil)
	mtg, err := svc.IngestTranscript(ctx, IngestInput{
		OrgID:         fx.orgID,
		SpaceID:       fx.teamSpaceID,
		SpaceSlug:     fx.teamSpaceSlug,
		Title:         "Q3 Pricing Sync",
		TranscriptRaw: "[00:01:12] Alice: We decided to standardize tiered discounts.\n[00:02:45] Bob: Action: Bob will send the revised quote sheet by Friday.",
		Format:        FormatPlain,
		UserNotesMD:   "- Check revised quote sheet",
		ConsentAck:    true,
	})
	if err != nil {
		t.Fatalf("IngestTranscript failed: %v", err)
	}

	// 1. Failing LLM enhancer falls back gracefully to deterministicEnhance.
	svc.SetEnhancer(EnhancerFunc(func(_ context.Context, _ EnhanceRequest) (*EnhanceOutput, error) {
		return nil, errors.New("upstream model timeout")
	}))
	fallbackRes, err := svc.EnhanceMeeting(ctx, mtg.ID, "")
	if err != nil {
		t.Fatalf("EnhanceMeeting with failing enhancer should fallback, got err=%v", err)
	}
	if !strings.Contains(fallbackRes.EnhancedMD, "Q3 Pricing Sync") || len(fallbackRes.ActionItems) == 0 {
		t.Fatalf("expected deterministic fallback output & action items, got md=%q items=%+v", fallbackRes.EnhancedMD, fallbackRes.ActionItems)
	}

	// 2. Toggle action item status open -> done.
	itemID := fallbackRes.ActionItems[0].ID
	doneStatus := "done"
	toggled, err := svc.UpdateActionItem(ctx, mtg.ID, itemID, UpdateActionItemInput{
		Status: &doneStatus,
	})
	if err != nil {
		t.Fatalf("UpdateActionItem failed: %v", err)
	}
	if toggled.ActionItems[0].Status != "done" {
		t.Fatalf("expected status=done, got %q", toggled.ActionItems[0].Status)
	}

	// 3. Working LLM enhancer merges cleanly and preserves completed action item status.
	svc.SetEnhancer(EnhancerFunc(func(_ context.Context, req EnhanceRequest) (*EnhanceOutput, error) {
		return &EnhanceOutput{
			EnhancedMD: "# LLM Enhanced: " + req.Meeting.Title + "\n\n<!-- anchor: t=00:01:12 -->\n- Standardized tiered discounts.",
			Summary: SummaryData{
				Overview: "LLM executive summary of pricing sync.",
			},
			// Omit ActionItems so baseline extraction merges & preserves 'done'.
		}, nil
	}))
	llmRes, err := svc.EnhanceMeeting(ctx, mtg.ID, "")
	if err != nil {
		t.Fatalf("EnhanceMeeting with LLM enhancer failed: %v", err)
	}
	if !strings.HasPrefix(llmRes.EnhancedMD, "# LLM Enhanced:") {
		t.Fatalf("expected LLM enhanced markdown, got %q", llmRes.EnhancedMD)
	}
	if llmRes.SummaryJSON.Overview != "LLM executive summary of pricing sync." {
		t.Fatalf("unexpected overview: %q", llmRes.SummaryJSON.Overview)
	}
	if len(llmRes.ActionItems) == 0 || llmRes.ActionItems[0].Status != "done" {
		t.Fatalf("expected completed action item status preserved after re-enhance, got %+v", llmRes.ActionItems)
	}
}

func TestDeterministicEnhanceLanguageAware(t *testing.T) {
	zhMeeting := Meeting{
		ID:           "mtg-zh-1",
		SpaceSlug:    "product-kb",
		Title:        "Q4 客户交付架构评审会",
		TranscriptMD: "<!-- anchor: t=00:00:10 -->\n- [00:00:10] **张伟**: 我们决定采用多租户隔离架构。\n<!-- anchor: t=00:01:25 -->\n- [00:01:25] **李敏**: 请 @王强 周五前跟进星海证券上线检查表。",
		UserNotesMD:  "- 确认多租户隔离方案\n- 跟进离线私有化交付风险",
	}

	zhOut := DeterministicEnhance(zhMeeting, nil)
	for _, forbidden := range []string{
		"Granola Standard Co-Write",
		"Anchored Notes Expansion",
		"Captured from handwritten meeting anchor",
		"## Action Items",
	} {
		if strings.Contains(zhOut.EnhancedMD, forbidden) {
			t.Fatalf("Chinese meeting enhanced_md leaked English template string %q:\n%s", forbidden, zhOut.EnhancedMD)
		}
	}
	for _, want := range []string{"## 手写要点扩写", "## 关键决策", "## 行动项", "<!-- anchor: t=00:00:10 -->"} {
		if !strings.Contains(zhOut.EnhancedMD, want) {
			t.Fatalf("Chinese meeting enhanced_md missing %q:\n%s", want, zhOut.EnhancedMD)
		}
	}
	if zhOut.Summary.TemplateName != "标准结构化纪要" {
		t.Fatalf("expected Chinese default template name, got %q", zhOut.Summary.TemplateName)
	}

	enMeeting := Meeting{
		ID:           "mtg-en-1",
		SpaceSlug:    "org-all",
		Title:        "Q4 Architecture Review",
		TranscriptMD: "<!-- anchor: t=00:00:15 -->\n- [00:00:15] **Alice**: We decided to keep single-binary deployment.\n<!-- anchor: t=00:01:02 -->\n- [00:01:02] **Bob**: Action: Bob will verify Helm charts by Friday.",
		UserNotesMD:  "- Keep single-binary deployment",
	}
	enOut := DeterministicEnhance(enMeeting, nil)
	for _, want := range []string{"## Anchored Notes Expansion", "## Decisions", "## Action Items", "<!-- anchor: t=00:00:15 -->"} {
		if !strings.Contains(enOut.EnhancedMD, want) {
			t.Fatalf("English meeting enhanced_md missing %q:\n%s", want, enOut.EnhancedMD)
		}
	}
}
