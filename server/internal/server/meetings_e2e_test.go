package server_test

import (
	"archive/zip"
	"bytes"
	"compress/zlib"
	"context"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	"github.com/realchendahuang/fdbase/server/internal/core/brand"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/tables"
	"github.com/realchendahuang/fdbase/server/internal/ext/registry"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/modules/projects"
	"github.com/realchendahuang/fdbase/server/internal/platform/drivers"
	platformmem "github.com/realchendahuang/fdbase/server/internal/platform/memory"
	"github.com/realchendahuang/fdbase/server/internal/server"
	"github.com/realchendahuang/fdbase/server/internal/storage"
)

// synthesizeTestWAV generates a valid 16kHz 16-bit mono PCM RIFF/WAVE sine-wave payload.
func synthesizeTestWAV(durationSec float64, freqHz float64) []byte {
	const (
		sampleRate    = 16000
		numChannels   = 1
		bitsPerSample = 16
	)
	numSamples := int(float64(sampleRate) * durationSec)
	dataSize := numSamples * numChannels * (bitsPerSample / 8)
	byteRate := sampleRate * numChannels * (bitsPerSample / 8)
	blockAlign := numChannels * (bitsPerSample / 8)

	var buf bytes.Buffer
	buf.Grow(44 + dataSize)
	buf.WriteString("RIFF")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(36+dataSize))
	buf.WriteString("WAVE")
	buf.WriteString("fmt ")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(16))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1)) // PCM
	_ = binary.Write(&buf, binary.LittleEndian, uint16(numChannels))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sampleRate))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(byteRate))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(blockAlign))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(bitsPerSample))
	buf.WriteString("data")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(dataSize))

	for i := 0; i < numSamples; i++ {
		t := float64(i) / float64(sampleRate)
		sample := int16(12000 * math.Sin(2*math.Pi*freqHz*t))
		_ = binary.Write(&buf, binary.LittleEndian, sample)
	}
	return buf.Bytes()
}

// buildTestDOCX creates a valid in-memory .docx ZIP archive containing word/document.xml.
func buildTestDOCX(t *testing.T, paragraphs []string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create("word/document.xml")
	if err != nil {
		t.Fatalf("create word/document.xml: %v", err)
	}
	var xmlBuf strings.Builder
	xmlBuf.WriteString(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>`)
	for _, p := range paragraphs {
		fmt.Fprintf(&xmlBuf, `<w:p><w:r><w:t>%s</w:t></w:r></w:p>`, p)
	}
	xmlBuf.WriteString(`</w:body></w:document>`)
	if _, err := io.WriteString(w, xmlBuf.String()); err != nil {
		t.Fatalf("write document.xml: %v", err)
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("close docx zip: %v", err)
	}
	return buf.Bytes()
}

// buildTestPDF creates a valid minimal PDF containing a FlateDecode-compressed text stream.
func buildTestPDF(t *testing.T, text string) []byte {
	t.Helper()
	content := fmt.Sprintf("BT /F1 12 Tf 72 720 Td (%s) Tj ET\n", text)
	var compressed bytes.Buffer
	zw := zlib.NewWriter(&compressed)
	_, _ = zw.Write([]byte(content))
	_ = zw.Close()

	var pdf bytes.Buffer
	pdf.WriteString("%PDF-1.4\n")
	pdf.WriteString("1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n")
	pdf.WriteString("2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n")
	pdf.WriteString("3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj\n")
	fmt.Fprintf(&pdf, "4 0 obj << /Length %d /Filter /FlateDecode >>\nstream\n", compressed.Len())
	pdf.Write(compressed.Bytes())
	pdf.WriteString("\nendstream\nendobj\n%%EOF\n")
	return pdf.Bytes()
}

// TestMeetingsFullE2E_PG17 exercises the complete 12-stage AI Meetings Center lifecycle
// against an isolated PG17 database, mock Whisper ASR, mock LLM Gateway, synthesized WAV audio,
// and real .srt/.vtt/.md/.docx/.pdf attachments.
func TestMeetingsFullE2E_PG17(t *testing.T) {
	baseDSN := strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("DATABASE_URL"))
	}
	if baseDSN == "" {
		baseDSN = strings.TrimSpace(os.Getenv("FDBASE_DATABASE_URL"))
	}
	if baseDSN == "" {
		t.Skip("DATABASE_URL not set; skipping PG17 Meetings Full E2E test")
	}

	ctx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
	defer cancel()

	adminPool, err := pgxpool.New(ctx, baseDSN)
	if err != nil {
		t.Fatalf("connect base PG17: %v", err)
	}

	var rnd [4]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_mtge2e_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create isolated test db %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cleanCancel()
		_, _ = adminPool.Exec(cleanCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse DATABASE_URL: %v", err)
	}
	u.Path = "/" + tempDB
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect isolated test db: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("migrate isolated test db: %v", err)
	}
	if err := server.MigrateTestFoundationModules(ctx, pool); err != nil {
		t.Fatalf("foundation migrate: %v", err)
	}

	dir := t.TempDir()
	bus := drivers.NewMemoryEventBus()
	t.Cleanup(func() { _ = bus.Close() })
	memAdm := platformmem.NewAdmission(platformmem.Config{HostMemoryMB: 4096})

	authSvc := auth.NewService(pool, bus)
	kbVFS, err := kb.NewVFSService(kb.VFSConfig{DataDir: dir, Pool: pool, EventBus: bus, Admission: memAdm})
	if err != nil {
		t.Fatalf("kb.NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = kbVFS.Close() })

	kbSearch := kb.NewSearchService(pool)
	tablesStore := tables.NewStore(pool, tables.WithEventBus(bus))

	reg := registry.New()
	projMod := projects.NewModule(pool, bus)
	if err := projMod.Init(ctx, nil); err != nil {
		t.Fatalf("projMod.Init: %v", err)
	}
	_ = reg.Register(projMod)
	_ = projMod.Start(ctx)
	t.Cleanup(func() { _ = projMod.Stop(context.Background()) })

	audioDeleter := func(dCtx context.Context, spaceID, audioFileID string) error {
		var spSlug, relPath string
		if qErr := pool.QueryRow(dCtx, `
			SELECT sp.slug, sf.rel_path
			FROM space_files sf JOIN spaces sp ON sp.id = sf.space_id
			WHERE sf.id = $1::uuid AND sf.space_id = $2::uuid AND sf.deleted_at IS NULL
		`, audioFileID, spaceID).Scan(&spSlug, &relPath); qErr != nil {
			return nil
		}
		_, _ = kbVFS.SoftDeleteFile(dCtx, spSlug, relPath, "system:meetings-retention")
		return nil
	}

	meetingsMod := meetings.NewModule(pool, bus, meetings.WithAudioDeleter(audioDeleter))
	if err := meetingsMod.Init(ctx, nil); err != nil {
		t.Fatalf("meetingsMod.Init: %v", err)
	}
	_ = reg.Register(meetingsMod)
	_ = meetingsMod.Start(ctx)
	t.Cleanup(func() { _ = meetingsMod.Stop(context.Background()) })
	meetingsSvc := meetingsMod.Service()

	r, _ := server.NewTestRouter(server.TestDeps{
		Config:      config.Config{Port: "8080", DataDir: dir, PublicURL: "http://example.com"},
		DBPool:      pool,
		Store:       storage.NewPostgresStore(pool),
		Auth:        authSvc,
		Brand:       brand.NewManager(dir),
		KBVFS:       kbVFS,
		KBSearch:    kbSearch,
		Tables:      tablesStore,
		Projects:    projMod.Service(),
		Meetings:    meetingsSvc,
		ExtRegistry: reg,
	})
	srv := httptest.NewServer(r)
	t.Cleanup(srv.Close)

	// Bootstrap admin user and login session cookie.
	doJSON := func(method, reqPath string, body any, cookie *http.Cookie) (*http.Response, []byte) {
		t.Helper()
		var rdr io.Reader
		if body != nil {
			b, _ := json.Marshal(body)
			rdr = bytes.NewReader(b)
		}
		req, err := http.NewRequest(method, srv.URL+reqPath, rdr)
		if err != nil {
			t.Fatalf("new req %s %s: %v", method, reqPath, err)
		}
		req.Header.Set("Origin", "http://example.com")
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if cookie != nil {
			req.AddCookie(cookie)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("do %s %s: %v", method, reqPath, err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		return resp, raw
	}

	resp, raw := doJSON(http.MethodPost, "/api/v1/setup/bootstrap", map[string]any{
		"org_name":     "Meetings E2E Corp",
		"username":     "mtge2e",
		"email":        "mtge2e@example.com",
		"display_name": "E2E Admin",
		"password":     "StrongPass123!",
	}, nil)
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		t.Fatalf("bootstrap failed: %d %s", resp.StatusCode, string(raw))
	}
	var sessionCookie *http.Cookie
	for _, c := range resp.Cookies() {
		if c.Name == auth.SessionCookieName {
			sessionCookie = c
			break
		}
	}
	if sessionCookie == nil {
		t.Fatalf("missing session cookie after bootstrap")
	}

	// Helper for multipart uploads.
	doMultipart := func(reqPath, fieldName, filename string, fileBytes []byte, fields map[string]string) (*http.Response, []byte) {
		t.Helper()
		var mp bytes.Buffer
		mw := multipart.NewWriter(&mp)
		fw, err := mw.CreateFormFile(fieldName, filename)
		if err != nil {
			t.Fatalf("CreateFormFile: %v", err)
		}
		if _, err := fw.Write(fileBytes); err != nil {
			t.Fatalf("write file bytes: %v", err)
		}
		for k, v := range fields {
			_ = mw.WriteField(k, v)
		}
		_ = mw.Close()

		req, err := http.NewRequest(http.MethodPost, srv.URL+reqPath, &mp)
		if err != nil {
			t.Fatalf("new multipart req: %v", err)
		}
		req.Header.Set("Origin", "http://example.com")
		req.Header.Set("Content-Type", mw.FormDataContentType())
		req.AddCookie(sessionCookie)
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("do multipart %s: %v", reqPath, err)
		}
		defer resp.Body.Close()
		raw, _ := io.ReadAll(resp.Body)
		return resp, raw
	}

	const spaceSlug = "org-all"
	sampleWAV := synthesizeTestWAV(3.0, 440.0)

	// =========================================================================
	// STAGE 1: Compliance Guardrails (consent_ack, personal isolation, voiceprint)
	// =========================================================================
	resp, raw = doJSON(http.MethodPost, "/api/v1/spaces/"+spaceSlug+"/meetings", map[string]any{
		"title":          "Missing Consent Text Meeting",
		"transcript_raw": "00:00:01 Alice: Hello",
		"consent_ack":    false,
	}, sessionCookie)
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("Stage 1: expected 400 for missing consent_ack on text ingest, got %d %s", resp.StatusCode, string(raw))
	}

	resp, raw = doMultipart("/api/v1/spaces/"+spaceSlug+"/meetings/transcribe", "file", "no-consent.wav", sampleWAV, map[string]string{
		"title":       "No Consent Audio",
		"consent_ack": "false",
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("Stage 1: expected 400 for missing consent_ack on audio transcribe, got %d %s", resp.StatusCode, string(raw))
	}

	resp, raw = doMultipart("/api/v1/spaces/"+spaceSlug+"/meetings/transcribe", "file", "wearable.wav", sampleWAV, map[string]string{
		"title":              "Wearable Leak Attempt",
		"source":             meetings.SourceAudioIngest,
		"consent_ack":        "true",
		"is_personal_device": "true",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("Stage 1: expected 403 for personal wearable in shared space, got %d %s", resp.StatusCode, string(raw))
	}

	resp, raw = doMultipart("/api/v1/spaces/"+spaceSlug+"/meetings/transcribe", "file", "vp.wav", sampleWAV, map[string]string{
		"title":                           "Voiceprint Attempt",
		"consent_ack":                     "true",
		"enable_cross_meeting_voiceprint": "true",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("Stage 1: expected 403 for voiceprint flag, got %d %s", resp.StatusCode, string(raw))
	}

	// =========================================================================
	// STAGE 2: Unconfigured ASR Graceful Degradation (audio_only + Range 206)
	// =========================================================================
	resp, raw = doJSON(http.MethodGet, "/api/v1/meetings/asr/status", nil, sessionCookie)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"configured":false`) {
		t.Fatalf("Stage 2: expected unconfigured ASR status, got %d %s", resp.StatusCode, string(raw))
	}

	resp, raw = doMultipart("/api/v1/spaces/"+spaceSlug+"/meetings/transcribe", "file", "fallback-clip.wav", sampleWAV, map[string]string{
		"title":       "Audio Only Recording",
		"consent_ack": "true",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("Stage 2: expected 201 audio_only fallback when ASR unconfigured, got %d %s", resp.StatusCode, string(raw))
	}
	var audioOnlyMtg meetings.Meeting
	if err := json.Unmarshal(raw, &audioOnlyMtg); err != nil {
		t.Fatalf("Stage 2: decode audio_only meeting: %v", err)
	}
	if audioOnlyMtg.Status != meetings.StatusAudioOnly || audioOnlyMtg.AudioFileID == "" || audioOnlyMtg.AudioURL == "" || audioOnlyMtg.DurationSec != 3 {
		t.Fatalf("Stage 2: unexpected audio_only meeting: status=%q audio_file_id=%q audio_url=%q dur=%d", audioOnlyMtg.Status, audioOnlyMtg.AudioFileID, audioOnlyMtg.AudioURL, audioOnlyMtg.DurationSec)
	}

	// Verify HTTP Range 206 streaming immediately on the audio_only meeting!
	rangeReq, _ := http.NewRequest(http.MethodGet, srv.URL+audioOnlyMtg.AudioURL, nil)
	rangeReq.Header.Set("Range", "bytes=0-1023")
	rangeReq.AddCookie(sessionCookie)
	rangeResp, err := http.DefaultClient.Do(rangeReq)
	if err != nil {
		t.Fatalf("Stage 2: Range GET audio failed: %v", err)
	}
	rangeBytes, _ := io.ReadAll(rangeResp.Body)
	_ = rangeResp.Body.Close()
	if rangeResp.StatusCode != http.StatusPartialContent || rangeResp.Header.Get("Accept-Ranges") != "bytes" || !bytes.Equal(rangeBytes, sampleWAV[:1024]) {
		t.Fatalf("Stage 2: expected 206 Partial Content matching first 1024 bytes, got status=%d accept-ranges=%q len=%d", rangeResp.StatusCode, rangeResp.Header.Get("Accept-Ranges"), len(rangeBytes))
	}

	// =========================================================================
	// STAGE 3: Mock Whisper ASR + WAV Persistence + Range 206 Verification
	// =========================================================================
	var asrCalls atomic.Int32
	mockWhisper := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/audio/transcriptions" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer e2e-whisper-secret" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if err := r.ParseMultipartForm(16 << 20); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		f, _, err := r.FormFile("file")
		if err != nil {
			http.Error(w, "missing file", http.StatusBadRequest)
			return
		}
		audioData, _ := io.ReadAll(f)
		_ = f.Close()
		if len(audioData) < 44 || string(audioData[:4]) != "RIFF" {
			http.Error(w, "expected valid RIFF WAV chunk", http.StatusBadRequest)
			return
		}
		callNum := asrCalls.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"language": "zh",
			"duration": 68.5,
			"text":     fmt.Sprintf("Chunk %d transcript", callNum),
			"segments": []map[string]any{
				{
					"id":      0,
					"start":   1.25,
					"end":     18.75,
					"speaker": "Speaker 1",
					"text":    "我们决定在 Q3 推出企业级星河会议中心，确保私有化离线可用。",
				},
				{
					"id":      1,
					"start":   62.0,
					"end":     68.5,
					"speaker": "Speaker 2",
					"text":    "待办：由 @Speaker 1 在 2026-09-15 前提交星河上线性能压测报告，注意内存峰值风险。",
				},
			},
		})
	}))
	t.Cleanup(mockWhisper.Close)

	asrClient, err := meetings.NewOpenAICompatibleASRClient(meetings.ASRConfig{
		BaseURL: mockWhisper.URL,
		APIKey:  "e2e-whisper-secret",
		Model:   "whisper-1",
	})
	if err != nil {
		t.Fatalf("NewOpenAICompatibleASRClient: %v", err)
	}
	meetingsSvc.SetASRClient(asrClient)

	resp, raw = doJSON(http.MethodGet, "/api/v1/meetings/asr/status", nil, sessionCookie)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"configured":true`) {
		t.Fatalf("Stage 3: expected configured ASR status, got %d %s", resp.StatusCode, string(raw))
	}

	// Retry transcription on the Stage 2 audio_only meeting!
	resp, raw = doJSON(http.MethodPost, "/api/v1/meetings/"+audioOnlyMtg.ID+"/transcribe", map[string]any{
		"language": "zh",
		"hotwords": []string{"星河会议中心"},
	}, sessionCookie)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("Stage 3: retry transcribe failed: %d %s", resp.StatusCode, string(raw))
	}
	var mainMtg meetings.Meeting
	if err := json.Unmarshal(raw, &mainMtg); err != nil {
		t.Fatalf("Stage 3: decode retried meeting: %v", err)
	}
	if mainMtg.Status != meetings.StatusReady || len(mainMtg.Segments) != 2 {
		t.Fatalf("Stage 3: expected ready meeting with 2 segments, got status=%q segs=%d", mainMtg.Status, len(mainMtg.Segments))
	}
	if mainMtg.Segments[0].StartMS != 1250 || mainMtg.Segments[1].StartMS != 62000 {
		t.Fatalf("Stage 3: expected millisecond timestamps [1250, 62000], got [%d, %d]", mainMtg.Segments[0].StartMS, mainMtg.Segments[1].StartMS)
	}

	// Verify second Range slice on persisted WAV.
	rangeReq2, _ := http.NewRequest(http.MethodGet, srv.URL+mainMtg.AudioURL, nil)
	rangeReq2.Header.Set("Range", "bytes=4096-5119")
	rangeReq2.AddCookie(sessionCookie)
	rangeResp2, _ := http.DefaultClient.Do(rangeReq2)
	slice2, _ := io.ReadAll(rangeResp2.Body)
	_ = rangeResp2.Body.Close()
	if rangeResp2.StatusCode != http.StatusPartialContent || !bytes.Equal(slice2, sampleWAV[4096:5120]) {
		t.Fatalf("Stage 3: second Range request mismatch status=%d len=%d", rangeResp2.StatusCode, len(slice2))
	}

	// =========================================================================
	// STAGE 4: Large WAV Pure-Go Chunking (SplitWAVIfNeeded)
	// =========================================================================
	asrCallsBeforeChunk := asrCalls.Load()
	chunkedClient, err := meetings.NewOpenAICompatibleASRClient(meetings.ASRConfig{
		BaseURL:       mockWhisper.URL,
		APIKey:        "e2e-whisper-secret",
		Model:         "whisper-1",
		MaxChunkBytes: 32 * 1024, // force 4 chunks for ~128 KiB 4s WAV
	})
	if err != nil {
		t.Fatalf("Stage 4: NewOpenAICompatibleASRClient: %v", err)
	}
	bigWAV := synthesizeTestWAV(4.0, 520.0) // ~128 KiB
	chunkedRes, err := chunkedClient.Transcribe(ctx, meetings.TranscribeRequest{
		Filename: "long-board-sync.wav",
		MimeType: "audio/wav",
		Audio:    bigWAV,
	})
	if err != nil {
		t.Fatalf("Stage 4: chunked WAV Transcribe failed: %v", err)
	}
	chunkCalls := asrCalls.Load() - asrCallsBeforeChunk
	if chunkCalls < 4 || chunkedRes.ChunkCount < 4 {
		t.Fatalf("Stage 4: expected >=4 WAV chunks transcribed, got calls=%d chunkCount=%d", chunkCalls, chunkedRes.ChunkCount)
	}
	if len(chunkedRes.Segments) < 8 || chunkedRes.Segments[len(chunkedRes.Segments)-1].StartMS <= chunkedRes.Segments[0].StartMS {
		t.Fatalf("Stage 4: expected stitched segments with shifted offsets, got %d segs", len(chunkedRes.Segments))
	}

	// =========================================================================
	// STAGE 5: Inline Segment Editing (PATCH /meetings/{id}/segments/{seg_id})
	// =========================================================================
	seg0ID := mainMtg.Segments[0].ID
	resp, raw = doJSON(http.MethodPatch, "/api/v1/meetings/"+mainMtg.ID+"/segments/"+seg0ID, map[string]any{
		"text": "我们决定在 Q3 推出企业级星河会议中心 v2.0，确保私有化离线可用。",
	}, sessionCookie)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("Stage 5: patch segment failed: %d %s", resp.StatusCode, string(raw))
	}
	_ = json.Unmarshal(raw, &mainMtg)
	if !mainMtg.Segments[0].Edited || !strings.Contains(mainMtg.Segments[0].Text, "v2.0") || !strings.Contains(mainMtg.TranscriptMD, "v2.0") {
		t.Fatalf("Stage 5: segment edit did not persist to segments & transcript_md: %+v", mainMtg.Segments[0])
	}

	// =========================================================================
	// STAGE 6: Speaker Analytics & Batch Rename
	// =========================================================================
	resp, raw = doJSON(http.MethodGet, "/api/v1/meetings/"+mainMtg.ID+"/speakers", nil, sessionCookie)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("Stage 6: GET speakers failed: %d %s", resp.StatusCode, string(raw))
	}
	var spkResp struct {
		Items []meetings.SpeakerStat `json:"items"`
	}
	_ = json.Unmarshal(raw, &spkResp)
	if len(spkResp.Items) != 2 || spkResp.Items[0].DurationMS <= 0 {
		t.Fatalf("Stage 6: expected 2 speaker stats with duration_ms > 0, got %+v", spkResp.Items)
	}

	resp, raw = doJSON(http.MethodPost, "/api/v1/meetings/"+mainMtg.ID+"/speakers/rename", map[string]any{
		"from": "Speaker 1",
		"to":   "陈总监",
	}, sessionCookie)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("Stage 6: rename speaker failed: %d %s", resp.StatusCode, string(raw))
	}
	_ = json.Unmarshal(raw, &mainMtg)
	if mainMtg.Segments[0].SpeakerName != "陈总监" || !strings.Contains(mainMtg.TranscriptMD, "陈总监") {
		t.Fatalf("Stage 6: speaker rename did not propagate: seg=%+v", mainMtg.Segments[0])
	}

	// =========================================================================
	// STAGE 7: Multi-Format Attachments (.md, .docx, .pdf, .srt, .vtt)
	// =========================================================================
	docxBytes := buildTestDOCX(t, []string{
		"星河会议中心架构评审材料",
		"核心指标：DOCX_ATTACHMENT_TOKEN_8848 要求 P99 延迟低于 120ms。",
	})
	pdfBytes := buildTestPDF(t, "PDF_ATTACHMENT_TOKEN_9527 Q3 launch checklist verified")
	srtBytes := []byte("1\n00:00:01,500 --> 00:00:04,500\nAlice: Subtitle reference line.\n")
	vttBytes := []byte("WEBVTT\n\n00:00:02.250 --> 00:00:05.750\n<v Bob>WebVTT reference note.</v>\n")
	mdBytes := []byte("# 会议背景\n\nMD_ATTACHMENT_TOKEN_3301 客户要求支持国产化部署。\n")

	attachmentsToUpload := []struct {
		name  string
		data  []byte
		token string
	}{
		{"architecture.docx", docxBytes, "DOCX_ATTACHMENT_TOKEN_8848"},
		{"checklist.pdf", pdfBytes, "PDF_ATTACHMENT_TOKEN_9527"},
		{"brief.md", mdBytes, "MD_ATTACHMENT_TOKEN_3301"},
		{"ref.srt", srtBytes, "Subtitle reference line"},
		{"ref.vtt", vttBytes, "WebVTT reference note"},
	}

	var uploadedAttIDs []string
	for _, a := range attachmentsToUpload {
		resp, raw = doMultipart("/api/v1/meetings/"+mainMtg.ID+"/attachments", "file", a.name, a.data, nil)
		if resp.StatusCode != http.StatusCreated {
			t.Fatalf("Stage 7: upload attachment %s failed: %d %s", a.name, resp.StatusCode, string(raw))
		}
		var attEnvelope struct {
			Attachment meetings.Attachment `json:"attachment"`
		}
		_ = json.Unmarshal(raw, &attEnvelope)
		if attEnvelope.Attachment.ParseStatus != meetings.AttachmentParseReady || !strings.Contains(attEnvelope.Attachment.ExtractedText, a.token) {
			t.Fatalf("Stage 7: attachment %s parse mismatch: status=%q err=%q text=%q", a.name, attEnvelope.Attachment.ParseStatus, attEnvelope.Attachment.ParseError, attEnvelope.Attachment.ExtractedText)
		}
		uploadedAttIDs = append(uploadedAttIDs, attEnvelope.Attachment.ID)
	}

	// Verify list & delete of one attachment (delete the .vtt, keep docx/pdf/md/srt).
	resp, raw = doJSON(http.MethodGet, "/api/v1/meetings/"+mainMtg.ID+"/attachments", nil, sessionCookie)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "DOCX_ATTACHMENT_TOKEN_8848") {
		t.Fatalf("Stage 7: list attachments failed: %d %s", resp.StatusCode, string(raw))
	}
	resp, raw = doJSON(http.MethodDelete, "/api/v1/meetings/"+mainMtg.ID+"/attachments/"+uploadedAttIDs[4], nil, sessionCookie)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("Stage 7: delete attachment failed: %d %s", resp.StatusCode, string(raw))
	}

	// =========================================================================
	// STAGE 8: Scene Templates + Attachment Fusion + Handwritten Notes Invariant
	// =========================================================================
	handwrittenNotes := "- 锁定星河 v2.0 私有化部署基线\n- 核实 P99 120ms 性能指标"
	resp, raw = doJSON(http.MethodPatch, "/api/v1/meetings/"+mainMtg.ID+"/notes", map[string]any{
		"user_notes_md": handwrittenNotes,
	}, sessionCookie)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("Stage 8: update user_notes_md failed: %d %s", resp.StatusCode, string(raw))
	}

	var llmSawDocx, llmSawPDF atomic.Bool
	meetingsSvc.SetEnhancer(meetings.EnhancerFunc(func(_ context.Context, req meetings.EnhanceRequest) (*meetings.EnhanceOutput, error) {
		for _, att := range req.Attachments {
			if strings.Contains(att.ExtractedText, "DOCX_ATTACHMENT_TOKEN_8848") {
				llmSawDocx.Store(true)
			}
			if strings.Contains(att.ExtractedText, "PDF_ATTACHMENT_TOKEN_9527") {
				llmSawPDF.Store(true)
			}
		}
		return &meetings.EnhanceOutput{
			EnhancedMD: fmt.Sprintf("# %s (%s)\n\n<!-- anchor: t=00:01:02 -->\n- 综合附件与逐字稿，确认星河 v2.0 上线标准。", req.Meeting.Title, req.TemplateKey),
			Summary: meetings.SummaryData{
				Overview:    "模板 " + req.TemplateKey + " 生成的会议总览",
				KeyPoints:   []string{"星河 v2.0 私有化交付", "P99 < 120ms"},
				Decisions:   []string{"Q3 推出星河会议中心 v2.0"},
				Risks:       []string{"内存峰值风险"},
				TemplateKey: req.TemplateKey,
			},
			Chapters: []meetings.Chapter{
				{ID: "chap_1", Title: "星河架构定位", Summary: "确定 Q3 企业级离线可用目标", StartMS: 1250, EndMS: 18750},
				{ID: "chap_2", Title: "性能压测与交付排期", Summary: "压测报告与内存峰值监控", StartMS: 62000, EndMS: 68500},
			},
			Keywords: []meetings.Keyword{
				{Term: "星河会议中心", Count: 2},
				{Term: "压测报告", Count: 1},
			},
			ActionItems: []meetings.ActionItem{
				{
					ID:        "act_perf_report",
					Title:     "提交星河上线性能压测报告",
					Owner:     "陈总监",
					DueDate:   "2026-09-15",
					Priority:  "high",
					Status:    "open",
					Timestamp: "00:01:02",
					StartMS:   62000,
				},
			},
			TemplateKey: req.TemplateKey,
		}, nil
	}))

	resp, raw = doJSON(http.MethodPost, "/api/v1/meetings/"+mainMtg.ID+"/enhance", map[string]any{
		"template_key": "general",
	}, sessionCookie)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("Stage 8: enhance(general) failed: %d %s", resp.StatusCode, string(raw))
	}
	_ = json.Unmarshal(raw, &mainMtg)
	if !llmSawDocx.Load() || !llmSawPDF.Load() {
		t.Fatalf("Stage 8: enhancer did not receive parsed docx/pdf attachment text (docx=%v pdf=%v)", llmSawDocx.Load(), llmSawPDF.Load())
	}
	if len(mainMtg.Chapters) != 2 || len(mainMtg.Keywords) != 2 || len(mainMtg.ActionItems) != 1 {
		t.Fatalf("Stage 8: expected chapters=2 keywords=2 actions=1, got %d/%d/%d", len(mainMtg.Chapters), len(mainMtg.Keywords), len(mainMtg.ActionItems))
	}

	// Mark action item done, then switch templates general -> sales -> review; verify user_notes_md and done status survive!
	resp, raw = doJSON(http.MethodPatch, "/api/v1/meetings/"+mainMtg.ID+"/action-items/act_perf_report", map[string]any{
		"status": "done",
	}, sessionCookie)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("Stage 8: mark action item done failed: %d %s", resp.StatusCode, string(raw))
	}

	for _, tplKey := range []string{"sales", "review"} {
		resp, raw = doJSON(http.MethodPost, "/api/v1/meetings/"+mainMtg.ID+"/enhance", map[string]any{
			"template_key": tplKey,
		}, sessionCookie)
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("Stage 8: enhance(%s) failed: %d %s", tplKey, resp.StatusCode, string(raw))
		}
		_ = json.Unmarshal(raw, &mainMtg)
		if mainMtg.TemplateKey != tplKey {
			t.Fatalf("Stage 8: expected template_key=%q, got %q", tplKey, mainMtg.TemplateKey)
		}
		if mainMtg.UserNotesMD != handwrittenNotes {
			t.Fatalf("Stage 8: handwritten user_notes_md was mutated after template switch to %s", tplKey)
		}
		if mainMtg.ActionItems[0].Status != "done" {
			t.Fatalf("Stage 8: completed action item status was lost after template switch to %s", tplKey)
		}
	}

	// =========================================================================
	// STAGE 9: Action Item CRUD + Push to Business Table & Project
	// =========================================================================
	resp, raw = doJSON(http.MethodPost, "/api/v1/meetings/"+mainMtg.ID+"/action-items", map[string]any{
		"title":    "同步客户私有化部署手册",
		"owner":    "李经理",
		"due_date": "2026-09-20",
		"priority": "medium",
		"start_ms": 62000,
	}, sessionCookie)
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("Stage 9: create action item failed: %d %s", resp.StatusCode, string(raw))
	}
	_ = json.Unmarshal(raw, &mainMtg)
	if len(mainMtg.ActionItems) != 2 {
		t.Fatalf("Stage 9: expected 2 action items after create, got %d", len(mainMtg.ActionItems))
	}
	newActionID := mainMtg.ActionItems[1].ID

	// Create target business table and target project in org-all.
	resp, raw = doJSON(http.MethodPost, "/api/v1/spaces/"+spaceSlug+"/tables", map[string]any{
		"name": "会议待办追踪表",
		"fields": []map[string]any{
			{"name": "title", "type": "text"},
			{"name": "owner", "type": "text"},
			{"name": "due_date", "type": "text"},
			{"name": "source_uri", "type": "text"},
		},
	}, sessionCookie)
	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusOK {
		t.Fatalf("Stage 9: create target table failed: %d %s", resp.StatusCode, string(raw))
	}
	var createdTable struct {
		Table struct {
			ID string `json:"id"`
		} `json:"table"`
		ID string `json:"id"`
	}
	_ = json.Unmarshal(raw, &createdTable)
	tableID := createdTable.Table.ID
	if tableID == "" {
		tableID = createdTable.ID
	}

	resp, raw = doJSON(http.MethodPost, "/api/v1/spaces/"+spaceSlug+"/projects", map[string]any{
		"name":       "星河 Q3 发布项目",
		"visibility": "space",
	}, sessionCookie)
	if resp.StatusCode != http.StatusCreated && resp.StatusCode != http.StatusOK {
		t.Fatalf("Stage 9: create target project failed: %d %s", resp.StatusCode, string(raw))
	}
	var createdProj struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(raw, &createdProj)

	// Push action item to table & verify persisted record.
	resp, raw = doJSON(http.MethodPost, "/api/v1/meetings/"+mainMtg.ID+"/action-items/"+newActionID+"/push", map[string]any{
		"target_kind": "table",
		"target_id":   tableID,
	}, sessionCookie)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"record_id"`) {
		t.Fatalf("Stage 9: push action item to table failed: %d %s", resp.StatusCode, string(raw))
	}

	// Push action item to project & verify ProjectLink created.
	resp, raw = doJSON(http.MethodPost, "/api/v1/meetings/"+mainMtg.ID+"/action-items/"+newActionID+"/push", map[string]any{
		"target_kind": "project",
		"target_id":   createdProj.ID,
	}, sessionCookie)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"link_id"`) {
		t.Fatalf("Stage 9: push action item to project failed: %d %s", resp.StatusCode, string(raw))
	}

	// Delete action item.
	resp, raw = doJSON(http.MethodDelete, "/api/v1/meetings/"+mainMtg.ID+"/action-items/"+newActionID, nil, sessionCookie)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("Stage 9: delete action item failed: %d %s", resp.StatusCode, string(raw))
	}

	// =========================================================================
	// STAGE 10: Export Markdown / SRT / VTT
	// =========================================================================
	for _, tc := range []struct {
		format string
		expect string
	}{
		{"md", "## Chapters"},
		{"srt", "00:01:02,000 --> 00:01:08,500"},
		{"vtt", "WEBVTT"},
	} {
		expReq, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/v1/meetings/"+mainMtg.ID+"/export?format="+tc.format, nil)
		expReq.AddCookie(sessionCookie)
		expResp, err := http.DefaultClient.Do(expReq)
		if err != nil {
			t.Fatalf("Stage 10: export %s error: %v", tc.format, err)
		}
		expBody, _ := io.ReadAll(expResp.Body)
		_ = expResp.Body.Close()
		if expResp.StatusCode != http.StatusOK || !strings.Contains(string(expBody), tc.expect) {
			t.Fatalf("Stage 10: export %s unexpected status=%d body=%s", tc.format, expResp.StatusCode, string(expBody))
		}
	}

	// =========================================================================
	// STAGE 11: PG17 KB Search + Resource Resolve (#t=62000 for ext:meetings & meetings)
	// =========================================================================
	resp, raw = doJSON(http.MethodPost, "/api/v1/spaces/"+spaceSlug+"/kb/search", map[string]any{
		"query":            "DOCX_ATTACHMENT_TOKEN_8848",
		"source_providers": []string{meetings.SourceProvider},
		"top_k":            5,
	}, sessionCookie)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "DOCX_ATTACHMENT_TOKEN_8848") {
		t.Fatalf("Stage 11: expected attachment text searchable in PG17 KB, got %d %s", resp.StatusCode, string(raw))
	}

	for _, uri := range []string{
		fmt.Sprintf("fdb://%s/ext:meetings/meeting/%s#t=62000", spaceSlug, mainMtg.ID),
		fmt.Sprintf("fdb://%s/meetings/meeting/%s#t=62000", spaceSlug, mainMtg.ID),
	} {
		resp, raw = doJSON(http.MethodGet, "/api/v1/resources/resolve?uri="+url.QueryEscape(uri), nil, sessionCookie)
		if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), `"found":true`) || !strings.Contains(string(raw), `?t=62000`) {
			t.Fatalf("Stage 11: resolve %q failed: %d %s", uri, resp.StatusCode, string(raw))
		}
	}

	// =========================================================================
	// STAGE 12: burn_24h Purge -> Audio 410 Gone + Metadata Update & Delete
	// =========================================================================
	resp, raw = doMultipart("/api/v1/spaces/"+spaceSlug+"/meetings/transcribe", "file", "ephemeral.wav", sampleWAV, map[string]string{
		"title":            "Ephemeral Burn Meeting",
		"consent_ack":      "true",
		"retention_policy": meetings.RetentionBurn24h,
		"user_notes_md":    "- PRESERVE_NOTE_8822 仅保留结构化摘要与手写笔记",
	})
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("Stage 12: create burn_24h meeting failed: %d %s", resp.StatusCode, string(raw))
	}
	var burnMtg meetings.Meeting
	_ = json.Unmarshal(raw, &burnMtg)

	purgeRes, err := meetingsSvc.PurgeExpiredRaw(ctx, time.Now().UTC().Add(25*time.Hour))
	if err != nil || purgeRes.PurgedCount == 0 {
		t.Fatalf("Stage 12: PurgeExpiredRaw failed: res=%+v err=%v", purgeRes, err)
	}

	// Audio endpoint MUST return 410 Gone after purge.
	goneReq, _ := http.NewRequest(http.MethodGet, srv.URL+burnMtg.AudioURL, nil)
	goneReq.AddCookie(sessionCookie)
	goneResp, _ := http.DefaultClient.Do(goneReq)
	_ = goneResp.Body.Close()
	if goneResp.StatusCode != http.StatusGone {
		t.Fatalf("Stage 12: expected 410 Gone for purged audio, got %d", goneResp.StatusCode)
	}

	// Handwritten notes remain searchable in KB after raw transcript purge.
	resp, raw = doJSON(http.MethodPost, "/api/v1/spaces/"+spaceSlug+"/kb/search", map[string]any{
		"query":            "PRESERVE_NOTE_8822",
		"source_providers": []string{meetings.SourceProvider},
		"top_k":            5,
	}, sessionCookie)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "PRESERVE_NOTE_8822") {
		t.Fatalf("Stage 12: expected preserved user note searchable after purge, got %d %s", resp.StatusCode, string(raw))
	}

	// Update meeting metadata (PATCH /meetings/{id}) & Delete meeting (DELETE /meetings/{id}).
	resp, raw = doJSON(http.MethodPatch, "/api/v1/meetings/"+burnMtg.ID, map[string]any{
		"title": "Renamed Ephemeral Meeting",
	}, sessionCookie)
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(raw), "Renamed Ephemeral Meeting") {
		t.Fatalf("Stage 12: PATCH meeting failed: %d %s", resp.StatusCode, string(raw))
	}
	resp, raw = doJSON(http.MethodDelete, "/api/v1/meetings/"+burnMtg.ID, nil, sessionCookie)
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("Stage 12: DELETE meeting failed: %d %s", resp.StatusCode, string(raw))
	}
	resp, _ = doJSON(http.MethodGet, "/api/v1/meetings/"+burnMtg.ID, nil, sessionCookie)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("Stage 12: expected 404 after DELETE meeting, got %d", resp.StatusCode)
	}
}
