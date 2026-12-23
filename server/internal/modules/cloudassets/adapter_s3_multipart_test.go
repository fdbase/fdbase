package cloudassets

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/sha256"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
)

type fakeMultipartUpload struct {
	key   string
	parts map[int][]byte
}

func TestS3Adapter_MultipartUpload_StreamingAndAbort(t *testing.T) {
	const (
		accessKey = "AKIAMPARTTEST01"
		secretKey = "super-secret-multipart-key-12345"
		region    = "us-east-1"
		bucket    = "fdbase-mp-bucket"
	)

	var (
		mu              sync.Mutex
		objects         = make(map[string][]byte)
		uploads         = make(map[string]*fakeMultipartUpload)
		nextUploadSeq   int
		createCalls     atomic.Int32
		uploadPartCalls atomic.Int32
		completeCalls   atomic.Int32
		abortCalls      atomic.Int32
		failOnPartNum   atomic.Int32
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if err := VerifyS3SigV4(r, body, accessKey, secretKey, region); err != nil {
			http.Error(w, err.Error(), http.StatusForbidden)
			return
		}

		trimmed := strings.TrimPrefix(r.URL.Path, "/")
		if !strings.HasPrefix(trimmed, bucket+"/") {
			http.NotFound(w, r)
			return
		}
		key := strings.TrimPrefix(trimmed, bucket+"/")
		q := r.URL.Query()

		switch r.Method {
		case http.MethodPost:
			// InitiateMultipartUpload: POST /bucket/key?uploads
			if _, hasUploads := q["uploads"]; hasUploads {
				createCalls.Add(1)
				mu.Lock()
				nextUploadSeq++
				uid := fmt.Sprintf("mp-upload-%d", nextUploadSeq)
				uploads[uid] = &fakeMultipartUpload{key: key, parts: make(map[int][]byte)}
				mu.Unlock()
				w.Header().Set("Content-Type", "application/xml")
				fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?>
<InitiateMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Bucket>%s</Bucket>
  <Key>%s</Key>
  <UploadId>%s</UploadId>
</InitiateMultipartUploadResult>`, bucket, key, uid)
				return
			}
			// CompleteMultipartUpload: POST /bucket/key?uploadId=...
			if uid := q.Get("uploadId"); uid != "" {
				var comp struct {
					Parts []struct {
						PartNumber int    `xml:"PartNumber"`
						ETag       string `xml:"ETag"`
					} `xml:"Part"`
				}
				if err := xml.Unmarshal(body, &comp); err != nil {
					http.Error(w, "invalid complete xml", http.StatusBadRequest)
					return
				}
				mu.Lock()
				up, ok := uploads[uid]
				if !ok {
					mu.Unlock()
					http.NotFound(w, r)
					return
				}
				sort.Slice(comp.Parts, func(i, j int) bool {
					return comp.Parts[i].PartNumber < comp.Parts[j].PartNumber
				})
				var merged bytes.Buffer
				for _, p := range comp.Parts {
					chunk, exists := up.parts[p.PartNumber]
					if !exists {
						mu.Unlock()
						http.Error(w, "missing part", http.StatusBadRequest)
						return
					}
					merged.Write(chunk)
				}
				objects[key] = merged.Bytes()
				delete(uploads, uid)
				mu.Unlock()

				completeCalls.Add(1)
				finalSum := md5.Sum(merged.Bytes())
				etag := fmt.Sprintf(`"%s-%d"`, hex.EncodeToString(finalSum[:]), len(comp.Parts))
				w.Header().Set("Content-Type", "application/xml")
				fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?>
<CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <Bucket>%s</Bucket>
  <Key>%s</Key>
  <ETag>%s</ETag>
</CompleteMultipartUploadResult>`, bucket, key, etag)
				return
			}

		case http.MethodPut:
			if uid := q.Get("uploadId"); uid != "" {
				partNum, _ := strconv.Atoi(q.Get("partNumber"))
				uploadPartCalls.Add(1)
				if int32(partNum) == failOnPartNum.Load() {
					http.Error(w, "simulated part failure", http.StatusInternalServerError)
					return
				}
				mu.Lock()
				up, ok := uploads[uid]
				if !ok {
					mu.Unlock()
					http.NotFound(w, r)
					return
				}
				up.parts[partNum] = append([]byte(nil), body...)
				mu.Unlock()
				sum := md5.Sum(body)
				w.Header().Set("ETag", `"`+hex.EncodeToString(sum[:])+`"`)
				w.WriteHeader(http.StatusOK)
				return
			}
			// Single-part PutObject
			mu.Lock()
			objects[key] = append([]byte(nil), body...)
			mu.Unlock()
			sum := md5.Sum(body)
			w.Header().Set("ETag", `"`+hex.EncodeToString(sum[:])+`"`)
			w.WriteHeader(http.StatusOK)
			return

		case http.MethodDelete:
			if uid := q.Get("uploadId"); uid != "" {
				abortCalls.Add(1)
				mu.Lock()
				delete(uploads, uid)
				mu.Unlock()
				w.WriteHeader(http.StatusNoContent)
				return
			}

		case http.MethodGet:
			mu.Lock()
			data, ok := objects[key]
			mu.Unlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
			return
		}

		w.WriteHeader(http.StatusMethodNotAllowed)
	}))
	defer srv.Close()

	pathStyle := true
	const partSize = 64 // small threshold to test multi-part streaming deterministically
	adapter, err := NewS3Adapter(S3Config{
		Endpoint:               srv.URL,
		Region:                 region,
		AccessKeyID:            accessKey,
		SecretAccessKey:        secretKey,
		UsePathStyle:           &pathStyle,
		AllowLoopback:          true,
		MultipartPartSizeBytes: partSize,
		HTTPClient:             srv.Client(),
	})
	if err != nil {
		t.Fatalf("NewS3Adapter: %v", err)
	}

	ctx := context.Background()
	rootRef := "s3://" + bucket + "/media"

	// 1. Multi-chunk streaming upload: 3 full parts (64B each) + 27B tail = 219 bytes.
	payload := make([]byte, 219)
	for i := range payload {
		payload[i] = byte('A' + (i % 26))
	}
	wantSHA := sha256.Sum256(payload)
	wantSHAHex := hex.EncodeToString(wantSHA[:])

	// Send chunks in arbitrary sizes (40, 50, 80, 49) to exercise buffering & immediate flush.
	chunkSizes := []int{40, 50, 80, 49}
	var (
		offset int64
		sessID string
		last   ResumableWriteResult
	)
	for idx, sz := range chunkSizes {
		final := idx == len(chunkSizes)-1
		res, err := adapter.ResumableWrite(ctx, rootRef, ResumableWriteRequest{
			UploadSessionID: sessID,
			RelPath:         "videos/clip.bin",
			MimeType:        "application/octet-stream",
			ChunkOffset:     offset,
			Data:            payload[offset : offset+int64(sz)],
			Final:           final,
		})
		if err != nil {
			t.Fatalf("chunk %d failed: %v", idx, err)
		}
		sessID = res.UploadSessionID
		offset += int64(sz)
		last = res

		if !final {
			// Verify pending memory never grows >= partSize after flush.
			adapter.mu.Lock()
			s := adapter.sessions[sessID]
			adapter.mu.Unlock()
			if s == nil {
				t.Fatalf("expected active session before final")
			}
			s.mu.Lock()
			pendingLen := len(s.pending)
			s.mu.Unlock()
			if pendingLen >= partSize {
				t.Fatalf("pending buffer leaked beyond partSize: got %d >= %d", pendingLen, partSize)
			}
		}
	}

	if !last.Completed || last.SizeBytes != int64(len(payload)) || last.SHA256 != wantSHAHex {
		t.Fatalf("unexpected multipart result: %+v (want sha=%s)", last, wantSHAHex)
	}
	if createCalls.Load() != 1 || uploadPartCalls.Load() != 4 || completeCalls.Load() != 1 {
		t.Fatalf("unexpected multipart RPC counts: create=%d parts=%d complete=%d",
			createCalls.Load(), uploadPartCalls.Load(), completeCalls.Load())
	}
	got, err := adapter.RangeRead(ctx, rootRef, last.ExternalID, 0, 0)
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("multipart read-back mismatch: len=%d err=%v", len(got), err)
	}

	// 2. Non-contiguous chunk offset must fail cleanly with ErrInvalidInput.
	p1, err := adapter.ResumableWrite(ctx, rootRef, ResumableWriteRequest{
		RelPath:     "videos/bad-offset.bin",
		ChunkOffset: 0,
		Data:        bytes.Repeat([]byte("x"), 70), // promotes to multipart (1 part flushed, 6B pending)
		Final:       false,
	})
	if err != nil {
		t.Fatalf("start session for bad-offset: %v", err)
	}
	if _, err := adapter.ResumableWrite(ctx, rootRef, ResumableWriteRequest{
		UploadSessionID: p1.UploadSessionID,
		RelPath:         "videos/bad-offset.bin",
		ChunkOffset:     999,
		Data:            []byte("oops"),
		Final:           true,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for non-contiguous offset, got %v", err)
	}
	// Explicit AbortUpload must abort the remote multipart upload and release session.
	if err := adapter.AbortUpload(ctx, p1.UploadSessionID); err != nil {
		t.Fatalf("AbortUpload failed: %v", err)
	}
	if abortCalls.Load() != 1 {
		t.Fatalf("expected 1 AbortMultipartUpload after AbortUpload, got %d", abortCalls.Load())
	}

	// 3. Simulated remote UploadPart failure must auto-abort multipart upload to avoid orphan parts.
	failOnPartNum.Store(2)
	_, err = adapter.ResumableWrite(ctx, rootRef, ResumableWriteRequest{
		RelPath:     "videos/fail-part2.bin",
		ChunkOffset: 0,
		Data:        bytes.Repeat([]byte("z"), 130), // triggers part 1 (ok) and part 2 (500)
		Final:       true,
	})
	if err == nil {
		t.Fatalf("expected failure when part 2 returns HTTP 500")
	}
	if abortCalls.Load() != 2 {
		t.Fatalf("expected automatic AbortMultipartUpload on part 2 failure (count=2), got %d", abortCalls.Load())
	}

	mu.Lock()
	leakedUploads := len(uploads)
	mu.Unlock()
	if leakedUploads != 0 {
		t.Fatalf("expected 0 leaked remote multipart uploads, got %d", leakedUploads)
	}
}
