package drivers

import (
	"bytes"
	"context"
	"crypto/md5"
	"encoding/hex"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

func TestS3BlobStore_SSRFProtection(t *testing.T) {
	// 1. Non-HTTP schemes must be rejected.
	for _, bad := range []string{
		"file:///etc/passwd",
		"ftp://s3.example.com:21",
		"gopher://127.0.0.1:6379/_INFO",
		"http://user:pass@s3.example.com:9000",
	} {
		if _, err := NewS3BlobStore(S3BlobStoreConfig{
			Endpoint:        bad,
			Bucket:          "fdbase",
			AccessKeyID:     "ak",
			SecretAccessKey: "sk",
		}); err == nil {
			t.Fatalf("expected NewS3BlobStore to reject endpoint %q", bad)
		}
	}

	// 2. Cloud IMDS endpoints must be unconditionally blocked even with AllowPrivateLAN/AllowLoopback.
	for _, imds := range []string{
		"http://169.254.169.254",
		"http://100.100.100.200",
		"http://metadata.google.internal",
		"http://[fd00:ec2::254]",
	} {
		for _, allowPriv := range []bool{false, true} {
			_, err := NewS3BlobStore(S3BlobStoreConfig{
				Endpoint:        imds,
				Bucket:          "fdbase",
				AccessKeyID:     "ak",
				SecretAccessKey: "sk",
				AllowPrivateLAN: allowPriv,
				AllowLoopback:   allowPriv,
			})
			if err == nil {
				t.Fatalf("expected IMDS endpoint %q (allowPriv=%v) to be rejected", imds, allowPriv)
			}
			if !errors.Is(err, netsec.ErrSSRFBlocked) {
				t.Fatalf("expected ErrSSRFBlocked for %q, got %v", imds, err)
			}
		}
	}

	// 3. Private LAN / Loopback blocked by default unless explicitly opted in.
	for _, priv := range []string{"http://127.0.0.1:9000", "http://10.0.0.5:9000", "http://192.168.1.10:9000"} {
		_, err := NewS3BlobStore(S3BlobStoreConfig{
			Endpoint:        priv,
			Bucket:          "fdbase",
			AccessKeyID:     "ak",
			SecretAccessKey: "sk",
		})
		if !errors.Is(err, netsec.ErrSSRFBlocked) {
			t.Fatalf("expected default policy to block %q with ErrSSRFBlocked, got %v", priv, err)
		}
	}

	// 4. Bad PublicEndpoint must also be rejected.
	if _, err := NewS3BlobStore(S3BlobStoreConfig{
		Endpoint:        "https://s3.example.com",
		PublicEndpoint:  "http://169.254.169.254",
		Bucket:          "fdbase",
		AccessKeyID:     "ak",
		SecretAccessKey: "sk",
	}); !errors.Is(err, netsec.ErrSSRFBlocked) {
		t.Fatalf("expected IMDS PublicEndpoint to be rejected with ErrSSRFBlocked, got %v", err)
	}

	// 5. Cross-origin redirect must be blocked by default safe transport, and HTTP_PROXY must be ignored.
	targetSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("should-not-reach"))
	}))
	defer targetSrv.Close()

	redirectSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, targetSrv.URL+r.URL.Path, http.StatusFound)
	}))
	defer redirectSrv.Close()

	t.Setenv("HTTP_PROXY", "http://127.0.0.1:1")
	t.Setenv("HTTPS_PROXY", "http://127.0.0.1:1")

	store, err := NewS3BlobStore(S3BlobStoreConfig{
		Endpoint:        redirectSrv.URL,
		Bucket:          "fdbase",
		AccessKeyID:     "ak",
		SecretAccessKey: "sk",
		UsePathStyle:    true,
		AllowLoopback:   true,
	})
	if err != nil {
		t.Fatalf("NewS3BlobStore loopback opt-in: %v", err)
	}
	_, _, getErr := store.Get(context.Background(), "blobs/org/ab/abcdef")
	if !errors.Is(getErr, netsec.ErrCrossOriginRedirect) {
		t.Fatalf("expected ErrCrossOriginRedirect on cross-origin 302, got %v", getErr)
	}
}

func TestS3BlobStore_PutSizeZeroPromotesToMultipartBounded(t *testing.T) {
	const bucket = "fdbase-oom"
	srv, stats := newConformanceS3Server(t, bucket)
	defer srv.Close()

	store, err := NewS3BlobStore(S3BlobStoreConfig{
		Endpoint:           srv.URL,
		Bucket:             bucket,
		AccessKeyID:        "ak",
		SecretAccessKey:    "sk",
		UsePathStyle:       true,
		MultipartPartBytes: 64,
		AllowLoopback:      true,
	})
	if err != nil {
		t.Fatalf("NewS3BlobStore: %v", err)
	}
	ctx := context.Background()
	if err := store.EnsureReady(ctx); err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}

	// Stream > partSizeBytes while passing size=0 (the OOM vector).
	payload := bytes.Repeat([]byte("Z"), 200)
	key := CASBlobKey("org-oom", "00112233")
	info, err := store.Put(ctx, key, bytes.NewReader(payload), 0, "application/octet-stream")
	if err != nil {
		t.Fatalf("Put(size=0) with 200B stream failed: %v", err)
	}
	if info.SizeBytes != 200 {
		t.Fatalf("SizeBytes = %d, want 200", info.SizeBytes)
	}
	if stats.multipartCreate.Load() != 1 || stats.multipartParts.Load() != 4 || stats.multipartDone.Load() != 1 {
		t.Fatalf("expected promotion to 4-part multipart upload, got create=%d parts=%d done=%d singlePut=%d",
			stats.multipartCreate.Load(), stats.multipartParts.Load(), stats.multipartDone.Load(), stats.singlePut.Load())
	}

	rc, _, err := store.Get(ctx, key)
	if err != nil {
		t.Fatalf("Get after promoted multipart: %v", err)
	}
	got, _ := io.ReadAll(rc)
	_ = rc.Close()
	if !bytes.Equal(got, payload) {
		t.Fatalf("reconstructed payload mismatch: got %d bytes", len(got))
	}

	// Genuine 0-byte upload with size=0 still succeeds via single PutObject.
	emptyKey := CASBlobKey("org-oom", "ee00ee00")
	emptyInfo, err := store.Put(ctx, emptyKey, bytes.NewReader(nil), 0, "application/octet-stream")
	if err != nil || emptyInfo.SizeBytes != 0 {
		t.Fatalf("empty Put failed: info=%+v err=%v", emptyInfo, err)
	}
	if stats.singlePut.Load() != 1 {
		t.Fatalf("expected 1 single PutObject for empty stream, got %d", stats.singlePut.Load())
	}
}

func TestS3BlobStore_DynamicPartSizeOver50GiB(t *testing.T) {
	const gib int64 = 1 << 30
	partSize, err := computeMultipartPartSize(DefaultBlobMultipartPartBytes, 60*gib)
	if err != nil {
		t.Fatalf("computeMultipartPartSize(60GiB): %v", err)
	}
	if partSize <= DefaultBlobMultipartPartBytes {
		t.Fatalf("expected partSize > 5MiB for 60GiB object, got %d", partSize)
	}
	parts := (60*gib + partSize - 1) / partSize
	if parts > MaxS3MultipartParts {
		t.Fatalf("60GiB requires %d parts > %d limit with partSize=%d", parts, MaxS3MultipartParts, partSize)
	}

	// 5 TiB object must also fit within 10,000 parts and <= 5 GiB per part.
	part5TiB, err := computeMultipartPartSize(DefaultBlobMultipartPartBytes, 5*1024*gib)
	if err != nil {
		t.Fatalf("computeMultipartPartSize(5TiB): %v", err)
	}
	if (5*1024*gib+part5TiB-1)/part5TiB > MaxS3MultipartParts {
		t.Fatalf("5TiB exceeded max parts with partSize=%d", part5TiB)
	}

	// Exceeding S3 absolute max (10,000 * 5 GiB) must fail cleanly.
	if _, err := computeMultipartPartSize(DefaultBlobMultipartPartBytes, MaxS3MultipartParts*MaxS3PartSizeBytes+1); err == nil {
		t.Fatalf("expected error for object larger than S3 max 50TiB")
	}
}

func TestLocalCASBlobStore_StrictPermsSymlinkRejectAndCtxCancel(t *testing.T) {
	ctx := context.Background()
	rootDir := filepath.Join(t.TempDir(), "blobs")
	store, err := NewLocalCASBlobStore(rootDir)
	if err != nil {
		t.Fatalf("NewLocalCASBlobStore: %v", err)
	}
	defer store.Close()

	// 1. Root dir must be 0700.
	rootInfo, err := os.Stat(rootDir)
	if err != nil {
		t.Fatalf("stat rootDir: %v", err)
	}
	if perm := rootInfo.Mode().Perm(); perm != 0o700 {
		t.Fatalf("rootDir perm = %04o, want 0700", perm)
	}

	key := CASBlobKey("org-sec", "a1b2c3d4")
	if _, err := store.Put(ctx, key, bytes.NewReader([]byte("secret-blob")), 11, "application/octet-stream"); err != nil {
		t.Fatalf("Put: %v", err)
	}

	// 2. Stored file must be 0600 and parent dir must be 0700.
	fullPath := filepath.Join(rootDir, filepath.FromSlash(key))
	fileInfo, err := os.Lstat(fullPath)
	if err != nil {
		t.Fatalf("lstat blob file: %v", err)
	}
	if perm := fileInfo.Mode().Perm(); perm != 0o600 {
		t.Fatalf("blob file perm = %04o, want 0600", perm)
	}
	parentInfo, err := os.Stat(filepath.Dir(fullPath))
	if err != nil {
		t.Fatalf("stat parent dir: %v", err)
	}
	if perm := parentInfo.Mode().Perm(); perm != 0o700 {
		t.Fatalf("blob parent dir perm = %04o, want 0700", perm)
	}

	// 3. Symlink inside root (pointing to another file inside root or outside root) must be rejected.
	outsideFile := filepath.Join(t.TempDir(), "outside.txt")
	if err := os.WriteFile(outsideFile, []byte("host-secret"), 0o600); err != nil {
		t.Fatalf("write outside file: %v", err)
	}
	intraLinkKey := CASBlobKey("org-sec", "dead0001")
	intraLinkPath := filepath.Join(rootDir, filepath.FromSlash(intraLinkKey))
	if err := os.MkdirAll(filepath.Dir(intraLinkPath), 0o700); err != nil {
		t.Fatalf("mkdir intraLink parent: %v", err)
	}
	if err := os.Symlink(fullPath, intraLinkPath); err != nil {
		t.Fatalf("create intra-root symlink: %v", err)
	}
	if _, _, err := store.Get(ctx, intraLinkKey); err == nil {
		t.Fatalf("expected Get to reject intra-root symlink")
	}
	if _, err := store.Stat(ctx, intraLinkKey); err == nil {
		t.Fatalf("expected Stat to reject intra-root symlink")
	}
	if _, _, err := store.GetRange(ctx, intraLinkKey, 0, 4); err == nil {
		t.Fatalf("expected GetRange to reject intra-root symlink")
	}

	escapeLinkKey := CASBlobKey("org-sec", "dead0002")
	escapeLinkPath := filepath.Join(rootDir, filepath.FromSlash(escapeLinkKey))
	if err := os.Symlink(outsideFile, escapeLinkPath); err != nil {
		t.Fatalf("create escaping symlink: %v", err)
	}
	if _, _, err := store.Get(ctx, escapeLinkKey); err == nil {
		t.Fatalf("expected Get to reject escaping symlink")
	}

	// 4. Context cancellation during Put must abort copy promptly and clean up temp file.
	cancelCtx, cancel := context.WithCancel(context.Background())
	slowR := &cancelOnSecondRead{cancel: cancel}
	cancelKey := CASBlobKey("org-sec", "c0ffee01")
	if _, err := store.Put(cancelCtx, cancelKey, slowR, -1, "application/octet-stream"); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled from mid-stream cancel, got %v", err)
	}
	parentEntries, _ := os.ReadDir(filepath.Dir(filepath.Join(rootDir, filepath.FromSlash(cancelKey))))
	for _, e := range parentEntries {
		if strings.HasPrefix(e.Name(), ".fdbase-tmp-") {
			t.Fatalf("found leaked temp file after canceled Put: %s", e.Name())
		}
	}
}

func TestBlobStore_UnifiedGetRangeConformance(t *testing.T) {
	ctx := context.Background()
	localStore, err := NewLocalCASBlobStore(filepath.Join(t.TempDir(), "local"))
	if err != nil {
		t.Fatalf("NewLocalCASBlobStore: %v", err)
	}
	defer localStore.Close()

	srv, _ := newConformanceS3Server(t, "conformance")
	defer srv.Close()
	s3Store, err := NewS3BlobStore(S3BlobStoreConfig{
		Endpoint:        srv.URL,
		Bucket:          "conformance",
		AccessKeyID:     "ak",
		SecretAccessKey: "sk",
		UsePathStyle:    true,
		AllowLoopback:   true,
	})
	if err != nil {
		t.Fatalf("NewS3BlobStore: %v", err)
	}
	if err := s3Store.EnsureReady(ctx); err != nil {
		t.Fatalf("EnsureReady: %v", err)
	}

	stores := []struct {
		name  string
		store BlobStore
	}{
		{"local", localStore},
		{"s3", s3Store},
	}

	payload := []byte("0123456789abcdef")
	key := CASBlobKey("org-range", "12345678")

	for _, tc := range stores {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := tc.store.Put(ctx, key, bytes.NewReader(payload), int64(len(payload)), "text/plain"); err != nil {
				t.Fatalf("Put: %v", err)
			}

			// Valid mid-range.
			rc, info, err := tc.store.GetRange(ctx, key, 4, 6)
			if err != nil {
				t.Fatalf("GetRange(4,6): %v", err)
			}
			got, _ := io.ReadAll(rc)
			_ = rc.Close()
			if string(got) != "456789" {
				t.Fatalf("GetRange(4,6) = %q, want %q", string(got), "456789")
			}
			if info.SizeBytes != 6 {
				t.Fatalf("GetRange(4,6) info.SizeBytes = %d, want 6", info.SizeBytes)
			}

			// Open-ended range from offset 10 to EOF.
			rc2, info2, err := tc.store.GetRange(ctx, key, 10, 0)
			if err != nil {
				t.Fatalf("GetRange(10,0): %v", err)
			}
			got2, _ := io.ReadAll(rc2)
			_ = rc2.Close()
			if string(got2) != "abcdef" || info2.SizeBytes != 6 {
				t.Fatalf("GetRange(10,0) = %q (size=%d), want %q (size=6)", string(got2), info2.SizeBytes, "abcdef")
			}

			// Out-of-range offset must return ErrRangeNotSatisfiable uniformly across Local and S3.
			for _, badOffset := range []int64{int64(len(payload)), int64(len(payload)) + 100} {
				if _, _, err := tc.store.GetRange(ctx, key, badOffset, 4); !errors.Is(err, ErrRangeNotSatisfiable) {
					t.Fatalf("GetRange(%d, 4) err = %v, want ErrRangeNotSatisfiable", badOffset, err)
				}
			}

			// Negative offset / length rejected.
			if _, _, err := tc.store.GetRange(ctx, key, -1, 4); !errors.Is(err, ErrInvalidPath) {
				t.Fatalf("GetRange(-1, 4) err = %v, want ErrInvalidPath", err)
			}
			if _, _, err := tc.store.GetRange(ctx, key, 0, -5); !errors.Is(err, ErrInvalidPath) {
				t.Fatalf("GetRange(0, -5) err = %v, want ErrInvalidPath", err)
			}
		})
	}
}

type cancelOnSecondRead struct {
	reads  int
	cancel context.CancelFunc
}

func (c *cancelOnSecondRead) Read(p []byte) (int, error) {
	c.reads++
	if c.reads == 1 {
		n := copy(p, []byte("chunk-1"))
		c.cancel()
		return n, nil
	}
	return copy(p, []byte("chunk-2")), nil
}

type conformanceS3Stats struct {
	singlePut       atomic.Int32
	multipartCreate atomic.Int32
	multipartParts  atomic.Int32
	multipartDone   atomic.Int32
}

func newConformanceS3Server(t *testing.T, bucket string) (*httptest.Server, *conformanceS3Stats) {
	t.Helper()
	type mpUpload struct {
		parts map[int][]byte
	}
	var (
		mu           sync.Mutex
		bucketExists bool
		objects      = make(map[string][]byte)
		uploads      = make(map[string]*mpUpload)
		uploadSeq    int
		stats        = &conformanceS3Stats{}
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		trimmed := strings.TrimPrefix(r.URL.Path, "/")
		q := r.URL.Query()

		if trimmed == bucket || trimmed == bucket+"/" {
			mu.Lock()
			exists := bucketExists
			mu.Unlock()
			switch r.Method {
			case http.MethodHead:
				if !exists {
					http.NotFound(w, r)
					return
				}
				w.WriteHeader(http.StatusOK)
				return
			case http.MethodPut:
				mu.Lock()
				bucketExists = true
				mu.Unlock()
				w.WriteHeader(http.StatusOK)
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
			if _, ok := q["uploads"]; ok {
				stats.multipartCreate.Add(1)
				mu.Lock()
				uploadSeq++
				uid := fmt.Sprintf("u-%d", uploadSeq)
				uploads[uid] = &mpUpload{parts: make(map[int][]byte)}
				mu.Unlock()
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
				mu.Lock()
				up := uploads[uid]
				var merged bytes.Buffer
				for _, p := range comp.Parts {
					merged.Write(up.parts[p.PartNumber])
				}
				objects[key] = merged.Bytes()
				delete(uploads, uid)
				mu.Unlock()
				stats.multipartDone.Add(1)
				sum := md5.Sum(merged.Bytes())
				w.Header().Set("Content-Type", "application/xml")
				fmt.Fprintf(w, `<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult><ETag>"%s-%d"</ETag></CompleteMultipartUploadResult>`, hex.EncodeToString(sum[:]), len(comp.Parts))
				return
			}

		case http.MethodPut:
			if uid := q.Get("uploadId"); uid != "" {
				pn, _ := strconv.Atoi(q.Get("partNumber"))
				stats.multipartParts.Add(1)
				mu.Lock()
				uploads[uid].parts[pn] = append([]byte(nil), body...)
				mu.Unlock()
				sum := md5.Sum(body)
				w.Header().Set("ETag", `"`+hex.EncodeToString(sum[:])+`"`)
				w.WriteHeader(http.StatusOK)
				return
			}
			stats.singlePut.Add(1)
			mu.Lock()
			objects[key] = append([]byte(nil), body...)
			mu.Unlock()
			sum := md5.Sum(body)
			w.Header().Set("ETag", `"`+hex.EncodeToString(sum[:])+`"`)
			w.WriteHeader(http.StatusOK)
			return

		case http.MethodGet:
			mu.Lock()
			data, ok := objects[key]
			mu.Unlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			if rng := r.Header.Get("Range"); strings.HasPrefix(rng, "bytes=") {
				spec := strings.TrimPrefix(rng, "bytes=")
				parts := strings.SplitN(spec, "-", 2)
				start, err := strconv.Atoi(parts[0])
				if err != nil || start < 0 || start >= len(data) {
					w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
					return
				}
				end := len(data) - 1
				if len(parts) == 2 && parts[1] != "" {
					if parsedEnd, err := strconv.Atoi(parts[1]); err == nil && parsedEnd < end {
						end = parsedEnd
					}
				}
				if end < start {
					w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
					return
				}
				slice := data[start : end+1]
				w.Header().Set("Content-Length", strconv.Itoa(len(slice)))
				w.WriteHeader(http.StatusPartialContent)
				_, _ = w.Write(slice)
				return
			}
			w.Header().Set("Content-Length", strconv.Itoa(len(data)))
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(data)
			return

		case http.MethodDelete:
			if uid := q.Get("uploadId"); uid != "" {
				mu.Lock()
				delete(uploads, uid)
				mu.Unlock()
				w.WriteHeader(http.StatusNoContent)
				return
			}
			mu.Lock()
			delete(objects, key)
			mu.Unlock()
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.WriteHeader(http.StatusMethodNotAllowed)
	}))
	return srv, stats
}
