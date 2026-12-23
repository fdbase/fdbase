package meetings

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/ragpgvector"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
)

func TestOpenAICompatibleASRClientConfigAndParsing(t *testing.T) {
	t.Run("endpoint normalization and SSRF metadata guard", func(t *testing.T) {
		badURLs := []string{
			"",
			"file:///tmp/audio.mp3",
			"http://169.254.169.254/latest/meta-data",
			"http://metadata.google.internal/v1",
			"http://100.100.100.200/latest",
			"http://user:pass@api.openai.com",
		}
		for _, u := range badURLs {
			if _, err := NewOpenAICompatibleASRClient(ASRConfig{BaseURL: u}); !errors.Is(err, ErrUnsafeASRURL) {
				t.Fatalf("expected ErrUnsafeASRURL for %q, got %v", u, err)
			}
		}

		c1, err := NewOpenAICompatibleASRClient(ASRConfig{BaseURL: "https://api.openai.com"})
		if err != nil || c1.Endpoint() != "https://api.openai.com/v1/audio/transcriptions" || c1.Model() != DefaultASRModel {
			t.Fatalf("unexpected c1: endpoint=%q model=%q err=%v", c1.Endpoint(), c1.Model(), err)
		}
		c2, err := NewOpenAICompatibleASRClient(ASRConfig{BaseURL: "http://127.0.0.1:8000/v1/", Model: "whisper-large-v3"})
		if err != nil || c2.Endpoint() != "http://127.0.0.1:8000/v1/audio/transcriptions" || c2.Model() != "whisper-large-v3" {
			t.Fatalf("unexpected c2: endpoint=%q model=%q err=%v", c2.Endpoint(), c2.Model(), err)
		}
		c3, err := NewOpenAICompatibleASRClient(ASRConfig{BaseURL: "http://127.0.0.1:8000/v1/audio/transcriptions"})
		if err != nil || c3.Endpoint() != "http://127.0.0.1:8000/v1/audio/transcriptions" {
			t.Fatalf("unexpected c3: endpoint=%q err=%v", c3.Endpoint(), err)
		}
	})

	t.Run("whisper verbose_json multipart request and segment conversion", func(t *testing.T) {
		var gotPath, gotAuth, gotModel, gotRespFmt, gotLang, gotFilename string
		var gotAudio []byte

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			gotPath = r.URL.Path
			gotAuth = r.Header.Get("Authorization")
			if err := r.ParseMultipartForm(16 << 20); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			gotModel = r.FormValue("model")
			gotRespFmt = r.FormValue("response_format")
			gotLang = r.FormValue("language")

			f, hdr, err := r.FormFile("file")
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			defer f.Close()
			gotFilename = hdr.Filename
			gotAudio, _ = io.ReadAll(f)

			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"task":     "transcribe",
				"language": "zh",
				"duration": 84.6,
				"text":     "我们确认第三季度欧洲线 FOB 报价维持 420 美元。请李明周五前把合同发给慕尼黑客户。",
				"segments": []map[string]any{
					{
						"id":      0,
						"start":   5.2,
						"end":     18.7,
						"speaker": "Alice",
						"text":    "我们确认第三季度欧洲线 FOB 报价维持 420 美元。",
					},
					{
						"id":      1,
						"start":   72.4,
						"end":     84.6,
						"speaker": "Bob",
						"text":    "请李明周五前把合同发给慕尼黑客户。",
					},
				},
			})
		}))
		defer srv.Close()

		client, err := NewOpenAICompatibleASRClient(ASRConfig{
			BaseURL:  srv.URL,
			APIKey:   "sk-whisper-test",
			Model:    "whisper-1",
			Language: "zh",
			Timeout:  5 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewOpenAICompatibleASRClient: %v", err)
		}

		res, err := client.Transcribe(context.Background(), TranscribeRequest{
			Filename: "q3-review.m4a",
			MimeType: "audio/mp4",
			Audio:    []byte("FAKE_M4A_AUDIO_STREAM_BYTES"),
		})
		if err != nil {
			t.Fatalf("Transcribe: %v", err)
		}
		if gotPath != "/v1/audio/transcriptions" || gotAuth != "Bearer sk-whisper-test" ||
			gotModel != "whisper-1" || gotRespFmt != "verbose_json" || gotLang != "zh" || gotFilename != "q3-review.m4a" {
			t.Fatalf("unexpected request: path=%q auth=%q model=%q fmt=%q lang=%q file=%q",
				gotPath, gotAuth, gotModel, gotRespFmt, gotLang, gotFilename)
		}
		if string(gotAudio) != "FAKE_M4A_AUDIO_STREAM_BYTES" {
			t.Fatalf("audio payload mismatch: %q", string(gotAudio))
		}
		if res.DurationSec != 85 || len(res.Segments) != 2 {
			t.Fatalf("unexpected TranscribeResult: %+v", res)
		}
		if res.Segments[0].StartSec != 5 || res.Segments[0].EndSec != 19 ||
			res.Segments[0].Timestamp != "00:00:05" || res.Segments[0].Speaker != "Alice" {
			t.Fatalf("unexpected segment[0]: %+v", res.Segments[0])
		}
		if res.Segments[1].StartSec != 72 || res.Segments[1].EndSec != 85 ||
			res.Segments[1].Timestamp != "00:01:12" || res.Segments[1].Speaker != "Bob" {
			t.Fatalf("unexpected segment[1]: %+v", res.Segments[1])
		}
	})

	t.Run("upstream 503 error envelope surfaced cleanly", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"error": map[string]any{
					"message": "whisper worker overloaded",
					"type":    "server_error",
				},
			})
		}))
		defer srv.Close()

		client, err := NewOpenAICompatibleASRClient(ASRConfig{BaseURL: srv.URL, Timeout: 3 * time.Second})
		if err != nil {
			t.Fatalf("NewOpenAICompatibleASRClient: %v", err)
		}
		_, err = client.Transcribe(context.Background(), TranscribeRequest{
			Filename: "clip.wav",
			Audio:    []byte("RIFFxxxxWAVE"),
		})
		if err == nil || !errors.Is(err, ErrASRFailed) || !strings.Contains(err.Error(), "whisper worker overloaded") {
			t.Fatalf("expected wrapped ErrASRFailed with message, got %v", err)
		}
	})
}

func TestServiceTranscribeAndIngestComplianceAndPolymorphicSearch(t *testing.T) {
	fx := openTestPG(t)
	ctx := context.Background()

	bus := drivers.NewMemoryEventBus()
	defer func() { _ = bus.Close() }()

	var asrCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		asrCalls.Add(1)
		if r.URL.Path != "/v1/audio/transcriptions" {
			http.Error(w, "wrong path", http.StatusNotFound)
			return
		}
		if err := r.ParseMultipartForm(16 << 20); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		if r.FormValue("response_format") != "verbose_json" {
			http.Error(w, "missing verbose_json", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"language": "en",
			"duration": 142.0,
			"text":     "Decision: lock QuantumBatteryPack99 warranty at 60 months. Action: @Carol send updated quotation by Friday.",
			"segments": []map[string]any{
				{
					"id":      0,
					"start":   12.0,
					"end":     48.0,
					"speaker": "Alice",
					"text":    "Decision: lock QuantumBatteryPack99 warranty at 60 months for Rotterdam port delivery.",
				},
				{
					"id":      1,
					"start":   95.0,
					"end":     142.0,
					"speaker": "Bob",
					"text":    "Action: @Carol send updated quotation by 2026-06-30.",
				},
			},
		})
	}))
	defer srv.Close()

	asrClient, err := NewOpenAICompatibleASRClient(ASRConfig{
		BaseURL:  srv.URL,
		APIKey:   "test-asr-key",
		Model:    "whisper-1",
		Language: "en",
		Timeout:  5 * time.Second,
	})
	if err != nil {
		t.Fatalf("NewOpenAICompatibleASRClient: %v", err)
	}

	chunkIdx := ragpgvector.NewStore(fx.pool, nil)
	svc := NewService(fx.pool, bus)
	svc.SetChunkIndex(chunkIdx)
	svc.SetASRClient(asrClient)

	sampleAudio := []byte("ID3\x04\x00\x00\x00\x00\x00\x00MOCK_MP3_MEETING_RECORDING")
	ackTime := time.Date(2026, 6, 15, 10, 0, 0, 0, time.UTC)

	// 1. Missing consent_ack_at (and consent_ack=false) MUST be blocked BEFORE calling ASR!
	_, err = svc.TranscribeAndIngest(ctx, TranscribeInput{
		OrgID:    fx.orgID,
		SpaceID:  fx.teamSpaceID,
		Title:    "Unconsented Recording",
		Filename: "secret.mp3",
		Audio:    sampleAudio,
	})
	if !errors.Is(err, ErrConsentRequired) {
		t.Fatalf("expected ErrConsentRequired without consent_ack_at, got %v", err)
	}
	if asrCalls.Load() != 0 {
		t.Fatalf("ASR must NOT be invoked when consent gate blocks request; calls=%d", asrCalls.Load())
	}

	// 2. Personal wearable audio targeting team space without explicit sharing MUST be blocked BEFORE calling ASR!
	_, err = svc.TranscribeAndIngest(ctx, TranscribeInput{
		OrgID:            fx.orgID,
		SpaceID:          fx.teamSpaceID,
		Title:            "Wearable Voice Memo",
		Source:           SourceAudioIngest,
		Filename:         "pendant.m4a",
		Audio:            sampleAudio,
		ConsentAckAt:     &ackTime,
		IsPersonalDevice: true,
		AllowSharedSpace: false,
	})
	if !errors.Is(err, ErrPersonalIsolationRequired) {
		t.Fatalf("expected ErrPersonalIsolationRequired, got %v", err)
	}
	if asrCalls.Load() != 0 {
		t.Fatalf("ASR must NOT be invoked when personal isolation blocks request; calls=%d", asrCalls.Load())
	}

	// 3. Cross-meeting voiceprint flag MUST be blocked BEFORE calling ASR!
	_, err = svc.TranscribeAndIngest(ctx, TranscribeInput{
		OrgID:                        fx.orgID,
		SpaceID:                      fx.persSpaceID,
		Title:                        "Voiceprint Attempt",
		Filename:                     "clip.mp3",
		Audio:                        sampleAudio,
		ConsentAckAt:                 &ackTime,
		EnableCrossMeetingVoiceprint: true,
	})
	if !errors.Is(err, ErrVoiceprintForbidden) {
		t.Fatalf("expected ErrVoiceprintForbidden, got %v", err)
	}
	if asrCalls.Load() != 0 {
		t.Fatalf("ASR must NOT be invoked when voiceprint guardrail blocks request; calls=%d", asrCalls.Load())
	}

	// 4. Compliant personal-space wearable transcription -> calls Whisper ASR, persists meeting,
	//    sets consent_ack_at & purge_raw_at (burn_24h), and indexes polymorphic ext:meetings chunks!
	m, err := svc.TranscribeAudio(ctx, TranscribeInput{
		OrgID:            fx.orgID,
		SpaceID:          fx.persSpaceID,
		Title:            "Rotterdam Battery Warranty Sync",
		Source:           SourceAudioIngest,
		Filename:         "rotterdam-sync.mp3",
		MimeType:         "audio/mpeg",
		Audio:            sampleAudio,
		UserNotesMD:      "- Confirm 60-month warranty wording",
		ConsentMode:      ConsentExplicitBanner,
		ConsentAckAt:     &ackTime,
		RetentionPolicy:  RetentionBurn24h,
		CreatedBy:        fx.userID,
		IsPersonalDevice: true,
		Now:              &ackTime,
	})
	if err != nil {
		t.Fatalf("TranscribeAudio failed: %v", err)
	}
	if asrCalls.Load() != 1 {
		t.Fatalf("expected 1 ASR call, got %d", asrCalls.Load())
	}
	if m.ID == "" || m.DurationSec != 142 || m.ConsentAckAt == nil || m.PurgeRawAt == nil {
		t.Fatalf("unexpected persisted meeting metadata: %+v", m)
	}
	if !strings.Contains(m.TranscriptMD, "<!-- anchor: t=00:00:12 -->") ||
		!strings.Contains(m.TranscriptMD, "<!-- anchor: t=00:01:35 -->") ||
		!strings.Contains(m.TranscriptMD, "QuantumBatteryPack99") {
		t.Fatalf("expected canonical timestamped markdown transcript, got:\n%s", m.TranscriptMD)
	}
	if len(m.SummaryJSON.Speakers) != 2 {
		t.Fatalf("expected 2 speakers [Alice, Bob], got %+v", m.SummaryJSON.Speakers)
	}

	// 5. Verify polymorphic document_chunks (`ext:meetings` / `meeting`) are searchable in personal space
	//    and isolated from other spaces!
	searchSvc := kb.NewSearchServiceWithIndex(fx.pool, chunkIdx)
	hits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs: []string{fx.persSpaceID},
		Query:           "QuantumBatteryPack99",
		SourceProviders: []string{SourceProvider},
		TopK:            5,
	})
	if err != nil {
		t.Fatalf("kb Search ext:meetings failed: %v", err)
	}
	if len(hits) == 0 {
		t.Fatalf("expected polymorphic ext:meetings search hit for QuantumBatteryPack99, got 0")
	}
	if hits[0].SourceProvider != SourceProvider || hits[0].SourceKind != SourceKind || hits[0].SourceURI != m.SourceURI {
		t.Fatalf("unexpected polymorphic hit metadata: %+v", hits[0])
	}

	// Verify permission isolation: searching from teamSpaceID must NOT leak personal meeting!
	leakedHits, err := searchSvc.Search(ctx, kb.SearchInput{
		AllowedSpaceIDs: []string{fx.teamSpaceID},
		Query:           "QuantumBatteryPack99",
		TopK:            5,
	})
	if err != nil || len(leakedHits) != 0 {
		t.Fatalf("expected 0 hits in unauthorized team space, got len=%d err=%v", len(leakedHits), err)
	}

	// 6. Verify ErrASRNotConfigured when ASR client is unset.
	svc.SetASRClient(nil)
	_, err = svc.TranscribeAndIngest(ctx, TranscribeInput{
		OrgID:        fx.orgID,
		SpaceID:      fx.persSpaceID,
		Title:        "No ASR Configured",
		Filename:     "clip.mp3",
		Audio:        sampleAudio,
		ConsentAckAt: &ackTime,
	})
	if !errors.Is(err, ErrASRNotConfigured) {
		t.Fatalf("expected ErrASRNotConfigured when client is nil, got %v", err)
	}
}
