package kb

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	coreauth "github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/platform/drivers"
)

// MaxPresignDownloadTTL caps S3/RustFS presigned GET URLs to 60 seconds after Space ACL check.
const MaxPresignDownloadTTL = 60 * time.Second

var vfsCopyBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, 32<<10)
		return &b
	},
}

func writeDownloadSecurityHeaders(w http.ResponseWriter, r *http.Request, cleanPath, baseName, mimeType string) {
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Type", mimeType)

	if isUnsafeInlineExtension(cleanPath) || isUnsafeInlineMime(mimeType) {
		w.Header().Set("Content-Disposition", formatAttachmentDisposition(baseName))
		w.Header().Set("Content-Security-Policy", "sandbox")
		w.Header().Set("X-Frame-Options", "DENY")
	} else if r.URL != nil && r.URL.Query().Get("download") == "1" {
		w.Header().Set("Content-Disposition", formatAttachmentDisposition(baseName))
		w.Header().Set("X-Frame-Options", "DENY")
	} else {
		// Safe inline previews (e.g. PDFs rendered in same-origin Spaces / Tables / Hub iframes).
		w.Header().Set("X-Frame-Options", "SAMEORIGIN")
	}
}

// PresignDownloadURL returns a short-lived (<=60s TTL) pre-signed BlobStore GET URL for safe
// non-scriptable files after verifying file existence. Callers must enforce Space ACL checks
// (or call PresignDownloadURLForUser).
func (s *VFSService) PresignDownloadURL(ctx context.Context, spaceSlug, relPath string, ttl time.Duration) (string, error) {
	if s == nil || s.blobStore == nil {
		return "", drivers.ErrPresignUnavailable
	}
	cleanPath, err := sanitizeRelPath(relPath, false)
	if err != nil {
		return "", err
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return "", err
	}
	meta, deletedOnly, err := s.lookupFileMeta(ctx, space, cleanPath)
	if err != nil {
		return "", err
	}
	if deletedOnly || meta == nil || strings.TrimSpace(meta.BlobKey) == "" {
		return "", fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
	}
	mimeType := strings.TrimSpace(meta.MimeType)
	if mimeType == "" {
		mimeType = detectMimeType(cleanPath)
	}
	// Never redirect active/scriptable content (.svg/.html/.xml) to raw S3 so CSP sandbox & nosniff stay enforced.
	if isUnsafeInlineExtension(cleanPath) || isUnsafeInlineMime(mimeType) {
		return "", fmt.Errorf("%w: presign disabled for unsafe inline type %s", ErrUnsupportedFormat, mimeType)
	}
	if ttl <= 0 || ttl > MaxPresignDownloadTTL {
		ttl = MaxPresignDownloadTTL
	}
	return s.blobStore.PresignGet(ctx, meta.BlobKey, ttl)
}

// PresignDownloadURLForUser verifies Space ACL read permission via L1 core/auth before issuing
// a short-lived (<=60s TTL) pre-signed BlobStore GET URL.
func (s *VFSService) PresignDownloadURLForUser(ctx context.Context, user coreauth.User, spaceSlug, relPath string, ttl time.Duration) (string, error) {
	if s == nil || s.auth == nil {
		return "", fmt.Errorf("%w: auth service unavailable", coreauth.ErrForbidden)
	}
	space, err := s.lookupSpace(ctx, spaceSlug)
	if err != nil {
		return "", err
	}
	allowed, err := s.auth.CanAccessSpace(ctx, user, space.ID, coreauth.PermRead)
	if err != nil {
		return "", err
	}
	if !allowed {
		return "", fmt.Errorf("%w: read permission required for space %s", coreauth.ErrForbidden, spaceSlug)
	}
	return s.PresignDownloadURL(ctx, spaceSlug, relPath, ttl)
}

func (s *VFSService) serveBlobStoreStreaming(w http.ResponseWriter, r *http.Request, cleanPath, baseName, mimeType string, meta *SpaceFile) error {
	ctx := r.Context()
	blobKey := meta.BlobKey

	// Optional opt-in <=60s presigned redirect for safe non-inline files when S3 public endpoint exists.
	if r.Method == http.MethodGet &&
		r.Header.Get("Range") == "" &&
		r.URL != nil && r.URL.Query().Get("presign") == "1" &&
		!isUnsafeInlineExtension(cleanPath) && !isUnsafeInlineMime(mimeType) {
		if signedURL, pErr := s.blobStore.PresignGet(ctx, blobKey, MaxPresignDownloadTTL); pErr == nil && signedURL != "" {
			w.Header().Set("Cache-Control", "no-store")
			http.Redirect(w, r, signedURL, http.StatusTemporaryRedirect)
			return nil
		}
	}

	rangeHdr := strings.TrimSpace(r.Header.Get("Range"))
	if rangeHdr != "" {
		info, err := s.blobStore.Stat(ctx, blobKey)
		if err != nil {
			if errors.Is(err, drivers.ErrBlobNotFound) {
				return fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
			}
			return fmt.Errorf("kb: stat blob %s: %w", blobKey, err)
		}
		totalSize := info.SizeBytes
		if start, end, parsed, satisfiable := parseSingleByteRange(rangeHdr, totalSize); parsed {
			writeDownloadSecurityHeaders(w, r, cleanPath, baseName, mimeType)
			w.Header().Set("Accept-Ranges", "bytes")
			if !info.ModTime.IsZero() {
				w.Header().Set("Last-Modified", info.ModTime.UTC().Format(http.TimeFormat))
			}
			if !satisfiable {
				w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", totalSize))
				w.WriteHeader(http.StatusRequestedRangeNotSatisfiable)
				return nil
			}
			length := end - start + 1
			rc, _, rErr := s.blobStore.GetRange(ctx, blobKey, start, length)
			if rErr != nil {
				if errors.Is(rErr, drivers.ErrBlobNotFound) {
					return fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
				}
				return fmt.Errorf("kb: range read blob %s: %w", blobKey, rErr)
			}
			defer rc.Close()

			w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", start, end, totalSize))
			w.Header().Set("Content-Length", strconv.FormatInt(length, 10))
			w.WriteHeader(http.StatusPartialContent)
			if r.Method != http.MethodHead {
				bufPtr := vfsCopyBufPool.Get().(*[]byte)
				_, _ = io.CopyBuffer(w, rc, *bufPtr)
				vfsCopyBufPool.Put(bufPtr)
			}
			return nil
		}
	}

	if r.Method == http.MethodHead {
		info, err := s.blobStore.Stat(ctx, blobKey)
		if err != nil {
			if errors.Is(err, drivers.ErrBlobNotFound) {
				return fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
			}
			return fmt.Errorf("kb: stat blob %s: %w", blobKey, err)
		}
		writeDownloadSecurityHeaders(w, r, cleanPath, baseName, mimeType)
		w.Header().Set("Accept-Ranges", "bytes")
		if info.SizeBytes >= 0 {
			w.Header().Set("Content-Length", strconv.FormatInt(info.SizeBytes, 10))
		}
		if !info.ModTime.IsZero() {
			w.Header().Set("Last-Modified", info.ModTime.UTC().Format(http.TimeFormat))
		}
		w.WriteHeader(http.StatusOK)
		return nil
	}

	rc, info, err := s.blobStore.Get(ctx, blobKey)
	if err != nil {
		if errors.Is(err, drivers.ErrBlobNotFound) {
			return fmt.Errorf("%w: %s", ErrFileNotFound, cleanPath)
		}
		return fmt.Errorf("kb: stream blob %s: %w", blobKey, err)
	}
	defer rc.Close()

	writeDownloadSecurityHeaders(w, r, cleanPath, baseName, mimeType)
	w.Header().Set("Accept-Ranges", "bytes")
	if info.SizeBytes >= 0 {
		w.Header().Set("Content-Length", strconv.FormatInt(info.SizeBytes, 10))
	}
	if !info.ModTime.IsZero() {
		w.Header().Set("Last-Modified", info.ModTime.UTC().Format(http.TimeFormat))
	} else if !meta.UpdatedAt.IsZero() {
		w.Header().Set("Last-Modified", meta.UpdatedAt.UTC().Format(http.TimeFormat))
	}
	w.WriteHeader(http.StatusOK)

	bufPtr := vfsCopyBufPool.Get().(*[]byte)
	_, _ = io.CopyBuffer(w, rc, *bufPtr)
	vfsCopyBufPool.Put(bufPtr)
	return nil
}

// parseSingleByteRange parses a standard single RFC 9110 byte-range header ("bytes=start-end",
// "bytes=start-", or "bytes=-suffix"). Multi-range headers return parsed=false so callers
// fall back to full streaming response.
func parseSingleByteRange(header string, size int64) (start, end int64, parsed, satisfiable bool) {
	if !strings.HasPrefix(header, "bytes=") {
		return 0, 0, false, false
	}
	spec := strings.TrimSpace(header[len("bytes="):])
	if spec == "" || strings.Contains(spec, ",") {
		return 0, 0, false, false
	}
	dash := strings.IndexByte(spec, '-')
	if dash < 0 {
		return 0, 0, false, false
	}
	if size <= 0 {
		return 0, 0, true, false
	}
	startStr := strings.TrimSpace(spec[:dash])
	endStr := strings.TrimSpace(spec[dash+1:])
	if startStr == "" {
		// Suffix range: bytes=-N
		suffix, err := strconv.ParseInt(endStr, 10, 64)
		if err != nil || suffix <= 0 {
			return 0, 0, true, false
		}
		if suffix >= size {
			return 0, size - 1, true, true
		}
		return size - suffix, size - 1, true, true
	}
	s, err := strconv.ParseInt(startStr, 10, 64)
	if err != nil || s < 0 {
		return 0, 0, true, false
	}
	if s >= size {
		return 0, 0, true, false
	}
	if endStr == "" {
		return s, size - 1, true, true
	}
	e, err := strconv.ParseInt(endStr, 10, 64)
	if err != nil || e < s {
		return 0, 0, true, false
	}
	if e >= size {
		e = size - 1
	}
	return s, e, true, true
}
