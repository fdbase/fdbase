package meetings

import (
	"context"
	"errors"
	"fmt"
	"math"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
)

type recordingAudit struct {
	mu      sync.Mutex
	entries []contracts.AuditRecordInput
}

func (r *recordingAudit) RecordAudit(_ context.Context, in contracts.AuditRecordInput) error {
	r.mu.Lock()
	r.entries = append(r.entries, in)
	r.mu.Unlock()
	return nil
}

func (r *recordingAudit) hasAction(action string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, e := range r.entries {
		if e.Action == action {
			return true
		}
	}
	return false
}

type stubASRPlugin struct {
	slug             string
	transcribeFn     func(ctx context.Context, req ASRPluginTranscribeRequest) (*ASRPluginTranscribeResult, error)
	reprocessFn      func(ctx context.Context, req ASRPluginReprocessRequest) (*ASRPluginReprocessResult, error)
	extractFn        func(ctx context.Context, req ASRPluginExtractVoiceprintRequest) (*ASRPluginExtractVoiceprintResult, error)
	evolveDiffFn     func(ctx context.Context, req ASRPluginEvolveDiffRequest) (*ASRPluginEvolveDiffResult, error)
}

func (s *stubASRPlugin) Available(_ context.Context) (string, bool) {
	if s == nil || s.slug == "" {
		return "", false
	}
	return s.slug, true
}

func (s *stubASRPlugin) Transcribe(ctx context.Context, req ASRPluginTranscribeRequest) (*ASRPluginTranscribeResult, error) {
	if s.transcribeFn != nil {
		return s.transcribeFn(ctx, req)
	}
	return nil, ErrASRNotConfigured
}

func (s *stubASRPlugin) Reprocess(ctx context.Context, req ASRPluginReprocessRequest) (*ASRPluginReprocessResult, error) {
	if s.reprocessFn != nil {
		return s.reprocessFn(ctx, req)
	}
	return nil, ErrASRNotConfigured
}

func (s *stubASRPlugin) ExtractVoiceprint(ctx context.Context, req ASRPluginExtractVoiceprintRequest) (*ASRPluginExtractVoiceprintResult, error) {
	if s.extractFn != nil {
		return s.extractFn(ctx, req)
	}
	return nil, ErrASRNotConfigured
}

func (s *stubASRPlugin) EvolveDiff(ctx context.Context, req ASRPluginEvolveDiffRequest) (*ASRPluginEvolveDiffResult, error) {
	if s.evolveDiffFn != nil {
		return s.evolveDiffFn(ctx, req)
	}
	return nil, ErrASRNotConfigured
}

type stubTicketIssuer struct {
	calls atomic.Int32
	fn    func(ctx context.Context, req contracts.ScopedFileTicketRequest) (*contracts.ScopedFileTicket, error)
}

func (s *stubTicketIssuer) IssueScopedFileTicket(ctx context.Context, req contracts.ScopedFileTicketRequest) (*contracts.ScopedFileTicket, error) {
	n := s.calls.Add(1)
	if s.fn != nil {
		return s.fn(ctx, req)
	}
	tok := fmt.Sprintf("fdft_v1.stub_%d.sig", n)
	return &contracts.ScopedFileTicket{
		Ticket:    tok,
		StreamURL: "/api/v1/ext/vfs-stream/" + tok,
		ExpiresAt: time.Now().UTC().Add(contracts.ClampScopedFileTicketTTL(req.TTLSeconds)),
		SpaceSlug: req.SpaceSlug,
		RelPath:   ".meetings/audio/call.ogg",
		PluginID:  req.PluginID,
		MimeType:  "audio/ogg",
	}, nil
}

type stubCalendarPrior struct {
	prior *contracts.CalendarMeetingPrior
}

func (s *stubCalendarPrior) FindMeetingPrior(_ context.Context, _, _ string, _ time.Time, _ time.Duration) (*contracts.CalendarMeetingPrior, error) {
	return s.prior, nil
}

func makeUnitVec(dim int, angle float64) []float32 {
	v := make([]float32, dim)
	v[0] = float32(math.Cos(angle))
	v[1] = float32(math.Sin(angle))
	return l2Normalize(v)
}

func TestStep1_VoiceprintGovernance_MultiPrototype_ClaimReprocess_Glossary_CascadePurge_PG17(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	audit := &recordingAudit{}
	calPrior := &stubCalendarPrior{
		prior: &contracts.CalendarMeetingPrior{
			EventURI: "fdb://team/calendar/event/ev1",
			Title:    "云舟声纹对齐会",
			Attendees: []contracts.CalendarAttendeePrior{
				{DisplayName: "陈明", Email: "chenming@example.com", Role: "required"},
			},
		},
	}

	var reprocessCalled atomic.Int32
	var lastTranscribeReq ASRPluginTranscribeRequest
	var transcribeAttempt atomic.Int32

	plugin := &stubASRPlugin{
		slug: "ext-local-asr",
		transcribeFn: func(_ context.Context, req ASRPluginTranscribeRequest) (*ASRPluginTranscribeResult, error) {
			lastTranscribeReq = req
			if transcribeAttempt.Add(1) == 1 {
				return nil, fmt.Errorf("transient gpu busy")
			}
			return &ASRPluginTranscribeResult{
				Text:             "陈明确认启用云舟声纹治理方案。",
				Language:         "zh",
				DurationSec:      25.0,
				EmbeddingModelID: DefaultEmbeddingModelID,
				BackendMode:      "mlx-coreml",
				Segments: []ASRPluginSegment{
					{SpeakerID: "SPEAKER_01", Speaker: "SPEAKER_01", StartMS: 1000, EndMS: 8000, Text: "确认启用云舟声纹治理方案。"},
				},
				RawSegments: []ASRPluginSegment{
					{SpeakerID: "SPEAKER_01", Speaker: "SPEAKER_01", StartMS: 1000, EndMS: 8000, Text: "确认启用云舟声闻治理方案。"},
				},
				SpeakerCentroids: map[string][]float32{
					"SPEAKER_01": makeUnitVec(192, 0.25),
				},
				SpeakerMatches: map[string]ASRPluginSpeakerMatch{
					"SPEAKER_01": {Status: "unknown", Matched: false, Source: "none"},
				},
			}, nil
		},
		reprocessFn: func(_ context.Context, req ASRPluginReprocessRequest) (*ASRPluginReprocessResult, error) {
			reprocessCalled.Add(1)
			name := req.SpeakerOverrides["SPEAKER_01"]
			if name == "" {
				name = "SPEAKER_01"
			}
			return &ASRPluginReprocessResult{
				Text:             name + ": 确认启用云舟声纹治理方案。",
				EmbeddingModelID: DefaultEmbeddingModelID,
				Segments: []ASRPluginSegment{
					{SpeakerID: "SPEAKER_01", Speaker: name, StartMS: 1000, EndMS: 8000, Text: "确认启用云舟声纹治理方案。"},
				},
				SpeakerMatches: map[string]ASRPluginSpeakerMatch{
					"SPEAKER_01": {Status: "confirmed", Matched: true, Name: name, Source: "override"},
				},
			}, nil
		},
		evolveDiffFn: func(_ context.Context, req ASRPluginEvolveDiffRequest) (*ASRPluginEvolveDiffResult, error) {
			return &ASRPluginEvolveDiffResult{
				Count: 1,
				DiffCandidates: []ASRPluginDiffCandidate{
					{Wrong: "声闻", Right: "声纹", Occurrences: 2, PinyinMatch: true},
				},
			}, nil
		},
	}

	ticketIssuer := &stubTicketIssuer{}
	svc := NewService(
		fx.pool, nil,
		WithAuditRecorder(audit),
		WithCalendarPriorProvider(calPrior),
		WithASRPluginClient(plugin),
		WithScopedFileTicketIssuer(ticketIssuer),
	)

	// 1. Decision 1A: Default voiceprint_policy MUST be `disabled` and block enrollment with ErrVoiceprintForbidden.
	pol, err := svc.GetVoiceprintPolicy(ctx, fx.orgID)
	if err != nil || pol.Policy != VoiceprintPolicyDisabled {
		t.Fatalf("expected default voiceprint policy disabled, got %+v err=%v", pol, err)
	}
	if _, err := svc.EnrollVoiceprint(ctx, EnrollVoiceprintInput{
		OrgID:       fx.orgID,
		ActorUserID: fx.userID,
		DisplayName: "陈明",
		Embedding:   makeUnitVec(192, 0.2),
	}); !errors.Is(err, ErrVoiceprintForbidden) {
		t.Fatalf("expected ErrVoiceprintForbidden under disabled policy, got %v", err)
	}

	// 2. Switch policy to `org_opt_in` -> writes immutable audit log.
	pol, err = svc.SetVoiceprintPolicy(ctx, fx.orgID, VoiceprintPolicyOrgOptIn, fx.userID)
	if err != nil || pol.Policy != VoiceprintPolicyOrgOptIn {
		t.Fatalf("SetVoiceprintPolicy(org_opt_in) failed: %+v err=%v", pol, err)
	}
	if !audit.hasAction("meetings.voiceprint_policy.updated") {
		t.Fatalf("expected meetings.voiceprint_policy.updated audit entry")
	}

	// 3. Enroll + add 15 prototypes -> strictly capped at <= 12 prototypes with redundancy pruning & EMA!
	vp, err := svc.EnrollVoiceprint(ctx, EnrollVoiceprintInput{
		OrgID:       fx.orgID,
		ActorUserID: fx.userID,
		DisplayName: "林晨",
		Role:        VoiceprintRoleMe,
		Aliases:     []string{"小林"},
		Embedding:   makeUnitVec(192, 0.0),
		SourceTag:   "mac-mic",
	})
	if err != nil || vp.PrototypeCount != 1 || vp.CentroidDim != 192 {
		t.Fatalf("EnrollVoiceprint failed: %+v err=%v", vp, err)
	}
	for i := 1; i <= 15; i++ {
		vp, err = svc.AddVoiceprintPrototype(ctx, fx.orgID, vp.ID, fmt.Sprintf("room-%d", i), makeUnitVec(192, float64(i)*0.08), DefaultVoiceprintEMAAlpha)
		if err != nil {
			t.Fatalf("AddVoiceprintPrototype %d failed: %v", i, err)
		}
		if vp.PrototypeCount > MaxVoiceprintPrototypes {
			t.Fatalf("prototype ceiling violated: got %d > %d", vp.PrototypeCount, MaxVoiceprintPrototypes)
		}
	}
	if vp.PrototypeCount != MaxVoiceprintPrototypes {
		t.Fatalf("expected exactly %d prototypes after 16 insertions, got %d", MaxVoiceprintPrototypes, vp.PrototypeCount)
	}

	// 4. Glossary + Evolve Diff + Calendar closed-set prior + Top-24 hotwords cap!
	if _, err := svc.CreateGlossaryTerm(ctx, CreateGlossaryTermInput{
		OrgID:     fx.orgID,
		SpaceID:   fx.teamSpaceID,
		Kind:      GlossaryKindHotword,
		Term:      "云舟声纹",
		Weight:    5.0,
		CreatedBy: fx.userID,
	}); err != nil {
		t.Fatalf("CreateGlossaryTerm failed: %v", err)
	}
	for i := 0; i < 30; i++ {
		_, _ = svc.CreateGlossaryTerm(ctx, CreateGlossaryTermInput{
			OrgID:   fx.orgID,
			SpaceID: fx.teamSpaceID,
			Kind:    GlossaryKindHotword,
			Term:    fmt.Sprintf("专业术语%02d", i),
			Weight:  1.0,
		})
	}
	evolveRes, err := svc.ApplyEvolutionCandidates(ctx, ApplyEvolutionInput{
		OrgID:       fx.orgID,
		SpaceID:     fx.teamSpaceID,
		RawText:     "声闻治理",
		EditedText:  "声纹治理",
		ActorUserID: fx.userID,
	})
	if err != nil || evolveRes.AppliedCount != 1 {
		t.Fatalf("ApplyEvolutionCandidates via asr.evolve_diff failed: %+v err=%v", evolveRes, err)
	}

	// 5. Durable fdbase_jobs WorkerPool async transcription with retry -> dynamic scoped-ticket re-signed on EVERY attempt!
	wp, err := platformjobs.NewWorkerPool(platformjobs.WorkerPoolConfig{
		Pool:         fx.pool,
		DirectPool:   fx.pool,
		PollInterval: 40 * time.Millisecond,
		BackoffBase:  30 * time.Millisecond,
		BackoffMax:   100 * time.Millisecond,
	})
	if err != nil {
		t.Fatalf("NewWorkerPool: %v", err)
	}
	svc.RegisterTranscriptionJobHandler(wp)
	if err := wp.Start(ctx); err != nil {
		t.Fatalf("WorkerPool.Start: %v", err)
	}
	t.Cleanup(func() { _ = wp.Stop(context.Background()) })

	audioFileID := uuid.NewString()
	mtg, err := svc.IngestTranscript(ctx, IngestInput{
		OrgID:                        fx.orgID,
		SpaceID:                      fx.teamSpaceID,
		SpaceSlug:                    "team-space",
		Title:                        "云舟声纹治理周会",
		Source:                       SourceDesktopDualTrack,
		Status:                       StatusTranscribing,
		AudioFileID:                  audioFileID,
		AudioFilename:                "weekly.ogg",
		ConsentAck:                   true,
		RetentionPolicy:              RetentionBurn24h,
		CreatedBy:                    fx.userID,
		EnableCrossMeetingVoiceprint: true,
	})
	if err != nil {
		t.Fatalf("IngestTranscript under org_opt_in failed: %v", err)
	}
	if _, err := svc.EnqueueTranscriptionJob(ctx, TranscribeJobPayload{
		MeetingID:                    mtg.ID,
		OrgID:                        mtg.OrgID,
		SpaceID:                      mtg.SpaceID,
		SpaceSlug:                    mtg.SpaceSlug,
		AudioFileID:                  audioFileID,
		Filename:                     "weekly.ogg",
		RequestedBy:                  fx.userID,
		RequestedRole:                "owner",
		EnableCrossMeetingVoiceprint: true,
	}); err != nil {
		t.Fatalf("EnqueueTranscriptionJob failed: %v", err)
	}

	deadline := time.Now().Add(6 * time.Second)
	var readyMtg *Meeting
	for time.Now().Before(deadline) {
		cur, gErr := svc.GetMeeting(ctx, mtg.ID)
		if gErr == nil && cur.Status == StatusReady {
			readyMtg = cur
			break
		}
		time.Sleep(40 * time.Millisecond)
	}
	if readyMtg == nil {
		t.Fatalf("timed out waiting for fdbase_jobs transcription retry to reach ready")
	}
	if ticketIssuer.calls.Load() < 2 {
		t.Fatalf("expected scoped-ticket dynamically re-issued on retry (>=2 calls), got %d", ticketIssuer.calls.Load())
	}
	if len(lastTranscribeReq.Hotwords) > MaxDynamicHotwords {
		t.Fatalf("expected hotwords capped at <= %d, got %d", MaxDynamicHotwords, len(lastTranscribeReq.Hotwords))
	}
	if lastTranscribeReq.ChannelLayout != ChannelLayoutDualTrack {
		t.Fatalf("expected dual_track_lr for desktop_dual_track source, got %q", lastTranscribeReq.ChannelLayout)
	}
	if len(readyMtg.RawSegments) == 0 || len(readyMtg.SpeakerCentroids["SPEAKER_01"]) != 192 {
		t.Fatalf("expected raw_segments_json and 192d speaker_centroids_json persisted on meeting")
	}

	// 6. ClaimSpeaker -> saves voiceprint + runs 0-GPU asr.reprocess + refreshes transcript & search_tokens!
	claimRes, err := svc.ClaimSpeaker(ctx, ClaimSpeakerInput{
		MeetingID:      mtg.ID,
		SpeakerID:      "SPEAKER_01",
		DisplayName:    "陈明",
		Role:           VoiceprintRoleContact,
		SaveVoiceprint: true,
		ActorUserID:    fx.userID,
		ActorRole:      "owner",
	})
	if err != nil {
		t.Fatalf("ClaimSpeaker failed: %v", err)
	}
	if !claimRes.ReprocessedViaPlugin || reprocessCalled.Load() != 1 {
		t.Fatalf("expected 0-GPU asr.reprocess invoked via plugin")
	}
	if claimRes.Voiceprint == nil || claimRes.Voiceprint.DisplayName != "陈明" {
		t.Fatalf("expected claimed voiceprint persisted for 陈明, got %+v", claimRes.Voiceprint)
	}
	if !strings.Contains(claimRes.Meeting.TranscriptMD, "陈明") {
		t.Fatalf("expected refreshed transcript_md to contain 陈明, got %q", claimRes.Meeting.TranscriptMD)
	}

	// Verify Calendar attendee closed-set prior marks 陈明 as is_attendee=true!
	ctxBundle, err := svc.BuildASRContextForMeeting(ctx, fx.orgID, fx.teamSpaceID, "team-space", fx.userID, "owner", time.Now().UTC(), nil, true)
	if err != nil {
		t.Fatalf("BuildASRContextForMeeting: %v", err)
	}
	foundAttendee := false
	for _, c := range ctxBundle.Voiceprints {
		if c.Name == "陈明" && c.IsAttendee {
			foundAttendee = true
		}
	}
	if !foundAttendee {
		t.Fatalf("expected Calendar closed-set prior to mark 陈明 as is_attendee=true; got %+v", ctxBundle.Voiceprints)
	}

	// 7. PG17 pre-tokenized CJK bigram search_tokens hits Chinese phrase!
	hits, err := svc.SearchMeetingsCompact(ctx, []string{fx.teamSpaceID}, "声纹治理", 10)
	if err != nil || len(hits) == 0 || hits[0].ID != mtg.ID {
		t.Fatalf("expected CJK FTS hit for '声纹治理', got %+v err=%v", hits, err)
	}

	// 8. Right to Erasure: physical hard delete removes speaker_voiceprints + voiceprint_prototypes + records audit_logs.
	if err := svc.DeleteVoiceprint(ctx, fx.orgID, claimRes.Voiceprint.ID, fx.userID, "owner"); err != nil {
		t.Fatalf("DeleteVoiceprint failed: %v", err)
	}
	var remainVP, remainProto int
	_ = fx.pool.QueryRow(ctx, `SELECT COUNT(*) FROM speaker_voiceprints WHERE id = $1::uuid`, claimRes.Voiceprint.ID).Scan(&remainVP)
	_ = fx.pool.QueryRow(ctx, `SELECT COUNT(*) FROM voiceprint_prototypes WHERE voiceprint_id = $1::uuid`, claimRes.Voiceprint.ID).Scan(&remainProto)
	if remainVP != 0 || remainProto != 0 {
		t.Fatalf("expected physical 0 residue after voiceprint erasure, got vp=%d proto=%d", remainVP, remainProto)
	}
	if !audit.hasAction("meetings.voiceprint.deleted") {
		t.Fatalf("expected meetings.voiceprint.deleted audit entry")
	}

	// 9. Cascade PurgeExpiredRaw clears raw_segments_json, speaker_centroids_json, speaker_matches_json & recomputes search_tokens!
	purgeRes, err := svc.PurgeExpiredRaw(ctx, time.Now().UTC().Add(48*time.Hour))
	if err != nil || purgeRes.PurgedCount == 0 {
		t.Fatalf("PurgeExpiredRaw failed: %+v err=%v", purgeRes, err)
	}
	purgedMtg, err := svc.GetMeeting(ctx, mtg.ID)
	if err != nil {
		t.Fatalf("GetMeeting after purge: %v", err)
	}
	if purgedMtg.TranscriptMD != "" || len(purgedMtg.Segments) != 0 || len(purgedMtg.RawSegments) != 0 || len(purgedMtg.SpeakerCentroids) != 0 || len(purgedMtg.SpeakerMatches) != 0 {
		t.Fatalf("expected cascade purge to clear all raw segments/centroids/matches, got transcript=%q segs=%d raw=%d centroids=%d matches=%d",
			purgedMtg.TranscriptMD, len(purgedMtg.Segments), len(purgedMtg.RawSegments), len(purgedMtg.SpeakerCentroids), len(purgedMtg.SpeakerMatches))
	}
	if !audit.hasAction("meetings.raw_purged") {
		t.Fatalf("expected meetings.raw_purged audit entry")
	}
}
