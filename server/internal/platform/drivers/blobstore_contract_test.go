package drivers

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
	"math"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

// contractS3Object models an object stored in the in-memory RFC-compliant S3 mock server.
type contractS3Object struct {
	data        []byte
	contentType string
	etag        string
	modTime     time.Time
}

type contractS3Server struct {
	server *httptest.Server
	bucket string

	mu              sync.RWMutex
	bucketExists    bool
	objects         map[string]contractS3Object
	uploads         map[string]map[int][]byte
	uploadMeta      map[string]string // uploadID -> contentType
	uploadSeq       int
	singlePuts      atomic.Int64
	multipartCreate atomic.Int64
	multipartParts  atomic.Int64
	multipartDone   atomic.Int64
	multipartAbort  atomic.Int64
}

func newContractS3Server(t testing.TB, bucket string) *contractS3Server {
	t.Helper()
	cs := &contractS3Server{
		bucket:     bucket,
		objects:    make(map[string]contractS3Object),
		uploads:    make(map[string]map[int][]byte),
		uploadMeta: make(map[string]string),
	}

	cs.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		trimmed := strings.TrimPrefix(r.URL.Path, "/")
		q := r.URL.Query()

		// Bucket-level operations: HEAD, PUT (create), GET (ListObjectsV2).
		if trimmed == bucket || trimmed == bucket+"/" {
			switch r.Method {
			case http.MethodHead:
				cs.mu.RLock()
				exists := cs.bucketExists
				cs.mu.RUnlock()
				if !exists {
					http.NotFound(w, r)
					return
				}
				w.WriteHeader(http.StatusOK)
				return
			case http.MethodPut:
				cs.mu.Lock()
				cs.bucketExists = true
				cs.mu.Unlock()
				w.WriteHeader(http.StatusOK)
				return
			case http.MethodGet:
				// ListObjectsV2 prefix query support.
				prefix := q.Get("prefix")
				cs.mu.RLock()
				var keys []string
				for k := range cs.objects {
					if strings.HasPrefix(k, prefix) {
						keys = append(keys, k)
					}
				}
				sort.Strings(keys)
				var sb strings.Builder
				sb.WriteString(`<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><Name>`)
				sb.WriteString(bucket)
				sb.WriteString(`</Name><Prefix>`)
				sb.WriteString(prefix)
				sb.WriteString(`</Prefix><KeyCount>`)
				sb.WriteString(strconv.Itoa(len(keys)))
				sb.WriteString(`</KeyCount><IsTruncated>false</IsTruncated>`)
				for _, k := range keys {
					obj := cs.objects[k]
					sb.WriteString(`<Contents><Key>`)
					sb.WriteString(k)
					sb.WriteString(`</Key><Size>`)
					sb.WriteString(strconv.Itoa(len(obj.data)))
					sb.WriteString(`</Size><ETag>"`)
					sb.WriteString(obj.etag)
					sb.WriteString(`"</ETag></Contents>`)
				}
				sb.WriteString(`</ListBucketResult>`)
				cs.mu.RUnlock()
				w.Header().Set("Content-Type", "application/xml")
				w.WriteHeader(http.StatusOK)
				_, _ = io.WriteString(w, sb.String())
				return
			}
		}

		if !strings.HasPrefix(trimmed, bucket+"/") {
			http.NotFound(w, r)
			return
		}
		key := strings.TrimPrefix(trimmed, bucket+"/")

		switch r.Method {
		case http.MethodPost:
			body, _ := io.ReadAll(r.Body)
			if _, ok := q["uploads"]; ok {
				cs.multipartCreate.Add(1)
				cs.mu.Lock()
				cs.uploadSeq++
				uid := fmt.Sprintf("u-%d", cs.uploadSeq)
				cs.uploads[uid] = make(map[int][]byte)
				ct := r.Header.Get("Content-Type")
				if ct == "" {
					ct = "application/octet-stream"
				}
				cs.uploadMeta[uid] = ct
				cs.mu.Unlock()
				w.Header().Set("Content-Type", "application/xml")
				fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult><Bucket>%s</Bucket><Key>%s</Key><UploadId>%s</UploadId></InitiateMultipartUploadResult>`, bucket, key, uid)
				return
			}
			if uid := q.Get("uploadId"); uid != "" {
				var comp struct {
					Parts []struct {
						PartNumber int    `xml:"PartNumber"`
						ETag       string `xml:"ETag"`
					} `xml:"Part"`
				}
				_ = xml.Unmarshal(body, &comp)
				sort.Slice(comp.Parts, func(i, j int) bool { return comp.Parts[i].PartNumber < comp.Parts[j].PartNumber })
				cs.mu.Lock()
				partsMap := cs.uploads[uid]
				ct := cs.uploadMeta[uid]
				var merged bytes.Buffer
				for _, p := range comp.Parts {
					merged.Write(partsMap[p.PartNumber])
				}
				data := merged.Bytes()
				sum := md5.Sum(data)
				etag := fmt.Sprintf("%s-%d", hex.EncodeToString(sum[:]), len(comp.Parts))
				cs.objects[key] = contractS3Object{
					data:        data,
					contentType: ct,
					etag:        etag,
					modTime:     time.Now().UTC().Truncate(time.Second),
				}
				delete(cs.uploads, uid)
				delete(cs.uploadMeta, uid)
				cs.mu.Unlock()
				cs.multipartDone.Add(1)
				w.Header().Set("Content-Type", "application/xml")
				fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><ETag>"%s"</ETag></CompleteMultipartUploadResult>`, etag)
				return
			}

		case http.MethodPut:
			body, err := io.ReadAll(r.Body)
			if err != nil {
				http.Error(w, "read error", http.StatusBadRequest)
				return
			}
			if uid := q.Get("uploadId"); uid != "" {
				pn, _ := strconv.Atoi(q.Get("partNumber"))
				cs.multipartParts.Add(1)
				cs.mu.Lock()
				if partsMap := cs.uploads[uid]; partsMap != nil {
					partsMap[pn] = append([]byte(nil), body...)
				}
				cs.mu.Unlock()
				sum := md5.Sum(body)
				w.Header().Set("ETag", `"`+hex.EncodeToString(sum[:])+`"`)
				w.WriteHeader(http.StatusOK)
				return
			}
			cs.singlePuts.Add(1)
			ct := r.Header.Get("Content-Type")
			if ct == "" {
				ct = "application/octet-stream"
			}
			sum := md5.Sum(body)
			etag := hex.EncodeToString(sum[:])
			cs.mu.Lock()
			cs.objects[key] = contractS3Object{
				data:        append([]byte(nil), body...),
				contentType: ct,
				etag:        etag,
				modTime:     time.Now().UTC().Truncate(time.Second),
			}
			cs.mu.Unlock()
			w.Header().Set("ETag", `"`+etag+`"`)
			w.WriteHeader(http.StatusOK)
			return

		case http.MethodHead:
			cs.mu.RLock()
			obj, ok := cs.objects[key]
			cs.mu.RUnlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Length", strconv.Itoa(len(obj.data)))
			w.Header().Set("Content-Type", obj.contentType)
			w.Header().Set("ETag", `"`+obj.etag+`"`)
			w.Header().Set("Last-Modified", obj.modTime.Format(http.TimeFormat))
			w.WriteHeader(http.StatusOK)
			return

		case http.MethodGet:
			cs.mu.RLock()
			obj, ok := cs.objects[key]
			cs.mu.RUnlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Content-Type", obj.contentType)
			w.Header().Set("ETag", `"`+obj.etag+`"`)
			w.Header().Set("Last-Modified", obj.modTime.Format(http.TimeFormat))
			if rng := r.Header.Get("Range"); rng != "" {
				start, end, hasRange, rngErr := parseHTTPByteRange(rng, int64(len(obj.data)))
				if rngErr != nil {
					w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", len(obj.data)))
					w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
					return
				}
				if hasRange {
					slice := obj.data[start : end+1]
					w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, len(obj.data)))
					w.Header().Set("Content-Length", strconv.Itoa(len(slice)))
					w.WriteHeader(http.StatusPartialContent)
					_, _ = w.Write(slice)
					return
				}
			}
			w.Header().Set("Content-Length", strconv.Itoa(len(obj.data)))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(obj.data)
			return

		case http.MethodDelete:
			if uid := q.Get("uploadId"); uid != "" {
				cs.multipartAbort.Add(1)
				cs.mu.Lock()
				delete(cs.uploads, uid)
				delete(cs.uploadMeta, uid)
				cs.mu.Unlock()
				w.WriteHeader(http.StatusNoContent)
				return
			}
			cs.mu.Lock()
			delete(cs.objects, key)
			cs.mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.WriteHeader(http.StatusMethodNotAllowed)
	}))
	t.Cleanup(cs.server.Close)
	return cs
}

func (cs *contractS3Server) listKeysWithPrefix(prefix string) []string {
	cs.mu.RLock()
	defer cs.mu.RUnlock()
	var keys []string
	for k := range cs.objects {
		if strings.HasPrefix(k, prefix) {
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	return keys
}

// ============================================================================
// 1. Unified Dual-Driver BlobStore Black-Box Contract Suite
// ============================================================================

func TestBlobStore_DualDriverBlackBoxContract(t *testing.T) {
	const testPartSize = 128

	drivers := []struct {
		name  string
		build func(t *testing.T) (BlobStore, *contractS3Server)
	}{
		{
			name: "LocalCASBlobStore",
			build: func(t *testing.T) (BlobStore, *contractS3Server) {
				s, err := NewLocalCASBlobStore(filepath.Join(t.TempDir(), "cas-root"))
				if err != nil {
					t.Fatalf("NewLocalCASBlobStore: %v", err)
				}
				t.Cleanup(func() { _ = s.Close() })
				return s, nil
			},
		},
		{
			name: "S3BlobStore",
			build: func(t *testing.T) (BlobStore, *contractS3Server) {
				mockS3 := newContractS3Server(t, "contract-bucket")
				s, err := NewS3BlobStore(S3BlobStoreConfig{
					Endpoint:           mockS3.server.URL,
					Bucket:             "contract-bucket",
					Prefix:             "tenant-prefix",
					AccessKeyID:        "ak-contract",
					SecretAccessKey:    "sk-contract",
					UsePathStyle:       true,
					MultipartPartBytes: testPartSize,
					AllowLoopback:      true,
					HTTPClient:         mockS3.server.Client(),
				})
				if err != nil {
					t.Fatalf("NewS3BlobStore: %v", err)
				}
				t.Cleanup(func() { _ = s.Close() })
				return s, mockS3
			},
		},
	}

	for _, drv := range drivers {
		t.Run(drv.name, func(t *testing.T) {
			store, mockS3 := drv.build(t)
			runBlobStoreBlackBoxContract(t, store, testPartSize, mockS3)
		})
	}
}

func runBlobStoreBlackBoxContract(t *testing.T, store BlobStore, partSize int64, mockS3 *contractS3Server) {
	ctx := context.Background()

	t.Run("EnsureReady_Idempotent", func(t *testing.T) {
		if store.Name() == "" {
			t.Fatalf("Name() must be non-empty")
		}
		if err := store.EnsureReady(ctx); err != nil {
			t.Fatalf("EnsureReady #1: %v", err)
		}
		if err := store.EnsureReady(ctx); err != nil {
			t.Fatalf("EnsureReady #2: %v", err)
		}
	})

	t.Run("Put_Get_Stat_SHA256_ContentType_KeyNormalization", func(t *testing.T) {
		payload := make([]byte, 317) // binary + UTF-8 mix
		for i := range payload {
			payload[i] = byte((i*31 + 7) & 0xff)
		}
		wantSum := sha256.Sum256(payload)
		rawKey := "blobs//org-contract/a1/a1b2c3d4e5f6"
		wantCleanKey := "blobs/org-contract/a1/a1b2c3d4e5f6"

		putInfo, err := store.Put(ctx, rawKey, bytes.NewReader(payload), int64(len(payload)), "application/pdf")
		if err != nil {
			t.Fatalf("Put: %v", err)
		}
		if putInfo.Key != wantCleanKey {
			t.Fatalf("Put Key = %q, want canonical %q", putInfo.Key, wantCleanKey)
		}
		if putInfo.SizeBytes != int64(len(payload)) {
			t.Fatalf("Put SizeBytes = %d, want %d", putInfo.SizeBytes, len(payload))
		}
		if putInfo.ContentType != "application/pdf" {
			t.Fatalf("Put ContentType = %q, want application/pdf", putInfo.ContentType)
		}

		// Empty contentType must normalize consistently to application/octet-stream on both drivers.
		defaultCTKey := CASBlobKey("org-contract", "0011223344556677")
		defaultInfo, err := store.Put(ctx, defaultCTKey, bytes.NewReader([]byte("octets")), 6, "")
		if err != nil {
			t.Fatalf("Put default contentType: %v", err)
		}
		if defaultInfo.ContentType != "application/octet-stream" {
			t.Fatalf("default ContentType = %q, want application/octet-stream", defaultInfo.ContentType)
		}

		// Stat (Head) parity.
		statInfo, err := store.Stat(ctx, rawKey)
		if err != nil {
			t.Fatalf("Stat: %v", err)
		}
		if statInfo.Key != wantCleanKey || statInfo.SizeBytes != int64(len(payload)) {
			t.Fatalf("Stat mismatch: %+v", statInfo)
		}

		// Full Get + SHA-256 integrity.
		rc, getInfo, err := store.Get(ctx, rawKey)
		if err != nil {
			t.Fatalf("Get: %v", err)
		}
		got, readErr := io.ReadAll(rc)
		_ = rc.Close()
		if readErr != nil {
			t.Fatalf("ReadAll: %v", readErr)
		}
		if getInfo.Key != wantCleanKey || getInfo.SizeBytes != int64(len(payload)) {
			t.Fatalf("Get info mismatch: %+v", getInfo)
		}
		if gotSum := sha256.Sum256(got); gotSum != wantSum {
			t.Fatalf("SHA256 mismatch: got %x, want %x", gotSum, wantSum)
		}
	})

	t.Run("GetRange_Valid_Suffix_OpenEnded_Overflow_416", func(t *testing.T) {
		data := []byte("0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ")
		key := CASBlobKey("org-range", "9988776655443322")
		if _, err := store.Put(ctx, key, bytes.NewReader(data), int64(len(data)), "text/plain"); err != nil {
			t.Fatalf("Put: %v", err)
		}

		cases := []struct {
			name   string
			offset int64
			length int64
			want   string
		}{
			{"full_zero_zero", 0, 0, string(data)},
			{"prefix", 0, 10, "0123456789"},
			{"middle", 10, 6, "ABCDEF"},
			{"open_ended", 26, 0, "QRSTUVWXYZ"},
			{"suffix_exact", int64(len(data) - 6), 6, "UVWXYZ"},
			{"suffix_clamped_past_eof", int64(len(data) - 4), 100, "WXYZ"},
			{"overflow_length_clamped", 30, math.MaxInt64, "UVWXYZ"},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				rc, info, err := store.GetRange(ctx, key, tc.offset, tc.length)
				if err != nil {
					t.Fatalf("GetRange(%d, %d): %v", tc.offset, tc.length, err)
				}
				got, err := io.ReadAll(rc)
				_ = rc.Close()
				if err != nil {
					t.Fatalf("ReadAll: %v", err)
				}
				if string(got) != tc.want {
					t.Fatalf("got %q, want %q", string(got), tc.want)
				}
				if info.SizeBytes != int64(len(tc.want)) {
					t.Fatalf("info.SizeBytes = %d, want %d", info.SizeBytes, len(tc.want))
				}
				if info.Key != key {
					t.Fatalf("info.Key = %q, want %q", info.Key, key)
				}
			})
		}

		// Out-of-range offsets MUST return ErrRangeNotSatisfiable (416) on both drivers.
		for _, badOff := range []int64{int64(len(data)), int64(len(data)) + 1, int64(len(data)) + 9999} {
			if _, _, err := store.GetRange(ctx, key, badOff, 4); !errors.Is(err, ErrRangeNotSatisfiable) {
				t.Fatalf("GetRange(%d, 4) err = %v, want ErrRangeNotSatisfiable", badOff, err)
			}
		}

		// Empty 0-byte blob: (0,0) succeeds with 0 bytes; (0,1) returns ErrRangeNotSatisfiable.
		emptyKey := CASBlobKey("org-range", "0000000000000000")
		if _, err := store.Put(ctx, emptyKey, bytes.NewReader(nil), 0, "application/octet-stream"); err != nil {
			t.Fatalf("Put empty: %v", err)
		}
		rcEmpty, infoEmpty, err := store.GetRange(ctx, emptyKey, 0, 0)
		if err != nil {
			t.Fatalf("GetRange(0,0) on empty blob: %v", err)
		}
		bEmpty, _ := io.ReadAll(rcEmpty)
		_ = rcEmpty.Close()
		if len(bEmpty) != 0 || infoEmpty.SizeBytes != 0 {
			t.Fatalf("empty blob GetRange(0,0) got len=%d size=%d", len(bEmpty), infoEmpty.SizeBytes)
		}
		if _, _, err := store.GetRange(ctx, emptyKey, 0, 1); !errors.Is(err, ErrRangeNotSatisfiable) {
			t.Fatalf("GetRange(0,1) on empty blob err = %v, want ErrRangeNotSatisfiable", err)
		}

		// Negative offset/length rejected with ErrInvalidPath.
		if _, _, err := store.GetRange(ctx, key, -1, 4); !errors.Is(err, ErrInvalidPath) {
			t.Fatalf("GetRange(-1,4) err = %v, want ErrInvalidPath", err)
		}
		if _, _, err := store.GetRange(ctx, key, 0, -1); !errors.Is(err, ErrInvalidPath) {
			t.Fatalf("GetRange(0,-1) err = %v, want ErrInvalidPath", err)
		}
		if _, _, err := store.GetRange(ctx, CASBlobKey("org-range", "ffffffff"), 0, 4); !errors.Is(err, ErrBlobNotFound) {
			t.Fatalf("GetRange missing key err = %v, want ErrBlobNotFound", err)
		}
	})

	t.Run("Delete_Idempotent_And_NotFound", func(t *testing.T) {
		key := CASBlobKey("org-del", "deadbeef12345678")
		if _, err := store.Put(ctx, key, bytes.NewReader([]byte("ephemeral")), 9, "text/plain"); err != nil {
			t.Fatalf("Put: %v", err)
		}
		if err := store.Delete(ctx, key); err != nil {
			t.Fatalf("Delete #1: %v", err)
		}
		// Second delete MUST be idempotent (no error).
		if err := store.Delete(ctx, key); err != nil {
			t.Fatalf("Delete #2 (idempotent): %v", err)
		}
		// Deleting a never-created key MUST also be idempotent.
		if err := store.Delete(ctx, CASBlobKey("org-del", "0102030405060708")); err != nil {
			t.Fatalf("Delete nonexistent: %v", err)
		}
		if _, err := store.Stat(ctx, key); !errors.Is(err, ErrBlobNotFound) {
			t.Fatalf("Stat after Delete err = %v, want ErrBlobNotFound", err)
		}
		if _, _, err := store.Get(ctx, key); !errors.Is(err, ErrBlobNotFound) {
			t.Fatalf("Get after Delete err = %v, want ErrBlobNotFound", err)
		}
	})

	t.Run("Multipart_And_UnknownSize_Streaming", func(t *testing.T) {
		// 1. Exact partSize payload with size == partSize and size == -1 should stay intact (and on S3 use single PutObject).
		exactPayload := bytes.Repeat([]byte("E"), int(partSize))
		exactKey := CASBlobKey("org-mp", "1111111111111111")
		beforeMP := int64(0)
		if mockS3 != nil {
			beforeMP = mockS3.multipartCreate.Load()
		}
		info, err := store.Put(ctx, exactKey, bytes.NewReader(exactPayload), partSize, "application/octet-stream")
		if err != nil || info.SizeBytes != partSize {
			t.Fatalf("Put exact partSize: info=%+v err=%v", info, err)
		}
		if mockS3 != nil && mockS3.multipartCreate.Load() != beforeMP {
			t.Fatalf("exact partSize upload should use single PutObject, not multipart")
		}

		// 2. Lying size=0 with stream > 3*partSize (must promote cleanly and preserve SHA256).
		big0 := make([]byte, int(partSize*3+19))
		for i := range big0 {
			big0[i] = byte((i*13 + 3) & 0xff)
		}
		key0 := CASBlobKey("org-mp", "2222222222222222")
		info0, err := store.Put(ctx, key0, bytes.NewReader(big0), 0, "application/octet-stream")
		if err != nil || info0.SizeBytes != int64(len(big0)) {
			t.Fatalf("Put(size=0, big): info=%+v err=%v", info0, err)
		}
		rc0, _, err := store.Get(ctx, key0)
		if err != nil {
			t.Fatalf("Get big0: %v", err)
		}
		got0, _ := io.ReadAll(rc0)
		_ = rc0.Close()
		if sha256.Sum256(got0) != sha256.Sum256(big0) {
			t.Fatalf("big0 SHA256 mismatch (got %d bytes, want %d)", len(got0), len(big0))
		}

		// 3. Unknown size=-1 with stream > 2*partSize.
		bigNeg := make([]byte, int(partSize*2+7))
		for i := range bigNeg {
			bigNeg[i] = byte((i*17 + 11) & 0xff)
		}
		keyNeg := CASBlobKey("org-mp", "3333333333333333")
		infoNeg, err := store.Put(ctx, keyNeg, bytes.NewReader(bigNeg), -1, "application/octet-stream")
		if err != nil || infoNeg.SizeBytes != int64(len(bigNeg)) {
			t.Fatalf("Put(size=-1, big): info=%+v err=%v", infoNeg, err)
		}
		rcNeg, _, err := store.Get(ctx, keyNeg)
		if err != nil {
			t.Fatalf("Get bigNeg: %v", err)
		}
		gotNeg, _ := io.ReadAll(rcNeg)
		_ = rcNeg.Close()
		if sha256.Sum256(gotNeg) != sha256.Sum256(bigNeg) {
			t.Fatalf("bigNeg SHA256 mismatch")
		}
	})

	t.Run("Context_Cancellation", func(t *testing.T) {
		canceledCtx, cancel := context.WithCancel(ctx)
		cancel()

		key := CASBlobKey("org-ctx", "4444444444444444")
		if err := store.EnsureReady(canceledCtx); !errors.Is(err, context.Canceled) {
			t.Fatalf("EnsureReady(canceled) = %v, want context.Canceled", err)
		}
		if _, err := store.Put(canceledCtx, key, bytes.NewReader([]byte("x")), 1, "text/plain"); !errors.Is(err, context.Canceled) {
			t.Fatalf("Put(canceled) = %v, want context.Canceled", err)
		}
		if _, _, err := store.Get(canceledCtx, key); !errors.Is(err, context.Canceled) {
			t.Fatalf("Get(canceled) = %v, want context.Canceled", err)
		}
		if _, err := store.Stat(canceledCtx, key); !errors.Is(err, context.Canceled) {
			t.Fatalf("Stat(canceled) = %v, want context.Canceled", err)
		}
		if err := store.Delete(canceledCtx, key); !errors.Is(err, context.Canceled) {
			t.Fatalf("Delete(canceled) = %v, want context.Canceled", err)
		}

		// Mid-stream cancellation during Put must abort cleanly and leave no visible partial object.
		midCtx, midCancel := context.WithCancel(ctx)
		midKey := CASBlobKey("org-ctx", "5555555555555555")
		if _, err := store.Put(midCtx, midKey, &cancelOnSecondRead{cancel: midCancel}, -1, "application/octet-stream"); !errors.Is(err, context.Canceled) {
			t.Fatalf("mid-stream cancel Put err = %v, want context.Canceled", err)
		}
		if _, err := store.Stat(ctx, midKey); !errors.Is(err, ErrBlobNotFound) {
			t.Fatalf("canceled Put must not commit partial blob; Stat err = %v", err)
		}
	})

	t.Run("PathTraversal_And_InvalidInput_Rejection", func(t *testing.T) {
		badKeys := []string{
			"",
			".",
			"..",
			"../escape.bin",
			"blobs/org/../../etc/passwd",
			"/etc/passwd",
			`blobs\..\escape`,
			"blobs/org/ab/\x00bad",
		}
		for _, bad := range badKeys {
			if _, err := store.Put(ctx, bad, bytes.NewReader([]byte("x")), 1, "text/plain"); !errors.Is(err, ErrInvalidPath) {
				t.Errorf("Put(%q) err = %v, want ErrInvalidPath", bad, err)
			}
			if _, _, err := store.Get(ctx, bad); !errors.Is(err, ErrInvalidPath) {
				t.Errorf("Get(%q) err = %v, want ErrInvalidPath", bad, err)
			}
			if _, err := store.Stat(ctx, bad); !errors.Is(err, ErrInvalidPath) {
				t.Errorf("Stat(%q) err = %v, want ErrInvalidPath", bad, err)
			}
			if err := store.Delete(ctx, bad); !errors.Is(err, ErrInvalidPath) {
				t.Errorf("Delete(%q) err = %v, want ErrInvalidPath", bad, err)
			}
		}
		if _, err := store.Put(ctx, CASBlobKey("org-nil", "abcdef01"), nil, 0, "text/plain"); err == nil {
			t.Fatalf("Put(nil reader) expected error")
		}
	})

	t.Run("Prefix_Isolation", func(t *testing.T) {
		if mockS3 == nil {
			return
		}
		k1 := CASBlobKey("org-pfx-a", "aa11bb22")
		k2 := CASBlobKey("org-pfx-b", "cc33dd44")
		if _, err := store.Put(ctx, k1, bytes.NewReader([]byte("alpha")), 5, "text/plain"); err != nil {
			t.Fatalf("Put k1: %v", err)
		}
		if _, err := store.Put(ctx, k2, bytes.NewReader([]byte("beta")), 4, "text/plain"); err != nil {
			t.Fatalf("Put k2: %v", err)
		}
		// Verify S3 objects are stored strictly under configured Prefix ("tenant-prefix/") and ListObjectsV2 filters by prefix.
		keysA := mockS3.listKeysWithPrefix("tenant-prefix/blobs/org-pfx-a/")
		if len(keysA) != 1 || keysA[0] != "tenant-prefix/"+k1 {
			t.Fatalf("unexpected prefix keys for org-pfx-a: %v", keysA)
		}
		resp, err := mockS3.server.Client().Get(mockS3.server.URL + "/contract-bucket?list-type=2&prefix=tenant-prefix/blobs/org-pfx-b/")
		if err != nil {
			t.Fatalf("ListObjectsV2: %v", err)
		}
		rawList, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if !strings.Contains(string(rawList), "tenant-prefix/"+k2) || strings.Contains(string(rawList), k1) {
			t.Fatalf("ListObjectsV2 prefix mismatch: %s", string(rawList))
		}
	})

	t.Run("Concurrent_Race_PutGetStatDelete", func(t *testing.T) {
		const workers = 12
		const iters = 8
		var wg sync.WaitGroup
		errCh := make(chan error, workers*iters)

		for w := 0; w < workers; w++ {
			wg.Add(1)
			go func(workerID int) {
				defer wg.Done()
				for i := 0; i < iters; i++ {
					payload := []byte(fmt.Sprintf("worker-%02d-iter-%02d-payload-%s", workerID, i, strings.Repeat("Q", (workerID*19+i*11)%200)))
					sum := sha256.Sum256(payload)
					key := CASBlobKey(fmt.Sprintf("org-race-%d", workerID%3), hex.EncodeToString(sum[:]))

					info, err := store.Put(ctx, key, bytes.NewReader(payload), int64(len(payload)), "application/octet-stream")
					if err != nil {
						errCh <- fmt.Errorf("w=%d i=%d Put: %w", workerID, i, err)
						return
					}
					if info.SizeBytes != int64(len(payload)) {
						errCh <- fmt.Errorf("w=%d i=%d Put size=%d want=%d", workerID, i, info.SizeBytes, len(payload))
						return
					}
					if st, err := store.Stat(ctx, key); err != nil || st.SizeBytes != int64(len(payload)) {
						errCh <- fmt.Errorf("w=%d i=%d Stat: st=%+v err=%w", workerID, i, st, err)
						return
					}
					rc, _, err := store.Get(ctx, key)
					if err != nil {
						errCh <- fmt.Errorf("w=%d i=%d Get: %w", workerID, i, err)
						return
					}
					got, err := io.ReadAll(rc)
					_ = rc.Close()
					if err != nil || sha256.Sum256(got) != sum {
						errCh <- fmt.Errorf("w=%d i=%d Get integrity mismatch err=%v", workerID, i, err)
						return
					}
					if len(payload) > 8 {
						rrc, _, err := store.GetRange(ctx, key, 2, 5)
						if err != nil {
							errCh <- fmt.Errorf("w=%d i=%d GetRange: %w", workerID, i, err)
							return
						}
						part, _ := io.ReadAll(rrc)
						_ = rrc.Close()
						if !bytes.Equal(part, payload[2:7]) {
							errCh <- fmt.Errorf("w=%d i=%d GetRange mismatch: got %q want %q", workerID, i, part, payload[2:7])
							return
						}
					}
					if i%2 == 0 {
						if err := store.Delete(ctx, key); err != nil {
							errCh <- fmt.Errorf("w=%d i=%d Delete: %w", workerID, i, err)
							return
						}
					}
				}
			}(w)
		}
		wg.Wait()
		close(errCh)
		for err := range errCh {
			t.Fatal(err)
		}
	})
}

// TestBlobStore_ContractRegressions locks in protocol/security bugs fixed during Layer 2 audit.
func TestBlobStore_ContractRegressions(t *testing.T) {
	// 1. CASBlobKey MUST sanitize digest path-traversal, slashes, NUL, and empty strings.
	for _, tc := range []struct {
		org    string
		digest string
	}{
		{"org-1", "../../etc/passwd"},
		{"../../evil", "../secret\x00.txt"},
		{"org-1", ""},
		{"   ", "   "},
		{"org-1", `a\b\c`},
		{"org-1", "中文/消化"},
	} {
		key := CASBlobKey(tc.org, tc.digest)
		if !strings.HasPrefix(key, "blobs/") {
			t.Fatalf("CASBlobKey(%q, %q) = %q: missing blobs/ prefix", tc.org, tc.digest, key)
		}
		clean, err := sanitizeRelPath(key, false)
		if err != nil || clean != key {
			t.Fatalf("CASBlobKey(%q, %q) = %q failed sanitizeRelPath: clean=%q err=%v", tc.org, tc.digest, key, clean, err)
		}
	}

	// 2. parseHTTPByteRange RFC 9110 suffix, open-ended, clamping, and 416 cases.
	if s, e, ok, err := parseHTTPByteRange("bytes=-5", 20); err != nil || !ok || s != 15 || e != 19 {
		t.Fatalf("suffix -5 on 20 = (%d,%d,%v,%v), want (15,19,true,nil)", s, e, ok, err)
	}
	if s, e, ok, err := parseHTTPByteRange("bytes=-100", 20); err != nil || !ok || s != 0 || e != 19 {
		t.Fatalf("suffix -100 on 20 = (%d,%d,%v,%v), want (0,19,true,nil)", s, e, ok, err)
	}
	if s, e, ok, err := parseHTTPByteRange("bytes=10-", 20); err != nil || !ok || s != 10 || e != 19 {
		t.Fatalf("open 10- on 20 = (%d,%d,%v,%v), want (10,19,true,nil)", s, e, ok, err)
	}
	for _, bad := range []string{"bytes=-0", "bytes=20-25", "bytes=10-5", "bytes=0-1,2-3", "items=0-5", "bytes=-"} {
		if _, _, _, err := parseHTTPByteRange(bad, 20); !errors.Is(err, ErrRangeNotSatisfiable) {
			t.Fatalf("parseHTTPByteRange(%q, 20) err = %v, want ErrRangeNotSatisfiable", bad, err)
		}
	}

	// 3. formatByteRangeHeader overflow safety.
	if got := formatByteRangeHeader(10, math.MaxInt64); got != "bytes=10-" {
		t.Fatalf("formatByteRangeHeader(10, MaxInt64) = %q, want bytes=10-", got)
	}
	if got := formatByteRangeHeader(4, 6); got != "bytes=4-9" {
		t.Fatalf("formatByteRangeHeader(4, 6) = %q, want bytes=4-9", got)
	}

	// 4. S3 SSRF rejection sanity check inside contract suite.
	for _, blocked := range []string{
		"http://169.254.169.254/latest",
		"http://100.100.100.200/latest",
		"http://127.0.0.1:9000",
		"file:///etc/passwd",
	} {
		_, err := NewS3BlobStore(S3BlobStoreConfig{
			Endpoint:        blocked,
			Bucket:          "b",
			AccessKeyID:     "ak",
			SecretAccessKey: "sk",
		})
		if err == nil {
			t.Fatalf("expected SSRF rejection for %q", blocked)
		}
		if strings.HasPrefix(blocked, "http://") && !errors.Is(err, netsec.ErrSSRFBlocked) {
			t.Fatalf("expected ErrSSRFBlocked for %q, got %v", blocked, err)
		}
	}

	// 5. LocalRootStorage List & prefix enumeration contract.
	lrs, err := NewLocalRootStorage(t.TempDir())
	if err != nil {
		t.Fatalf("NewLocalRootStorage: %v", err)
	}
	defer lrs.Close()
	ctx := context.Background()
	if err := lrs.WriteAtomic(ctx, "blobs/org-1/ab/item1", []byte("one"), 0o600); err != nil {
		t.Fatalf("WriteAtomic: %v", err)
	}
	if err := lrs.WriteAtomic(ctx, "blobs/org-1/ab/item2", []byte("two"), 0o600); err != nil {
		t.Fatalf("WriteAtomic: %v", err)
	}
	entries, err := lrs.List(ctx, "blobs/org-1/ab")
	if err != nil || len(entries) != 2 || entries[0].Name != "item1" || entries[1].Name != "item2" {
		t.Fatalf("LocalRootStorage.List mismatch: entries=%+v err=%v", entries, err)
	}
}

// ============================================================================
// 2. Native Go Fuzz Targets
// ============================================================================

func FuzzCASBlobKey(f *testing.F) {
	f.Add("00000000-0000-0000-0000-000000000010", "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855")
	f.Add("", "")
	f.Add("../../etc", "../../passwd")
	f.Add("org/with/slashes", "ABC\x00DEF")
	f.Add("组织-1", "中文摘要")
	f.Add(strings.Repeat("a", 400), strings.Repeat("F", 200))

	f.Fuzz(func(t *testing.T, orgID, digest string) {
		key := CASBlobKey(orgID, digest)
		if !strings.HasPrefix(key, "blobs/") {
			t.Fatalf("CASBlobKey(%q, %q) = %q missing blobs/ prefix", orgID, digest, key)
		}
		if strings.Contains(key, "\x00") || strings.Contains(key, "\\") || strings.Contains(key, "..") {
			t.Fatalf("CASBlobKey(%q, %q) = %q contains forbidden sequence", orgID, digest, key)
		}
		clean, err := sanitizeRelPath(key, false)
		if err != nil {
			t.Fatalf("CASBlobKey(%q, %q) = %q rejected by sanitizeRelPath: %v", orgID, digest, key, err)
		}
		if clean != key {
			t.Fatalf("CASBlobKey(%q, %q) = %q not canonical (clean=%q)", orgID, digest, key, clean)
		}
	})
}

func FuzzSanitizeRelPath(f *testing.F) {
	f.Add("blobs/org/ab/abcdef", false)
	f.Add("../escape", false)
	f.Add("a/b/../../c", false)
	f.Add(`a\b\c`, false)
	f.Add("/abs/path", false)
	f.Add("a\x00b", false)
	f.Add(".", true)
	f.Add("", true)
	f.Add("a/./b//c", false)

	f.Fuzz(func(t *testing.T, raw string, allowRoot bool) {
		clean, err := sanitizeRelPath(raw, allowRoot)
		if err != nil {
			return
		}
		if strings.Contains(clean, "\x00") || strings.Contains(clean, "\\") {
			t.Fatalf("clean path %q from %q contains NUL or backslash", clean, raw)
		}
		if strings.HasPrefix(clean, "/") || clean == ".." || strings.HasPrefix(clean, "../") {
			t.Fatalf("clean path %q from %q escapes root", clean, raw)
		}
		for _, seg := range strings.Split(clean, "/") {
			if seg == ".." {
				t.Fatalf("clean path %q from %q contains '..' segment", clean, raw)
			}
		}
		if !allowRoot && (clean == "" || clean == ".") {
			t.Fatalf("clean path %q allowed root when allowRoot=false", clean)
		}
		// Idempotency invariant.
		clean2, err2 := sanitizeRelPath(clean, allowRoot)
		if err2 != nil || clean2 != clean {
			t.Fatalf("sanitizeRelPath not idempotent: %q -> (%q, %v)", clean, clean2, err2)
		}
	})
}

func FuzzParseHTTPByteRange(f *testing.F) {
	f.Add("bytes=0-10", int64(100))
	f.Add("bytes=50-", int64(100))
	f.Add("bytes=-10", int64(100))
	f.Add("bytes=-999999", int64(10))
	f.Add("bytes=100-200", int64(100))
	f.Add("bytes=50-10", int64(100))
	f.Add("bytes=0-1,2-3", int64(100))
	f.Add("", int64(0))
	f.Add("bytes=0-0", int64(0))
	f.Add("bytes=-0", int64(10))
	f.Add("bytes=9223372036854775807-", int64(math.MaxInt64))

	f.Fuzz(func(t *testing.T, header string, size int64) {
		start, end, hasRange, err := parseHTTPByteRange(header, size)
		if err != nil || !hasRange {
			return
		}
		if size <= 0 {
			t.Fatalf("accepted range %q for non-positive size %d: [%d,%d]", header, size, start, end)
		}
		if start < 0 || end < start || end >= size {
			t.Fatalf("out-of-bounds range [%d,%d] for size=%d header=%q", start, end, size, header)
		}
	})
}

// ============================================================================
// 3. Benchmarks (-benchmem)
// ============================================================================

func BenchmarkParseHTTPByteRange(b *testing.B) {
	b.ReportAllocs()
	for b.Loop() {
		s, e, ok, err := parseHTTPByteRange("bytes=1024-65535", 1048576)
		if err != nil || !ok || s != 1024 || e != 65535 {
			b.Fatal(err)
		}
	}
}

func BenchmarkFormatByteRangeHeader(b *testing.B) {
	b.ReportAllocs()
	for b.Loop() {
		if h := formatByteRangeHeader(4096, 65536); len(h) == 0 {
			b.Fatal("empty header")
		}
	}
}

func BenchmarkS3BlobStore_PutSmall(b *testing.B) {
	mockS3 := newContractS3Server(b, "bench-bucket")
	store, err := NewS3BlobStore(S3BlobStoreConfig{
		Endpoint:           mockS3.server.URL,
		Bucket:             "bench-bucket",
		AccessKeyID:        "ak",
		SecretAccessKey:    "sk",
		UsePathStyle:       true,
		MultipartPartBytes: 64 << 10,
		AllowLoopback:      true,
		HTTPClient:         mockS3.server.Client(),
	})
	if err != nil {
		b.Fatal(err)
	}
	ctx := context.Background()
	if err := store.EnsureReady(ctx); err != nil {
		b.Fatal(err)
	}
	payload := bytes.Repeat([]byte("S3-BENCH-PAYLOAD"), 256) // 4 KiB
	key := CASBlobKey("org-bench", "abcdef0123456789abcdef0123456789")

	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if _, err := store.Put(ctx, key, bytes.NewReader(payload), int64(len(payload)), "application/octet-stream"); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkS3BlobStore_PutMultipart(b *testing.B) {
	mockS3 := newContractS3Server(b, "bench-mp")
	store, err := NewS3BlobStore(S3BlobStoreConfig{
		Endpoint:           mockS3.server.URL,
		Bucket:             "bench-mp",
		AccessKeyID:        "ak",
		SecretAccessKey:    "sk",
		UsePathStyle:       true,
		MultipartPartBytes: 32 << 10, // 32 KiB parts -> 4 parts for 128 KiB
		AllowLoopback:      true,
		HTTPClient:         mockS3.server.Client(),
	})
	if err != nil {
		b.Fatal(err)
	}
	ctx := context.Background()
	if err := store.EnsureReady(ctx); err != nil {
		b.Fatal(err)
	}
	payload := bytes.Repeat([]byte("M"), 128<<10) // 128 KiB -> 4 parts
	key := CASBlobKey("org-bench", "0123456789abcdef0123456789abcdef")

	b.ReportAllocs()
	b.ResetTimer()
	for b.Loop() {
		if _, err := store.Put(ctx, key, bytes.NewReader(payload), -1, "application/octet-stream"); err != nil {
			b.Fatal(err)
		}
	}
}
