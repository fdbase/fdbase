package meetings

import (
	"context"
	"errors"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/realchendahuang/fdbase/server/internal/ext/contracts"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// stubChunkIndex captures chunk indexing & deletion calls without needing pgvector installed.
type stubChunkIndex struct {
	contracts.ChunkIndexStore
	mu               sync.Mutex
	replacedURIs     []string
	deletedURIs      []string
	deletedProviders []string
}

func (s *stubChunkIndex) ReplaceSourceChunks(_ context.Context, _ string, _ string, sourceURI string, chunks []contracts.ChunkRecord) (int, error) {
	s.mu.Lock()
	s.replacedURIs = append(s.replacedURIs, sourceURI)
	s.mu.Unlock()
	return len(chunks), nil
}

func (s *stubChunkIndex) DeleteByURIs(_ context.Context, _ string, _ string, sourceURIs []string) (int, error) {
	s.mu.Lock()
	s.deletedURIs = append(s.deletedURIs, sourceURIs...)
	s.mu.Unlock()
	return len(sourceURIs), nil
}

func (s *stubChunkIndex) DeleteByProvider(_ context.Context, spaceID, provider string) error {
	s.mu.Lock()
	s.deletedProviders = append(s.deletedProviders, spaceID+":"+provider)
	s.mu.Unlock()
	return nil
}

type fnASRClient func(ctx context.Context, req TranscribeRequest) (*TranscribeResult, error)

func (f fnASRClient) Transcribe(ctx context.Context, req TranscribeRequest) (*TranscribeResult, error) {
	return f(ctx, req)
}

func migrateMeetingsWithDeps(t *testing.T, k *testkernel.TestKernel) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := kb.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("kb.Migrate failed: %v", err)
	}
	if err := tables.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("tables.Migrate failed: %v", err)
	}
	if err := Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("meetings.Migrate failed: %v", err)
	}
}

func TestTestKernel_MeetingsFKCharacterizationAndModuleLifecycle(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()

	// Pre-#8 baseline: pure L1/L2 TestKernel has zero L3 tables.
	k.AssertZeroL3Tables(t)

	// Apply kb + tables first so meetings physical FKs resolve cleanly.
	if err := kb.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	if err := tables.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("tables.Migrate: %v", err)
	}

	chunkIdx := &stubChunkIndex{}
	mod := NewModule(k.Pool, k.EventBus, WithChunkIndex(chunkIdx))
	mod.SetMigrationPool(k.Pool)
	if mod.Service() == nil {
		t.Fatal("expected non-nil mod.Service()")
	}
	var nilMod *Module
	if nilMod.Service() != nil {
		t.Fatal("expected nil Service() on nil Module")
	}
	if err := nilMod.Init(ctx, nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on nilMod.Init, got %v", err)
	}
	if err := nilMod.Start(ctx); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on nilMod.Start, got %v", err)
	}
	if err := nilMod.Stop(ctx); err != nil {
		t.Fatalf("expected nil on nilMod.Stop, got %v", err)
	}
	if hs := nilMod.Health(ctx); hs.Healthy || hs.State != "unhealthy" {
		t.Fatalf("expected unhealthy status on nilMod.Health, got %+v", hs)
	}
	if err := nilMod.OnEvent(ctx, &extsdk.DomainEvent{}); err != nil {
		t.Fatalf("expected nil on nilMod.OnEvent, got %v", err)
	}

	// Init skip_migrate=true, then real Init + direct_pool fallback
	if err := mod.Init(ctx, map[string]any{"skip_migrate": true}); err != nil {
		t.Fatalf("Init skip_migrate failed: %v", err)
	}
	if err := mod.Init(ctx, nil); err != nil {
		t.Fatalf("Init migrate failed: %v", err)
	}
	modDirect := NewModule(k.Pool, nil)
	if err := modDirect.Init(ctx, map[string]any{"direct_pool": k.Pool}); err != nil {
		t.Fatalf("Init with direct_pool failed: %v", err)
	}

	// Health before Start -> stopped; after Start -> ready; Start is idempotent.
	if hs := mod.Health(ctx); !hs.Healthy || hs.State != "stopped" {
		t.Fatalf("expected healthy stopped before Start, got %+v", hs)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("Start failed: %v", err)
	}
	if err := mod.Start(ctx); err != nil {
		t.Fatalf("second Start should be idempotent, got %v", err)
	}
	if hs := mod.Health(ctx); !hs.Healthy || hs.State != "ready" {
		t.Fatalf("expected healthy ready after Start, got %+v", hs)
	}

	sp := k.CreateSpace(t, "meetings-brick", "Meetings Brick")
	svc := mod.Service()

	// Seed real space_files & tables rows to pin pre-#8 ON DELETE SET NULL physical FK behavior.
	var audioFileID, attFileID, targetTableID string
	if err := k.Pool.QueryRow(ctx, `
		INSERT INTO space_files (space_id, rel_path, size_bytes, mime_type, sha256)
		VALUES ($1::uuid, 'audio/call.wav', 1024, 'audio/wav', 'sha-audio')
		RETURNING id::text
	`, sp.ID).Scan(&audioFileID); err != nil {
		t.Fatalf("seed audio space_file: %v", err)
	}
	if err := k.Pool.QueryRow(ctx, `
		INSERT INTO space_files (space_id, rel_path, size_bytes, mime_type, sha256)
		VALUES ($1::uuid, 'docs/agenda.md', 512, 'text/markdown', 'sha-att')
		RETURNING id::text
	`, sp.ID).Scan(&attFileID); err != nil {
		t.Fatalf("seed attachment space_file: %v", err)
	}
	if err := k.Pool.QueryRow(ctx, `
		INSERT INTO tables (org_id, space_id, slug, name)
		VALUES ($1::uuid, $2::uuid, 'mtg-fk-tasks', 'Meeting FK Tasks')
		RETURNING id::text
	`, k.Org.ID, sp.ID).Scan(&targetTableID); err != nil {
		t.Fatalf("seed target table: %v", err)
	}

	// Build a long transcript (>1200 bytes) to exercise multi-chunk SourceExtension.Sync splitting.
	var longSRT strings.Builder
	for i := 0; i < 20; i++ {
		longSRT.WriteString("1\n00:00:")
		if i < 10 {
			longSRT.WriteString("0")
		}
		longSRT.WriteString(string(rune('0'+i/10)) + string(rune('0'+i%10)))
		longSRT.WriteString(",000 --> 00:00:59,000\nAlice: Segment discussion number detailing PostgreSQL isolation and compliance guardrails across enterprise tenants.\n\n")
	}
	mtg, err := svc.IngestTranscript(ctx, IngestInput{
		OrgID:         k.Org.ID,
		SpaceID:       sp.ID,
		SpaceSlug:     sp.Slug,
		Title:         "Long Brick Sync",
		AudioFileID:   audioFileID,
		TranscriptRaw: longSRT.String(),
		Format:        FormatSRT,
		UserNotesMD:   "- Key anchor note for Sync",
		ConsentAck:    true,
		CreatedBy:     k.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("IngestTranscript: %v", err)
	}

	att, err := svc.CreateAttachment(ctx, CreateAttachmentInput{
		MeetingID:     mtg.ID,
		FileID:        attFileID,
		Filename:      "agenda.md",
		MimeType:      "text/markdown",
		SizeBytes:     512,
		Kind:          AttachmentKindNotes,
		ParseStatus:   AttachmentParseReady,
		ExtractedText: "Agenda bullet 1",
		CreatedBy:     k.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("CreateAttachment: %v", err)
	}

	rule, err := svc.CreateRule(ctx, CreateRuleInput{
		SpaceID:        sp.ID,
		Kind:           RuleKindRecipe,
		Name:           "FK Pin Recipe",
		PromptTemplate: "Extract tasks",
		TargetTableID:  targetTableID,
	})
	if err != nil {
		t.Fatalf("CreateRule: %v", err)
	}

	// Post-#8 decoupled soft-reference behavior: deleting sibling rows in space_files / tables
	// does NOT mutate meetings tables via physical FK cascades; canonical fdb:// URIs and soft UUIDs remain intact.
	if mtg.AudioFileURI != CanonicalFileURI(audioFileID) {
		t.Fatalf("expected AudioFileURI=%q, got %q", CanonicalFileURI(audioFileID), mtg.AudioFileURI)
	}
	if att.FileURI != CanonicalFileURI(attFileID) {
		t.Fatalf("expected Attachment.FileURI=%q, got %q", CanonicalFileURI(attFileID), att.FileURI)
	}
	if rule.TargetTableURI != CanonicalTableURI(targetTableID) {
		t.Fatalf("expected MeetingRule.TargetTableURI=%q, got %q", CanonicalTableURI(targetTableID), rule.TargetTableURI)
	}
	if _, err := k.Pool.Exec(ctx, `DELETE FROM space_files WHERE id IN ($1::uuid, $2::uuid)`, audioFileID, attFileID); err != nil {
		t.Fatalf("delete space_files: %v", err)
	}
	if _, err := k.Pool.Exec(ctx, `DELETE FROM tables WHERE id = $1::uuid`, targetTableID); err != nil {
		t.Fatalf("delete table: %v", err)
	}
	gotAfterDelete, err := svc.GetMeeting(ctx, mtg.ID)
	if err != nil {
		t.Fatalf("GetMeeting after space_files delete: %v", err)
	}
	if gotAfterDelete.AudioFileID != audioFileID || gotAfterDelete.AudioFileURI != CanonicalFileURI(audioFileID) {
		t.Fatalf("expected decoupled soft audio ref retained (%s / %s), got %q / %q", audioFileID, CanonicalFileURI(audioFileID), gotAfterDelete.AudioFileID, gotAfterDelete.AudioFileURI)
	}
	if len(gotAfterDelete.Attachments) != 1 || gotAfterDelete.Attachments[0].ID != att.ID || gotAfterDelete.Attachments[0].FileURI != CanonicalFileURI(attFileID) {
		t.Fatalf("expected decoupled soft attachment ref retained, got %+v", gotAfterDelete.Attachments)
	}
	rulesAfterDelete, err := svc.ListRules(ctx, sp.ID, RuleKindRecipe)
	if err != nil || len(rulesAfterDelete) != 1 || rulesAfterDelete[0].ID != rule.ID || rulesAfterDelete[0].TargetTableURI != CanonicalTableURI(targetTableID) {
		t.Fatalf("expected decoupled soft rule target_table_uri retained, got %+v (err=%v)", rulesAfterDelete, err)
	}

	// Also add an audio-only meeting (no notes/segments) to cover Sync fallback chunk branch.
	if _, err := svc.IngestTranscript(ctx, IngestInput{
		OrgID:      k.Org.ID,
		SpaceID:    sp.ID,
		SpaceSlug:  sp.Slug,
		Title:      "Empty Transcript Meeting",
		Status:     StatusAudioOnly,
		ConsentAck: true,
	}); err != nil {
		t.Fatalf("ingest audio_only meeting: %v", err)
	}

	// Module.Sync exports both meetings with summary + split transcript chunks.
	syncRes, err := mod.Sync(ctx, extsdk.SourceSyncRequest{SpaceSlug: sp.Slug})
	if err != nil {
		t.Fatalf("mod.Sync failed: %v", err)
	}
	if len(syncRes.Documents) != 2 {
		t.Fatalf("expected 2 synced docs, got %d", len(syncRes.Documents))
	}
	foundMultiChunk := false
	for _, doc := range syncRes.Documents {
		if doc.Title == "Long Brick Sync" && len(doc.Chunks) >= 3 {
			foundMultiChunk = true
		}
	}
	if !foundMultiChunk {
		t.Fatalf("expected Long Brick Sync to split into >=3 chunks, got %+v", syncRes.Documents)
	}
	// Unknown space slug returns empty slice.
	unknownSync, err := mod.Sync(ctx, extsdk.SourceSyncRequest{SpaceSlug: "no-such-space"})
	if err != nil || len(unknownSync.Documents) != 0 {
		t.Fatalf("expected empty sync for unknown space, got %+v err=%v", unknownSync, err)
	}

	// CollectDashboardMetrics (CollectorName, bounded & unbounded Until, space-scoped, empty org)
	if svc.CollectorName() != "meetings" {
		t.Fatalf("expected CollectorName=meetings, got %q", svc.CollectorName())
	}
	since := time.Now().UTC().Add(-1 * time.Hour)
	until := time.Now().UTC().Add(1 * time.Hour)
	snap1, err := svc.CollectDashboardMetrics(ctx, contracts.MetricScope{OrgID: k.Org.ID, Since: since})
	if err != nil || snap1.DocumentsProcessed != 2 {
		t.Fatalf("expected 2 docs processed unbounded, got %+v err=%v", snap1, err)
	}
	snap2, err := svc.CollectDashboardMetrics(ctx, contracts.MetricScope{OrgID: k.Org.ID, SpaceID: sp.ID, Since: since, Until: until})
	if err != nil || snap2.DocumentsProcessed != 2 {
		t.Fatalf("expected 2 docs processed bounded, got %+v err=%v", snap2, err)
	}
	snapEmpty, err := svc.CollectDashboardMetrics(ctx, contracts.MetricScope{})
	if err != nil || snapEmpty.DocumentsProcessed != 0 {
		t.Fatalf("expected 0 for empty OrgID, got %+v err=%v", snapEmpty, err)
	}

	// SpaceInUseGuard (HasSpaceMeetings) blocks space deletion when meetings exist.
	has, err := svc.HasSpaceMeetings(ctx, sp.ID)
	if err != nil || !has {
		t.Fatalf("expected HasSpaceMeetings=true, got %v err=%v", has, err)
	}
	if hasEmpty, err := svc.HasSpaceMeetings(ctx, ""); err != nil || hasEmpty {
		t.Fatalf("expected HasSpaceMeetings('')=false, got %v err=%v", hasEmpty, err)
	}
	k.Store.RegisterSpaceInUseGuard("meetings", svc.HasSpaceMeetings)
	if err := k.Store.DeleteSpace(ctx, k.Org.ID, sp.ID); err == nil {
		t.Fatal("expected SpaceInUseGuard to block deleting space with meetings")
	}

	// Publishing EventSpaceDeleted on EventBus triggers Module.Start subscription -> OnEvent -> chunkIdx.DeleteByProvider.
	if err := k.EventBus.Publish(ctx, drivers.Event{
		SpecVersion: "1.0",
		ID:          uuid.NewString(),
		Source:      "fdbase/testkernel",
		Type:        extsdk.EventSpaceDeleted,
		OrgID:       k.Org.ID,
		SpaceID:     sp.ID,
		Time:        time.Now().UTC(),
	}); err != nil {
		t.Fatalf("Publish space.deleted: %v", err)
	}
	// Give MemoryEventBus subscriber callback a brief moment if async, or check immediately.
	deadline := time.Now().Add(2 * time.Second)
	for {
		chunkIdx.mu.Lock()
		n := len(chunkIdx.deletedProviders)
		chunkIdx.mu.Unlock()
		if n > 0 || time.Now().After(deadline) {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	chunkIdx.mu.Lock()
	delProvs := append([]string(nil), chunkIdx.deletedProviders...)
	chunkIdx.mu.Unlock()
	if len(delProvs) == 0 || delProvs[0] != sp.ID+":"+SourceProvider {
		t.Fatalf("expected EventSpaceDeleted to invoke DeleteByProvider, got %v", delProvs)
	}

	if err := mod.Stop(ctx); err != nil {
		t.Fatalf("mod.Stop: %v", err)
	}
}

func TestTestKernel_MeetingsServiceV2FullLifecycle(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	migrateMeetingsWithDeps(t, k)
	ctx := context.Background()

	sp1 := k.CreateSpace(t, "ops-v2", "Ops V2")
	sp2 := k.CreateSpace(t, "sales-v2", "Sales V2")

	var deletedFiles []string
	chunkIdx := &stubChunkIndex{}
	stubASR := fnASRClient(func(_ context.Context, _ TranscribeRequest) (*TranscribeResult, error) {
		return &TranscribeResult{
			Text:        "Gateway ASR text",
			DurationSec: 30,
			Model:       "gateway-whisper",
			Segments:    []TranscriptSegment{{StartMS: 1000, EndMS: 5000, Speaker: "Alice", Text: "Gateway ASR text"}},
		}, nil
	})
	svc := NewService(k.Pool, k.EventBus,
		WithEnhancer(nil),
		WithASRClient(nil),
		WithASRResolver(func(_ context.Context, orgID string) (ASRClient, ASRStatus, error) {
			if orgID == k.Org.ID {
				return stubASR, ASRStatus{ProviderName: "gateway-mock", Model: "gateway-whisper"}, nil
			}
			return nil, ASRStatus{}, errors.New("no provider")
		}),
		WithChunkIndex(chunkIdx),
	)
	svc.SetAudioDeleter(func(_ context.Context, _ string, fileID string) error {
		deletedFiles = append(deletedFiles, fileID)
		return nil
	})

	// ResolveASR: gateway fallback -> static override -> unconfigured -> nil service
	c, st := svc.ResolveASR(ctx, k.Org.ID)
	if c == nil || !st.Configured || st.Source != "gateway" {
		t.Fatalf("expected gateway ASR resolution, got c=%v st=%+v", c, st)
	}
	cNone, stNone := svc.ResolveASR(ctx, "other-org")
	if cNone != nil || stNone.Configured {
		t.Fatalf("expected unconfigured for other-org, got c=%v st=%+v", cNone, stNone)
	}
	svc.SetASRClient(stubASR)
	_, stEnv := svc.ResolveASR(ctx, k.Org.ID)
	if !stEnv.Configured || stEnv.Source != "env" {
		t.Fatalf("expected env ASR resolution when static client set, got %+v", stEnv)
	}
	svc.SetASRClient(nil)
	svc.SetASRResolver(nil)
	var nilSvc *Service
	if _, stNil := nilSvc.ResolveASR(ctx, k.Org.ID); stNil.Configured {
		t.Fatalf("expected unconfigured for nil service, got %+v", stNil)
	}

	// Ingest initial meeting
	mtg, err := svc.IngestTranscript(ctx, IngestInput{
		OrgID:         k.Org.ID,
		SpaceID:       sp1.ID,
		SpaceSlug:     sp1.Slug,
		Title:         "Sprint Planning V2",
		TranscriptRaw: "[00:00:10] Speaker 1: Let's finalize the Kubernetes migration.\n[00:00:40] Speaker 2: Action: @Speaker 1 will update the runbook by 2026-10-01.",
		Format:        FormatPlain,
		ConsentAck:    true,
		CreatedBy:     k.Owner.User.ID,
	})
	if err != nil {
		t.Fatalf("IngestTranscript: %v", err)
	}

	// UpdateMeeting: title, retention_policy, template_key, project_id + error branches
	newTitle := "Sprint Planning V2 Updated"
	newRetention := RetentionBurn7d
	newTpl := TemplateWeekly
	projID := uuid.NewString()
	updated, err := svc.UpdateMeeting(ctx, mtg.ID, UpdateMeetingInput{
		Title:           &newTitle,
		RetentionPolicy: &newRetention,
		TemplateKey:     &newTpl,
		ProjectID:       &projID,
	})
	if err != nil {
		t.Fatalf("UpdateMeeting: %v", err)
	}
	if updated.Title != newTitle || updated.RetentionPolicy != RetentionBurn7d || updated.PurgeRawAt == nil || updated.TemplateKey != TemplateWeekly || updated.ProjectID != projID {
		t.Fatalf("unexpected UpdateMeeting result: %+v", updated)
	}
	// Clear project_id and reset empty template_key -> general
	emptyStr := ""
	cleared, err := svc.UpdateMeeting(ctx, mtg.ID, UpdateMeetingInput{ProjectID: &emptyStr, TemplateKey: &emptyStr})
	if err != nil || cleared.ProjectID != "" || cleared.TemplateKey != TemplateGeneral {
		t.Fatalf("expected cleared project_id and general template, got %+v err=%v", cleared, err)
	}
	// Validation errors on UpdateMeeting
	badStr := "invalid-val"
	if _, err := svc.UpdateMeeting(ctx, mtg.ID, UpdateMeetingInput{Title: &emptyStr}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty title, got %v", err)
	}
	if _, err := svc.UpdateMeeting(ctx, mtg.ID, UpdateMeetingInput{RetentionPolicy: &badStr}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad retention, got %v", err)
	}
	if _, err := svc.UpdateMeeting(ctx, mtg.ID, UpdateMeetingInput{TemplateKey: &badStr}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad template, got %v", err)
	}
	if _, err := svc.UpdateMeeting(ctx, mtg.ID, UpdateMeetingInput{ProjectID: &badStr}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad project_id, got %v", err)
	}

	// AttachAudio with a real space_files row + error branches
	var audioFileID, attFileID string
	if err := k.Pool.QueryRow(ctx, `
		INSERT INTO space_files (space_id, rel_path, size_bytes, mime_type, sha256)
		VALUES ($1::uuid, '.meetings/a.wav', 4096, 'audio/wav', 'sha1')
		RETURNING id::text
	`, sp1.ID).Scan(&audioFileID); err != nil {
		t.Fatalf("seed audio file: %v", err)
	}
	if err := k.Pool.QueryRow(ctx, `
		INSERT INTO space_files (space_id, rel_path, size_bytes, mime_type, sha256)
		VALUES ($1::uuid, '.meetings/doc.md', 128, 'text/markdown', 'sha2')
		RETURNING id::text
	`, sp1.ID).Scan(&attFileID); err != nil {
		t.Fatalf("seed att file: %v", err)
	}

	attached, err := svc.AttachAudio(ctx, mtg.ID, audioFileID, "call.wav", "audio/wav", 4096, 95, StatusReady, "uploaded")
	if err != nil || attached.AudioFileID != audioFileID || attached.DurationSec != 95 {
		t.Fatalf("AttachAudio failed: %+v err=%v", attached, err)
	}
	if _, err := svc.AttachAudio(ctx, mtg.ID, "not-uuid", "a.wav", "audio/wav", 1, 1, StatusReady, ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad audio_file_id, got %v", err)
	}
	if _, err := svc.AttachAudio(ctx, mtg.ID, "", "a.wav", "audio/wav", 1, 1, "bad_status", ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad status, got %v", err)
	}

	// UpdateTranscriptionState clamping & validation
	if err := svc.UpdateTranscriptionState(ctx, mtg.ID, StatusTranscribing, -5, "starting", ""); err != nil {
		t.Fatalf("UpdateTranscriptionState negative clamp failed: %v", err)
	}
	if err := svc.UpdateTranscriptionState(ctx, mtg.ID, StatusAnalyzing, 150, "analyzing", ""); err != nil {
		t.Fatalf("UpdateTranscriptionState >100 clamp failed: %v", err)
	}
	if err := svc.UpdateTranscriptionState(ctx, mtg.ID, "invalid", 50, "", ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid status, got %v", err)
	}
	if err := svc.UpdateTranscriptionState(ctx, "bad-id", StatusReady, 100, "", ""); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad meeting id, got %v", err)
	}

	// ApplyTranscriptionResult (with autoEnhance=true) & ReplaceTranscriptFromParsed
	if _, err := svc.ApplyTranscriptionResult(ctx, mtg.ID, nil, "", false); !errors.Is(err, ErrASRFailed) {
		t.Fatalf("expected ErrASRFailed for nil result, got %v", err)
	}
	applied, err := svc.ApplyTranscriptionResult(ctx, mtg.ID, &TranscribeResult{
		DurationSec: 65,
		Model:       "whisper-v3",
		Segments: []TranscriptSegment{
			{StartMS: 5000, EndMS: 20000, Speaker: "Speaker 1", Text: "We decided to adopt PG17 testkernel."},
			{StartMS: 25000, EndMS: 55000, Speaker: "Speaker 2", Text: "Action: @Speaker 1 prepare deployment checklist by 2026-11-01."},
		},
	}, "unknown_tpl_falls_back", true)
	if err != nil {
		t.Fatalf("ApplyTranscriptionResult: %v", err)
	}
	if applied.Status != StatusReady || applied.ASRModel != "whisper-v3" || applied.TemplateKey != TemplateGeneral || len(applied.Segments) != 2 || applied.EnhancedMD == "" {
		t.Fatalf("unexpected ApplyTranscriptionResult: status=%s model=%s tpl=%s segs=%d", applied.Status, applied.ASRModel, applied.TemplateKey, len(applied.Segments))
	}

	if _, err := svc.ReplaceTranscriptFromParsed(ctx, mtg.ID, nil); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for nil parsed, got %v", err)
	}
	parsedSRT, err := ParseSRT("1\n00:00:05,000 --> 00:00:20,000\nSpeaker 1: Let's review Q4 launch.\n\n2\n00:00:25,000 --> 00:00:45,000\nSpeaker 2: Confirmed Q4 launch plan.\n")
	if err != nil {
		t.Fatalf("ParseSRT: %v", err)
	}
	replaced, err := svc.ReplaceTranscriptFromParsed(ctx, mtg.ID, parsedSRT)
	if err != nil || replaced.ASRModel != "import:srt" || len(replaced.Segments) != 2 {
		t.Fatalf("ReplaceTranscriptFromParsed failed: %+v err=%v", replaced, err)
	}

	// UpdateSegment (text + speaker) & error cases
	seg0ID := replaced.Segments[0].ID
	editedTxt := "Let's review Q4 launch with security audit."
	editedSpk := "Speaker 1"
	segUpd, err := svc.UpdateSegment(ctx, mtg.ID, seg0ID, UpdateSegmentInput{Text: &editedTxt, SpeakerName: &editedSpk})
	if err != nil || !segUpd.Segments[0].Edited || segUpd.Segments[0].Text != editedTxt {
		t.Fatalf("UpdateSegment failed: %+v err=%v", segUpd, err)
	}
	if _, err := svc.UpdateSegment(ctx, mtg.ID, "", UpdateSegmentInput{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty segID, got %v", err)
	}
	if _, err := svc.UpdateSegment(ctx, mtg.ID, "seg_missing", UpdateSegmentInput{Text: &editedTxt}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing segID, got %v", err)
	}
	if _, err := svc.UpdateSegment(ctx, mtg.ID, seg0ID, UpdateSegmentInput{Text: &emptyStr}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty segment text, got %v", err)
	}

	// Action item CRUD + Push provenance + RenameSpeaker updating owner
	withAI, err := svc.CreateActionItem(ctx, mtg.ID, CreateActionItemInput{
		Title:     "Complete security audit",
		Owner:     "Speaker 1",
		DueDate:   "2026-11-15",
		Priority:  "high",
		Timestamp: "00:00:05",
	})
	if err != nil || len(withAI.ActionItems) == 0 {
		t.Fatalf("CreateActionItem failed: %+v err=%v", withAI, err)
	}
	aiID := withAI.ActionItems[len(withAI.ActionItems)-1].ID
	if _, err := svc.CreateActionItem(ctx, mtg.ID, CreateActionItemInput{Title: ""}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty action title, got %v", err)
	}
	if _, err := svc.CreateActionItem(ctx, mtg.ID, CreateActionItemInput{Title: "x", Priority: "urgent"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad priority, got %v", err)
	}

	// UpdateActionItem all fields + error cases
	updAITitle := "Complete security audit v2"
	updAIOwner := "Speaker 1"
	updAIDue := "2026-11-20"
	updAIPrio := "low"
	updAIStatus := "done"
	aiUpd, err := svc.UpdateActionItem(ctx, mtg.ID, aiID, UpdateActionItemInput{
		Title: &updAITitle, Owner: &updAIOwner, DueDate: &updAIDue, Priority: &updAIPrio, Status: &updAIStatus,
	})
	if err != nil {
		t.Fatalf("UpdateActionItem failed: %v", err)
	}
	lastAI := aiUpd.ActionItems[len(aiUpd.ActionItems)-1]
	if lastAI.Title != updAITitle || lastAI.Priority != "low" || lastAI.Status != "done" {
		t.Fatalf("unexpected updated action item: %+v", lastAI)
	}
	if _, err := svc.UpdateActionItem(ctx, mtg.ID, "missing", UpdateActionItemInput{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing action item, got %v", err)
	}
	if _, err := svc.UpdateActionItem(ctx, mtg.ID, aiID, UpdateActionItemInput{Status: &badStr}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad status, got %v", err)
	}
	if _, err := svc.UpdateActionItem(ctx, mtg.ID, aiID, UpdateActionItemInput{Priority: &badStr}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad priority, got %v", err)
	}
	if _, err := svc.UpdateActionItem(ctx, mtg.ID, aiID, UpdateActionItemInput{Title: &emptyStr}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty title, got %v", err)
	}

	// RecordActionItemPush
	pushed, err := svc.RecordActionItemPush(ctx, mtg.ID, aiID, ActionItemPushTarget{
		TargetKind: "table",
		TargetID:   uuid.NewString(),
		RecordID:   uuid.NewString(),
	})
	if err != nil || len(pushed.ActionItems[len(pushed.ActionItems)-1].PushedTargets) != 1 {
		t.Fatalf("RecordActionItemPush failed: %+v err=%v", pushed, err)
	}
	if _, err := svc.RecordActionItemPush(ctx, mtg.ID, "missing", ActionItemPushTarget{}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing push action item, got %v", err)
	}

	// RenameSpeaker globally -> renames segment AND action item owner
	renamed, err := svc.RenameSpeaker(ctx, mtg.ID, RenameSpeakerInput{From: "Speaker 1", To: "Alice Chen"})
	if err != nil {
		t.Fatalf("RenameSpeaker global failed: %v", err)
	}
	if renamed.Segments[0].SpeakerName != "Alice Chen" || renamed.ActionItems[len(renamed.ActionItems)-1].Owner != "Alice Chen" {
		t.Fatalf("expected Alice Chen on segment & action item, got seg=%+v ai=%+v", renamed.Segments[0], renamed.ActionItems[len(renamed.ActionItems)-1])
	}
	// RenameSpeaker scoped to specific segment ID + error cases
	renamedScoped, err := svc.RenameSpeaker(ctx, mtg.ID, RenameSpeakerInput{
		From:       "Speaker 2",
		To:         "Bob Wu",
		SegmentIDs: []string{renamed.Segments[1].ID},
	})
	if err != nil || renamedScoped.Segments[1].SpeakerName != "Bob Wu" {
		t.Fatalf("RenameSpeaker scoped failed: %+v err=%v", renamedScoped, err)
	}
	if _, err := svc.RenameSpeaker(ctx, mtg.ID, RenameSpeakerInput{From: "", To: "X"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty from, got %v", err)
	}
	if _, err := svc.RenameSpeaker(ctx, mtg.ID, RenameSpeakerInput{From: "Ghost", To: "X"}); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound for missing speaker, got %v", err)
	}

	// GetSpeakers
	speakers, err := svc.GetSpeakers(ctx, mtg.ID)
	if err != nil || len(speakers) != 2 {
		t.Fatalf("GetSpeakers failed: %+v err=%v", speakers, err)
	}

	// DeleteActionItem
	if _, err := svc.DeleteActionItem(ctx, mtg.ID, aiID); err != nil {
		t.Fatalf("DeleteActionItem failed: %v", err)
	}
	if _, err := svc.DeleteActionItem(ctx, mtg.ID, aiID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on second DeleteActionItem, got %v", err)
	}

	// Attachments CRUD + validation
	att, err := svc.CreateAttachment(ctx, CreateAttachmentInput{
		MeetingID:     mtg.ID,
		FileID:        attFileID,
		Filename:      "architecture.md",
		MimeType:      "text/markdown",
		SizeBytes:     128,
		ExtractedText: "Microkernel architecture notes",
		CreatedBy:     k.Owner.User.ID,
	})
	if err != nil || att.CharCount == 0 || att.Kind != AttachmentKindDocument || att.ParseStatus != AttachmentParseReady {
		t.Fatalf("CreateAttachment failed: %+v err=%v", att, err)
	}
	if _, err := svc.CreateAttachment(ctx, CreateAttachmentInput{MeetingID: mtg.ID, Filename: ""}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for empty filename, got %v", err)
	}
	if _, err := svc.CreateAttachment(ctx, CreateAttachmentInput{MeetingID: mtg.ID, Filename: "a.md", Kind: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad kind, got %v", err)
	}
	if _, err := svc.CreateAttachment(ctx, CreateAttachmentInput{MeetingID: mtg.ID, Filename: "a.md", ParseStatus: "bad"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad parse_status, got %v", err)
	}
	if _, err := svc.CreateAttachment(ctx, CreateAttachmentInput{MeetingID: mtg.ID, Filename: "a.md", FileID: "not-uuid"}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bad file_id, got %v", err)
	}
	if _, err := svc.ListAttachments(ctx, "not-uuid"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on ListAttachments bad id, got %v", err)
	}
	if err := svc.DeleteAttachment(ctx, "not-uuid", att.ID); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on DeleteAttachment bad meeting id, got %v", err)
	}
	if err := svc.DeleteAttachment(ctx, mtg.ID, "not-uuid"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on DeleteAttachment bad att id, got %v", err)
	}
	if err := svc.DeleteAttachment(ctx, mtg.ID, att.ID); err != nil {
		t.Fatalf("DeleteAttachment failed: %v", err)
	}
	if err := svc.DeleteAttachment(ctx, mtg.ID, att.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound on second DeleteAttachment, got %v", err)
	}

	// Re-add attachment so DeleteMeeting exercises attachment file deletion too.
	if _, err := svc.CreateAttachment(ctx, CreateAttachmentInput{
		MeetingID:     mtg.ID,
		FileID:        attFileID,
		Filename:      "brief2.md",
		ExtractedText: "Extra context",
	}); err != nil {
		t.Fatalf("CreateAttachment 2: %v", err)
	}

	// ListMeetingsFiltered (query + status + speaker + pagination)
	filtered, err := svc.ListMeetingsFiltered(ctx, sp1.ID, ListMeetingsFilter{
		Query:   "security audit",
		Status:  StatusReady,
		Speaker: "Alice Chen",
		Limit:   500, // clamped to 200
		Offset:  -5,  // clamped to 0
	})
	if err != nil || len(filtered) != 1 || filtered[0].ID != mtg.ID {
		t.Fatalf("ListMeetingsFiltered mismatch: %+v err=%v", filtered, err)
	}
	if _, err := svc.ListMeetingsFiltered(ctx, "bad-uuid", ListMeetingsFilter{}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on bad space_id, got %v", err)
	}

	// SearchMeetingsCompact across sp1 & sp2
	if _, err := svc.IngestTranscript(ctx, IngestInput{
		OrgID:         k.Org.ID,
		SpaceID:       sp2.ID,
		SpaceSlug:     sp2.Slug,
		Title:         "Sales Pipeline Call",
		TranscriptRaw: "[00:00:01] Rep: Closed enterprise security audit deal.",
		Format:        FormatPlain,
		ConsentAck:    true,
	}); err != nil {
		t.Fatalf("ingest sp2 meeting: %v", err)
	}
	hits, err := svc.SearchMeetingsCompact(ctx, []string{sp1.ID, sp2.ID, "not-a-uuid"}, "security audit", 100)
	if err != nil || len(hits) != 2 {
		t.Fatalf("SearchMeetingsCompact expected 2 hits, got %d (err=%v)", len(hits), err)
	}
	emptyHits, err := svc.SearchMeetingsCompact(ctx, []string{"not-a-uuid"}, "anything", 0)
	if err != nil || len(emptyHits) != 0 {
		t.Fatalf("expected 0 hits for invalid space IDs, got %+v err=%v", emptyHits, err)
	}

	// DeleteMeeting deletes audio + attachment files via audioDeleter, purges chunks, and deletes DB row.
	deletedFiles = nil
	if err := svc.DeleteMeeting(ctx, mtg.ID); err != nil {
		t.Fatalf("DeleteMeeting failed: %v", err)
	}
	if len(deletedFiles) != 2 {
		t.Fatalf("expected audioDeleter called for audio + attachment (2 files), got %v", deletedFiles)
	}
	if _, err := svc.GetMeeting(ctx, mtg.ID); !errors.Is(err, ErrNotFound) {
		t.Fatalf("expected ErrNotFound after DeleteMeeting, got %v", err)
	}
}

type stubResourceResolver struct {
	provider string
	kind     string
}

func (r stubResourceResolver) CanResolve(u extsdk.ResourceURI) bool {
	return u.Provider == r.provider && u.Kind == r.kind
}

func (r stubResourceResolver) ResolveResource(_ context.Context, _ extsdk.Principal, u extsdk.ResourceURI) (*extsdk.ResolvedResource, error) {
	return &extsdk.ResolvedResource{
		URI:       u.Format(),
		Title:     r.kind + ":" + u.ResourceID,
		Kind:      u.Kind,
		Provider:  u.Provider,
		SpaceSlug: u.Space,
	}, nil
}

func TestTestKernel_MeetingsBareKernelZeroSiblingTablesAndLegacyFKUpgrade(t *testing.T) {
	t.Run("bare_kernel_zero_space_files_zero_tables_and_resolver_lookup", func(t *testing.T) {
		k := testkernel.NewTestKernel(t)
		ctx := context.Background()

		// Bare Layer 1+2 kernel MUST have zero L3 tables (0 space_files, 0 tables).
		k.AssertZeroL3Tables(t)

		// meetings.Migrate MUST succeed directly on bare kernel without kb or tables!
		if err := Migrate(ctx, k.Pool); err != nil {
			t.Fatalf("meetings.Migrate on bare kernel failed: %v", err)
		}
		// Idempotent second Migrate pass.
		if err := Migrate(ctx, k.Pool); err != nil {
			t.Fatalf("second meetings.Migrate on bare kernel failed: %v", err)
		}

		var siblingTableCount int
		if err := k.Pool.QueryRow(ctx, `
			SELECT COUNT(*) FROM pg_class c
			JOIN pg_namespace ns ON ns.oid = c.relnamespace
			WHERE ns.nspname = current_schema()
			  AND c.relkind = 'r'
			  AND c.relname IN ('space_files', 'tables')
		`).Scan(&siblingTableCount); err != nil || siblingTableCount != 0 {
			t.Fatalf("expected 0 space_files/tables tables on bare kernel, got count=%d err=%v", siblingTableCount, err)
		}

		sp := k.CreateSpace(t, "bare-meetings", "Bare Meetings")
		reg := extruntime.NewResolverRegistry()
		svc := NewService(k.Pool, k.EventBus, WithResolverRegistry(reg))

		syntheticAudioID := uuid.NewString()
		syntheticAttID := uuid.NewString()
		syntheticTableID := uuid.NewString()

		mtg, err := svc.IngestTranscript(ctx, IngestInput{
			OrgID:         k.Org.ID,
			SpaceID:       sp.ID,
			SpaceSlug:     sp.Slug,
			Title:         "Bare Kernel Meeting",
			AudioFileID:   syntheticAudioID,
			TranscriptRaw: "[00:00:05] Alice: Action: @Bob send proposal by Friday.",
			Format:        FormatPlain,
			ConsentAck:    true,
			CreatedBy:     k.Owner.User.ID,
		})
		if err != nil {
			t.Fatalf("IngestTranscript on bare kernel with soft AudioFileID failed: %v", err)
		}
		if mtg.AudioFileURI != "fdb://files/"+syntheticAudioID {
			t.Fatalf("expected AudioFileURI fdb://files/%s, got %q", syntheticAudioID, mtg.AudioFileURI)
		}

		att, err := svc.CreateAttachment(ctx, CreateAttachmentInput{
			MeetingID:     mtg.ID,
			FileID:        syntheticAttID,
			Filename:      "notes.md",
			MimeType:      "text/markdown",
			SizeBytes:     64,
			ExtractedText: "Bare kernel attachment",
		})
		if err != nil {
			t.Fatalf("CreateAttachment on bare kernel with soft FileID failed: %v", err)
		}
		if att.FileURI != "fdb://files/"+syntheticAttID {
			t.Fatalf("expected Attachment.FileURI fdb://files/%s, got %q", syntheticAttID, att.FileURI)
		}

		rule, err := svc.CreateRule(ctx, CreateRuleInput{
			SpaceID:        sp.ID,
			Kind:           RuleKindRecipe,
			Name:           "Bare Kernel Recipe",
			PromptTemplate: "Extract tasks",
			TargetTableID:  syntheticTableID,
		})
		if err != nil {
			t.Fatalf("CreateRule on bare kernel with soft TargetTableID failed: %v", err)
		}
		if rule.TargetTableURI != "fdb://tables/"+syntheticTableID {
			t.Fatalf("expected TargetTableURI fdb://tables/%s, got %q", syntheticTableID, rule.TargetTableURI)
		}

		// Graceful degradation when sibling resolvers are absent -> ErrResolverNotFound.
		princ := extsdk.Principal{OrgID: k.Org.ID}
		if _, err := svc.ResolveMeetingAudio(ctx, princ, *mtg); !errors.Is(err, extruntime.ErrResolverNotFound) {
			t.Fatalf("expected ErrResolverNotFound when VFS resolver absent, got %v", err)
		}
		if _, err := svc.ResolveRuleTargetTable(ctx, princ, sp.Slug, *rule); !errors.Is(err, extruntime.ErrResolverNotFound) {
			t.Fatalf("expected ErrResolverNotFound when Tables resolver absent, got %v", err)
		}

		// Register VFS and Tables resolvers -> soft URIs resolve cleanly to fdb://<space>/vfs/file/<id> and fdb://<space>/tables/table/<id>!
		if _, err := reg.Register("kb", []string{"vfs", "kb"}, stubResourceResolver{provider: "vfs", kind: "file"}); err != nil {
			t.Fatalf("register vfs resolver: %v", err)
		}
		if _, err := reg.Register("tables", []string{"tables"}, stubResourceResolver{provider: "tables", kind: "table"}); err != nil {
			t.Fatalf("register tables resolver: %v", err)
		}

		resAudio, err := svc.ResolveMeetingAudio(ctx, princ, *mtg)
		if err != nil || resAudio == nil || resAudio.URI != "fdb://"+sp.Slug+"/vfs/file/"+syntheticAudioID {
			t.Fatalf("ResolveMeetingAudio mismatch: res=%+v err=%v", resAudio, err)
		}
		resAtt, err := svc.ResolveAttachmentFile(ctx, princ, sp.Slug, *att)
		if err != nil || resAtt == nil || resAtt.URI != "fdb://"+sp.Slug+"/vfs/file/"+syntheticAttID {
			t.Fatalf("ResolveAttachmentFile mismatch: res=%+v err=%v", resAtt, err)
		}
		resTbl, err := svc.ResolveRuleTargetTable(ctx, princ, sp.Slug, *rule)
		if err != nil || resTbl == nil || resTbl.URI != "fdb://"+sp.Slug+"/tables/table/"+syntheticTableID {
			t.Fatalf("ResolveRuleTargetTable mismatch: res=%+v err=%v", resTbl, err)
		}
	})

	t.Run("upgrade_from_legacy_schema_with_physical_fks_and_backfill", func(t *testing.T) {
		k := testkernel.NewTestKernel(t)
		ctx := context.Background()

		if err := kb.Migrate(ctx, k.Pool); err != nil {
			t.Fatalf("kb.Migrate: %v", err)
		}
		if err := tables.Migrate(ctx, k.Pool); err != nil {
			t.Fatalf("tables.Migrate: %v", err)
		}

		// Simulate an old database created under legacy 0001+0002 with physical FKs to space_files and tables
		// (plus a legacy meeting_artifacts table referencing space_files).
		legacyDDL := `
			CREATE TABLE meetings (
				id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
				org_id             UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
				space_id           UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
				title              TEXT NOT NULL,
				source             TEXT NOT NULL DEFAULT 'upload',
				audio_file_id      UUID REFERENCES space_files(id) ON DELETE SET NULL,
				transcript_md_path TEXT NOT NULL DEFAULT '',
				transcript_md      TEXT NOT NULL DEFAULT '',
				user_notes_md      TEXT NOT NULL DEFAULT '',
				enhanced_md        TEXT NOT NULL DEFAULT '',
				summary_json       JSONB NOT NULL DEFAULT '{}'::jsonb,
				action_items       JSONB NOT NULL DEFAULT '[]'::jsonb,
				consent_mode       TEXT NOT NULL DEFAULT 'explicit_banner',
				consent_ack_at     TIMESTAMPTZ,
				retention_policy   TEXT NOT NULL DEFAULT 'keep',
				purge_raw_at       TIMESTAMPTZ,
				raw_purged_at      TIMESTAMPTZ,
				duration_sec       INT NOT NULL DEFAULT 0,
				created_by         UUID REFERENCES users(id) ON DELETE SET NULL,
				created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
				updated_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
				status             TEXT NOT NULL DEFAULT 'ready',
				progress_pct       INT NOT NULL DEFAULT 100,
				stage_message      TEXT NOT NULL DEFAULT '',
				error_message      TEXT NOT NULL DEFAULT '',
				asr_model          TEXT NOT NULL DEFAULT '',
				audio_filename     TEXT NOT NULL DEFAULT '',
				audio_mime_type    TEXT NOT NULL DEFAULT '',
				audio_size_bytes   BIGINT NOT NULL DEFAULT 0,
				segments_json      JSONB NOT NULL DEFAULT '[]'::jsonb,
				chapters_json      JSONB NOT NULL DEFAULT '[]'::jsonb,
				keywords_json      JSONB NOT NULL DEFAULT '[]'::jsonb,
				template_key       TEXT NOT NULL DEFAULT 'general',
				project_id         UUID
			);
			CREATE TABLE meeting_rules (
				id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
				org_id          UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
				space_id        UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
				kind            TEXT NOT NULL,
				name            TEXT NOT NULL,
				prompt_template TEXT NOT NULL DEFAULT '',
				target_table_id UUID REFERENCES tables(id) ON DELETE SET NULL,
				auto_extract    BOOLEAN NOT NULL DEFAULT false,
				enabled         BOOLEAN NOT NULL DEFAULT true,
				created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
				updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
			);
			CREATE TABLE meeting_attachments (
				id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
				meeting_id     UUID NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
				org_id         UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
				space_id       UUID NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
				file_id        UUID REFERENCES space_files(id) ON DELETE SET NULL,
				filename       TEXT NOT NULL,
				mime_type      TEXT NOT NULL DEFAULT '',
				size_bytes     BIGINT NOT NULL DEFAULT 0,
				kind           TEXT NOT NULL DEFAULT 'document',
				parse_status   TEXT NOT NULL DEFAULT 'ready',
				parse_error    TEXT NOT NULL DEFAULT '',
				extracted_text TEXT NOT NULL DEFAULT '',
				char_count     INT NOT NULL DEFAULT 0,
				created_by     UUID REFERENCES users(id) ON DELETE SET NULL,
				created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
				updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
			);
			CREATE TABLE meeting_artifacts (
				id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
				meeting_id UUID NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
				file_id    UUID REFERENCES space_files(id) ON DELETE SET NULL
			);
			INSERT INTO module_schema_migrations (module_slug, version) VALUES
				('meetings', '0001_mod_meetings.sql'),
				('meetings', '0002_mod_meetings_v2.sql');
		`
		if _, err := k.Pool.Exec(ctx, legacyDDL); err != nil {
			t.Fatalf("setup legacy schema with physical FKs: %v", err)
		}

		sp := k.CreateSpace(t, "legacy-upg", "Legacy Upgrade")
		var audioID, attFileID, tblID, mtgID, ruleID, attID, artID string
		if err := k.Pool.QueryRow(ctx, `
			INSERT INTO space_files (space_id, rel_path, size_bytes, mime_type, sha256)
			VALUES ($1::uuid, 'legacy/a.wav', 100, 'audio/wav', 'h1') RETURNING id::text
		`, sp.ID).Scan(&audioID); err != nil {
			t.Fatalf("seed legacy audio: %v", err)
		}
		if err := k.Pool.QueryRow(ctx, `
			INSERT INTO space_files (space_id, rel_path, size_bytes, mime_type, sha256)
			VALUES ($1::uuid, 'legacy/b.md', 50, 'text/markdown', 'h2') RETURNING id::text
		`, sp.ID).Scan(&attFileID); err != nil {
			t.Fatalf("seed legacy file: %v", err)
		}
		if err := k.Pool.QueryRow(ctx, `
			INSERT INTO tables (org_id, space_id, slug, name)
			VALUES ($1::uuid, $2::uuid, 'legacy-tbl', 'Legacy Table') RETURNING id::text
		`, k.Org.ID, sp.ID).Scan(&tblID); err != nil {
			t.Fatalf("seed legacy table: %v", err)
		}
		if err := k.Pool.QueryRow(ctx, `
			INSERT INTO meetings (org_id, space_id, title, audio_file_id)
			VALUES ($1::uuid, $2::uuid, 'Legacy Meeting', $3::uuid) RETURNING id::text
		`, k.Org.ID, sp.ID, audioID).Scan(&mtgID); err != nil {
			t.Fatalf("seed legacy meeting: %v", err)
		}
		if err := k.Pool.QueryRow(ctx, `
			INSERT INTO meeting_rules (org_id, space_id, kind, name, target_table_id)
			VALUES ($1::uuid, $2::uuid, 'recipe', 'Legacy Rule', $3::uuid) RETURNING id::text
		`, k.Org.ID, sp.ID, tblID).Scan(&ruleID); err != nil {
			t.Fatalf("seed legacy rule: %v", err)
		}
		if err := k.Pool.QueryRow(ctx, `
			INSERT INTO meeting_attachments (meeting_id, org_id, space_id, file_id, filename)
			VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, 'b.md') RETURNING id::text
		`, mtgID, k.Org.ID, sp.ID, attFileID).Scan(&attID); err != nil {
			t.Fatalf("seed legacy attachment: %v", err)
		}
		if err := k.Pool.QueryRow(ctx, `
			INSERT INTO meeting_artifacts (meeting_id, file_id)
			VALUES ($1::uuid, $2::uuid) RETURNING id::text
		`, mtgID, attFileID).Scan(&artID); err != nil {
			t.Fatalf("seed legacy artifact: %v", err)
		}

		// Confirm 4 cross-module physical FKs exist prior to running 0003 upgrade.
		countCrossFKs := func() int {
			var n int
			if err := k.Pool.QueryRow(ctx, `
				SELECT COUNT(*)
				FROM pg_constraint c
				JOIN pg_class src ON src.oid = c.conrelid
				JOIN pg_namespace ns ON ns.oid = src.relnamespace
				JOIN pg_class dst ON dst.oid = c.confrelid
				WHERE c.contype = 'f'
				  AND ns.nspname = current_schema()
				  AND src.relname IN ('meetings', 'meeting_rules', 'meeting_attachments', 'meeting_artifacts')
				  AND dst.relname IN ('space_files', 'tables')
			`).Scan(&n); err != nil {
				t.Fatalf("count cross-module FKs: %v", err)
			}
			return n
		}
		if before := countCrossFKs(); before != 4 {
			t.Fatalf("expected 4 legacy cross-module FKs before 0003 migration, got %d", before)
		}

		// Run meetings.Migrate twice (applies 0003_soften_cross_module_fks.sql + verifies idempotency).
		if err := Migrate(ctx, k.Pool); err != nil {
			t.Fatalf("upgrade Migrate failed: %v", err)
		}
		if err := Migrate(ctx, k.Pool); err != nil {
			t.Fatalf("second upgrade Migrate failed: %v", err)
		}

		if after := countCrossFKs(); after != 0 {
			t.Fatalf("expected 0 cross-module FKs after 0003 migration, got %d", after)
		}

		// Verify backfilled URIs across meetings, meeting_rules, meeting_attachments, and meeting_artifacts!
		svc := NewService(k.Pool, nil)
		gotMtg, err := svc.GetMeeting(ctx, mtgID)
		if err != nil {
			t.Fatalf("GetMeeting after upgrade: %v", err)
		}
		if gotMtg.AudioFileID != audioID || gotMtg.AudioFileURI != "fdb://files/"+audioID {
			t.Fatalf("expected backfilled AudioFileURI fdb://files/%s, got id=%q uri=%q", audioID, gotMtg.AudioFileID, gotMtg.AudioFileURI)
		}
		if len(gotMtg.Attachments) != 1 || gotMtg.Attachments[0].ID != attID || gotMtg.Attachments[0].FileURI != "fdb://files/"+attFileID {
			t.Fatalf("expected backfilled Attachment.FileURI fdb://files/%s, got %+v", attFileID, gotMtg.Attachments)
		}
		gotRules, err := svc.ListRules(ctx, sp.ID, RuleKindRecipe)
		if err != nil || len(gotRules) != 1 || gotRules[0].ID != ruleID || gotRules[0].TargetTableURI != "fdb://tables/"+tblID {
			t.Fatalf("expected backfilled TargetTableURI fdb://tables/%s, got %+v err=%v", tblID, gotRules, err)
		}
		var artFileURI string
		if err := k.Pool.QueryRow(ctx, `SELECT COALESCE(file_uri, '') FROM meeting_artifacts WHERE id = $1::uuid`, artID).Scan(&artFileURI); err != nil {
			t.Fatalf("query meeting_artifacts.file_uri: %v", err)
		}
		if artFileURI != "fdb://files/"+attFileID {
			t.Fatalf("expected backfilled meeting_artifacts.file_uri fdb://files/%s, got %q", attFileID, artFileURI)
		}
	})
}
