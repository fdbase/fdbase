package meetings

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	"github.com/realchendahuang/fdbase/server/internal/modules/ragpgvector"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type testPGFixture struct {
	pool          *pgxpool.Pool
	orgID         string
	userID        string
	teamSpaceID   string
	teamSpaceSlug string
	persSpaceID   string
	persSpaceSlug string
	emptySpaceID  string
}

func openTestPG(t *testing.T) testPGFixture {
	t.Helper()
	dsn := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if dsn == "" {
		dsn = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if dsn == "" {
		t.Skip("DATABASE_URL not set; skipping PostgreSQL 17 integration test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	pool, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("pgxpool.New failed: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := pool.Ping(ctx); err != nil {
		t.Fatalf("postgres ping failed: %v", err)
	}
	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("kernel storage.Migrate failed: %v", err)
	}
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("meetings.Migrate failed: %v", err)
	}
	// Verify idempotency on second Migrate call.
	if err := Migrate(ctx, pool); err != nil {
		t.Fatalf("second meetings.Migrate failed: %v", err)
	}

	suffix := strings.ReplaceAll(uuid.NewString(), "-", "")[:10]
	orgSlug := "mtg-org-" + suffix
	username := "mtg_user_" + suffix
	teamSlug := "team-ops-" + suffix
	persSlug := "personal-" + suffix
	emptySlug := "empty-" + suffix

	var orgID, userID, teamSpaceID, persSpaceID, emptySpaceID string
	if err := pool.QueryRow(ctx, `
		INSERT INTO organizations (slug, name, mode, base_currency, default_locale, default_timezone)
		VALUES ($1, $2, 'enterprise', 'USD', 'en', 'UTC')
		RETURNING id::text
	`, orgSlug, "Meetings Test Org "+suffix).Scan(&orgID); err != nil {
		t.Fatalf("seed org: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO users (org_id, username, email, display_name, role, status)
		VALUES ($1::uuid, $2, $3, 'Meetings Tester', 'owner', 'active')
		RETURNING id::text
	`, orgID, username, username+"@test.local").Scan(&userID); err != nil {
		t.Fatalf("seed user: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'team', $3, 'Team Ops Space', $4)
		RETURNING id::text
	`, orgID, userID, teamSlug, "/tmp/fdbase-test/"+teamSlug).Scan(&teamSpaceID); err != nil {
		t.Fatalf("seed team space: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'personal', $3, 'Personal Space', $4)
		RETURNING id::text
	`, orgID, userID, persSlug, "/tmp/fdbase-test/"+persSlug).Scan(&persSpaceID); err != nil {
		t.Fatalf("seed personal space: %v", err)
	}
	if err := pool.QueryRow(ctx, `
		INSERT INTO spaces (org_id, owner_id, kind, slug, name, mount_path)
		VALUES ($1::uuid, $2::uuid, 'team', $3, 'Empty Space', $4)
		RETURNING id::text
	`, orgID, userID, emptySlug, "/tmp/fdbase-test/"+emptySlug).Scan(&emptySpaceID); err != nil {
		t.Fatalf("seed empty space: %v", err)
	}

	t.Cleanup(func() {
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cleanCancel()
		_, _ = pool.Exec(cleanCtx, `DELETE FROM organizations WHERE id = $1::uuid`, orgID)
	})

	return testPGFixture{
		pool:          pool,
		orgID:         orgID,
		userID:        userID,
		teamSpaceID:   teamSpaceID,
		teamSpaceSlug: teamSlug,
		persSpaceID:   persSpaceID,
		persSpaceSlug: persSlug,
		emptySpaceID:  emptySpaceID,
	}
}

func TestModuleManifestValidationAndRegistry(t *testing.T) {
	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	mod := NewModule(nil, bus)
	manifest := mod.Manifest()
	if err := manifest.Validate(); err != nil {
		t.Fatalf("Manifest.Validate() failed: %v", err)
	}
	if manifest.ID != "fdbase.meetings" || manifest.Slug != "meetings" {
		t.Fatalf("unexpected id/slug: %s / %s", manifest.ID, manifest.Slug)
	}
	if manifest.Runtime.Tier != extsdk.TierInProcess {
		t.Fatalf("expected tier in_process, got %q", manifest.Runtime.Tier)
	}
	if len(manifest.Contributes.Sources) != 1 ||
		manifest.Contributes.Sources[0].Provider != "ext:meetings" ||
		len(manifest.Contributes.Sources[0].Kinds) != 1 ||
		manifest.Contributes.Sources[0].Kinds[0] != "meeting" {
		t.Fatalf("unexpected contributes.sources: %+v", manifest.Contributes.Sources)
	}

	reg := registry.New()
	if err := reg.Register(mod); err != nil {
		t.Fatalf("registry.Register failed: %v", err)
	}

	ctx := context.Background()
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("mod.Init failed: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("mod.Start failed: %v", err)
	}
	hs, err := reg.CheckHealth(ctx, "meetings")
	if err != nil || !hs.Healthy || hs.State != "ready" {
		t.Fatalf("expected healthy ready status, got %+v (err=%v)", hs, err)
	}
	if err := mod.Stop(ctx); err != nil {
		t.Fatalf("mod.Stop failed: %v", err)
	}
}

func TestParsersSRTVTTAndStructuredJSON(t *testing.T) {
	t.Run("SRT", func(t *testing.T) {
		rawSRT := `1
00:00:02,100 --> 00:00:07,500
Alice: 欢迎参加 Q3 外贸报价复盘会。

2
00:01:15,000 --> 00:01:28,400
Bob: 我们决定把 FOB 欧洲线底价锁定在 420 USD，请 @Carol 周五前更新报价表。
`
		parsed, err := ParseSRT(rawSRT)
		if err != nil {
			t.Fatalf("ParseSRT failed: %v", err)
		}
		if len(parsed.Segments) != 2 {
			t.Fatalf("expected 2 segments, got %d", len(parsed.Segments))
		}
		if parsed.DurationSec != 88 {
			t.Fatalf("expected duration 88s, got %d", parsed.DurationSec)
		}
		if !strings.Contains(parsed.Markdown, "<!-- anchor: t=00:00:02 -->") ||
			!strings.Contains(parsed.Markdown, "<!-- anchor: t=00:01:15 -->") {
			t.Fatalf("missing canonical anchor comments in markdown:\n%s", parsed.Markdown)
		}
		if parsed.Segments[0].Speaker != "Alice" || parsed.Segments[1].Speaker != "Bob" {
			t.Fatalf("unexpected speakers: %+v", parsed.Segments)
		}
	})

	t.Run("VTT", func(t *testing.T) {
		rawVTT := `WEBVTT
Kind: captions
Language: en

NOTE Ignored comment block

00:00:05.000 --> 00:00:12.250 align:start position:0%
<v David>Let's review the supplier lead time risk.</v>

00:02:03.500 --> 00:02:15.000
<v Eve>Action: I will send the revised PI to Munich client by Friday.</v>
`
		parsed, err := ParseVTT(rawVTT)
		if err != nil {
			t.Fatalf("ParseVTT failed: %v", err)
		}
		if len(parsed.Segments) != 2 {
			t.Fatalf("expected 2 VTT segments, got %d", len(parsed.Segments))
		}
		if parsed.Segments[0].Speaker != "David" || parsed.Segments[1].Speaker != "Eve" {
			t.Fatalf("expected David and Eve speakers, got %+v", parsed.Segments)
		}
		if !strings.Contains(parsed.Markdown, "<!-- anchor: t=00:02:03 -->") {
			t.Fatalf("missing VTT anchor comment:\n%s", parsed.Markdown)
		}
	})

	t.Run("StructuredJSON_WithBookmarks", func(t *testing.T) {
		rawJSON := `{
			"title": "Walkway Voice Capture",
			"duration_sec": 320,
			"segments": [
				{"start_sec": 10, "end_sec": 24, "speaker": "Founder", "text": "记一下：客户需要 2026-06-01 前提供 CE 认证。"},
				{"start_sec": 135, "end_sec": 160, "speaker": "Supplier", "text": "我们可以下周三发出样品。"}
			],
			"bookmarks": [
				{"start_sec": 11, "note": "CE 认证截止日期"}
			]
		}`
		parsed, err := ParseStructuredTranscript(rawJSON)
		if err != nil {
			t.Fatalf("ParseStructuredTranscript JSON failed: %v", err)
		}
		if len(parsed.Segments) != 2 || len(parsed.Bookmarks) != 1 {
			t.Fatalf("expected 2 segments and 1 bookmark, got segs=%d bmks=%d", len(parsed.Segments), len(parsed.Bookmarks))
		}
		if parsed.DurationSec != 320 {
			t.Fatalf("expected duration 320, got %d", parsed.DurationSec)
		}
		if !strings.Contains(parsed.Markdown, "<!-- anchor: t=00:00:10 -->") || !strings.Contains(parsed.Markdown, "🔖") {
			t.Fatalf("expected anchor and bookmark marker in markdown:\n%s", parsed.Markdown)
		}
	})

	t.Run("HybridMarkdownPlusJSON", func(t *testing.T) {
		hybrid := "# Companion Sync\n\n```json\n{\"segments\":[{\"timestamp\":\"00:03:10\",\"speaker\":\"Lee\",\"text\":\"Need to check shipping insurance.\"}],\"bookmarks\":[{\"timestamp\":\"00:03:10\",\"note\":\"Check insurance\"}]}\n```\n"
		parsed, err := ParseStructuredTranscript(hybrid)
		if err != nil {
			t.Fatalf("ParseStructuredTranscript hybrid failed: %v", err)
		}
		if len(parsed.Segments) != 1 || !parsed.Segments[0].Bookmarked {
			t.Fatalf("expected 1 bookmarked segment, got %+v", parsed.Segments)
		}
		if !strings.Contains(parsed.Markdown, "<!-- anchor: t=00:03:10 -->") {
			t.Fatalf("expected anchor comment, got:\n%s", parsed.Markdown)
		}
	})
}

func TestPG17_PersonalSpaceIsolationAndCompliance(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)

	t0 := time.Date(2026, 6, 1, 9, 0, 0, 0, time.UTC)

	// 1. Personal wearable device audio_ingest into a team/shared space MUST be rejected without AllowSharedSpace.
	_, err := svc.IngestTranscript(ctx, IngestInput{
		SpaceID:          fx.teamSpaceID,
		Title:            "Wearable Pin Capture",
		Source:           SourceAudioIngest,
		TranscriptRaw:    `{"segments":[{"start_sec":5,"speaker":"Me","text":"Personal note"}]}`,
		Format:           FormatJSON,
		IsPersonalDevice: true,
		AllowSharedSpace: false,
		ConsentAck:       true,
		RetentionPolicy:  RetentionBurn24h,
		Now:              &t0,
	})
	if !errors.Is(err, ErrPersonalIsolationRequired) {
		t.Fatalf("expected ErrPersonalIsolationRequired for personal device into team space, got %v", err)
	}

	// 2. Cross-meeting biometric voiceprint opt-in MUST be rejected by compliance guardrail.
	_, err = svc.IngestTranscript(ctx, IngestInput{
		SpaceID:                      fx.persSpaceID,
		Title:                        "Blocked Voiceprint Capture",
		Source:                       SourceAudioIngest,
		TranscriptRaw:                "Hello world",
		EnableCrossMeetingVoiceprint: true,
	})
	if !errors.Is(err, ErrVoiceprintForbidden) {
		t.Fatalf("expected ErrVoiceprintForbidden, got %v", err)
	}

	// 3. Personal wearable device audio_ingest into `personal-*` space succeeds, records consent_ack_at & purge_raw_at (+24h).
	personalMtg, err := svc.IngestTranscript(ctx, IngestInput{
		SpaceID:          fx.persSpaceID,
		Title:            "Personal Companion Sync",
		Source:           SourceAudioIngest,
		TranscriptRaw:    `{"segments":[{"start_sec":12,"speaker":"Me","text":"Remind me to review NDA tomorrow"}],"bookmarks":[{"start_sec":12,"note":"NDA review"}]}`,
		Format:           FormatJSON,
		IsPersonalDevice: true,
		ConsentAck:       true,
		RetentionPolicy:  RetentionBurn24h,
		CreatedBy:        fx.userID,
		Now:              &t0,
	})
	if err != nil {
		t.Fatalf("expected personal space ingest to succeed, got %v", err)
	}
	if personalMtg.ConsentAckAt == nil || !personalMtg.ConsentAckAt.Equal(t0) {
		t.Fatalf("expected consent_ack_at=%v, got %v", t0, personalMtg.ConsentAckAt)
	}
	wantPurge := t0.Add(24 * time.Hour)
	if personalMtg.PurgeRawAt == nil || !personalMtg.PurgeRawAt.Equal(wantPurge) {
		t.Fatalf("expected purge_raw_at=%v, got %v", wantPurge, personalMtg.PurgeRawAt)
	}
	if !strings.Contains(personalMtg.UserNotesMD, "NDA review") {
		t.Fatalf("expected companion bookmark seeded into user_notes_md, got %q", personalMtg.UserNotesMD)
	}

	// 4. Explicit AllowSharedSpace allows sharing into team space with burn_7d (+7d).
	sharedMtg, err := svc.IngestTranscript(ctx, IngestInput{
		SpaceID:          fx.teamSpaceID,
		Title:            "Explicitly Shared Companion Clip",
		Source:           SourceAudioIngest,
		TranscriptRaw:    "00:00:03 Alice: Approved for team space.",
		IsPersonalDevice: true,
		AllowSharedSpace: true,
		ConsentAck:       true,
		RetentionPolicy:  RetentionBurn7d,
		Now:              &t0,
	})
	if err != nil {
		t.Fatalf("expected explicitly shared ingest to succeed, got %v", err)
	}
	wantPurge7d := t0.Add(7 * 24 * time.Hour)
	if sharedMtg.PurgeRawAt == nil || !sharedMtg.PurgeRawAt.Equal(wantPurge7d) {
		t.Fatalf("expected 7d purge_raw_at=%v, got %v", wantPurge7d, sharedMtg.PurgeRawAt)
	}
}

func TestPG17_GranolaCoWriteAndTemplateSwitch(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()
	svc := NewService(fx.pool, nil)

	rawSRT := `1
00:00:10,000 --> 00:00:25,000
Zhang: 欧洲客户海运报价讨论：我们决定采用 FOB 宁波条款，毛利率红线保持 18%。

2
00:01:05,000 --> 00:01:20,000
Li: 风险提示：德国港口清关可能延期 3 天。

3
00:02:10,000 --> 00:02:30,000
Zhang: 待办：由 @Wang 负责在 2026-07-15 前发出正式英文 PI 报价单。
`
	mtg, err := svc.IngestTranscript(ctx, IngestInput{
		SpaceID:         fx.teamSpaceID,
		Title:           "欧洲客户报价评审",
		Source:          SourceUpload,
		TranscriptRaw:   rawSRT,
		Format:          FormatSRT,
		ConsentAck:      true,
		RetentionPolicy: RetentionKeep,
		CreatedBy:       fx.userID,
	})
	if err != nil {
		t.Fatalf("IngestTranscript failed: %v", err)
	}

	// Write black handwritten anchor notes.
	handwrittenNotes := "- 欧洲海运 FOB 宁波底线 18%\n- 确认德国清关延期风险\n- [ ] 跟进 @Wang 发出正式英文 PI"
	updatedNotes, err := svc.UpdateUserNotes(ctx, mtg.ID, handwrittenNotes)
	if err != nil {
		t.Fatalf("UpdateUserNotes failed: %v", err)
	}
	if updatedNotes.UserNotesMD != handwrittenNotes {
		t.Fatalf("user_notes_md mismatch: got %q", updatedNotes.UserNotesMD)
	}

	// Create two distinct templates.
	tpl1, err := svc.CreateRule(ctx, CreateRuleInput{
		SpaceID:        fx.teamSpaceID,
		Kind:           RuleKindTemplate,
		Name:           "Executive Brief",
		PromptTemplate: "Summarize key decisions and margin guardrails.\n## Executive Highlights",
	})
	if err != nil {
		t.Fatalf("CreateRule tpl1 failed: %v", err)
	}
	tpl2, err := svc.CreateRule(ctx, CreateRuleInput{
		SpaceID:        fx.teamSpaceID,
		Kind:           RuleKindTemplate,
		Name:           "Sales Follow-Up",
		PromptTemplate: "Focus on customer deliverables and deadlines.\n## Customer Next Steps",
	})
	if err != nil {
		t.Fatalf("CreateRule tpl2 failed: %v", err)
	}

	// First enhancement using tpl1.
	enh1, err := svc.EnhanceMeeting(ctx, mtg.ID, tpl1.ID)
	if err != nil {
		t.Fatalf("EnhanceMeeting tpl1 failed: %v", err)
	}
	if enh1.UserNotesMD != handwrittenNotes {
		t.Fatalf("EnhanceMeeting(tpl1) mutated user_notes_md! got %q", enh1.UserNotesMD)
	}
	if !strings.Contains(enh1.EnhancedMD, "<!-- anchor: t=00:00:10 -->") {
		t.Fatalf("expected timestamp anchor in enhanced_md:\n%s", enh1.EnhancedMD)
	}
	if !strings.Contains(enh1.EnhancedMD, "## Executive Highlights") {
		t.Fatalf("expected tpl1 custom heading in enhanced_md:\n%s", enh1.EnhancedMD)
	}
	if len(enh1.ActionItems) == 0 {
		t.Fatalf("expected extracted action items, got 0")
	}

	// Switch template to tpl2: MUST re-format enhanced_md while keeping user_notes_md 100% intact.
	enh2, err := svc.EnhanceMeeting(ctx, mtg.ID, tpl2.ID)
	if err != nil {
		t.Fatalf("EnhanceMeeting tpl2 failed: %v", err)
	}
	if enh2.UserNotesMD != handwrittenNotes {
		t.Fatalf("Template switch MUST NOT overwrite user_notes_md! want %q, got %q", handwrittenNotes, enh2.UserNotesMD)
	}
	if enh2.EnhancedMD == enh1.EnhancedMD {
		t.Fatalf("expected template switch to regenerate enhanced_md")
	}
	if !strings.Contains(enh2.EnhancedMD, "## Customer Next Steps") || enh2.SummaryJSON.TemplateID != tpl2.ID {
		t.Fatalf("expected tpl2 applied, got summary=%+v\nmd=%s", enh2.SummaryJSON, enh2.EnhancedMD)
	}
}

func TestPG17_Burn24hPurgeExpiredRaw(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	// Seed a real space_files row to serve as audio_file_id.
	var audioFileID string
	if err := fx.pool.QueryRow(ctx, `
		INSERT INTO space_files (space_id, rel_path, size_bytes, mime_type, sha256)
		VALUES ($1::uuid, 'recordings/secret-call.opus', 4096, 'audio/opus', 'abc123')
		RETURNING id::text
	`, fx.teamSpaceID).Scan(&audioFileID); err != nil {
		t.Fatalf("seed space_file: %v", err)
	}

	var deletedAudioIDs []string
	chunkIdx := ragpgvector.NewStore(fx.pool, nil)
	svc := NewService(fx.pool, nil, WithAudioDeleter(func(_ context.Context, _ string, fileID string) error {
		deletedAudioIDs = append(deletedAudioIDs, fileID)
		return nil
	}))
	svc.SetChunkIndex(chunkIdx)

	t0 := time.Date(2026, 8, 10, 10, 0, 0, 0, time.UTC)
	rawOnlySecret := "ephemeralverbatimtoken99481"
	rawSRT := "1\n00:00:05,000 --> 00:00:18,000\nCFO: Action: @Legal prepare NDA amendment by Friday.\n\n2\n00:00:25,000 --> 00:00:40,000\nCFO: Off-record smalltalk " + rawOnlySecret + " about lunch menu.\n"

	mtg, err := svc.IngestTranscript(ctx, IngestInput{
		SpaceID:          fx.teamSpaceID,
		Title:            "Confidential Board Sync",
		Source:           SourceDesktopDualTrack,
		AudioFileID:      audioFileID,
		TranscriptMDPath: "meetings/team/board-sync/transcript.md",
		TranscriptRaw:    rawSRT,
		Format:           FormatSRT,
		UserNotesMD:      "- Board approved Q4 hiring freeze\n- Track NDA amendment",
		ConsentAck:       true,
		RetentionPolicy:  RetentionBurn24h,
		Now:              &t0,
	})
	if err != nil {
		t.Fatalf("IngestTranscript burn_24h failed: %v", err)
	}
	if _, err := svc.EnhanceMeeting(ctx, mtg.ID, ""); err != nil {
		t.Fatalf("EnhanceMeeting failed: %v", err)
	}

	searchSvc := kb.NewSearchServiceWithIndex(fx.pool, chunkIdx)
	beforeSecretHits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs: []string{fx.teamSpaceID},
		Query:           rawOnlySecret,
		SourceProviders: []string{SourceProvider},
	})
	if err != nil || len(beforeSecretHits) == 0 {
		t.Fatalf("expected raw transcript token searchable BEFORE burn_24h purge, got hits=%d err=%v", len(beforeSecretHits), err)
	}

	// Before 24h deadline: must not purge.
	earlyRes, err := svc.PurgeExpiredRaw(ctx, t0.Add(12*time.Hour))
	if err != nil {
		t.Fatalf("early PurgeExpiredRaw failed: %v", err)
	}
	if earlyRes.PurgedCount != 0 {
		t.Fatalf("expected 0 purged before 24h, got %d", earlyRes.PurgedCount)
	}

	// After 24h deadline: must hard-delete raw audio & transcript while preserving structured notes/actions.
	purgeTime := t0.Add(25 * time.Hour)
	res, err := svc.PurgeExpiredRaw(ctx, purgeTime)
	if err != nil {
		t.Fatalf("expired PurgeExpiredRaw failed: %v", err)
	}
	if res.PurgedCount != 1 || res.AudioFilesDeleted != 1 {
		t.Fatalf("expected PurgedCount=1 AudioFilesDeleted=1, got %+v", res)
	}
	if len(deletedAudioIDs) != 1 || deletedAudioIDs[0] != audioFileID {
		t.Fatalf("expected audioDeleter invoked with %s, got %v", audioFileID, deletedAudioIDs)
	}

	after, err := svc.GetMeeting(ctx, mtg.ID)
	if err != nil {
		t.Fatalf("GetMeeting after purge failed: %v", err)
	}
	if after.TranscriptMD != "" || after.TranscriptMDPath != "" || after.AudioFileID != "" {
		t.Fatalf("raw fields not cleared after burn_24h purge: transcript=%q path=%q audio=%q",
			after.TranscriptMD, after.TranscriptMDPath, after.AudioFileID)
	}
	if after.RawPurgedAt == nil {
		t.Fatalf("expected raw_purged_at to be populated")
	}
	// Structured summary, action items, and user notes MUST survive!
	if !strings.Contains(after.UserNotesMD, "Q4 hiring freeze") ||
		after.EnhancedMD == "" ||
		len(after.ActionItems) == 0 {
		t.Fatalf("structured meeting artifacts must survive burn_24h purge: notes=%q enhanced=%q actions=%d",
			after.UserNotesMD, after.EnhancedMD, len(after.ActionItems))
	}

	// Confirm raw-only secret is no longer searchable in document_chunks, while preserved notes still hit.
	afterSecretHits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs: []string{fx.teamSpaceID},
		Query:           rawOnlySecret,
		SourceProviders: []string{SourceProvider},
	})
	if err != nil {
		t.Fatalf("Search purged secret failed: %v", err)
	}
	if len(afterSecretHits) != 0 {
		t.Fatalf("expected 0 hits for purged raw transcript token, got %d", len(afterSecretHits))
	}
	preservedHits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs: []string{fx.teamSpaceID},
		Query:           "hiring freeze",
		SourceProviders: []string{SourceProvider},
	})
	if err != nil {
		t.Fatalf("Search preserved notes failed: %v", err)
	}
	if len(preservedHits) == 0 {
		t.Fatalf("expected preserved notes/summary to remain searchable after raw purge")
	}

	// Second purge pass must be idempotent.
	secondRes, err := svc.PurgeExpiredRaw(ctx, purgeTime.Add(time.Hour))
	if err != nil || secondRes.PurgedCount != 0 {
		t.Fatalf("expected idempotent second purge with 0 purged, got %+v (err=%v)", secondRes, err)
	}
}

func TestPG17_CrossMeetingRecipeAndUnifiedKBSearch(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()
	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	chunkIdx := ragpgvector.NewStore(fx.pool, nil)
	svc := NewService(fx.pool, bus)
	svc.SetChunkIndex(chunkIdx)

	// Verify empty slice JSON serialization (`[]`, never `null`) on empty space.
	emptyMeetings, err := svc.ListMeetings(ctx, fx.emptySpaceID, 20, 0)
	if err != nil {
		t.Fatalf("ListMeetings empty failed: %v", err)
	}
	if emptyMeetings == nil || len(emptyMeetings) != 0 {
		t.Fatalf("expected non-nil empty meetings slice, got %#v", emptyMeetings)
	}
	emptyRules, err := svc.ListRules(ctx, fx.emptySpaceID, "")
	if err != nil {
		t.Fatalf("ListRules empty failed: %v", err)
	}
	if emptyRules == nil || len(emptyRules) != 0 {
		t.Fatalf("expected non-nil empty rules slice, got %#v", emptyRules)
	}
	rawJSONRules, _ := json.Marshal(emptyRules)
	if string(rawJSONRules) != "[]" {
		t.Fatalf("expected JSON [], got %s", string(rawJSONRules))
	}

	// Create a target table in microkernel `tables` for the recipe.
	var targetTableID string
	if err := fx.pool.QueryRow(ctx, `
		INSERT INTO tables (org_id, space_id, slug, name)
		VALUES ($1::uuid, $2::uuid, 'meeting-tasks', 'Meeting Action Ledger')
		RETURNING id::text
	`, fx.orgID, fx.teamSpaceID).Scan(&targetTableID); err != nil {
		t.Fatalf("seed target table: %v", err)
	}

	// Ingest two meetings (SRT + Structured JSON) in team space.
	m1, err := svc.IngestTranscript(ctx, IngestInput{
		SpaceID: fx.teamSpaceID,
		Title:   "Q3 供应链例会",
		Source:  SourceUpload,
		Format:  FormatSRT,
		TranscriptRaw: `1
00:00:30,000 --> 00:00:45,000
Chen: 深圳工厂的光学传感器模具需要加速，请 @Lin 周五前提交样品测试报告。
`,
		ConsentAck: true,
	})
	if err != nil {
		t.Fatalf("ingest m1 failed: %v", err)
	}
	m2, err := svc.IngestTranscript(ctx, IngestInput{
		SpaceID: fx.teamSpaceID,
		Title:   "Munich Distributor Sync",
		Source:  SourceIMImport,
		Format:  FormatJSON,
		TranscriptRaw: `{
			"segments": [
				{"start_sec": 75, "end_sec": 98, "speaker": "Hans", "text": "Action: @Sophia will send updated customs invoice to Munich warehouse by 2026-09-01."}
			]
		}`,
		ConsentAck: true,
	})
	if err != nil {
		t.Fatalf("ingest m2 failed: %v", err)
	}

	// Create cross-meeting Recipe rule.
	recipe, err := svc.CreateRule(ctx, CreateRuleInput{
		SpaceID:        fx.teamSpaceID,
		Kind:           RuleKindRecipe,
		Name:           "Weekly Action Item Rollup",
		PromptTemplate: "Extract all cross-meeting follow-up tasks for table staging.",
		TargetTableID:  targetTableID,
		AutoExtract:    true,
	})
	if err != nil {
		t.Fatalf("CreateRule recipe failed: %v", err)
	}

	listedRecipes, err := svc.ListRules(ctx, fx.teamSpaceID, RuleKindRecipe)
	if err != nil || len(listedRecipes) != 1 || listedRecipes[0].ID != recipe.ID {
		t.Fatalf("ListRules recipe mismatch: %+v (err=%v)", listedRecipes, err)
	}

	// Run cross-meeting Recipe over both meetings (even before manual EnhanceMeeting).
	recipeRes, err := svc.RunRecipe(ctx, recipe.ID, []string{m1.ID, m2.ID})
	if err != nil {
		t.Fatalf("RunRecipe failed: %v", err)
	}
	if recipeRes.TargetTableID != targetTableID {
		t.Fatalf("expected target_table_id=%s, got %s", targetTableID, recipeRes.TargetTableID)
	}
	if len(recipeRes.ActionItems) < 2 || len(recipeRes.ProposedRows) < 2 {
		t.Fatalf("expected >= 2 cross-meeting action items and diff rows, got items=%d rows=%d",
			len(recipeRes.ActionItems), len(recipeRes.ProposedRows))
	}
	// Verify each proposed diff row carries fdb:// timestamp provenance for table batches/propose.
	seenM1, seenM2 := false, false
	for _, row := range recipeRes.ProposedRows {
		if row.MeetingID == m1.ID {
			seenM1 = true
		}
		if row.MeetingID == m2.ID {
			seenM2 = true
		}
		prov, ok := row.CellSources["title"]
		if !ok || !strings.HasPrefix(prov.URI, "fdb://"+fx.teamSpaceSlug+"/ext:meetings/meeting/") || !strings.Contains(prov.URI, "#t=") {
			t.Fatalf("expected fdb:// meeting timestamp provenance on diff row, got %+v", row.CellSources)
		}
	}
	if !seenM1 || !seenM2 {
		t.Fatalf("expected diff rows from both meetings, seenM1=%v seenM2=%v", seenM1, seenM2)
	}

	// Verify microkernel unified kb.SearchService hits polymorphic document_chunks for BOTH Chinese & English queries!
	searchSvc := kb.NewSearchServiceWithIndex(fx.pool, chunkIdx)

	zhHits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs: []string{fx.teamSpaceID},
		Query:           "光学传感器",
	})
	if err != nil {
		t.Fatalf("unified KB search (ZH) failed: %v", err)
	}
	if len(zhHits) == 0 {
		t.Fatalf("expected unified KB search to hit Chinese meeting transcript chunk")
	}
	if zhHits[0].SourceProvider != "ext:meetings" || zhHits[0].SourceKind != "meeting" {
		t.Fatalf("unexpected polymorphic provider/kind: %+v", zhHits[0])
	}
	expectedURI1 := "fdb://" + fx.teamSpaceSlug + "/ext:meetings/meeting/" + m1.ID
	if zhHits[0].SourceURI != expectedURI1 {
		t.Fatalf("expected source_uri=%q, got %q", expectedURI1, zhHits[0].SourceURI)
	}

	enHits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs: []string{fx.teamSpaceID},
		Query:           "customs invoice Munich",
		SourceProviders: []string{"ext:meetings"},
		SourceKinds:     []string{"meeting"},
	})
	if err != nil {
		t.Fatalf("unified KB search (EN) failed: %v", err)
	}
	if len(enHits) == 0 {
		t.Fatalf("expected unified KB search to hit English meeting transcript chunk")
	}
	if enHits[0].AnchorMeta["t"] == "" {
		t.Fatalf("expected timestamp anchor_meta['t'] in search hit, got %+v", enHits[0].AnchorMeta)
	}
}
