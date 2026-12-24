package meetings

import (
	"archive/zip"
	"bytes"
	"compress/zlib"
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// makeTestWAV constructs a valid RIFF/WAVE payload with optional extra chunks (e.g. odd-length JUNK)
// and configurable format/sampleRate/channels/bitsPerSample/durationMS.
func makeTestWAV(audioFormat, channels uint16, sampleRate uint32, bitsPerSample uint16, durationMS int, extraJunk []byte) []byte {
	blockAlign := channels * (bitsPerSample / 8)
	byteRate := sampleRate * uint32(blockAlign)
	numSamples := int(sampleRate) * durationMS / 1000
	dataLen := numSamples * int(blockAlign)
	pcm := make([]byte, dataLen)
	for i := range pcm {
		pcm[i] = byte(i % 251)
	}

	var chunks bytes.Buffer
	// Optional odd-length JUNK chunk before fmt to exercise RIFF word-alignment padding.
	if len(extraJunk) > 0 {
		chunks.WriteString("JUNK")
		_ = binary.Write(&chunks, binary.LittleEndian, uint32(len(extraJunk)))
		chunks.Write(extraJunk)
		if len(extraJunk)%2 == 1 {
			chunks.WriteByte(0)
		}
	}
	chunks.WriteString("fmt ")
	_ = binary.Write(&chunks, binary.LittleEndian, uint32(16))
	_ = binary.Write(&chunks, binary.LittleEndian, audioFormat)
	_ = binary.Write(&chunks, binary.LittleEndian, channels)
	_ = binary.Write(&chunks, binary.LittleEndian, sampleRate)
	_ = binary.Write(&chunks, binary.LittleEndian, byteRate)
	_ = binary.Write(&chunks, binary.LittleEndian, blockAlign)
	_ = binary.Write(&chunks, binary.LittleEndian, bitsPerSample)

	chunks.WriteString("data")
	_ = binary.Write(&chunks, binary.LittleEndian, uint32(len(pcm)))
	chunks.Write(pcm)

	var out bytes.Buffer
	out.WriteString("RIFF")
	_ = binary.Write(&out, binary.LittleEndian, uint32(4+chunks.Len()))
	out.WriteString("WAVE")
	out.Write(chunks.Bytes())
	return out.Bytes()
}

func makeTestDOCX(t *testing.T, files map[string]string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	for name, body := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatalf("zip create %s: %v", name, err)
		}
		if _, err := io.WriteString(w, body); err != nil {
			t.Fatalf("zip write %s: %v", name, err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatalf("zip close: %v", err)
	}
	return buf.Bytes()
}

func TestWAVChunker_ProbeAndSplit(t *testing.T) {
	// Invalid / non-WAV payloads
	if IsWAVPayload([]byte("too short")) {
		t.Fatal("expected short bytes not to be WAV")
	}
	if IsWAVPayload(make([]byte, 64)) {
		t.Fatal("expected zeroed bytes not to be WAV")
	}
	if ProbeWAVDurationMS([]byte("not wav")) != 0 {
		t.Fatal("expected 0ms duration for non-WAV")
	}
	chunks, split, err := SplitWAVIfNeeded([]byte("not wav"), 4096)
	if err != nil || split || chunks != nil {
		t.Fatalf("expected (nil, false, nil) for non-WAV, got (%v, %v, %v)", chunks, split, err)
	}

	// Valid PCM WAV with odd-length JUNK chunk (word alignment) and zeroed blockAlign/byteRate recovery
	wav := makeTestWAV(1, 1, 16000, 16, 1000, []byte("abc"))
	if !IsWAVPayload(wav) {
		t.Fatal("expected valid PCM WAV with odd JUNK chunk")
	}
	if dur := ProbeWAVDurationMS(wav); dur != 1000 {
		t.Fatalf("expected 1000ms duration, got %d", dur)
	}

	// Zero out byteRate & blockAlign inside fmt chunk to verify fallback calculation
	wavZeroRates := makeTestWAV(1, 2, 8000, 16, 500, nil)
	binary.LittleEndian.PutUint32(wavZeroRates[28:32], 0)
	binary.LittleEndian.PutUint16(wavZeroRates[32:34], 0)
	if dur := ProbeWAVDurationMS(wavZeroRates); dur != 500 {
		t.Fatalf("expected 500ms duration with recovered byteRate/blockAlign, got %d", dur)
	}

	// Below maxChunkBytes -> single chunk, didSplit=false (also exercises default maxChunkBytes when <= 44+1024)
	single, didSplit, err := SplitWAVIfNeeded(wav, 100)
	if err != nil || didSplit || len(single) != 1 || single[0].DurationMS != 1000 {
		t.Fatalf("expected single unsplit chunk on small cap fallback, got len=%d split=%v err=%v", len(single), didSplit, err)
	}

	// Multi-chunk split for 16kHz 16-bit mono (32000 B/s -> 1s = 32044 B) with maxChunkBytes=12000 -> 3 chunks
	splitChunks, didSplit, err := SplitWAVIfNeeded(wav, 12000)
	if err != nil || !didSplit || len(splitChunks) < 3 {
		t.Fatalf("expected >=3 split chunks, got len=%d split=%v err=%v", len(splitChunks), didSplit, err)
	}
	var totalDur int64
	for i, ch := range splitChunks {
		if ch.Index != i {
			t.Fatalf("chunk %d index mismatch: %d", i, ch.Index)
		}
		if len(ch.Data) > 12000 {
			t.Fatalf("chunk %d exceeds maxChunkBytes: %d", i, len(ch.Data))
		}
		if !IsWAVPayload(ch.Data) {
			t.Fatalf("chunk %d is not a valid WAV", i)
		}
		if ProbeWAVDurationMS(ch.Data) != ch.DurationMS {
			t.Fatalf("chunk %d probed duration %d != reported %d", i, ProbeWAVDurationMS(ch.Data), ch.DurationMS)
		}
		if i > 0 && ch.OffsetMS <= splitChunks[i-1].OffsetMS {
			t.Fatalf("chunk %d offset %d not strictly greater than prev %d", i, ch.OffsetMS, splitChunks[i-1].OffsetMS)
		}
		totalDur += ch.DurationMS
	}
	if totalDur < 990 || totalDur > 1010 {
		t.Fatalf("expected total split duration ~1000ms, got %d", totalDur)
	}

	// IEEE float (format=3) splits cleanly
	floatWAV := makeTestWAV(3, 1, 8000, 32, 500, nil)
	fChunks, fSplit, err := SplitWAVIfNeeded(floatWAV, 8000)
	if err != nil || !fSplit || len(fChunks) < 2 {
		t.Fatalf("expected IEEE float WAV to split cleanly, got len=%d split=%v err=%v", len(fChunks), fSplit, err)
	}

	// Compressed WAV (e.g. A-law format=6) exceeding maxChunkBytes -> ErrInvalidInput
	compWAV := makeTestWAV(6, 1, 8000, 8, 2000, nil)
	if _, _, err := SplitWAVIfNeeded(compWAV, 4096); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for compressed oversized WAV, got %v", err)
	}
}

func TestOpenAICompatibleASRClient_MultiChunkDiarizeAndErrors(t *testing.T) {
	// Nil client guards
	var nilClient *OpenAICompatibleASRClient
	if nilClient.Endpoint() != "" || nilClient.Model() != "" {
		t.Fatal("expected empty endpoint/model for nil client")
	}
	if _, err := nilClient.Transcribe(context.Background(), TranscribeRequest{Audio: []byte("abc")}); !errors.Is(err, ErrASRNotConfigured) {
		t.Fatalf("expected ErrASRNotConfigured for nil client, got %v", err)
	}

	// ASRHTTPError formatting with and without message
	e1 := &ASRHTTPError{StatusCode: 502, Message: "bad gateway"}
	e2 := &ASRHTTPError{StatusCode: 503}
	if !strings.Contains(e1.Error(), "bad gateway") || !strings.Contains(e2.Error(), "503") {
		t.Fatalf("unexpected ASRHTTPError strings: %q / %q", e1.Error(), e2.Error())
	}

	t.Run("multi-chunk WAV stitching and hotwords", func(t *testing.T) {
		var calls atomic.Int32
		var seenFilenames []string
		var gotPrompt string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			idx := int(calls.Add(1))
			_ = r.ParseMultipartForm(16 << 20)
			if gotPrompt == "" {
				gotPrompt = r.FormValue("prompt")
			}
			_, hdr, err := r.FormFile("file")
			if err == nil && hdr != nil {
				seenFilenames = append(seenFilenames, hdr.Filename)
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"language": "en",
				"duration": 0.4,
				"text":     fmt.Sprintf("chunk %d text", idx),
				"segments": []map[string]any{
					{"id": 0, "start": 0.1, "end": 0.35, "speaker": "Alice", "text": fmt.Sprintf("Segment from part %d", idx)},
				},
			})
		}))
		defer srv.Close()

		c, err := NewOpenAICompatibleASRClient(ASRConfig{
			BaseURL:       srv.URL,
			Model:         "whisper-1",
			MaxChunkBytes: 12000,
			Timeout:       5 * time.Second,
		})
		if err != nil {
			t.Fatalf("NewOpenAICompatibleASRClient: %v", err)
		}

		// Empty audio -> ErrInvalidInput
		if _, err := c.Transcribe(context.Background(), TranscribeRequest{}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for empty audio, got %v", err)
		}

		// Cancelled ctx -> context.Canceled
		cctx, cancel := context.WithCancel(context.Background())
		cancel()
		if _, err := c.Transcribe(cctx, TranscribeRequest{Audio: []byte("abc")}); !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", err)
		}

		// Oversized PCM WAV triggers multi-chunk split & timestamp stitching
		bigWAV := makeTestWAV(1, 1, 16000, 16, 1000, nil) // ~32KB > 12KB
		res, err := c.Transcribe(context.Background(), TranscribeRequest{
			Filename: "standup.wav",
			Audio:    bigWAV,
			Prompt:   "Weekly engineering sync",
			Hotwords: []string{"FDBase", "PG17"},
		})
		if err != nil {
			t.Fatalf("multi-chunk Transcribe failed: %v", err)
		}
		if res.ChunkCount < 3 || len(res.Segments) < 3 {
			t.Fatalf("expected >=3 chunks & segments, got chunks=%d segs=%d", res.ChunkCount, len(res.Segments))
		}
		if res.Language != "en" || !strings.Contains(res.Text, "chunk 1 text") || !strings.Contains(res.Text, "chunk 3 text") {
			t.Fatalf("unexpected stitched text/lang: lang=%q text=%q", res.Language, res.Text)
		}
		if res.Segments[1].StartMS <= res.Segments[0].StartMS || res.Segments[2].StartMS <= res.Segments[1].StartMS {
			t.Fatalf("expected monotonically increasing stitched timestamps: %+v", res.Segments)
		}
		if !strings.Contains(gotPrompt, "Domain terms: FDBase, PG17") {
			t.Fatalf("expected hotwords appended to prompt, got %q", gotPrompt)
		}
		if len(seenFilenames) < 3 || seenFilenames[0] != "standup-part01.wav" {
			t.Fatalf("expected -part01.wav naming, got %v", seenFilenames)
		}
	})

	t.Run("diarize model omits prompt and parses utterances", func(t *testing.T) {
		var gotRespFmt, gotPrompt string
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_ = r.ParseMultipartForm(8 << 20)
			gotRespFmt = r.FormValue("response_format")
			gotPrompt = r.FormValue("prompt")
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"language": "zh",
				"duration": 15.0,
				"utterances": []map[string]any{
					{"start": 1.0, "end": 5.5, "speaker_label": "Speaker 1", "text": "讨论下季度发布计划"},
					{"start": 6.0, "end": 12.0, "speaker_name": "李华", "text": "周五前锁定接口文档"},
				},
			})
		}))
		defer srv.Close()

		c, err := NewOpenAICompatibleASRClient(ASRConfig{
			BaseURL: srv.URL,
			Model:   "gpt-4o-transcribe-diarize",
		})
		if err != nil {
			t.Fatalf("NewOpenAICompatibleASRClient: %v", err)
		}
		res, err := c.Transcribe(context.Background(), TranscribeRequest{
			Audio:    []byte("FAKE_OGG"),
			Prompt:   "should be omitted for diarize",
			Hotwords: []string{"FDBase"},
		})
		if err != nil {
			t.Fatalf("diarize Transcribe failed: %v", err)
		}
		if gotRespFmt != "diarized_json" || gotPrompt != "" {
			t.Fatalf("expected diarized_json with omitted prompt, got fmt=%q prompt=%q", gotRespFmt, gotPrompt)
		}
		if len(res.Segments) != 2 || res.Segments[0].Speaker != "Speaker 1" || res.Segments[1].Speaker != "李华" {
			t.Fatalf("unexpected diarized segments: %+v", res.Segments)
		}
	})

	t.Run("non-WAV oversized rejection and chunk failure propagation", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(`{"error":{"message":"whisper overloaded"}}`))
		}))
		defer srv.Close()

		c, err := NewOpenAICompatibleASRClient(ASRConfig{
			BaseURL:       srv.URL,
			MaxChunkBytes: 12000,
		})
		if err != nil {
			t.Fatalf("NewOpenAICompatibleASRClient: %v", err)
		}

		// Non-WAV > 24 MiB rejected cleanly
		hugeNonWAV := make([]byte, maxNonWAVDirectBytes+1)
		if _, err := c.Transcribe(context.Background(), TranscribeRequest{Filename: "huge.mp3", Audio: hugeNonWAV}); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("expected ErrInvalidInput for >24MiB non-WAV, got %v", err)
		}

		// Multi-chunk WAV propagates upstream 500 error with chunk context
		bigWAV := makeTestWAV(1, 1, 16000, 16, 1000, nil)
		_, err = c.Transcribe(context.Background(), TranscribeRequest{Filename: "fail.wav", Audio: bigWAV})
		if !errors.Is(err, ErrASRFailed) || !strings.Contains(err.Error(), "chunk 1/") {
			t.Fatalf("expected ErrASRFailed with chunk 1/ prefix, got %v", err)
		}
	})
}

func TestAttachmentsParser_AllFormatsAndGuardrails(t *testing.T) {
	// Empty payload -> failed
	emptyRes := ParseAttachmentBytes("notes.md", "text/markdown", nil)
	if emptyRes.ParseStatus != AttachmentParseFailed || emptyRes.Kind != AttachmentKindNotes {
		t.Fatalf("unexpected empty result: %+v", emptyRes)
	}

	// SRT valid & invalid
	srtOK := ParseAttachmentBytes("cap.srt", "", []byte("1\n00:00:01,000 --> 00:00:04,000\nAlice: Hello team.\n"))
	if srtOK.ParseStatus != AttachmentParseReady || srtOK.Kind != AttachmentKindTranscript || srtOK.ParsedTranscript == nil || len(srtOK.ParsedTranscript.Segments) != 1 {
		t.Fatalf("unexpected SRT valid result: %+v", srtOK)
	}
	srtBad := ParseAttachmentBytes("bad.srt", "application/x-subrip", []byte("no cues here"))
	if srtBad.ParseStatus != AttachmentParseFailed {
		t.Fatalf("expected failed SRT parse, got %+v", srtBad)
	}

	// VTT valid & invalid
	vttOK := ParseAttachmentBytes("cap.vtt", "text/vtt", []byte("WEBVTT\n\n00:00:02.000 --> 00:00:05.000\n<v Bob>Ready to launch.</v>\n"))
	if vttOK.ParseStatus != AttachmentParseReady || vttOK.ParsedTranscript == nil || vttOK.ParsedTranscript.Segments[0].Speaker != "Bob" {
		t.Fatalf("unexpected VTT valid result: %+v", vttOK)
	}
	vttBad := ParseAttachmentBytes("bad.vtt", "text/vtt", []byte("WEBVTT\n\nno cue"))
	if vttBad.ParseStatus != AttachmentParseFailed {
		t.Fatalf("expected failed VTT parse, got %+v", vttBad)
	}

	// DOCX valid (paragraphs, tab, br, table rows/cells)
	docxXML := `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>Project Brief</w:t><w:tab/><w:t>v2</w:t><w:br/><w:t>Second line</w:t></w:r></w:p>
    <w:tbl>
      <w:tr>
        <w:tc><w:p><w:r><w:t>Owner</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>Alice</w:t><w:tab/><w:br/><w:t>Lead</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`
	docxBytes := makeTestDOCX(t, map[string]string{"word/document.xml": docxXML})
	docxRes := ParseAttachmentBytes("brief.docx", "", docxBytes)
	if docxRes.ParseStatus != AttachmentParseReady || !strings.Contains(docxRes.ExtractedText, "Project Brief\tv2\nSecond line") || !strings.Contains(docxRes.ExtractedText, "| Owner | Alice  Lead |") {
		t.Fatalf("unexpected DOCX parse result: %+v", docxRes)
	}

	// DOCX empty paragraphs -> fallback
	emptyDocx := makeTestDOCX(t, map[string]string{"word/document.xml": `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p/></w:body></w:document>`})
	if r := ParseAttachmentBytes("empty.docx", "", emptyDocx); r.ParseStatus != AttachmentParseFallback {
		t.Fatalf("expected fallback for empty DOCX, got %+v", r)
	}

	// DOCX missing word/document.xml -> failed
	noDocXML := makeTestDOCX(t, map[string]string{"other.xml": "<a/>"})
	if r := ParseAttachmentBytes("missing.docx", "", noDocXML); r.ParseStatus != AttachmentParseFailed {
		t.Fatalf("expected failed for missing document.xml, got %+v", r)
	}

	// DOCX invalid zip -> failed
	if r := ParseAttachmentBytes("corrupt.docx", "", []byte("not a zip")); r.ParseStatus != AttachmentParseFailed {
		t.Fatalf("expected failed for corrupt DOCX, got %+v", r)
	}

	// DOCX malformed XML -> failed
	badXMLDocx := makeTestDOCX(t, map[string]string{"word/document.xml": "<w:document><unclosed>"})
	if r := ParseAttachmentBytes("badxml.docx", "", badXMLDocx); r.ParseStatus != AttachmentParseFailed {
		t.Fatalf("expected failed for malformed DOCX XML, got %+v", r)
	}

	// DOCX entry-count ZipBomb guard (>256 entries)
	manyFiles := make(map[string]string, maxDOCXEntries+2)
	for i := 0; i <= maxDOCXEntries; i++ {
		manyFiles[fmt.Sprintf("f%03d.txt", i)] = "x"
	}
	manyFiles["word/document.xml"] = docxXML
	bombDocx := makeTestDOCX(t, manyFiles)
	if r := ParseAttachmentBytes("bomb.docx", "", bombDocx); r.ParseStatus != AttachmentParseFailed || !strings.Contains(r.ParseError, "maximum entry count") {
		t.Fatalf("expected ZipBomb entry count failure, got %+v", r)
	}

	// PDF FlateDecode compressed stream with literal escapes, nested parens, octal, hex ASCII & UTF-16BE, Td/T*
	pdfStreamContent := "BT /F1 12 Tf (Hello \\(World\\) \\n\\r\\t\\b\\f\\\\ \\101) Tj 0 -14 Td <48656c6c6f> Tj T* <FEFF4E2D6587> Tj << /Ignore 1 >> <41> Tj ET"
	var zbuf bytes.Buffer
	zw := zlib.NewWriter(&zbuf)
	_, _ = zw.Write([]byte(pdfStreamContent))
	_ = zw.Close()
	var pdfBuf bytes.Buffer
	pdfBuf.WriteString("%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\n")
	pdfBuf.Write(zbuf.Bytes())
	pdfBuf.WriteString("\nendstream\nendobj\n%%EOF")
	pdfRes := ParseAttachmentBytes("spec.pdf", "application/pdf", pdfBuf.Bytes())
	if pdfRes.ParseStatus != AttachmentParseReady ||
		!strings.Contains(pdfRes.ExtractedText, "Hello (World)") ||
		!strings.Contains(pdfRes.ExtractedText, "A") ||
		!strings.Contains(pdfRes.ExtractedText, "中文") {
		t.Fatalf("unexpected FlateDecode PDF result: %+v", pdfRes)
	}

	// Inline BT..ET PDF without stream wrapper + odd-length hex + Latin-1 fallback
	inlinePDF := append([]byte("%PDF-1.4\nBT (Inline "), byte(0xE9))
	inlinePDF = append(inlinePDF, []byte(") Tj <414> Tj ET\n%%EOF")...)
	inlineRes := ParseAttachmentBytes("inline.pdf", "", inlinePDF)
	if inlineRes.ParseStatus != AttachmentParseReady || !strings.Contains(inlineRes.ExtractedText, "Inline") {
		t.Fatalf("unexpected inline PDF result: %+v", inlineRes)
	}

	// Encrypted PDF -> fallback
	encPDF := []byte("%PDF-1.7\n1 0 obj << /Encrypt 2 0 R >> endobj")
	if r := ParseAttachmentBytes("enc.pdf", "", encPDF); r.ParseStatus != AttachmentParseFallback || !strings.Contains(r.ParseError, "encrypted") {
		t.Fatalf("expected encrypted PDF fallback, got %+v", r)
	}

	// Scanned/empty PDF -> fallback
	scannedPDF := []byte("%PDF-1.4\n1 0 obj << /Type /Page >> endobj\n%%EOF")
	if r := ParseAttachmentBytes("scan.pdf", "", scannedPDF); r.ParseStatus != AttachmentParseFallback || !strings.Contains(r.ParseError, "scanned") {
		t.Fatalf("expected scanned PDF fallback, got %+v", r)
	}

	// Invalid PDF header -> fallback
	if r := ParseAttachmentBytes("fake.pdf", "", []byte("not a pdf")); r.ParseStatus != AttachmentParseFallback {
		t.Fatalf("expected invalid PDF header fallback, got %+v", r)
	}

	// Plain text / markdown / whitespace-only / UTF-8 unknown ext / binary unknown ext / slides kind
	mdRes := ParseAttachmentBytes("agenda.md", "", []byte("# Agenda\r\n- Item 1"))
	if mdRes.ParseStatus != AttachmentParseReady || mdRes.Kind != AttachmentKindNotes || mdRes.ExtractedText != "# Agenda\n- Item 1" {
		t.Fatalf("unexpected md result: %+v", mdRes)
	}
	wsRes := ParseAttachmentBytes("blank.txt", "text/plain", []byte("   \n\t "))
	if wsRes.ParseStatus != AttachmentParseFallback {
		t.Fatalf("expected fallback for whitespace text, got %+v", wsRes)
	}
	utf8Unknown := ParseAttachmentBytes("deck.pptx", "", []byte("plain utf8 text"))
	if utf8Unknown.ParseStatus != AttachmentParseReady || utf8Unknown.Kind != AttachmentKindSlides {
		t.Fatalf("unexpected slides utf8 fallback result: %+v", utf8Unknown)
	}
	binSlides := ParseAttachmentBytes("deck.bin", "application/vnd.ms-powerpoint.presentation", []byte{0x00, 0xFF, 0x01})
	if binSlides.ParseStatus != AttachmentParseFallback || binSlides.Kind != AttachmentKindSlides {
		t.Fatalf("unexpected binary slides result: %+v", binSlides)
	}

	// clipAttachmentRunes truncation
	hugeText := strings.Repeat("a", maxExtractedTextRunes+50)
	clipped := clipAttachmentRunes(hugeText)
	if !strings.HasSuffix(clipped, "...[truncated]") {
		t.Fatalf("expected truncated suffix, got len=%d", len(clipped))
	}
}

func TestExportMarkdownSRTAndVTT(t *testing.T) {
	if FormatSRTTimestamp(-50) != "00:00:00,000" || FormatSRTTimestamp(3661234) != "01:01:01,234" {
		t.Fatalf("unexpected FormatSRTTimestamp: %s / %s", FormatSRTTimestamp(-50), FormatSRTTimestamp(3661234))
	}
	if FormatVTTTimestamp(-50) != "00:00:00.000" || FormatVTTTimestamp(3661234) != "01:01:01.234" {
		t.Fatalf("unexpected FormatVTTTimestamp: %s / %s", FormatVTTTimestamp(-50), FormatVTTTimestamp(3661234))
	}

	fullMtg := Meeting{
		ID:          "m-1",
		Title:       "Q4 Architecture Sync",
		DurationSec: 125,
		TemplateKey: TemplateReview,
		Speakers: []SpeakerStat{
			{Name: "Alice", Ratio: 0.6},
			{Name: "Bob", Ratio: 0.4},
		},
		Chapters: []Chapter{
			{ID: "c1", Title: "Kickoff", Summary: "Reviewed goals", StartMS: 10000},
			{ID: "c2", Title: "Next Steps", Summary: "Assigned tasks", StartMS: 60000, Timestamp: "00:01:00"},
		},
		EnhancedMD:  "## Summary\nWe agreed on PG17 isolation.",
		UserNotesMD: "- Confirm PG17 tests",
		ActionItems: []ActionItem{
			{ID: "a1", Title: "Ship PR", Owner: "Alice", DueDate: "2026-09-01", Timestamp: "00:01:05", Status: "open"},
			{ID: "a2", Title: "Setup CI", Status: "done"},
		},
		Keywords: []Keyword{
			{Term: "PG17", Count: 3},
		},
		Attachments: []Attachment{
			{Filename: "design.pdf", Kind: AttachmentKindDocument, ParseStatus: AttachmentParseReady, CharCount: 420},
		},
		Segments: []TranscriptSegment{
			{ID: "s1", StartSec: 5, EndSec: 0, SpeakerName: "Alice", Text: "Welcome everyone."},
			{ID: "s2", StartMS: 12000, EndMS: 0, Text: "Unattributed remark."},
		},
	}

	md := ExportMarkdown(fullMtg)
	for _, want := range []string{
		"# Q4 Architecture Sync",
		"- Duration: 00:02:05",
		"- Template: `review`",
		"- Speakers: Alice (60%), Bob (40%)",
		"## Chapters",
		"- **[00:00:10] Kickoff**: Reviewed goals",
		"## AI Summary",
		"- [ ] Ship PR (Owner: Alice) (Due: 2026-09-01) [00:01:05]",
		"- [x] Setup CI",
		"## User Notes",
		"`PG17` (3)",
		"**design.pdf** (`document`, ready, 420 chars)",
		"- **[00:00:00] Alice**: Welcome everyone.",
		"- **[00:00:12]** Unattributed remark.",
	} {
		if !strings.Contains(md, want) {
			t.Fatalf("ExportMarkdown missing %q:\n%s", want, md)
		}
	}

	srt := ExportSRT(fullMtg)
	if !strings.Contains(srt, "1\n00:00:05,000 --> 00:00:12,000\nAlice: Welcome everyone.\n") ||
		!strings.Contains(srt, "2\n00:00:12,000 --> 00:00:14,000\nUnattributed remark.\n") {
		t.Fatalf("unexpected ExportSRT:\n%s", srt)
	}

	vtt := ExportVTT(fullMtg)
	if !strings.HasPrefix(vtt, "WEBVTT\n\n") ||
		!strings.Contains(vtt, "00:00:05.000 --> 00:00:12.000\n<v Alice>Welcome everyone.</v>\n") ||
		!strings.Contains(vtt, "00:00:12.000 --> 00:00:14.000\nUnattributed remark.\n") {
		t.Fatalf("unexpected ExportVTT:\n%s", vtt)
	}

	// Empty segments with raw TranscriptMD fallback & completely empty ExportSRT
	rawOnly := Meeting{Title: "Raw Only", TranscriptMD: "Plain text without timestamps"}
	if mdRaw := ExportMarkdown(rawOnly); !strings.Contains(mdRaw, "## Transcript") {
		t.Fatalf("expected Transcript section for raw TranscriptMD: %s", mdRaw)
	}
	if ExportSRT(Meeting{Title: "Empty"}) != "" {
		t.Fatal("expected empty SRT for empty meeting")
	}
	if ExportVTT(Meeting{Title: "Empty"}) != "WEBVTT\n\n" {
		t.Fatal("expected header-only VTT for empty meeting")
	}
}

func TestHelpers_ParsersMergeFiltersValidatorsAndNilSafety(t *testing.T) {
	// EmbeddedMigrations lists both 0001 and 0002 in order
	migs := EmbeddedMigrations()
	if len(migs) < 2 || migs[0] != "0001_mod_meetings.sql" || migs[1] != "0002_mod_meetings_v2.sql" {
		t.Fatalf("unexpected EmbeddedMigrations: %v", migs)
	}

	// Timestamp & anchor helpers
	if FormatTimestamp(-10) != "00:00:00" {
		t.Fatal("negative FormatTimestamp should clamp to 00:00:00")
	}
	if ms, ok := ParseTimestampMS("01:02:03.450"); !ok || ms != 3723450 {
		t.Fatalf("unexpected ParseTimestampMS: %d %v", ms, ok)
	}
	if ms, ok := ParseTimestampMS("02:05,25"); !ok || ms != 125250 {
		t.Fatalf("unexpected mm:ss,cc ParseTimestampMS: %d %v", ms, ok)
	}
	if _, ok := ParseTimestampMS("bad"); ok {
		t.Fatal("expected ParseTimestampMS to reject bad input")
	}
	if sec, ok := ParseTimestamp("00:01:30"); !ok || sec != 90 {
		t.Fatalf("unexpected ParseTimestamp: %d %v", sec, ok)
	}
	if ms, ok := ParseAnchorTimeMS("t=12345"); !ok || ms != 12345 {
		t.Fatalf("unexpected ParseAnchorTimeMS ms: %d %v", ms, ok)
	}
	if ms, ok := ParseAnchorTimeMS("t=00:01:05"); !ok || ms != 65000 {
		t.Fatalf("unexpected ParseAnchorTimeMS hms: %d %v", ms, ok)
	}
	if _, ok := ParseAnchorTimeMS("not-an-anchor"); ok {
		t.Fatal("expected ParseAnchorTimeMS to reject invalid input")
	}

	// ParseTranscript edge branches
	emptyP, err := ParseTranscript("   ", "")
	if err != nil || len(emptyP.Segments) != 0 {
		t.Fatalf("expected empty parsed transcript, got %+v err=%v", emptyP, err)
	}
	if _, err := ParseTranscript("hello", "unknown_fmt"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for unsupported format, got %v", err)
	}
	vttAuto, err := ParseTranscript("WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHi", FormatAuto)
	if err != nil || len(vttAuto.Segments) != 1 {
		t.Fatalf("expected auto VTT parse, got %+v err=%v", vttAuto, err)
	}
	srtAuto, err := ParseTranscript("1\n00:00:01,000 --> 00:00:03,000\nHi", FormatAuto)
	if err != nil || len(srtAuto.Segments) != 1 {
		t.Fatalf("expected auto SRT parse, got %+v err=%v", srtAuto, err)
	}
	arrJSON, err := ParseTranscript(`[{"start_ms":2000,"end_ms":5000,"speaker":"Kim","text":"Array format"}]`, FormatJSON)
	if err != nil || len(arrJSON.Segments) != 1 || arrJSON.Segments[0].StartMS != 2000 {
		t.Fatalf("expected JSON array parse, got %+v err=%v", arrJSON, err)
	}

	// Validators
	if isValidSource("bogus") || isValidStatus("bogus") || isValidRetentionPolicy("bogus") || isValidConsentMode("bogus") {
		t.Fatal("expected validators to reject bogus values")
	}
	if !isValidAttachmentKind(AttachmentKindSlides) || isValidAttachmentKind("bogus") {
		t.Fatal("unexpected isValidAttachmentKind")
	}
	if !isValidAttachmentParseStatus(AttachmentParseFallback) || isValidAttachmentParseStatus("bogus") {
		t.Fatal("unexpected isValidAttachmentParseStatus")
	}

	// buildDeterministicChapters across sizes (3, 6, 12, 18 segments + empty text fallback)
	makeSegs := func(n int) []TranscriptSegment {
		out := make([]TranscriptSegment, n)
		for i := range out {
			out[i] = TranscriptSegment{
				ID:      fmt.Sprintf("seg_%d", i),
				StartMS: int64(i * 5000),
				EndMS:   int64((i + 1) * 5000),
				Text:    fmt.Sprintf("Discussion point %d about FDBase storage engine", i),
			}
		}
		return out
	}
	if ch := buildDeterministicChapters(nil, "x", false); len(ch) != 0 {
		t.Fatal("expected 0 chapters for nil segments")
	}
	for _, tc := range []struct{ n, want int }{{3, 2}, {6, 3}, {12, 4}, {18, 5}} {
		if ch := buildDeterministicChapters(makeSegs(tc.n), "Fallback", false); len(ch) != tc.want {
			t.Fatalf("n=%d: expected %d chapters, got %d", tc.n, tc.want, len(ch))
		}
	}
	emptyTextSegs := []TranscriptSegment{{ID: "s1", StartMS: 1000, EndMS: 500, Text: "   "}}
	zhCh := buildDeterministicChapters(emptyTextSegs, "默认", true)
	enCh := buildDeterministicChapters(emptyTextSegs, "Default", false)
	if zhCh[0].Title != "议题 1" || enCh[0].Title != "Topic 1" {
		t.Fatalf("unexpected fallback chapter titles: zh=%+v en=%+v", zhCh[0], enCh[0])
	}

	// clipRunesSimple & collapseSpace
	if clipRunesSimple("hello", 0) != "" || clipRunesSimple("abcdef", 3) != "abc…" {
		t.Fatal("unexpected clipRunesSimple")
	}
	if collapseSpace("  hello \t\n  world  ") != "hello world" {
		t.Fatalf("unexpected collapseSpace: %q", collapseSpace("  hello \t\n  world  "))
	}

	// matchesRecipeFilter
	item := ActionItem{Title: "Update Europe pricing", Owner: "Alice", Priority: "high"}
	if !matchesRecipeFilter("filter: pricing, customs", item) {
		t.Fatal("expected filter match for pricing")
	}
	if matchesRecipeFilter("filter: legal, compliance", item) {
		t.Fatal("expected filter mismatch for legal/compliance")
	}
	if !matchesRecipeFilter("filter: , ", item) {
		t.Fatal("expected empty filter terms to match")
	}

	// mergeEnhanceWithBaseline enriches LLM chapters, keywords, and action items
	mtg := Meeting{
		ID:        "m-merge",
		SpaceSlug: "team-ops",
		Title:     "Merge Test",
		Segments: []TranscriptSegment{
			{ID: "seg_001", StartMS: 10000, EndMS: 20000, Speaker: "Alice", Text: "Kubernetes cluster upgrade is urgent"},
		},
	}
	baseline := DeterministicEnhance(mtg, nil)
	llmOut := &EnhanceOutput{
		EnhancedMD: "# Custom LLM MD",
		Chapters:   []Chapter{{Title: "Infra", Summary: "Cluster work", StartMS: 10000}},
		Keywords:   []Keyword{{Term: "Kubernetes"}, {Term: "UnmatchedTerm"}},
		ActionItems: []ActionItem{
			{Title: "Upgrade cluster", Timestamp: "00:00:10"},
		},
	}
	tplGen, _ := LookupBuiltinTemplate(TemplateGeneral)
	merged := mergeEnhanceWithBaseline(mtg, nil, tplGen, llmOut, baseline)
	if merged.Chapters[0].ID != "chap_1" || merged.Chapters[0].Timestamp != "00:00:10" {
		t.Fatalf("expected merged chapter id & timestamp, got %+v", merged.Chapters[0])
	}
	if len(merged.Keywords[0].SegmentIDs) != 1 || merged.Keywords[0].Count != 1 || merged.Keywords[1].Count != 1 {
		t.Fatalf("unexpected merged keywords: %+v", merged.Keywords)
	}
	if merged.ActionItems[0].ID == "" || merged.ActionItems[0].Status != "open" || merged.ActionItems[0].StartMS != 10000 || !strings.Contains(merged.ActionItems[0].SourceURI, "#t=10000") {
		t.Fatalf("unexpected merged action item: %+v", merged.ActionItems[0])
	}

	// Red-Green regression tests for nil-safety bugs:
	// 1) Module.Sync with nil pool MUST NOT panic.
	modNoPool := NewModule(nil, nil)
	syncRes, err := modNoPool.Sync(context.Background(), extsdk.SourceSyncRequest{SpaceSlug: "any"})
	if err != nil || syncRes == nil || len(syncRes.Documents) != 0 {
		t.Fatalf("expected empty SourceSyncResult for nil-pool module, got res=%+v err=%v", syncRes, err)
	}
	// 2) Service.HandleDomainEvent with nil event MUST NOT panic.
	svcNil := NewService(nil, nil)
	if err := svcNil.HandleDomainEvent(context.Background(), nil); err != nil {
		t.Fatalf("expected nil error for nil domain event, got %v", err)
	}
	var nilSvc *Service
	if err := nilSvc.HandleDomainEvent(context.Background(), &extsdk.DomainEvent{Type: extsdk.EventSpaceDeleted}); err != nil {
		t.Fatalf("expected nil error for nil service, got %v", err)
	}
}
