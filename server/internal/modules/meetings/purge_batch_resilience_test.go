package meetings

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestPG17_PurgeExpiredRaw_SingleAudioFailureContinuesAndBatches(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	// Seed 5 space_files to serve as audio_file_id across multiple purge batches.
	audioIDs := make([]string, 5)
	for i := range audioIDs {
		if err := fx.pool.QueryRow(ctx, `
			INSERT INTO space_files (space_id, rel_path, size_bytes, mime_type, sha256)
			VALUES ($1::uuid, $2, 1024, 'audio/opus', $3)
			RETURNING id::text
		`, fx.teamSpaceID, fmt.Sprintf("recordings/batch-call-%d.opus", i), fmt.Sprintf("sha-%d", i)).Scan(&audioIDs[i]); err != nil {
			t.Fatalf("seed space_file %d: %v", i, err)
		}
	}

	var failSecond atomic.Bool
	failSecond.Store(true)
	errBadBlob := errors.New("object storage transient 503 on audio #2")

	svc := NewService(fx.pool, nil, WithAudioDeleter(func(_ context.Context, _ string, fileID string) error {
		if failSecond.Load() && fileID == audioIDs[1] {
			return errBadBlob
		}
		return nil
	}))
	// Force small batch size (2) so 5 expired meetings exercise multi-batch keyset pagination.
	svc.SetPurgeBatchLimit(2)

	t0 := time.Date(2026, 9, 1, 8, 0, 0, 0, time.UTC)
	meetingIDs := make([]string, 5)
	for i := 0; i < 5; i++ {
		ingestedAt := t0.Add(time.Duration(i) * time.Minute)
		mtg, err := svc.IngestTranscript(ctx, IngestInput{
			SpaceID:          fx.teamSpaceID,
			Title:            fmt.Sprintf("Batch Purge Meeting %d", i),
			Source:           SourceDesktopDualTrack,
			AudioFileID:      audioIDs[i],
			TranscriptMDPath: fmt.Sprintf("meetings/team/m-%d/transcript.md", i),
			TranscriptRaw:    fmt.Sprintf("1\n00:00:01,000 --> 00:00:05,000\nHost: Secret verbatim %d\n", i),
			Format:           FormatSRT,
			UserNotesMD:      fmt.Sprintf("- Preserved note %d", i),
			ConsentAck:       true,
			RetentionPolicy:  RetentionBurn24h,
			Now:              &ingestedAt,
		})
		if err != nil {
			t.Fatalf("IngestTranscript %d: %v", i, err)
		}
		meetingIDs[i] = mtg.ID
	}

	// Pass 1: audio #2 fails deletion -> MUST NOT abort purging meetings #1, #3, #4, #5!
	purgeAt := t0.Add(26 * time.Hour)
	res1, err1 := svc.PurgeExpiredRaw(ctx, purgeAt)
	if err1 == nil || !errors.Is(err1, errBadBlob) {
		t.Fatalf("expected joined error wrapping errBadBlob, got err=%v", err1)
	}
	if res1 == nil {
		t.Fatalf("expected partial PurgeResult alongside aggregated error, got nil")
	}
	if res1.PurgedCount != 4 || res1.AudioFilesDeleted != 4 {
		t.Fatalf("expected 4 remaining meetings purged despite 1 audio failure, got %+v", res1)
	}

	for i, id := range meetingIDs {
		m, err := svc.GetMeeting(ctx, id)
		if err != nil {
			t.Fatalf("GetMeeting(%d): %v", i, err)
		}
		if i == 1 {
			if m.RawPurgedAt != nil {
				t.Fatalf("meeting #2 whose audio delete failed should remain unpurged for retry")
			}
			continue
		}
		if m.RawPurgedAt == nil || m.TranscriptMD != "" || m.AudioFileID != "" {
			t.Fatalf("meeting #%d should have been purged: purgedAt=%v transcript=%q audio=%q", i, m.RawPurgedAt, m.TranscriptMD, m.AudioFileID)
		}
		if !strings.Contains(m.UserNotesMD, fmt.Sprintf("Preserved note %d", i)) {
			t.Fatalf("meeting #%d lost preserved user notes: %q", i, m.UserNotesMD)
		}
	}

	// Pass 2: transient fault clears -> meeting #2 is cleanly retried and purged!
	failSecond.Store(false)
	res2, err2 := svc.PurgeExpiredRaw(ctx, purgeAt.Add(time.Minute))
	if err2 != nil {
		t.Fatalf("Pass 2 PurgeExpiredRaw unexpected error: %v", err2)
	}
	if res2.PurgedCount != 1 || res2.AudioFilesDeleted != 1 || len(res2.PurgedMeetingIDs) != 1 || res2.PurgedMeetingIDs[0] != meetingIDs[1] {
		t.Fatalf("expected Pass 2 to purge only meeting #2 (%s), got %+v", meetingIDs[1], res2)
	}
}
