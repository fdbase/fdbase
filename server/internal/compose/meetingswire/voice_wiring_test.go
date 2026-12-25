package meetingswire

import (
	"context"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	apikb "github.com/fdbase/fdbase/server/internal/api/kb"
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/internal/modules/calendar"
	"github.com/fdbase/fdbase/server/internal/modules/kb"
	"github.com/fdbase/fdbase/server/internal/modules/meetings"
	"github.com/fdbase/fdbase/server/internal/testkernel"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestScopedFileTicketIssuer_LiveSpaceACLReverifyAndStreamEndToEnd(t *testing.T) {
	kbHandler := &apikb.Handler{}
	k := testkernel.NewTestKernel(t, testkernel.WithExtraRegistrars(kbHandler))
	ctx := context.Background()

	if err := kb.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	vfs, err := kb.NewVFSService(kb.VFSConfig{
		DataDir:   k.DataDir,
		Pool:      k.Pool,
		EventBus:  k.EventBus,
		BlobStore: k.BlobStore,
		DiskStatFn: func(p string) (kb.DiskWatermark, error) {
			return kb.DiskWatermark{Path: p, TotalBytes: 1000, UsedBytes: 200, AvailBytes: 800, UsedPercent: 20.0}, nil
		},
	})
	if err != nil {
		t.Fatalf("kb.NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })

	kbHandler.Auth = k.Auth
	kbHandler.Store = k.Store
	kbHandler.Vault = k.Vault
	kbHandler.KBVFS = vfs

	space := k.CreateSpace(t, "voice-acl-space", "Voice ACL Space")
	alice := k.CreateUser(t, "alice_voice", "alice_voice@test.local", "VoicePass!2026", "member")
	k.GrantSpaceAccess(t, space.Slug, alice.User.ID, "read")

	audioPayload := []byte("OggS-test-meeting-audio-stream-bytes")
	sf, err := vfs.WriteFile(ctx, space.Slug, ".meetings/s1/audio/call.ogg", audioPayload, "audio/ogg", k.Owner.User.ID)
	if err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	issuer := BuildScopedFileTicketIssuer(ScopedFileTicketDeps{
		Auth:  k.Auth,
		Store: k.Store,
		VFS:   vfs,
		Vault: k.Vault,
	})
	if issuer == nil {
		t.Fatal("expected non-nil ScopedFileTicketIssuer")
	}

	// 1. Authorized member gets a valid fdft_v1 ticket that streams directly from GET /api/v1/ext/vfs-stream/{ticket}!
	ticket, err := issuer.IssueScopedFileTicket(ctx, contracts.ScopedFileTicketRequest{
		OrgID:      k.Org.ID,
		SpaceID:    space.ID,
		SpaceSlug:  space.Slug,
		FileID:     sf.ID,
		PluginID:   "ext-local-asr",
		UserID:     alice.User.ID,
		UserRole:   alice.User.Role,
		Mode:       "read",
		TTLSeconds: 120,
	})
	if err != nil {
		t.Fatalf("IssueScopedFileTicket for authorized user failed: %v", err)
	}
	resp, body := k.DoRequest(t, http.MethodGet, ticket.StreamURL, nil, "", nil, nil)
	if resp.StatusCode != http.StatusOK || string(body) != string(audioPayload) {
		t.Fatalf("GET %s failed: status=%d body=%q", ticket.StreamURL, resp.StatusCode, string(body))
	}

	// 2. Revoke alice's space access -> retry re-verification MUST reject ticket issuance!
	if err := k.Auth.DeleteSpaceGrant(ctx, k.Owner.User, space.ID, "user", alice.User.ID); err != nil {
		t.Fatalf("DeleteSpaceGrant: %v", err)
	}
	if _, err := issuer.IssueScopedFileTicket(ctx, contracts.ScopedFileTicketRequest{
		OrgID:     k.Org.ID,
		SpaceID:   space.ID,
		SpaceSlug: space.Slug,
		FileID:    sf.ID,
		PluginID:  "ext-local-asr",
		UserID:    alice.User.ID,
		UserRole:  alice.User.Role,
		Mode:      "read",
	}); err == nil {
		t.Fatalf("expected IssueScopedFileTicket to fail after Space ACL revocation")
	}
}

func TestCalendarPriorProviderAndWireASRPluginClient(t *testing.T) {
	k := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := calendar.Migrate(ctx, k.Pool); err != nil {
		t.Fatalf("calendar.Migrate: %v", err)
	}
	calSvc := calendar.NewService(k.Pool, k.EventBus)
	space := k.CreateSpace(t, "cal-voice-prior", "Cal Voice Prior")

	cal, err := calSvc.CreateCalendar(ctx, calendar.CreateCalendarInput{
		OrgID:    k.Org.ID,
		SpaceID:  space.ID,
		OwnerID:  k.Owner.User.ID,
		Name:     "Team Syncs",
		Timezone: "UTC",
	})
	if err != nil {
		t.Fatalf("CreateCalendar: %v", err)
	}
	now := time.Now().UTC().Truncate(time.Minute)
	if _, err := calSvc.CreateEvent(ctx, calendar.CreateEventInput{
		OrgID:      k.Org.ID,
		SpaceID:    space.ID,
		CalendarID: cal.ID,
		Title:      "Architecture Review",
		Start:      now.Add(-5 * time.Minute).Format(time.RFC3339),
		End:        now.Add(55 * time.Minute).Format(time.RFC3339),
		StartTZ:    "UTC",
		EndTZ:      "UTC",
		Attendees: []calendar.Attendee{
			{Name: "Alice Zhang", Email: "alice@example.com", Role: "required"},
		},
		CreatedBy: k.Owner.User.ID,
	}); err != nil {
		t.Fatalf("CreateEvent: %v", err)
	}

	priorProv := BuildCalendarPriorProvider(calSvc)
	prior, err := priorProv.FindMeetingPrior(ctx, k.Org.ID, space.ID, now, 30*time.Minute)
	if err != nil || prior == nil || prior.Title != "Architecture Review" || len(prior.Attendees) != 1 || prior.Attendees[0].DisplayName != "Alice Zhang" {
		t.Fatalf("unexpected calendar prior: %+v err=%v", prior, err)
	}

	// Register mock ext-local-asr tools on Cordis Container ToolRegistry and invoke via BuildWireASRPluginClient.
	for _, toolName := range []string{meetings.ASRToolTranscribe, meetings.ASRToolReprocess, meetings.ASRToolExtractVoiceprint, meetings.ASRToolEvolveDiff} {
		name := toolName
		_, err := k.Container.Tools().Register("ext-local-asr", extsdk.ToolSpec{
			Name:        name,
			Description: "mock " + name,
			PluginSlug:  "ext-local-asr",
		}, func(_ context.Context, req extsdk.ToolInvocation) (*extsdk.ToolResult, error) {
			var out any
			switch req.ToolName {
			case meetings.ASRToolTranscribe:
				out = meetings.ASRPluginTranscribeResult{
					Text:        "hello wire",
					DurationSec: 4.0,
					Segments:    []meetings.ASRPluginSegment{{SpeakerID: "SPEAKER_00", StartMS: 0, EndMS: 4000, Text: "hello wire"}},
				}
			case meetings.ASRToolReprocess:
				out = meetings.ASRPluginReprocessResult{
					Text:     "Alice: hello wire",
					Segments: []meetings.ASRPluginSegment{{SpeakerID: "SPEAKER_00", Speaker: "Alice", StartMS: 0, EndMS: 4000, Text: "hello wire"}},
				}
			case meetings.ASRToolExtractVoiceprint:
				out = meetings.ASRPluginExtractVoiceprintResult{
					Embedding192D:    make([]float32, 192),
					EmbeddingModelID: meetings.DefaultEmbeddingModelID,
					QualityScore:     0.95,
				}
			case meetings.ASRToolEvolveDiff:
				out = meetings.ASRPluginEvolveDiffResult{
					Count:          1,
					DiffCandidates: []meetings.ASRPluginDiffCandidate{{Wrong: "a", Right: "b", Occurrences: 1}},
				}
			}
			raw, _ := json.Marshal(out)
			return &extsdk.ToolResult{Data: raw}, nil
		})
		if err != nil {
			t.Fatalf("Register tool %s: %v", name, err)
		}
	}

	wireClient := BuildWireASRPluginClient(k.Container, nil)
	if slug, ok := wireClient.Available(ctx); !ok || slug != "ext-local-asr" {
		t.Fatalf("expected ext-local-asr available, got slug=%q ok=%v", slug, ok)
	}
	if res, err := wireClient.Transcribe(ctx, meetings.ASRPluginTranscribeRequest{AudioTicketURL: "/api/v1/ext/vfs-stream/t"}); err != nil || res.Text != "hello wire" {
		t.Fatalf("wire Transcribe failed: %+v err=%v", res, err)
	}
	if res, err := wireClient.Reprocess(ctx, meetings.ASRPluginReprocessRequest{}); err != nil || res.Text != "Alice: hello wire" {
		t.Fatalf("wire Reprocess failed: %+v err=%v", res, err)
	}
	if res, err := wireClient.ExtractVoiceprint(ctx, meetings.ASRPluginExtractVoiceprintRequest{AudioTicketURL: "/api/v1/ext/vfs-stream/t"}); err != nil || len(res.Embedding192D) != 192 {
		t.Fatalf("wire ExtractVoiceprint failed: %+v err=%v", res, err)
	}
	if res, err := wireClient.EvolveDiff(ctx, meetings.ASRPluginEvolveDiffRequest{RawText: "a", EditedText: "b"}); err != nil || res.Count != 1 {
		t.Fatalf("wire EvolveDiff failed: %+v err=%v", res, err)
	}
}
