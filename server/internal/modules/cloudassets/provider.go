package cloudassets

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"maps"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

// RemoteItem represents a file, folder, or tombstone returned by a cloud storage backend delta feed.
type RemoteItem struct {
	ExternalID  string         `json:"external_id"`
	ExternalRev string         `json:"external_rev"`
	RelPath     string         `json:"rel_path"`
	SizeBytes   int64          `json:"size_bytes"`
	SHA256      string         `json:"sha256,omitempty"`
	MimeType    string         `json:"mime_type,omitempty"`
	IsDir       bool           `json:"is_dir,omitempty"`
	Deleted     bool           `json:"deleted,omitempty"`
	NativeKind  string         `json:"native_kind,omitempty"`
	ModifiedAt  time.Time      `json:"modified_at,omitempty"`
	Metadata    map[string]any `json:"metadata,omitempty"`
}

// DeltaPage holds a single incremental delta batch and the next provider cursor.
type DeltaPage struct {
	Items      []RemoteItem   `json:"items"`
	NextCursor map[string]any `json:"next_cursor,omitempty"`
	HasMore    bool           `json:"has_more"`
}

// ResumableWriteRequest carries a chunk for a proxied resumable upload session.
type ResumableWriteRequest struct {
	UploadSessionID string `json:"upload_session_id,omitempty"`
	RelPath         string `json:"rel_path"`
	ExternalID      string `json:"external_id,omitempty"`
	MimeType        string `json:"mime_type,omitempty"`
	TotalSize       int64  `json:"total_size"`
	ChunkOffset     int64  `json:"chunk_offset"`
	Data            []byte `json:"data"`
	Final           bool   `json:"final"`
}

// ResumableWriteResult reports progress or final commit metadata for a resumable upload.
type ResumableWriteResult struct {
	UploadSessionID string    `json:"upload_session_id,omitempty"`
	ExternalID      string    `json:"external_id"`
	ExternalRev     string    `json:"external_rev"`
	SizeBytes       int64     `json:"size_bytes"`
	SHA256          string    `json:"sha256"`
	Completed       bool      `json:"completed"`
	UpdatedAt       time.Time `json:"updated_at"`
}

// ExportResult holds the exported payload for cloud-native docs (Google Docs/Sheets, Feishu docx/sheet).
type ExportResult struct {
	TargetFormat string `json:"target_format"`
	MimeType     string `json:"mime_type"`
	Data         []byte `json:"data"`
	SHA256       string `json:"sha256"`
}

// ProviderAdapter abstracts the 6 supported external storage backends:
// gdrive | feishu_drive | onedrive | sharepoint | s3 | webdav.
type ProviderAdapter interface {
	Provider() string
	ListDelta(ctx context.Context, rootRef string, cursor map[string]any) (DeltaPage, error)
	Stat(ctx context.Context, rootRef, externalID string) (RemoteItem, error)
	RangeRead(ctx context.Context, rootRef, externalID string, offset, length int64) ([]byte, error)
	ResumableWrite(ctx context.Context, rootRef string, req ResumableWriteRequest) (ResumableWriteResult, error)
	ExportNative(ctx context.Context, rootRef, externalID, targetFormat string) (ExportResult, error)
}

var _ ProviderAdapter = (*MemoryProviderAdapter)(nil)

type memoryFileRecord struct {
	item    RemoteItem
	content []byte
	seq     int64
}

type memoryUploadSession struct {
	id         string
	rootRef    string
	relPath    string
	externalID string
	mimeType   string
	buf        []byte
}

// MemoryProviderAdapter is a concurrency-safe in-memory ProviderAdapter implementation
// supporting incremental delta cursors, byte-range reads, chunked resumable writes, and native doc exports.
type MemoryProviderAdapter struct {
	provider string

	mu       sync.RWMutex
	seq      int64
	roots    map[string]map[string]*memoryFileRecord // rootRef -> externalID -> record
	sessions map[string]*memoryUploadSession
}

// NewMemoryProviderAdapter creates an in-memory ProviderAdapter for the given provider enum.
func NewMemoryProviderAdapter(provider string) *MemoryProviderAdapter {
	p := strings.ToLower(strings.TrimSpace(provider))
	if p == "" {
		p = ProviderGDrive
	}
	return &MemoryProviderAdapter{
		provider: p,
		roots:    make(map[string]map[string]*memoryFileRecord),
		sessions: make(map[string]*memoryUploadSession),
	}
}

// Provider returns the provider identifier served by this adapter.
func (m *MemoryProviderAdapter) Provider() string {
	return m.provider
}

// PutFile inserts or updates a remote file in the mock backend and advances its delta sequence.
func (m *MemoryProviderAdapter) PutFile(rootRef, externalID, relPath, externalRev, mimeType string, content []byte) RemoteItem {
	return m.PutNativeFile(rootRef, externalID, relPath, externalRev, mimeType, "", content)
}

// PutNativeFile inserts or updates a cloud-native document (e.g. gdoc, gsheet, feishu_docx) in the mock backend.
func (m *MemoryProviderAdapter) PutNativeFile(rootRef, externalID, relPath, externalRev, mimeType, nativeKind string, content []byte) RemoteItem {
	m.mu.Lock()
	defer m.mu.Unlock()

	m.seq++
	copied := append([]byte(nil), content...)
	sum := sha256.Sum256(copied)
	sha := hex.EncodeToString(sum[:])
	if mimeType == "" {
		mimeType = "application/octet-stream"
	}
	if externalRev == "" {
		externalRev = fmt.Sprintf("rev-%d", m.seq)
	}
	now := time.Now().UTC()
	item := RemoteItem{
		ExternalID:  externalID,
		ExternalRev: externalRev,
		RelPath:     relPath,
		SizeBytes:   int64(len(copied)),
		SHA256:      sha,
		MimeType:    mimeType,
		NativeKind:  nativeKind,
		ModifiedAt:  now,
		Metadata:    map[string]any{"provider": m.provider},
	}

	bucket := m.roots[rootRef]
	if bucket == nil {
		bucket = make(map[string]*memoryFileRecord)
		m.roots[rootRef] = bucket
	}
	bucket[externalID] = &memoryFileRecord{
		item:    item,
		content: copied,
		seq:     m.seq,
	}
	return cloneRemoteItem(item)
}

// DeleteFile records a remote deletion tombstone for externalID and advances the delta sequence.
func (m *MemoryProviderAdapter) DeleteFile(rootRef, externalID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()

	bucket := m.roots[rootRef]
	if bucket == nil {
		return false
	}
	rec, ok := bucket[externalID]
	if !ok {
		return false
	}
	m.seq++
	rec.seq = m.seq
	rec.item.Deleted = true
	rec.item.ExternalRev = fmt.Sprintf("del-%d", m.seq)
	rec.item.ModifiedAt = time.Now().UTC()
	rec.content = nil
	return true
}

// ListDelta returns all items under rootRef modified strictly after cursor["seq"].
func (m *MemoryProviderAdapter) ListDelta(_ context.Context, rootRef string, cursor map[string]any) (DeltaPage, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()

	var sinceSeq int64
	if cursor != nil {
		sinceSeq = extractInt64(cursor["seq"])
	}

	bucket := m.roots[rootRef]
	recs := make([]*memoryFileRecord, 0, len(bucket))
	maxSeq := sinceSeq
	for _, rec := range bucket {
		if rec.seq > sinceSeq {
			recs = append(recs, rec)
		}
		if rec.seq > maxSeq {
			maxSeq = rec.seq
		}
	}
	sort.Slice(recs, func(i, j int) bool {
		if recs[i].seq != recs[j].seq {
			return recs[i].seq < recs[j].seq
		}
		return recs[i].item.ExternalID < recs[j].item.ExternalID
	})

	items := make([]RemoteItem, 0, len(recs))
	for _, rec := range recs {
		items = append(items, cloneRemoteItem(rec.item))
	}

	return DeltaPage{
		Items: items,
		NextCursor: map[string]any{
			"provider": m.provider,
			"seq":      maxSeq,
		},
		HasMore: false,
	}, nil
}

// Stat returns metadata for a single remote object.
func (m *MemoryProviderAdapter) Stat(_ context.Context, rootRef, externalID string) (RemoteItem, error) {
	m.mu.RLock()
	defer m.mu.RUnlock()

	bucket := m.roots[rootRef]
	if bucket == nil {
		return RemoteItem{}, ErrNotFound
	}
	rec, ok := bucket[externalID]
	if !ok || rec.item.Deleted {
		return RemoteItem{}, ErrNotFound
	}
	return cloneRemoteItem(rec.item), nil
}

// RangeRead performs a byte-range read from the remote object.
// When length <= 0, bytes from offset to EOF are returned.
func (m *MemoryProviderAdapter) RangeRead(_ context.Context, rootRef, externalID string, offset, length int64) ([]byte, error) {
	if offset < 0 {
		return nil, fmt.Errorf("%w: offset must be >= 0", ErrInvalidInput)
	}

	m.mu.RLock()
	defer m.mu.RUnlock()

	bucket := m.roots[rootRef]
	if bucket == nil {
		return nil, ErrNotFound
	}
	rec, ok := bucket[externalID]
	if !ok || rec.item.Deleted {
		return nil, ErrNotFound
	}

	total := int64(len(rec.content))
	if offset >= total {
		return []byte{}, nil
	}
	end := total
	if length > 0 && offset+length < end {
		end = offset + length
	}
	out := make([]byte, end-offset)
	copy(out, rec.content[offset:end])
	return out, nil
}

// ResumableWrite accepts sequential or offset-addressed upload chunks and commits the object when Final=true.
func (m *MemoryProviderAdapter) ResumableWrite(_ context.Context, rootRef string, req ResumableWriteRequest) (ResumableWriteResult, error) {
	if strings.TrimSpace(req.RelPath) == "" {
		return ResumableWriteResult{}, fmt.Errorf("%w: rel_path is required", ErrInvalidInput)
	}
	if req.ChunkOffset < 0 {
		return ResumableWriteResult{}, fmt.Errorf("%w: chunk_offset must be >= 0", ErrInvalidInput)
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	sessID := strings.TrimSpace(req.UploadSessionID)
	var sess *memoryUploadSession
	if sessID != "" {
		sess = m.sessions[sessID]
	}
	if sess == nil {
		m.seq++
		if sessID == "" {
			sessID = fmt.Sprintf("up-%s-%d", m.provider, m.seq)
		}
		extID := strings.TrimSpace(req.ExternalID)
		if extID == "" {
			extID = fmt.Sprintf("ext-%s-%d", m.provider, m.seq)
		}
		mimeType := strings.TrimSpace(req.MimeType)
		if mimeType == "" {
			mimeType = "application/octet-stream"
		}
		sess = &memoryUploadSession{
			id:         sessID,
			rootRef:    rootRef,
			relPath:    req.RelPath,
			externalID: extID,
			mimeType:   mimeType,
		}
		m.sessions[sessID] = sess
	}

	end := int(req.ChunkOffset) + len(req.Data)
	if end > len(sess.buf) {
		grown := make([]byte, end)
		copy(grown, sess.buf)
		sess.buf = grown
	}
	copy(sess.buf[req.ChunkOffset:], req.Data)

	now := time.Now().UTC()
	if !req.Final {
		return ResumableWriteResult{
			UploadSessionID: sess.id,
			ExternalID:      sess.externalID,
			SizeBytes:       int64(len(sess.buf)),
			Completed:       false,
			UpdatedAt:       now,
		}, nil
	}

	m.seq++
	finalData := append([]byte(nil), sess.buf...)
	sum := sha256.Sum256(finalData)
	sha := hex.EncodeToString(sum[:])
	rev := fmt.Sprintf("rev-%d", m.seq)

	bucket := m.roots[rootRef]
	if bucket == nil {
		bucket = make(map[string]*memoryFileRecord)
		m.roots[rootRef] = bucket
	}
	bucket[sess.externalID] = &memoryFileRecord{
		item: RemoteItem{
			ExternalID:  sess.externalID,
			ExternalRev: rev,
			RelPath:     sess.relPath,
			SizeBytes:   int64(len(finalData)),
			SHA256:      sha,
			MimeType:    sess.mimeType,
			ModifiedAt:  now,
			Metadata:    map[string]any{"provider": m.provider},
		},
		content: finalData,
		seq:     m.seq,
	}
	delete(m.sessions, sess.id)

	return ResumableWriteResult{
		UploadSessionID: sess.id,
		ExternalID:      sess.externalID,
		ExternalRev:     rev,
		SizeBytes:       int64(len(finalData)),
		SHA256:          sha,
		Completed:       true,
		UpdatedAt:       now,
	}, nil
}

// ExportNative exports a cloud-native document into PDF/DOCX/XLSX/PPTX without mutating the source document.
func (m *MemoryProviderAdapter) ExportNative(_ context.Context, rootRef, externalID, targetFormat string) (ExportResult, error) {
	format := strings.ToLower(strings.TrimSpace(targetFormat))
	var mimeType string
	switch format {
	case "pdf":
		mimeType = "application/pdf"
	case "docx":
		mimeType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
	case "xlsx":
		mimeType = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
	case "pptx":
		mimeType = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
	default:
		return ExportResult{}, fmt.Errorf("%w: %q (supported: pdf, docx, xlsx, pptx)", ErrUnsupportedExport, targetFormat)
	}

	m.mu.RLock()
	defer m.mu.RUnlock()

	bucket := m.roots[rootRef]
	if bucket == nil {
		return ExportResult{}, ErrNotFound
	}
	rec, ok := bucket[externalID]
	if !ok || rec.item.Deleted {
		return ExportResult{}, ErrNotFound
	}

	exported := fmt.Appendf(nil, "EXPORT[%s:%s:%s]\n", m.provider, rec.item.NativeKind, format)
	exported = append(exported, rec.content...)
	sum := sha256.Sum256(exported)

	return ExportResult{
		TargetFormat: format,
		MimeType:     mimeType,
		Data:         exported,
		SHA256:       hex.EncodeToString(sum[:]),
	}, nil
}

func cloneRemoteItem(in RemoteItem) RemoteItem {
	out := in
	if in.Metadata != nil {
		out.Metadata = maps.Clone(in.Metadata)
	}
	return out
}

func extractInt64(v any) int64 {
	switch x := v.(type) {
	case int:
		return int64(x)
	case int64:
		return x
	case float64:
		return int64(x)
	case string:
		n, _ := strconv.ParseInt(strings.TrimSpace(x), 10, 64)
		return n
	default:
		return 0
	}
}
