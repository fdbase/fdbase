package meetings

import (
	"context"
	"errors"
	"testing"

	"github.com/google/uuid"

	"github.com/fdbase/fdbase/server/internal/testkernel"
)

func TestIsValidSource_ExtendedSources(t *testing.T) {
	valid := []string{
		SourceDesktopDualTrack,
		SourceUpload,
		SourceIMImport,
		SourceAudioIngest,
		SourceTencentMeeting,
		SourceExternalSync,
	}
	for _, src := range valid {
		if !isValidSource(src) {
			t.Errorf("expected isValidSource(%q) = true, got false", src)
		}
	}

	invalid := []string{
		"",
		"bogus",
		"TENCENT_MEETING",
		"tencent-meeting",
		"zoom",
		"external",
	}
	for _, src := range invalid {
		if isValidSource(src) {
			t.Errorf("expected isValidSource(%q) = false, got true", src)
		}
	}
}

func TestIngestTranscript_ExtendedSourcesPreserveComplianceGuardrails(t *testing.T) {
	ctx := context.Background()
	svc := NewService(nil, nil, nil)
	spaceID := uuid.NewString()

	// 1. Extended sources MUST still enforce consent_ack (PIPL guardrail).
	for _, src := range []string{SourceTencentMeeting, SourceExternalSync} {
		_, err := svc.IngestTranscript(ctx, IngestInput{
			SpaceID:       spaceID,
			Title:         "No Consent " + src,
			Source:        src,
			ConsentAck:    false,
			TranscriptRaw: "Alice: Hello",
		})
		if !errors.Is(err, ErrConsentRequired) {
			t.Fatalf("source=%s without consent_ack: got err=%v, want ErrConsentRequired", src, err)
		}

		// 2. Extended sources MUST still reject cross-meeting voiceprint when disabled.
		_, err = svc.IngestTranscript(ctx, IngestInput{
			SpaceID:                      spaceID,
			Title:                        "Voiceprint Blocked " + src,
			Source:                       src,
			ConsentAck:                   true,
			EnableCrossMeetingVoiceprint: true,
			TranscriptRaw:                "Alice: Hello",
		})
		if !errors.Is(err, ErrVoiceprintForbidden) {
			t.Fatalf("source=%s with cross-meeting voiceprint: got err=%v, want ErrVoiceprintForbidden", src, err)
		}

		// 3. Extended sources MUST still reject invalid consent_mode and retention_policy.
		_, err = svc.IngestTranscript(ctx, IngestInput{
			SpaceID:       spaceID,
			Title:         "Bad Consent Mode " + src,
			Source:        src,
			ConsentAck:    true,
			ConsentMode:   "silent_stealth",
			TranscriptRaw: "Alice: Hello",
		})
		if !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("source=%s invalid consent_mode: got err=%v, want ErrInvalidInput", src, err)
		}

		_, err = svc.IngestTranscript(ctx, IngestInput{
			SpaceID:         spaceID,
			Title:           "Bad Retention " + src,
			Source:          src,
			ConsentAck:      true,
			RetentionPolicy: "forever_unbounded",
			TranscriptRaw:   "Alice: Hello",
		})
		if !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("source=%s invalid retention_policy: got err=%v, want ErrInvalidInput", src, err)
		}
	}

	// 4. Invalid source still fails cleanly.
	_, err := svc.IngestTranscript(ctx, IngestInput{
		SpaceID:       spaceID,
		Title:         "Invalid Source",
		Source:        "unknown_provider",
		ConsentAck:    true,
		TranscriptRaw: "Alice: Hello",
	})
	if !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid source: got err=%v, want ErrInvalidInput", err)
	}
}

func TestIngestTranscript_ExtendedSourcesPersistInPG(t *testing.T) {
	ctx := context.Background()
	tk := testkernel.NewTestKernel(t)
	if err := Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("meetings.Migrate: %v", err)
	}
	sp := tk.CreateSpace(t, "wemeet-src-space", "WeMeet Source Space")
	svc := NewService(tk.Pool, nil)

	for _, src := range []string{SourceTencentMeeting, SourceExternalSync} {
		m, err := svc.IngestTranscript(ctx, IngestInput{
			OrgID:           tk.Org.ID,
			SpaceID:         sp.ID,
			SpaceSlug:       sp.Slug,
			Title:           "Synced Meeting (" + src + ")",
			Source:          src,
			Format:          FormatJSON,
			ConsentAck:      true,
			ConsentMode:     ConsentAnnouncedNotice,
			RetentionPolicy: RetentionKeep,
			TranscriptRaw:   `{"title":"Synced Meeting","duration_ms":12000,"segments":[{"start_ms":1000,"end_ms":4000,"speaker_name":"Alice","text":"Let us review the Q4 roadmap."}]}`,
		})
		if err != nil {
			t.Fatalf("IngestTranscript(%s): %v", src, err)
		}
		if m.Source != src {
			t.Fatalf("persisted source = %q, want %q", m.Source, src)
		}
	}
}
