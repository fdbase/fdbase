package drivers

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"math"
	"net/http"
	"os"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
	s3types "github.com/aws/aws-sdk-go-v2/service/s3/types"
	smithyhttp "github.com/aws/smithy-go/transport/http"

	"github.com/fdbase/fdbase/server/internal/platform/netsec"
)

const (
	// DefaultBlobMultipartPartBytes is the S3/RustFS minimum non-final part size (5 MiB).
	DefaultBlobMultipartPartBytes int64 = 5 * 1024 * 1024
	// MaxS3MultipartParts is the S3 protocol limit on multipart upload parts.
	MaxS3MultipartParts int64 = 10000
	// MaxS3PartSizeBytes is the S3 protocol maximum size per part (5 GiB).
	MaxS3PartSizeBytes int64 = 5 * 1024 * 1024 * 1024
)

var (
	ErrBlobNotFound        = errors.New("blobstore: object not found")
	ErrRangeNotSatisfiable = errors.New("blobstore: range not satisfiable")
	ErrPresignUnavailable  = errors.New("blobstore: presigned URLs require an S3 backend with public endpoint")
)

// BlobInfo describes metadata for a stored immutable object in a BlobStore.
type BlobInfo struct {
	Key         string    `json:"key"`
	SizeBytes   int64     `json:"size_bytes"`
	ContentType string    `json:"content_type,omitempty"`
	ETag        string    `json:"etag,omitempty"`
	ModTime     time.Time `json:"mod_time,omitempty"`
}

// BlobStore is the protocol-neutral object storage contract for FDBase (ADR-0001).
// Implementations include LocalCASBlobStore (zero-dependency os.Root disk) and S3BlobStore
// (standard S3 protocol compatible with RustFS, AWS S3, R2, OSS, COS, SeaweedFS, and Ceph RGW).
type BlobStore interface {
	Name() string
	EnsureReady(ctx context.Context) error
	Put(ctx context.Context, key string, r io.Reader, size int64, contentType string) (BlobInfo, error)
	Get(ctx context.Context, key string) (io.ReadCloser, BlobInfo, error)
	GetRange(ctx context.Context, key string, offset, length int64) (io.ReadCloser, BlobInfo, error)
	Stat(ctx context.Context, key string) (BlobInfo, error)
	Delete(ctx context.Context, key string) error
	PresignGet(ctx context.Context, key string, ttl time.Duration) (string, error)
	PresignPut(ctx context.Context, key string, contentType string, ttl time.Duration) (string, error)
	Close() error
}

type writerOnly struct {
	io.Writer
}

var blobCopyBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, 32<<10)
		return &b
	},
}

// CASBlobKey builds the canonical content-addressed object key:
//
//	blobs/<orgSegment>/<sha256[0:2]>/<sha256>
//
// Both orgID and sha256Hex are strictly sanitized so the returned key can never contain
// path traversal (".."), slashes, backslashes, or NUL bytes.
func CASBlobKey(orgID, sha256Hex string) string {
	orgSeg := strings.TrimSpace(orgID)
	if orgSeg == "" {
		orgSeg = "global"
	}
	digestRaw := strings.TrimSpace(sha256Hex)
	if digestRaw == "" {
		digestRaw = "empty"
	}
	var stack [256]byte
	// Over-estimate slightly to guarantee single buffer when <= 256 bytes.
	needLen := len("blobs/") + len(orgSeg) + 1 + 3 + len(digestRaw)
	var buf []byte
	if needLen <= len(stack) {
		buf = stack[:0]
	} else {
		buf = make([]byte, 0, needLen)
	}
	buf = append(buf, "blobs/"...)
	for i := 0; i < len(orgSeg); i++ {
		c := orgSeg[i]
		if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_' {
			buf = append(buf, c)
		} else if c < 0x80 {
			buf = append(buf, '_')
		} else {
			// Non-ASCII rune: map whole rune to single '_' preserving strings.Map semantics.
			_, size := utf8.DecodeRuneInString(orgSeg[i:])
			buf = append(buf, '_')
			i += size - 1
		}
	}
	buf = append(buf, '/')

	// Sanitize digest into a scratch slice so shard prefix and digest body agree on exact runes.
	var digestStack [128]byte
	var digestBuf []byte
	if len(digestRaw) <= len(digestStack) {
		digestBuf = digestStack[:0]
	} else {
		digestBuf = make([]byte, 0, len(digestRaw))
	}
	for i := 0; i < len(digestRaw); i++ {
		c := digestRaw[i]
		if (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_' {
			digestBuf = append(digestBuf, c)
		} else if c >= 'A' && c <= 'Z' {
			digestBuf = append(digestBuf, c+('a'-'A'))
		} else if c < 0x80 {
			digestBuf = append(digestBuf, '_')
		} else {
			_, size := utf8.DecodeRuneInString(digestRaw[i:])
			digestBuf = append(digestBuf, '_')
			i += size - 1
		}
	}
	if len(digestBuf) >= 2 {
		buf = append(buf, digestBuf[0], digestBuf[1], '/')
	}
	buf = append(buf, digestBuf...)
	return string(buf)
}

// PluginCASBlobKey builds a plugin-isolated content-addressed object key:
//
//	blobs/<orgID>/ext/<pluginSlug>/<sha256[0:2]>/<sha256>
//
// It strictly validates orgID, pluginSlug, and sha256Hex (64 lowercase hex chars)
// so plugins can never collide with core space blobs (blobs/<org>/<shard>/<sha>)
// or traverse into another tenant/plugin namespace.
func PluginCASBlobKey(orgID, pluginSlug, sha256Hex string) (string, error) {
	orgSeg := strings.TrimSpace(orgID)
	if !isSafeCASNamespaceSegment(orgSeg) {
		return "", fmt.Errorf("%w: invalid cas org_id", ErrInvalidPath)
	}
	slugSeg := strings.TrimSpace(pluginSlug)
	if !isValidPluginCASSlug(slugSeg) {
		return "", fmt.Errorf("%w: invalid cas plugin slug", ErrInvalidPath)
	}
	digest := strings.ToLower(strings.TrimSpace(sha256Hex))
	if !isValidSHA256Hex(digest) {
		return "", fmt.Errorf("%w: invalid cas sha256 digest", ErrInvalidPath)
	}
	return "blobs/" + orgSeg + "/ext/" + slugSeg + "/" + digest[:2] + "/" + digest, nil
}

func isSafeCASNamespaceSegment(s string) bool {
	if len(s) == 0 || len(s) > 128 {
		return false
	}
	if strings.Contains(s, "..") {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

func isValidPluginCASSlug(s string) bool {
	if len(s) == 0 || len(s) > 64 {
		return false
	}
	c0 := s[0]
	if !((c0 >= 'a' && c0 <= 'z') || (c0 >= '0' && c0 <= '9')) {
		return false
	}
	for i := 1; i < len(s); i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

func isValidSHA256Hex(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < 64; i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

// ParseHTTPByteRange parses a single RFC 9110 HTTP Range header against an object of total size bytes.
func ParseHTTPByteRange(header string, size int64) (start, end int64, hasRange bool, err error) {
	return parseHTTPByteRange(header, size)
}

func isAllDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

// parseHTTPByteRange parses a single RFC 9110 HTTP Range header ("bytes=start-end",
// "bytes=start-", or suffix "bytes=-N") against an object of total size bytes.
// Returns (start, end, true, nil) with inclusive [start, end] on success, (0, 0, false, nil)
// if header is empty, or ErrRangeNotSatisfiable for malformed/unsatisfiable ranges.
func parseHTTPByteRange(header string, size int64) (start, end int64, hasRange bool, err error) {
	raw := strings.TrimSpace(header)
	if raw == "" {
		return 0, 0, false, nil
	}
	if size < 0 {
		return 0, 0, true, ErrRangeNotSatisfiable
	}
	if len(raw) < len("bytes=") || !strings.EqualFold(raw[:6], "bytes=") {
		return 0, 0, true, ErrRangeNotSatisfiable
	}
	spec := strings.TrimSpace(raw[6:])
	// Multi-range requests (comma-separated) are not supported on single-stream GetRange.
	if spec == "" || strings.IndexByte(spec, ',') >= 0 {
		return 0, 0, true, ErrRangeNotSatisfiable
	}
	dash := strings.IndexByte(spec, '-')
	if dash < 0 || strings.IndexByte(spec[dash+1:], '-') >= 0 {
		return 0, 0, true, ErrRangeNotSatisfiable
	}
	if size == 0 {
		return 0, 0, true, ErrRangeNotSatisfiable
	}
	left := strings.TrimSpace(spec[:dash])
	right := strings.TrimSpace(spec[dash+1:])
	if left == "" {
		// Suffix byte range: bytes=-N
		if !isAllDigits(right) {
			return 0, 0, true, ErrRangeNotSatisfiable
		}
		suffixLen, parseErr := strconv.ParseInt(right, 10, 64)
		if errors.Is(parseErr, strconv.ErrRange) {
			return 0, size - 1, true, nil
		}
		if parseErr != nil || suffixLen <= 0 {
			return 0, 0, true, ErrRangeNotSatisfiable
		}
		if suffixLen >= size {
			return 0, size - 1, true, nil
		}
		return size - suffixLen, size - 1, true, nil
	}
	if !isAllDigits(left) {
		return 0, 0, true, ErrRangeNotSatisfiable
	}
	parsedStart, parseErr := strconv.ParseInt(left, 10, 64)
	if parseErr != nil || parsedStart < 0 || parsedStart >= size {
		return 0, 0, true, ErrRangeNotSatisfiable
	}
	if right == "" {
		return parsedStart, size - 1, true, nil
	}
	if !isAllDigits(right) {
		return 0, 0, true, ErrRangeNotSatisfiable
	}
	parsedEnd, parseErr := strconv.ParseInt(right, 10, 64)
	if errors.Is(parseErr, strconv.ErrRange) {
		return parsedStart, size - 1, true, nil
	}
	if parseErr != nil || parsedEnd < parsedStart {
		return 0, 0, true, ErrRangeNotSatisfiable
	}
	if parsedEnd >= size {
		parsedEnd = size - 1
	}
	return parsedStart, parsedEnd, true, nil
}

// ============================================================================
// Implementation 1: LocalCASBlobStore (os.Root-confined zero-dependency disk)
// ============================================================================

// LocalCASBlobStore stores content-addressed blobs inside an os.Root-confined local directory.
type LocalCASBlobStore struct {
	mu   sync.RWMutex
	root *os.Root
	dir  string
}

var _ BlobStore = (*LocalCASBlobStore)(nil)

// NewLocalCASBlobStore opens (creating if absent) rootDir as an os.Root-confined BlobStore
// with strict 0700 control-plane permissions.
func NewLocalCASBlobStore(rootDir string) (*LocalCASBlobStore, error) {
	if strings.TrimSpace(rootDir) == "" {
		return nil, fmt.Errorf("%w: empty blob root directory", ErrInvalidPath)
	}
	if err := os.MkdirAll(rootDir, 0o700); err != nil {
		return nil, fmt.Errorf("blobstore: ensure root dir: %w", err)
	}
	if err := os.Chmod(rootDir, 0o700); err != nil {
		return nil, fmt.Errorf("blobstore: chmod root dir: %w", err)
	}
	r, err := os.OpenRoot(rootDir)
	if err != nil {
		return nil, fmt.Errorf("blobstore: open os.Root: %w", err)
	}
	return &LocalCASBlobStore{root: r, dir: rootDir}, nil
}

func (s *LocalCASBlobStore) Name() string { return "local-cas" }

func (s *LocalCASBlobStore) EnsureReady(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if s == nil {
		return ErrStorageClosed
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.root == nil {
		return ErrStorageClosed
	}
	return nil
}

func (s *LocalCASBlobStore) Close() error {
	if s == nil {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.root == nil {
		return nil
	}
	err := s.root.Close()
	s.root = nil
	return err
}

type ctxReader struct {
	ctx context.Context
	r   io.Reader
}

func (cr *ctxReader) Read(p []byte) (int, error) {
	if err := cr.ctx.Err(); err != nil {
		return 0, err
	}
	return cr.r.Read(p)
}

// rejectSymlinkInRoot verifies no path component in clean is a symlink and returns
// the Lstat FileInfo of the final component (if it exists) and immediate parent (if any)
// so callers avoid redundant Lstat syscalls.
func rejectSymlinkInRoot(root *os.Root, clean string) (lastInfo fs.FileInfo, parentInfo fs.FileInfo, err error) {
	for i := 0; i < len(clean); {
		slash := strings.IndexByte(clean[i:], '/')
		var prefix string
		isLast := false
		if slash < 0 {
			prefix = clean
			i = len(clean)
			isLast = true
		} else {
			prefix = clean[:i+slash]
			i += slash + 1
		}
		if prefix == "" || prefix == "." {
			continue
		}
		info, lstatErr := root.Lstat(prefix)
		if lstatErr != nil {
			if errors.Is(lstatErr, fs.ErrNotExist) {
				return nil, parentInfo, nil
			}
			return nil, nil, lstatErr
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return nil, nil, fmt.Errorf("%w: symlink rejected at %s", ErrInvalidPath, prefix)
		}
		if isLast {
			lastInfo = info
		} else if strings.IndexByte(clean[i:], '/') < 0 {
			parentInfo = info
		}
	}
	return lastInfo, parentInfo, nil
}

func (s *LocalCASBlobStore) Put(ctx context.Context, key string, r io.Reader, _ int64, contentType string) (BlobInfo, error) {
	if err := ctx.Err(); err != nil {
		return BlobInfo{}, err
	}
	if s == nil {
		return BlobInfo{}, ErrStorageClosed
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.root == nil {
		return BlobInfo{}, ErrStorageClosed
	}
	if r == nil {
		return BlobInfo{}, errors.New("blobstore: nil reader")
	}
	clean, err := sanitizeRelPath(key, false)
	if err != nil {
		return BlobInfo{}, err
	}
	if strings.TrimSpace(contentType) == "" {
		contentType = "application/octet-stream"
	}
	_, parentInfo, err := rejectSymlinkInRoot(s.root, clean)
	if err != nil {
		return BlobInfo{}, err
	}
	parent := path.Dir(clean)
	if parent != "." && parent != "" {
		if parentInfo == nil || !parentInfo.IsDir() {
			if err := s.root.MkdirAll(parent, 0o700); err != nil {
				return BlobInfo{}, err
			}
			_ = s.root.Chmod(parent, 0o700)
		} else if parentInfo.Mode().Perm() != 0o700 {
			_ = s.root.Chmod(parent, 0o700)
		}
	}

	var rnd [8]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		return BlobInfo{}, fmt.Errorf("blobstore: temp name: %w", err)
	}
	var rndHex [16]byte
	hex.Encode(rndHex[:], rnd[:])
	var tmpStack [256]byte
	var tmpBuf []byte
	needTmp := len(".fdbase-tmp-") + len(rndHex)
	if parent != "." && parent != "" {
		needTmp += len(parent) + 1
	}
	if needTmp <= len(tmpStack) {
		tmpBuf = tmpStack[:0]
	} else {
		tmpBuf = make([]byte, 0, needTmp)
	}
	if parent != "." && parent != "" {
		tmpBuf = append(tmpBuf, parent...)
		tmpBuf = append(tmpBuf, '/')
	}
	tmpBuf = append(tmpBuf, ".fdbase-tmp-"...)
	tmpBuf = append(tmpBuf, rndHex[:]...)
	tmpName := string(tmpBuf)

	f, err := s.root.OpenFile(tmpName, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return BlobInfo{}, err
	}
	cleanup := func() {
		_ = f.Close()
		_ = s.root.Remove(tmpName)
	}
	if err := f.Chmod(0o600); err != nil {
		cleanup()
		return BlobInfo{}, err
	}

	bufPtr := blobCopyBufPool.Get().(*[]byte)
	written, err := io.CopyBuffer(writerOnly{f}, &ctxReader{ctx: ctx, r: r}, *bufPtr)
	blobCopyBufPool.Put(bufPtr)
	if err != nil {
		cleanup()
		return BlobInfo{}, err
	}
	if err := ctx.Err(); err != nil {
		cleanup()
		return BlobInfo{}, err
	}
	if err := f.Sync(); err != nil {
		cleanup()
		return BlobInfo{}, err
	}
	modTime := time.Now().UTC()
	if st, statErr := f.Stat(); statErr == nil && st != nil {
		modTime = st.ModTime().UTC()
	}
	if err := f.Close(); err != nil {
		_ = s.root.Remove(tmpName)
		return BlobInfo{}, err
	}
	if _, _, err := rejectSymlinkInRoot(s.root, clean); err != nil {
		_ = s.root.Remove(tmpName)
		return BlobInfo{}, err
	}
	if err := s.root.Rename(tmpName, clean); err != nil {
		_ = s.root.Remove(tmpName)
		return BlobInfo{}, err
	}
	return BlobInfo{
		Key:         clean,
		SizeBytes:   written,
		ContentType: contentType,
		ModTime:     modTime,
	}, nil
}

func (s *LocalCASBlobStore) Get(ctx context.Context, key string) (io.ReadCloser, BlobInfo, error) {
	if err := ctx.Err(); err != nil {
		return nil, BlobInfo{}, err
	}
	if s == nil {
		return nil, BlobInfo{}, ErrStorageClosed
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.root == nil {
		return nil, BlobInfo{}, ErrStorageClosed
	}
	clean, err := sanitizeRelPath(key, false)
	if err != nil {
		return nil, BlobInfo{}, err
	}
	linfo, _, err := rejectSymlinkInRoot(s.root, clean)
	if err != nil {
		return nil, BlobInfo{}, err
	}
	if linfo == nil {
		return nil, BlobInfo{}, fmt.Errorf("%w: %s", ErrBlobNotFound, clean)
	}
	if linfo.Mode()&os.ModeSymlink != 0 || !linfo.Mode().IsRegular() {
		return nil, BlobInfo{}, fmt.Errorf("%w: non-regular blob path %s", ErrInvalidPath, clean)
	}
	f, err := s.root.Open(clean)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return nil, BlobInfo{}, fmt.Errorf("%w: %s", ErrBlobNotFound, clean)
		}
		return nil, BlobInfo{}, err
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, BlobInfo{}, err
	}
	if !info.Mode().IsRegular() {
		_ = f.Close()
		return nil, BlobInfo{}, fmt.Errorf("%w: non-regular blob file %s", ErrInvalidPath, clean)
	}
	return f, BlobInfo{
		Key:       clean,
		SizeBytes: info.Size(),
		ModTime:   info.ModTime().UTC(),
	}, nil
}

type limitedFileReadCloser struct {
	r io.Reader
	c io.Closer
}

func (l *limitedFileReadCloser) Read(p []byte) (int, error) { return l.r.Read(p) }
func (l *limitedFileReadCloser) Close() error               { return l.c.Close() }

func (s *LocalCASBlobStore) GetRange(ctx context.Context, key string, offset, length int64) (io.ReadCloser, BlobInfo, error) {
	if offset < 0 {
		return nil, BlobInfo{}, fmt.Errorf("%w: negative offset %d", ErrInvalidPath, offset)
	}
	if length < 0 {
		return nil, BlobInfo{}, fmt.Errorf("%w: negative length %d", ErrInvalidPath, length)
	}
	rc, info, err := s.Get(ctx, key)
	if err != nil {
		return nil, BlobInfo{}, err
	}
	if offset == 0 && length == 0 {
		return rc, info, nil
	}
	if offset >= info.SizeBytes {
		_ = rc.Close()
		return nil, BlobInfo{}, fmt.Errorf("%w: offset %d >= size %d", ErrRangeNotSatisfiable, offset, info.SizeBytes)
	}
	f, ok := rc.(*os.File)
	if !ok {
		return rc, info, nil
	}
	if offset > 0 {
		if _, err := f.Seek(offset, io.SeekStart); err != nil {
			_ = f.Close()
			return nil, BlobInfo{}, err
		}
	}
	remaining := info.SizeBytes - offset
	if length > 0 && length < remaining {
		info.SizeBytes = length
		return &limitedFileReadCloser{r: io.LimitReader(f, length), c: f}, info, nil
	}
	info.SizeBytes = remaining
	return f, info, nil
}

func (s *LocalCASBlobStore) Stat(ctx context.Context, key string) (BlobInfo, error) {
	if err := ctx.Err(); err != nil {
		return BlobInfo{}, err
	}
	if s == nil {
		return BlobInfo{}, ErrStorageClosed
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.root == nil {
		return BlobInfo{}, ErrStorageClosed
	}
	clean, err := sanitizeRelPath(key, false)
	if err != nil {
		return BlobInfo{}, err
	}
	info, _, err := rejectSymlinkInRoot(s.root, clean)
	if err != nil {
		return BlobInfo{}, err
	}
	if info == nil {
		return BlobInfo{}, fmt.Errorf("%w: %s", ErrBlobNotFound, clean)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return BlobInfo{}, fmt.Errorf("%w: non-regular blob path %s", ErrInvalidPath, clean)
	}
	return BlobInfo{
		Key:       clean,
		SizeBytes: info.Size(),
		ModTime:   info.ModTime().UTC(),
	}, nil
}

func (s *LocalCASBlobStore) Delete(ctx context.Context, key string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if s == nil {
		return ErrStorageClosed
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	if s.root == nil {
		return ErrStorageClosed
	}
	clean, err := sanitizeRelPath(key, false)
	if err != nil {
		return err
	}
	if _, _, err := rejectSymlinkInRoot(s.root, clean); err != nil {
		return err
	}
	if err := s.root.Remove(clean); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

func (s *LocalCASBlobStore) PresignGet(_ context.Context, _ string, _ time.Duration) (string, error) {
	return "", ErrPresignUnavailable
}

func (s *LocalCASBlobStore) PresignPut(_ context.Context, _, _ string, _ time.Duration) (string, error) {
	return "", ErrPresignUnavailable
}

// ============================================================================
// Implementation 2: S3BlobStore (RustFS / AWS S3 / R2 / OSS / COS / Ceph RGW)
// ============================================================================

// S3BlobStoreConfig configures a standard S3-compatible BlobStore.
type S3BlobStoreConfig struct {
	Endpoint           string
	PublicEndpoint     string // Optional L2 public endpoint enabling PresignGet/PresignPut
	Region             string
	Bucket             string
	Prefix             string
	AccessKeyID        string
	SecretAccessKey    string
	SessionToken       string
	UsePathStyle       bool
	MultipartPartBytes int64
	AllowPrivateLAN    bool // Explicit opt-in for private LAN/RFC1918 S3/RustFS endpoints (IMDS always blocked)
	AllowLoopback      bool // Explicit opt-in for loopback S3/RustFS endpoints (IMDS always blocked)
	BlockedPorts       []int
	HTTPClient         *http.Client
}

// S3BlobStore implements BlobStore over standard AWS S3 APIs via aws-sdk-go-v2.
// Works out of the box with RustFS (Apache-2.0), AWS S3, Cloudflare R2, Aliyun OSS, and Tencent COS.
type S3BlobStore struct {
	bucket        string
	region        string
	prefix        string
	partSizeBytes int64
	client        *s3.Client
	presignClient *s3.PresignClient // non-nil only when PublicEndpoint is configured
}

var _ BlobStore = (*S3BlobStore)(nil)

// NewS3BlobStore validates cfg against SSRF policy and creates an S3BlobStore backed by netsec.NewSafeHTTPClient.
func NewS3BlobStore(cfg S3BlobStoreConfig) (*S3BlobStore, error) {
	endpoint := strings.TrimSpace(cfg.Endpoint)
	if endpoint == "" {
		return nil, fmt.Errorf("blobstore: s3 endpoint is required")
	}
	policy := netsec.Policy{
		AllowPrivateLAN: cfg.AllowPrivateLAN,
		AllowLoopback:   cfg.AllowLoopback,
		DisableProxy:    true,
		BlockedPorts:    cfg.BlockedPorts,
	}
	if _, err := policy.ValidateURL(endpoint); err != nil {
		return nil, fmt.Errorf("blobstore: invalid s3 endpoint %q: %w", endpoint, err)
	}
	bucket := strings.TrimSpace(cfg.Bucket)
	if bucket == "" {
		return nil, fmt.Errorf("blobstore: s3 bucket is required")
	}
	if strings.TrimSpace(cfg.AccessKeyID) == "" || strings.TrimSpace(cfg.SecretAccessKey) == "" {
		return nil, fmt.Errorf("blobstore: s3 access_key_id and secret_access_key are required")
	}
	region := strings.TrimSpace(cfg.Region)
	if region == "" {
		region = "us-east-1"
	}
	partSize := cfg.MultipartPartBytes
	if partSize <= 0 {
		partSize = DefaultBlobMultipartPartBytes
	} else if partSize > MaxS3PartSizeBytes {
		partSize = MaxS3PartSizeBytes
	}

	httpClient := cfg.HTTPClient
	if httpClient == nil {
		// Timeout=0 relies on per-request context deadlines for large streams while enforcing
		// SafeDialContext, DisableProxy=true, and SameOriginCheckRedirect.
		httpClient = netsec.NewSafeHTTPClient(policy, 0)
	}

	creds := credentials.NewStaticCredentialsProvider(cfg.AccessKeyID, cfg.SecretAccessKey, cfg.SessionToken)
	baseOpts := s3.Options{
		Region:                     region,
		BaseEndpoint:               aws.String(strings.TrimRight(endpoint, "/")),
		UsePathStyle:               cfg.UsePathStyle,
		Credentials:                creds,
		HTTPClient:                 httpClient,
		RequestChecksumCalculation: aws.RequestChecksumCalculationWhenRequired,
		ResponseChecksumValidation: aws.ResponseChecksumValidationWhenRequired,
	}
	client := s3.New(baseOpts)

	var presignClient *s3.PresignClient
	if pub := strings.TrimSpace(cfg.PublicEndpoint); pub != "" {
		if _, err := policy.ValidateURL(pub); err != nil {
			return nil, fmt.Errorf("blobstore: invalid s3 public endpoint %q: %w", pub, err)
		}
		pubOpts := baseOpts
		pubOpts.BaseEndpoint = aws.String(strings.TrimRight(pub, "/"))
		presignClient = s3.NewPresignClient(s3.New(pubOpts))
	}

	prefix := strings.Trim(strings.TrimSpace(cfg.Prefix), "/")
	if prefix != "" {
		prefix += "/"
	}

	return &S3BlobStore{
		bucket:        bucket,
		region:        region,
		prefix:        prefix,
		partSizeBytes: partSize,
		client:        client,
		presignClient: presignClient,
	}, nil
}

func computeMultipartPartSize(basePartSize, totalSize int64) (int64, error) {
	if basePartSize <= 0 {
		basePartSize = DefaultBlobMultipartPartBytes
	}
	if basePartSize > MaxS3PartSizeBytes {
		basePartSize = MaxS3PartSizeBytes
	}
	if totalSize <= 0 {
		return basePartSize, nil
	}
	if totalSize > MaxS3MultipartParts*MaxS3PartSizeBytes {
		return 0, fmt.Errorf("blobstore: object size %d exceeds S3 multipart maximum (%d bytes)", totalSize, MaxS3MultipartParts*MaxS3PartSizeBytes)
	}
	if totalSize <= basePartSize*MaxS3MultipartParts {
		return basePartSize, nil
	}
	needed := (totalSize + MaxS3MultipartParts - 1) / MaxS3MultipartParts
	const mib int64 = 1 << 20
	if needed > mib {
		needed = ((needed + mib - 1) / mib) * mib
	}
	if needed > MaxS3PartSizeBytes {
		needed = MaxS3PartSizeBytes
	}
	return needed, nil
}

func (s *S3BlobStore) Name() string { return "s3" }

func (s *S3BlobStore) Close() error { return nil }

func (s *S3BlobStore) resolveKey(key string) (clean, full string, err error) {
	clean, err = sanitizeRelPath(key, false)
	if err != nil {
		return "", "", err
	}
	if s.prefix == "" {
		return clean, clean, nil
	}
	return clean, s.prefix + clean, nil
}

func (s *S3BlobStore) fullKey(key string) (string, error) {
	_, full, err := s.resolveKey(key)
	return full, err
}

// EnsureReady verifies bucket connectivity and automatically creates the bucket if absent (404),
// enabling zero-configuration out-of-the-box startup with bundled RustFS.
func (s *S3BlobStore) EnsureReady(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	_, err := s.client.HeadBucket(ctx, &s3.HeadBucketInput{
		Bucket: aws.String(s.bucket),
	})
	if err == nil {
		return nil
	}
	status, ok := blobS3HTTPStatus(err)
	if !ok || status != http.StatusNotFound {
		return fmt.Errorf("blobstore: head bucket %q: %w", s.bucket, err)
	}
	createInput := &s3.CreateBucketInput{
		Bucket: aws.String(s.bucket),
	}
	if s.region != "" && s.region != "us-east-1" {
		createInput.CreateBucketConfiguration = &s3types.CreateBucketConfiguration{
			LocationConstraint: s3types.BucketLocationConstraint(s.region),
		}
	}
	_, createErr := s.client.CreateBucket(ctx, createInput)
	if createErr != nil {
		// Tolerate BucketAlreadyOwnedByYou / 409 Conflict race during HA multi-replica boot.
		if st, hasSt := blobS3HTTPStatus(createErr); hasSt && st == http.StatusConflict {
			return nil
		}
		return fmt.Errorf("blobstore: auto-create bucket %q: %w", s.bucket, createErr)
	}
	return nil
}

// readUpTo reads at most limit bytes from r into a preallocated buffer (when capHint > 0)
// without io.ReadAll's repeated slice-doubling overhead.
func readUpTo(r io.Reader, limit, capHint int64) ([]byte, error) {
	if capHint < 0 {
		capHint = 0
	}
	if capHint > limit {
		capHint = limit
	}
	if capHint == 0 {
		// Small default initial capacity to avoid wasting multi-MiB when size==0 is genuinely empty/tiny.
		capHint = min(limit, 4096)
	}
	buf := make([]byte, 0, capHint)
	for int64(len(buf)) < limit {
		if len(buf) == cap(buf) {
			nextCap := int64(cap(buf)) * 2
			if nextCap > limit {
				nextCap = limit
			}
			grown := make([]byte, len(buf), nextCap)
			copy(grown, buf)
			buf = grown
		}
		maxRead := int64(cap(buf))
		if maxRead > limit {
			maxRead = limit
		}
		n, err := r.Read(buf[len(buf):maxRead])
		buf = buf[:len(buf)+n]
		if err != nil {
			if errors.Is(err, io.EOF) {
				return buf, nil
			}
			return buf, err
		}
	}
	return buf, nil
}

// Put uploads a blob using bounded-memory single-part PutObject when the actual stream fits
// within partSizeBytes, otherwise promotes automatically to S3 Multipart Upload with dynamic
// part sizing (>50 GiB safe), single-buffer part reuse, and automatic AbortMultipartUpload on failure.
func (s *S3BlobStore) Put(ctx context.Context, key string, r io.Reader, size int64, contentType string) (BlobInfo, error) {
	if err := ctx.Err(); err != nil {
		return BlobInfo{}, err
	}
	if r == nil {
		return BlobInfo{}, errors.New("blobstore: nil reader")
	}
	cleanKey, fullKey, err := s.resolveKey(key)
	if err != nil {
		return BlobInfo{}, err
	}
	if strings.TrimSpace(contentType) == "" {
		contentType = "application/octet-stream"
	}

	partSize, err := computeMultipartPartSize(s.partSizeBytes, size)
	if err != nil {
		return BlobInfo{}, err
	}

	cr := &ctxReader{ctx: ctx, r: r}
	var (
		partBuf    []byte
		hasSpill   bool
		spillByte  byte
		singleData []byte
	)

	// Fast path for small declared sizes (including size == 0): strictly cap memory at partSize+1
	// so a lying/zero size hint with a multi-GiB stream can NEVER OOM fdbased.
	if size >= 0 && size <= partSize {
		capHint := size + 1
		if size == 0 {
			capHint = 0
		}
		data, readErr := readUpTo(cr, partSize+1, capHint)
		if readErr != nil {
			return BlobInfo{}, fmt.Errorf("blobstore: read put payload: %w", readErr)
		}
		if int64(len(data)) <= partSize {
			singleData = data
		} else {
			// Stream exceeded partSize despite small/zero size hint: promote seamlessly to multipart.
			spillByte = data[partSize]
			hasSpill = true
			partBuf = data[:partSize]
		}
	} else {
		// Streaming path: allocate ONE partSize+1 buffer to detect exact-partSize single PutObject
		// vs multipart promotion while reusing the same buffer across all parts (zero second buffer alloc).
		probeBuf := make([]byte, partSize+1)
		n, readErr := io.ReadFull(cr, probeBuf)
		if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
			return BlobInfo{}, fmt.Errorf("blobstore: read first chunk: %w", readErr)
		}
		if int64(n) <= partSize {
			singleData = probeBuf[:n]
		} else {
			spillByte = probeBuf[partSize]
			hasSpill = true
			partBuf = probeBuf[:partSize]
		}
	}

	if singleData != nil {
		if err := ctx.Err(); err != nil {
			return BlobInfo{}, err
		}
		out, putErr := s.client.PutObject(ctx, &s3.PutObjectInput{
			Bucket:        aws.String(s.bucket),
			Key:           aws.String(fullKey),
			Body:          bytes.NewReader(singleData),
			ContentLength: aws.Int64(int64(len(singleData))),
			ContentType:   aws.String(contentType),
		})
		if putErr != nil {
			return BlobInfo{}, fmt.Errorf("blobstore: s3 put %q: %w", fullKey, putErr)
		}
		return BlobInfo{
			Key:         cleanKey,
			SizeBytes:   int64(len(singleData)),
			ContentType: contentType,
			ETag:        trimBlobETag(aws.ToString(out.ETag)),
			ModTime:     time.Now().UTC(),
		}, nil
	}

	// Promote to streaming S3 Multipart Upload.
	createOut, err := s.client.CreateMultipartUpload(ctx, &s3.CreateMultipartUploadInput{
		Bucket:      aws.String(s.bucket),
		Key:         aws.String(fullKey),
		ContentType: aws.String(contentType),
	})
	if err != nil {
		return BlobInfo{}, fmt.Errorf("blobstore: s3 create multipart %q: %w", fullKey, err)
	}
	uploadID := strings.TrimSpace(aws.ToString(createOut.UploadId))
	if uploadID == "" {
		return BlobInfo{}, fmt.Errorf("blobstore: s3 create multipart returned empty upload_id")
	}

	abort := func() {
		abortCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 10*time.Second)
		defer cancel()
		_, _ = s.client.AbortMultipartUpload(abortCtx, &s3.AbortMultipartUploadInput{
			Bucket:   aws.String(s.bucket),
			Key:      aws.String(fullKey),
			UploadId: aws.String(uploadID),
		})
	}

	var (
		parts      []s3types.CompletedPart
		partNum    int32
		totalBytes int64
	)

	uploadChunk := func(chunk []byte) error {
		if int64(partNum) >= MaxS3MultipartParts {
			return fmt.Errorf("blobstore: s3 upload exceeded max %d multipart parts", MaxS3MultipartParts)
		}
		partNum++
		out, upErr := s.client.UploadPart(ctx, &s3.UploadPartInput{
			Bucket:        aws.String(s.bucket),
			Key:           aws.String(fullKey),
			UploadId:      aws.String(uploadID),
			PartNumber:    aws.Int32(partNum),
			Body:          bytes.NewReader(chunk),
			ContentLength: aws.Int64(int64(len(chunk))),
		})
		if upErr != nil {
			return fmt.Errorf("blobstore: s3 upload part %d: %w", partNum, upErr)
		}
		totalBytes += int64(len(chunk))
		parts = append(parts, s3types.CompletedPart{
			PartNumber: aws.Int32(partNum),
			ETag:       out.ETag,
		})
		return nil
	}

	if err := uploadChunk(partBuf); err != nil {
		abort()
		return BlobInfo{}, err
	}

	// Reuse partBuf for all subsequent parts (safe because UploadPart completed synchronously).
	for {
		offset := 0
		if hasSpill {
			partBuf[0] = spillByte
			hasSpill = false
			offset = 1
		}
		n, readErr := io.ReadFull(cr, partBuf[offset:])
		if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
			abort()
			return BlobInfo{}, fmt.Errorf("blobstore: read stream part: %w", readErr)
		}
		filled := offset + n
		if filled > 0 {
			if err := uploadChunk(partBuf[:filled]); err != nil {
				abort()
				return BlobInfo{}, err
			}
		}
		if errors.Is(readErr, io.EOF) || errors.Is(readErr, io.ErrUnexpectedEOF) {
			break
		}
	}

	compOut, err := s.client.CompleteMultipartUpload(ctx, &s3.CompleteMultipartUploadInput{
		Bucket:   aws.String(s.bucket),
		Key:      aws.String(fullKey),
		UploadId: aws.String(uploadID),
		MultipartUpload: &s3types.CompletedMultipartUpload{
			Parts: parts,
		},
	})
	if err != nil {
		abort()
		return BlobInfo{}, fmt.Errorf("blobstore: s3 complete multipart %q: %w", fullKey, err)
	}

	return BlobInfo{
		Key:         cleanKey,
		SizeBytes:   totalBytes,
		ContentType: contentType,
		ETag:        trimBlobETag(aws.ToString(compOut.ETag)),
		ModTime:     time.Now().UTC(),
	}, nil
}

func (s *S3BlobStore) Get(ctx context.Context, key string) (io.ReadCloser, BlobInfo, error) {
	return s.getWithRange(ctx, key, "")
}

func formatByteRangeHeader(offset, length int64) string {
	if length <= 0 && offset <= 0 {
		return ""
	}
	var stack [64]byte
	buf := append(stack[:0], "bytes="...)
	buf = strconv.AppendInt(buf, offset, 10)
	buf = append(buf, '-')
	if length > 0 && length-1 <= math.MaxInt64-offset {
		buf = strconv.AppendInt(buf, offset+length-1, 10)
	}
	return string(buf)
}

func (s *S3BlobStore) GetRange(ctx context.Context, key string, offset, length int64) (io.ReadCloser, BlobInfo, error) {
	if offset < 0 {
		return nil, BlobInfo{}, fmt.Errorf("%w: negative offset %d", ErrInvalidPath, offset)
	}
	if length < 0 {
		return nil, BlobInfo{}, fmt.Errorf("%w: negative length %d", ErrInvalidPath, length)
	}
	return s.getWithRange(ctx, key, formatByteRangeHeader(offset, length))
}

func (s *S3BlobStore) getWithRange(ctx context.Context, key, rng string) (io.ReadCloser, BlobInfo, error) {
	if err := ctx.Err(); err != nil {
		return nil, BlobInfo{}, err
	}
	cleanKey, fullKey, err := s.resolveKey(key)
	if err != nil {
		return nil, BlobInfo{}, err
	}
	input := &s3.GetObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(fullKey),
	}
	if rng != "" {
		input.Range = aws.String(rng)
	}
	out, err := s.client.GetObject(ctx, input)
	if err != nil {
		if st, ok := blobS3HTTPStatus(err); ok {
			if st == http.StatusNotFound {
				return nil, BlobInfo{}, fmt.Errorf("%w: %s", ErrBlobNotFound, cleanKey)
			}
			if st == http.StatusRequestedRangeNotSatisfiable {
				return nil, BlobInfo{}, fmt.Errorf("%w: %s", ErrRangeNotSatisfiable, cleanKey)
			}
		}
		return nil, BlobInfo{}, fmt.Errorf("blobstore: s3 get %q: %w", fullKey, err)
	}
	var mod time.Time
	if out.LastModified != nil {
		mod = out.LastModified.UTC()
	}
	return out.Body, BlobInfo{
		Key:         cleanKey,
		SizeBytes:   aws.ToInt64(out.ContentLength),
		ContentType: aws.ToString(out.ContentType),
		ETag:        trimBlobETag(aws.ToString(out.ETag)),
		ModTime:     mod,
	}, nil
}

func (s *S3BlobStore) Stat(ctx context.Context, key string) (BlobInfo, error) {
	if err := ctx.Err(); err != nil {
		return BlobInfo{}, err
	}
	cleanKey, fullKey, err := s.resolveKey(key)
	if err != nil {
		return BlobInfo{}, err
	}
	out, err := s.client.HeadObject(ctx, &s3.HeadObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(fullKey),
	})
	if err != nil {
		if st, ok := blobS3HTTPStatus(err); ok && st == http.StatusNotFound {
			return BlobInfo{}, fmt.Errorf("%w: %s", ErrBlobNotFound, cleanKey)
		}
		return BlobInfo{}, fmt.Errorf("blobstore: s3 stat %q: %w", fullKey, err)
	}
	var mod time.Time
	if out.LastModified != nil {
		mod = out.LastModified.UTC()
	}
	return BlobInfo{
		Key:         cleanKey,
		SizeBytes:   aws.ToInt64(out.ContentLength),
		ContentType: aws.ToString(out.ContentType),
		ETag:        trimBlobETag(aws.ToString(out.ETag)),
		ModTime:     mod,
	}, nil
}

func (s *S3BlobStore) Delete(ctx context.Context, key string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	_, fullKey, err := s.resolveKey(key)
	if err != nil {
		return err
	}
	_, err = s.client.DeleteObject(ctx, &s3.DeleteObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(fullKey),
	})
	if err != nil {
		if st, ok := blobS3HTTPStatus(err); ok && st == http.StatusNotFound {
			return nil
		}
		return fmt.Errorf("blobstore: s3 delete %q: %w", fullKey, err)
	}
	return nil
}

// ListBlobs enumerates all objects under prefix via paginated S3 ListObjectsV2,
// stripping any configured store prefix so returned BlobInfo.Key values are clean
// store-relative keys suitable for Stat/Get/Delete and orphan Mark-and-Sweep GC.
func (s *S3BlobStore) ListBlobs(ctx context.Context, prefix string) ([]BlobInfo, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if s == nil || s.client == nil {
		return nil, ErrStorageClosed
	}
	cleanPrefix := strings.TrimPrefix(strings.TrimSpace(prefix), "/")
	fullPrefix := s.prefix + cleanPrefix

	items := make([]BlobInfo, 0)
	var token *string
	for {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		input := &s3.ListObjectsV2Input{
			Bucket:            aws.String(s.bucket),
			ContinuationToken: token,
		}
		if fullPrefix != "" {
			input.Prefix = aws.String(fullPrefix)
		}
		out, err := s.client.ListObjectsV2(ctx, input)
		if err != nil {
			return nil, fmt.Errorf("blobstore: s3 list %q: %w", fullPrefix, err)
		}
		for _, obj := range out.Contents {
			rawKey := aws.ToString(obj.Key)
			if s.prefix != "" {
				if !strings.HasPrefix(rawKey, s.prefix) {
					continue
				}
				rawKey = strings.TrimPrefix(rawKey, s.prefix)
			}
			relKey := strings.TrimPrefix(rawKey, "/")
			if relKey == "" || strings.HasSuffix(relKey, "/") {
				continue
			}
			var mod time.Time
			if obj.LastModified != nil {
				mod = obj.LastModified.UTC()
			}
			items = append(items, BlobInfo{
				Key:       relKey,
				SizeBytes: aws.ToInt64(obj.Size),
				ETag:      trimBlobETag(aws.ToString(obj.ETag)),
				ModTime:   mod,
			})
		}
		if !aws.ToBool(out.IsTruncated) {
			break
		}
		next := strings.TrimSpace(aws.ToString(out.NextContinuationToken))
		if next == "" {
			break
		}
		token = aws.String(next)
	}
	return items, nil
}

func (s *S3BlobStore) PresignGet(ctx context.Context, key string, ttl time.Duration) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if s.presignClient == nil {
		return "", ErrPresignUnavailable
	}
	fullKey, err := s.fullKey(key)
	if err != nil {
		return "", err
	}
	if ttl <= 0 {
		ttl = 15 * time.Minute
	}
	out, err := s.presignClient.PresignGetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(fullKey),
	}, s3.WithPresignExpires(ttl))
	if err != nil {
		return "", fmt.Errorf("blobstore: presign get %q: %w", fullKey, err)
	}
	return out.URL, nil
}

func (s *S3BlobStore) PresignPut(ctx context.Context, key string, contentType string, ttl time.Duration) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if s.presignClient == nil {
		return "", ErrPresignUnavailable
	}
	fullKey, err := s.fullKey(key)
	if err != nil {
		return "", err
	}
	if ttl <= 0 {
		ttl = 15 * time.Minute
	}
	input := &s3.PutObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(fullKey),
	}
	if strings.TrimSpace(contentType) != "" {
		input.ContentType = aws.String(contentType)
	}
	out, err := s.presignClient.PresignPutObject(ctx, input, s3.WithPresignExpires(ttl))
	if err != nil {
		return "", fmt.Errorf("blobstore: presign put %q: %w", fullKey, err)
	}
	return out.URL, nil
}

func blobS3HTTPStatus(err error) (int, bool) {
	var respErr *smithyhttp.ResponseError
	if errors.As(err, &respErr) {
		return respErr.HTTPStatusCode(), true
	}
	return 0, false
}

func trimBlobETag(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "W/")
	return strings.Trim(s, `"`)
}
