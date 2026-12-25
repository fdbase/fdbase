package meetings

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func sha256HexOf(s string) string {
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:])
}

func TestCaptureSourcePriorityAndTimeWindowOverlap(t *testing.T) {
	if !(CaptureSourcePriority(CaptureSourceDesktopDualTrack) > CaptureSourcePriority(CaptureSourceMobileIOS) &&
		CaptureSourcePriority(CaptureSourceMobileIOS) == CaptureSourcePriority(CaptureSourceMobileAndroid) &&
		CaptureSourcePriority(CaptureSourceMobileAndroid) > CaptureSourcePriority(CaptureSourceUSBWatch) &&
		CaptureSourcePriority(CaptureSourceUSBWatch) > CaptureSourcePriority(CaptureSourceOmiBLE) &&
		CaptureSourcePriority(CaptureSourceOmiBLE) > CaptureSourcePriority(CaptureSourceWebhook)) {
		t.Fatalf("unexpected source priority ordering")
	}

	base := time.Date(2026, 12, 25, 10, 0, 0, 0, time.UTC)
	// >= 50% overlap (30m meeting, 15m overlap with 30m meeting -> 50%)
	if !TimeWindowsOverlap(base, base.Add(30*time.Minute), base.Add(15*time.Minute), base.Add(45*time.Minute)) {
		t.Fatalf("expected 50%% overlap to match")
	}
	// < 50% overlap and > 120s offset -> false
	if TimeWindowsOverlap(base, base.Add(30*time.Minute), base.Add(20*time.Minute), base.Add(50*time.Minute)) {
		t.Fatalf("expected 33%% overlap with 20m offset not to match")
	}
	// Start and end offsets <= 120s -> true
	if !TimeWindowsOverlap(base, base.Add(1*time.Minute), base.Add(100*time.Second), base.Add(160*time.Second)) {
		t.Fatalf("expected <=120s start/end offset to match")
	}
	// Tie-breaker: same priority -> quality_score -> earlier started_at
	iosLow := CaptureSession{ID: "b", SourceType: CaptureSourceMobileIOS, QualityScore: 0.7, StartedAt: base}
	andHigh := CaptureSession{ID: "a", SourceType: CaptureSourceMobileAndroid, QualityScore: 0.9, StartedAt: base.Add(10 * time.Second)}
	if !sessionOutranks(andHigh, iosLow) {
		t.Fatalf("expected higher quality_score to win equal-priority tie-break")
	}
	iosEarly := CaptureSession{ID: "z", SourceType: CaptureSourceMobileIOS, QualityScore: 0.8, StartedAt: base}
	andLate := CaptureSession{ID: "a", SourceType: CaptureSourceMobileAndroid, QualityScore: 0.8, StartedAt: base.Add(5 * time.Second)}
	if !sessionOutranks(iosEarly, andLate) {
		t.Fatalf("expected earlier started_at to win equal-priority & equal-quality tie-break")
	}
}

func TestPG17_CaptureSessions_ThreeLayerDedup(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("meetings.Migrate: %v", err)
	}

	// Seed spaces and second user in the same org.
	space1 := k.CreateSpace(t, "team-alpha", "Team Alpha")
	space2 := k.CreateSpace(t, "team-beta", "Team Beta")
	user2 := k.CreateUser(t, "teammate2", "teammate2@test.local", "Password123!", "member")
	orgID := k.Org.ID
	ownerID := k.Owner.User.ID
	space1ID := space1.ID
	space2ID := space2.ID
	user2ID := user2.User.ID

	svc := NewService(k.Pool, k.EventBus)
	base := time.Date(2026, 12, 25, 9, 0, 0, 0, time.UTC)
	fpMeetingA := "env32:v1:255,240,220,200,180,160,140,120,100,80,60,40,20,10,5,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0"
	fpMeetingASimilar := "env32:v1:250,235,218,195,178,158,138,118,98,78,58,38,22,12,6,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0"
	fpMeetingB := "env32:v1:0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,10,20,40,60,80,100,120,140,160,180,200,220,240,255,250,245"

	t.Run("L1_ExactDedup_SameSessionSeqAndSameOrgSpaceSHA256", func(t *testing.T) {
		s1, err := svc.CreateCaptureSession(ctx, CreateCaptureSessionInput{
			OrgID:         orgID,
			SpaceID:       space1ID,
			UserID:        ownerID,
			DeviceID:      "mac-desktop-01",
			SourceType:    CaptureSourceDesktopDualTrack,
			ChannelLayout: CaptureChannelDualTrackLR,
			StartedAt:     &base,
		})
		if err != nil {
			t.Fatalf("CreateCaptureSession s1: %v", err)
		}

		hash1 := sha256HexOf("segment-audio-chunk-0")
		vfs1 := uuid.NewString()
		seg1, err := svc.AddCaptureSegment(ctx, AddCaptureSegmentInput{
			OrgID:            orgID,
			SessionID:        s1.ID,
			SeqNo:            0,
			StartMS:          0,
			EndMS:            30000,
			SHA256:           hash1,
			AudioFingerprint: fpMeetingA,
			VFSFileID:        vfs1,
			SizeBytes:        48000,
		})
		if err != nil {
			t.Fatalf("AddCaptureSegment unique: %v", err)
		}
		if seg1.DedupStatus != SegmentDedupUnique || seg1.IsDuplicate || seg1.DuplicateOfSegmentID != "" {
			t.Fatalf("expected unique segment, got %+v", seg1)
		}

		// Retry exact same (session_id, seq_no) -> idempotent dup_exact pointing to seg1.ID.
		retry1, err := svc.AddCaptureSegment(ctx, AddCaptureSegmentInput{
			OrgID:            orgID,
			SessionID:        s1.ID,
			SeqNo:            0,
			StartMS:          0,
			EndMS:            30000,
			SHA256:           hash1,
			AudioFingerprint: fpMeetingA,
			VFSFileID:        vfs1,
			SizeBytes:        48000,
		})
		if err != nil {
			t.Fatalf("AddCaptureSegment retry: %v", err)
		}
		if retry1.DedupStatus != SegmentDedupExact || !retry1.IsDuplicate || retry1.DuplicateOfSegmentID != seg1.ID {
			t.Fatalf("expected idempotent dup_exact of %s, got %+v", seg1.ID, retry1)
		}

		// Different session in SAME (org_id, space_id) with identical sha256 -> dup_exact, vfs_file_id stripped.
		s2, err := svc.CreateCaptureSession(ctx, CreateCaptureSessionInput{
			OrgID:      orgID,
			SpaceID:    space1ID,
			UserID:     ownerID,
			DeviceID:   "iphone-01",
			SourceType: CaptureSourceMobileIOS,
			StartedAt:  &base,
		})
		if err != nil {
			t.Fatalf("CreateCaptureSession s2: %v", err)
		}
		dup2, err := svc.AddCaptureSegment(ctx, AddCaptureSegmentInput{
			OrgID:            orgID,
			SessionID:        s2.ID,
			SeqNo:            0,
			StartMS:          0,
			EndMS:            30000,
			SHA256:           hash1,
			AudioFingerprint: fpMeetingA,
			VFSFileID:        uuid.NewString(),
			SizeBytes:        48000,
		})
		if err != nil {
			t.Fatalf("AddCaptureSegment cross-session sha256 dup: %v", err)
		}
		if dup2.DedupStatus != SegmentDedupExact || dup2.DuplicateOfSegmentID != seg1.ID || dup2.VFSFileID != "" {
			t.Fatalf("expected dup_exact with empty vfs_file_id pointing to %s, got %+v", seg1.ID, dup2)
		}

		// Same sha256 in a DIFFERENT space -> unique (isolated by space_id).
		sOtherSpace, err := svc.CreateCaptureSession(ctx, CreateCaptureSessionInput{
			OrgID:      orgID,
			SpaceID:    space2ID,
			UserID:     ownerID,
			DeviceID:   "iphone-02",
			SourceType: CaptureSourceMobileIOS,
			StartedAt:  &base,
		})
		if err != nil {
			t.Fatalf("CreateCaptureSession other space: %v", err)
		}
		segOther, err := svc.AddCaptureSegment(ctx, AddCaptureSegmentInput{
			OrgID:     orgID,
			SessionID: sOtherSpace.ID,
			SeqNo:     0,
			StartMS:   0,
			EndMS:     30000,
			SHA256:    hash1,
		})
		if err != nil {
			t.Fatalf("AddCaptureSegment other space: %v", err)
		}
		if segOther.DedupStatus != SegmentDedupUnique {
			t.Fatalf("expected unique segment in different space, got %+v", segOther)
		}
	})

	t.Run("L2_CrossDevicePriorityAndSecondaryNoDuplicateEnqueue", func(t *testing.T) {
		tStart := base.Add(2 * time.Hour)
		tEnd := tStart.Add(30 * time.Minute)
		mobileStart := tStart.Add(30 * time.Second)
		mobileEnd := tEnd.Add(20 * time.Second)

		desktop, err := svc.CreateCaptureSession(ctx, CreateCaptureSessionInput{
			OrgID:      orgID,
			SpaceID:    space1ID,
			UserID:     ownerID,
			DeviceID:   "desktop-01",
			SourceType: CaptureSourceDesktopDualTrack,
			StartedAt:  &tStart,
			Title:      "Architecture Sync",
		})
		if err != nil {
			t.Fatalf("create desktop session: %v", err)
		}
		desktopAudioID := uuid.NewString()
		if _, err := svc.AddCaptureSegment(ctx, AddCaptureSegmentInput{
			OrgID:            orgID,
			SessionID:        desktop.ID,
			SeqNo:            0,
			StartMS:          0,
			EndMS:            30000,
			SHA256:           sha256HexOf("desktop-l2-audio"),
			AudioFingerprint: fpMeetingA,
			VFSFileID:        desktopAudioID,
		}); err != nil {
			t.Fatalf("add desktop segment: %v", err)
		}

		resDesktop, err := svc.FinalizeCaptureSession(ctx, FinalizeCaptureSessionInput{
			OrgID:       orgID,
			SessionID:   desktop.ID,
			ActorUserID: ownerID,
			EndedAt:     &tEnd,
		})
		if err != nil {
			t.Fatalf("finalize desktop: %v", err)
		}
		if !resDesktop.IsPrimary || resDesktop.Status != CaptureStatusFinalized || resDesktop.MeetingID == "" || resDesktop.DedupGroupID == "" {
			t.Fatalf("unexpected desktop finalize result: %+v", resDesktop)
		}
		if !resDesktop.TranscriptionEnqueued {
			t.Fatalf("expected primary desktop session with audio to enqueue transcription")
		}

		// Secondary mobile_ios finishes later -> merges into desktop's dedup_group_id, no duplicate meeting, no ASR enqueue.
		mobile, err := svc.CreateCaptureSession(ctx, CreateCaptureSessionInput{
			OrgID:      orgID,
			SpaceID:    space1ID,
			UserID:     ownerID,
			DeviceID:   "iphone-pro",
			SourceType: CaptureSourceMobileIOS,
			StartedAt:  &mobileStart,
		})
		if err != nil {
			t.Fatalf("create mobile session: %v", err)
		}
		if _, err := svc.AddCaptureSegment(ctx, AddCaptureSegmentInput{
			OrgID:            orgID,
			SessionID:        mobile.ID,
			SeqNo:            0,
			StartMS:          0,
			EndMS:            30000,
			SHA256:           sha256HexOf("mobile-l2-audio"),
			AudioFingerprint: fpMeetingASimilar,
			VFSFileID:        uuid.NewString(),
		}); err != nil {
			t.Fatalf("add mobile segment: %v", err)
		}

		resMobile, err := svc.FinalizeCaptureSession(ctx, FinalizeCaptureSessionInput{
			OrgID:       orgID,
			SessionID:   mobile.ID,
			ActorUserID: ownerID,
			EndedAt:     &mobileEnd,
		})
		if err != nil {
			t.Fatalf("finalize mobile: %v", err)
		}
		if resMobile.IsPrimary || resMobile.Status != CaptureStatusMerged {
			t.Fatalf("expected mobile to be secondary merged, got %+v", resMobile)
		}
		if resMobile.DedupGroupID != resDesktop.DedupGroupID || resMobile.PrimarySessionID != desktop.ID || resMobile.MeetingID != resDesktop.MeetingID {
			t.Fatalf("mobile did not join desktop group/meeting: mobile=%+v desktop=%+v", resMobile, resDesktop)
		}
		if resMobile.TranscriptionEnqueued {
			t.Fatalf("secondary track MUST NOT enqueue duplicate ASR transcription")
		}

		// Reverse order: low-priority webhook finalizes first, higher-priority usb_watch finalizes second -> usb_watch promoted to primary!
		tRevStart := base.Add(5 * time.Hour)
		tRevEnd := tRevStart.Add(20 * time.Minute)
		wh, _ := svc.CreateCaptureSession(ctx, CreateCaptureSessionInput{
			OrgID: orgID, SpaceID: space1ID, UserID: ownerID, DeviceID: "webhook-1", SourceType: CaptureSourceWebhook, StartedAt: &tRevStart,
		})
		resWH, err := svc.FinalizeCaptureSession(ctx, FinalizeCaptureSessionInput{
			OrgID: orgID, SessionID: wh.ID, ActorUserID: ownerID, EndedAt: &tRevEnd,
		})
		if err != nil || !resWH.IsPrimary {
			t.Fatalf("finalize webhook first: res=%+v err=%v", resWH, err)
		}
		watch, _ := svc.CreateCaptureSession(ctx, CreateCaptureSessionInput{
			OrgID: orgID, SpaceID: space1ID, UserID: ownerID, DeviceID: "watch-1", SourceType: CaptureSourceUSBWatch, StartedAt: &tRevStart,
		})
		resWatch, err := svc.FinalizeCaptureSession(ctx, FinalizeCaptureSessionInput{
			OrgID: orgID, SessionID: watch.ID, ActorUserID: ownerID, EndedAt: &tRevEnd,
		})
		if err != nil {
			t.Fatalf("finalize watch second: %v", err)
		}
		if !resWatch.IsPrimary || resWatch.DedupGroupID != resWH.DedupGroupID || resWatch.MeetingID != resWH.MeetingID {
			t.Fatalf("expected usb_watch to take over as primary reusing meeting: watch=%+v wh=%+v", resWatch, resWH)
		}
		whReloaded, err := svc.GetCaptureSession(ctx, wh.ID)
		if err != nil || whReloaded.Status != CaptureStatusMerged || whReloaded.PrimarySessionID != watch.ID {
			t.Fatalf("expected webhook to be demoted to merged pointing to watch, got %+v err=%v", whReloaded, err)
		}
	})

	t.Run("L3_FingerprintGuards_DiffUserAndSameUserSplit", func(t *testing.T) {
		tStart := base.Add(8 * time.Hour)
		tEnd := tStart.Add(25 * time.Minute)

		// User 1 records meeting A in space2.
		u1, _ := svc.CreateCaptureSession(ctx, CreateCaptureSessionInput{
			OrgID: orgID, SpaceID: space2ID, UserID: ownerID, DeviceID: "u1-desktop", SourceType: CaptureSourceDesktopDualTrack, StartedAt: &tStart,
		})
		resU1, err := svc.FinalizeCaptureSession(ctx, FinalizeCaptureSessionInput{
			OrgID: orgID, SessionID: u1.ID, ActorUserID: ownerID, EndedAt: &tEnd, AudioFingerprint: fpMeetingA,
		})
		if err != nil || !resU1.IsPrimary {
			t.Fatalf("finalize u1: %+v %v", resU1, err)
		}

		// User 2 records DIFFERENT meeting B concurrently in same space (cosine ~ 0.0 < 0.85) -> MUST NOT merge!
		u2Diff, _ := svc.CreateCaptureSession(ctx, CreateCaptureSessionInput{
			OrgID: orgID, SpaceID: space2ID, UserID: user2ID, DeviceID: "u2-android", SourceType: CaptureSourceMobileAndroid, StartedAt: &tStart,
		})
		resU2Diff, err := svc.FinalizeCaptureSession(ctx, FinalizeCaptureSessionInput{
			OrgID: orgID, SessionID: u2Diff.ID, ActorUserID: user2ID, EndedAt: &tEnd, AudioFingerprint: fpMeetingB,
		})
		if err != nil {
			t.Fatalf("finalize u2Diff: %v", err)
		}
		if !resU2Diff.IsPrimary || resU2Diff.DedupGroupID == resU1.DedupGroupID || resU2Diff.MeetingID == resU1.MeetingID {
			t.Fatalf("different users with low fingerprint similarity MUST NOT merge: u1=%+v u2=%+v", resU1, resU2Diff)
		}
		if resU2Diff.DedupDecision != DedupDecisionKeptSeparateLowSim {
			t.Fatalf("expected kept_separate_low_similarity, got %q", resU2Diff.DedupDecision)
		}

		// User 2 records SAME meeting A concurrently in same space (cosine >= 0.85) -> MUST merge into u1!
		u2Same, _ := svc.CreateCaptureSession(ctx, CreateCaptureSessionInput{
			OrgID: orgID, SpaceID: space2ID, UserID: user2ID, DeviceID: "u2-ios", SourceType: CaptureSourceMobileIOS, StartedAt: &tStart,
		})
		resU2Same, err := svc.FinalizeCaptureSession(ctx, FinalizeCaptureSessionInput{
			OrgID: orgID, SessionID: u2Same.ID, ActorUserID: user2ID, EndedAt: &tEnd, AudioFingerprint: fpMeetingASimilar,
		})
		if err != nil {
			t.Fatalf("finalize u2Same: %v", err)
		}
		if resU2Same.IsPrimary || resU2Same.Status != CaptureStatusMerged || resU2Same.DedupGroupID != resU1.DedupGroupID || resU2Same.PrimarySessionID != u1.ID {
			t.Fatalf("different users with cosine >= 0.85 MUST merge into desktop primary: u2Same=%+v u1=%+v", resU2Same, resU1)
		}

		// Same user overlapping session with BOTH fingerprints present and cosine < 0.35 -> MUST NOT force merge!
		tSameStart := base.Add(11 * time.Hour)
		tSameEnd := tSameStart.Add(20 * time.Minute)
		su1, _ := svc.CreateCaptureSession(ctx, CreateCaptureSessionInput{
			OrgID: orgID, SpaceID: space2ID, UserID: ownerID, DeviceID: "su-dev-1", SourceType: CaptureSourceMobileIOS, StartedAt: &tSameStart,
		})
		resSU1, err := svc.FinalizeCaptureSession(ctx, FinalizeCaptureSessionInput{
			OrgID: orgID, SessionID: su1.ID, ActorUserID: ownerID, EndedAt: &tSameEnd, AudioFingerprint: fpMeetingA,
		})
		if err != nil {
			t.Fatalf("finalize su1: %v", err)
		}
		su2, _ := svc.CreateCaptureSession(ctx, CreateCaptureSessionInput{
			OrgID: orgID, SpaceID: space2ID, UserID: ownerID, DeviceID: "su-dev-2", SourceType: CaptureSourceOmiBLE, StartedAt: &tSameStart,
		})
		resSU2, err := svc.FinalizeCaptureSession(ctx, FinalizeCaptureSessionInput{
			OrgID: orgID, SessionID: su2.ID, ActorUserID: ownerID, EndedAt: &tSameEnd, AudioFingerprint: fpMeetingB,
		})
		if err != nil {
			t.Fatalf("finalize su2: %v", err)
		}
		if !resSU2.IsPrimary || resSU2.DedupGroupID == resSU1.DedupGroupID || resSU2.DedupDecision != DedupDecisionKeptSeparateLowSim {
			t.Fatalf("same user overlapping sessions with cosine < 0.35 MUST NOT force merge: su1=%+v su2=%+v", resSU1, resSU2)
		}
	})
}

func TestPG17_PromoteMeeting_StripRedactVoiceprintPolicyAndAudit(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()
	if err := Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("meetings.Migrate: %v", err)
	}

	orgID := k.Org.ID
	ownerID := k.Owner.User.ID
	personalSpace := k.CreateSpace(t, "personal-owner", "Personal Owner")
	teamSpace := k.CreateSpace(t, "team-shared", "Team Shared")
	personalSpaceID := personalSpace.ID
	teamSpaceID := teamSpace.ID

	audit := &recordingAudit{}
	svc := NewService(k.Pool, k.EventBus, WithAuditRecorder(audit))

	audioFileID := uuid.NewString()
	src, err := svc.IngestTranscript(ctx, IngestInput{
		OrgID:            orgID,
		SpaceID:          personalSpaceID,
		SpaceSlug:        "personal-owner",
		Title:            "Q4 Private Sync",
		Source:           SourceAudioIngest,
		AudioFileID:      audioFileID,
		AudioFilename:    "private-call.wav",
		AudioMimeType:    "audio/wav",
		AudioSizeBytes:   20480,
		TranscriptRaw:    "[00:00:05] Alice Lin: Let's ship the release on Friday.\n[00:00:18] Bob Wu: Action: Bob Wu will verify deployment notes.",
		Format:           FormatPlain,
		UserNotesMD:      "- Confirm plan with Alice Lin and Bob Wu",
		ConsentAck:       true,
		CreatedBy:        ownerID,
		IsPersonalDevice: true,
	})
	if err != nil {
		t.Fatalf("IngestTranscript: %v", err)
	}

	// Populate raw_segments_json, speaker_matches_json, speaker_centroids_json on source meeting.
	if _, err := k.Pool.Exec(ctx, `
		UPDATE meetings
		SET raw_segments_json = '[{"speaker_id":"spk_0","speaker":"Alice Lin","start_ms":5000,"end_ms":12000,"text":"Let us ship"}]'::jsonb,
		    speaker_centroids_json = '{"spk_0":[0.5,0.5,0.5,0.5]}'::jsonb,
		    speaker_matches_json = '{"spk_0":{"status":"confirmed","matched":true,"name":"Alice Lin"}}'::jsonb
		WHERE id = $1::uuid
	`, src.ID); err != nil {
		t.Fatalf("seed raw/speaker json on src meeting: %v", err)
	}

	// 1. Same-space promotion MUST be rejected.
	if _, err := svc.PromoteMeeting(ctx, PromoteMeetingInput{
		OrgID:           orgID,
		SourceMeetingID: src.ID,
		TargetSpaceID:   personalSpaceID,
		PromotedBy:      ownerID,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput promoting to same space, got %v", err)
	}

	// 2. Promote with strip_raw_audio=true, redact_speakers=true, include_voiceprint_matches=true while policy=disabled.
	promoted1, err := svc.PromoteMeeting(ctx, PromoteMeetingInput{
		OrgID:                    orgID,
		SourceMeetingID:          src.ID,
		TargetSpaceID:            teamSpaceID,
		StripRawAudio:            true,
		RedactSpeakers:           true,
		IncludeVoiceprintMatches: true,
		Note:                     "Sharing sanitized summary with team",
		PromotedBy:               ownerID,
	})
	if err != nil {
		t.Fatalf("PromoteMeeting sanitized: %v", err)
	}
	if promoted1.ID == src.ID || promoted1.SpaceID != teamSpaceID {
		t.Fatalf("expected new meeting in target space %s, got id=%s space=%s", teamSpaceID, promoted1.ID, promoted1.SpaceID)
	}
	if promoted1.PromotedFromMeetingID != src.ID || promoted1.PromotedBy != ownerID || promoted1.PromotedAt == nil {
		t.Fatalf("missing promotion provenance: %+v", promoted1)
	}
	if promoted1.AudioFileID != "" || promoted1.AudioURL != "" || len(promoted1.RawSegments) != 0 {
		t.Fatalf("strip_raw_audio failed: audio_id=%q url=%q raw_segs=%d", promoted1.AudioFileID, promoted1.AudioURL, len(promoted1.RawSegments))
	}
	if strings.Contains(promoted1.TranscriptMD, "Alice Lin") || strings.Contains(promoted1.TranscriptMD, "Bob Wu") ||
		strings.Contains(promoted1.UserNotesMD, "Alice Lin") || strings.Contains(promoted1.UserNotesMD, "Bob Wu") {
		t.Fatalf("redact_speakers leaked real name: transcript=%q notes=%q", promoted1.TranscriptMD, promoted1.UserNotesMD)
	}
	if !strings.Contains(promoted1.TranscriptMD, "Speaker 1") || !strings.Contains(promoted1.TranscriptMD, "Speaker 2") {
		t.Fatalf("expected Speaker 1 and Speaker 2 in redacted transcript: %q", promoted1.TranscriptMD)
	}
	if len(promoted1.SpeakerMatches) != 0 || len(promoted1.SpeakerCentroids) != 0 {
		t.Fatalf("expected voiceprint matches/centroids stripped under disabled policy + redact_speakers, got matches=%+v centroids=%+v", promoted1.SpeakerMatches, promoted1.SpeakerCentroids)
	}
	if !audit.hasAction(AuditActionMeetingPromoted) {
		t.Fatalf("expected audit_logs action %q to be recorded", AuditActionMeetingPromoted)
	}

	// 3. Even with redact_speakers=false and include_voiceprint_matches=true, disabled policy MUST clear voiceprints.
	promotedDisabledVP, err := svc.PromoteMeeting(ctx, PromoteMeetingInput{
		OrgID:                    orgID,
		SourceMeetingID:          src.ID,
		TargetSpaceID:            teamSpaceID,
		StripRawAudio:            false,
		RedactSpeakers:           false,
		IncludeVoiceprintMatches: true,
		PromotedBy:               ownerID,
	})
	if err != nil {
		t.Fatalf("PromoteMeeting under disabled policy: %v", err)
	}
	if promotedDisabledVP.AudioFileID != audioFileID || len(promotedDisabledVP.RawSegments) != 1 {
		t.Fatalf("expected raw audio & raw_segments preserved when strip_raw_audio=false")
	}
	if len(promotedDisabledVP.SpeakerMatches) != 0 || len(promotedDisabledVP.SpeakerCentroids) != 0 {
		t.Fatalf("disabled voiceprint_policy MUST clear speaker_matches/centroids even when include_voiceprint_matches=true")
	}

	// 4. Enable org_opt_in: include_voiceprint_matches=false clears them; include_voiceprint_matches=true preserves them.
	if _, err := svc.SetVoiceprintPolicy(ctx, orgID, VoiceprintPolicyOrgOptIn, ownerID); err != nil {
		t.Fatalf("SetVoiceprintPolicy org_opt_in: %v", err)
	}
	promotedOptOut, err := svc.PromoteMeeting(ctx, PromoteMeetingInput{
		OrgID:                    orgID,
		SourceMeetingID:          src.ID,
		TargetSpaceID:            teamSpaceID,
		IncludeVoiceprintMatches: false,
		PromotedBy:               ownerID,
	})
	if err != nil {
		t.Fatalf("PromoteMeeting org_opt_in include=false: %v", err)
	}
	if len(promotedOptOut.SpeakerMatches) != 0 || len(promotedOptOut.SpeakerCentroids) != 0 {
		t.Fatalf("include_voiceprint_matches=false MUST clear speaker_matches/centroids")
	}

	promotedOptIn, err := svc.PromoteMeeting(ctx, PromoteMeetingInput{
		OrgID:                    orgID,
		SourceMeetingID:          src.ID,
		TargetSpaceID:            teamSpaceID,
		IncludeVoiceprintMatches: true,
		PromotedBy:               ownerID,
	})
	if err != nil {
		t.Fatalf("PromoteMeeting org_opt_in include=true: %v", err)
	}
	if len(promotedOptIn.SpeakerMatches) != 1 || len(promotedOptIn.SpeakerCentroids) != 1 {
		t.Fatalf("expected speaker_matches & speaker_centroids preserved when org_opt_in + include_voiceprint_matches=true, got matches=%+v centroids=%+v", promotedOptIn.SpeakerMatches, promotedOptIn.SpeakerCentroids)
	}
}
