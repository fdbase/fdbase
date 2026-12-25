package kb_test

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	apikb "github.com/fdbase/fdbase/server/internal/api/kb"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	coreops "github.com/fdbase/fdbase/server/internal/core/ops"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func registerTestPreviewPlugin(t *testing.T, h *apikb.Handler, slug string, scopes []string) {
	t.Helper()
	m := &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "test." + slug,
		Slug:          slug,
		Version:       "1.0.0",
		Name:          map[string]string{"en": slug},
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierSidecar,
			Transport: extsdk.TransportReverseWS,
		},
		Permissions: extsdk.Permissions{
			Scopes: scopes,
		},
	}
	if err := h.ExtRegistry.UpsertManifest(m, nil); err != nil {
		t.Fatalf("UpsertManifest(%s): %v", slug, err)
	}
}

func TestScopedTicket_PermissionIntersectionVFSStreamAndPreviewDelivery(t *testing.T) {
	tk, h, _, slug := setupKBAPIKernel(t, false)
	h.Vault = tk.Vault
	h.ExtRegistry = tk.ExtRegistry
	h.Container = tk.Container

	var clockMu sync.Mutex
	curTime := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	h.TicketNow = func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return curTime
	}
	advanceClock := func(d time.Duration) {
		clockMu.Lock()
		curTime = curTime.Add(d)
		clockMu.Unlock()
	}

	// Register 3 plugins with distinct scopes to verify UserRBAC ∩ SpaceACL ∩ PluginScopes:
	// - ext-ro-viewer: read-only scope
	// - ext-rw-editor: read + write scopes
	// - ext-no-vfs:    no file scopes at all
	registerTestPreviewPlugin(t, h, "ext-ro-viewer", []string{"space:read"})
	registerTestPreviewPlugin(t, h, "ext-rw-editor", []string{"space:read", "space:write"})
	registerTestPreviewPlugin(t, h, "ext-no-vfs", []string{"gateway:use"})

	// Create a read-only member user with read access to the space.
	viewer := tk.CreateUser(t, "viewer-st", "viewer-st@testkernel.local", "ViewerPass!2026", auth.RoleMember)
	tk.GrantSpaceAccess(t, slug, viewer.User.ID, auth.PermRead)

	// Create plugin-bound API tokens to verify optional X-FDBase-Plugin-Token slug pinning.
	roPluginTok, err := tk.Auth.CreateAPIToken(context.Background(), tk.Owner.User, "tok-ro", []string{"ext:manage:ext-ro-viewer"}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken ro: %v", err)
	}
	rwPluginTok, err := tk.Auth.CreateAPIToken(context.Background(), tk.Owner.User, "tok-rw", []string{"ext:manage:ext-rw-editor"}, nil)
	if err != nil {
		t.Fatalf("CreateAPIToken rw: %v", err)
	}

	// Seed a file in the space.
	initialContent := []byte("original-binary-document-v1")
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/spaces/"+slug+"/file", map[string]any{
		"path":    "docs/proposal.txt",
		"content": string(initialContent),
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("seed file expected 200, got %d: %s", resp.StatusCode, raw)
	}
	initSum := sha256.Sum256(initialContent)
	initSHA := hex.EncodeToString(initSum[:])

	// 1. Permission intersection checks (UserRBAC ∩ SpaceACL ∩ PluginScopes):
	// 1a. Owner requesting write for read-only plugin -> 403 Forbidden.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/scoped-ticket", map[string]any{
		"rel_path":  "docs/proposal.txt",
		"plugin_id": "ext-ro-viewer",
		"mode":      "write",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for write ticket on read-only plugin, got %d: %s", resp.StatusCode, raw)
	}

	// 1b. Owner requesting read for plugin lacking file scopes -> 403 Forbidden.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/scoped-ticket", map[string]any{
		"rel_path":  "docs/proposal.txt",
		"plugin_id": "ext-no-vfs",
		"mode":      "read",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for plugin without file scopes, got %d: %s", resp.StatusCode, raw)
	}

	// 1c. Unregistered plugin -> 403 Forbidden.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/scoped-ticket", map[string]any{
		"rel_path":  "docs/proposal.txt",
		"plugin_id": "ext-ghost",
		"mode":      "read",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for unregistered plugin, got %d: %s", resp.StatusCode, raw)
	}

	// 1d. Viewer requesting write even for rw plugin -> 403 Forbidden.
	resp, raw = tk.AuthRequest(t, viewer, http.MethodPost, "/api/v1/spaces/"+slug+"/files/scoped-ticket", map[string]any{
		"rel_path":  "docs/proposal.txt",
		"plugin_id": "ext-rw-editor",
		"mode":      "write",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for viewer requesting write ticket, got %d: %s", resp.StatusCode, raw)
	}

	// 1e. Owner issues valid read ticket for ext-ro-viewer.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/scoped-ticket", map[string]any{
		"rel_path":  "docs/proposal.txt",
		"plugin_id": "ext-ro-viewer",
		"mode":      "read",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 issuing read ticket, got %d: %s", resp.StatusCode, raw)
	}
	var readTicket apikb.ScopedFileTicketResponse
	if err := json.Unmarshal(raw, &readTicket); err != nil {
		t.Fatalf("unmarshal read ticket: %v", err)
	}
	if !strings.HasPrefix(readTicket.Ticket, "fdft_v1.") || readTicket.Mode != "read" || readTicket.SHA256 != initSHA {
		t.Fatalf("unexpected read ticket payload: %+v", readTicket)
	}
	if readTicket.StreamURL != "/api/v1/ext/vfs-stream/"+readTicket.Ticket {
		t.Fatalf("unexpected stream_url: %q", readTicket.StreamURL)
	}
	if readTicket.PreviewStreamURL != "/api/v1/spaces/"+slug+"/files/preview-stream/"+readTicket.Ticket {
		t.Fatalf("unexpected preview_stream_url: %q", readTicket.PreviewStreamURL)
	}

	// 2. GET /api/v1/ext/vfs-stream/{ticket}:
	// 2a. Valid read without plugin token -> 200 with exact bytes.
	streamResp, err := http.Get(tk.BaseURL + readTicket.StreamURL)
	if err != nil {
		t.Fatalf("GET vfs-stream: %v", err)
	}
	streamBody, _ := io.ReadAll(streamResp.Body)
	streamResp.Body.Close()
	if streamResp.StatusCode != http.StatusOK || !bytes.Equal(streamBody, initialContent) {
		t.Fatalf("GET vfs-stream expected 200 & initialContent, got %d %q", streamResp.StatusCode, string(streamBody))
	}

	// 2b. Valid read with matching X-FDBase-Plugin-Token -> 200.
	req, _ := http.NewRequest(http.MethodGet, tk.BaseURL+readTicket.StreamURL, nil)
	req.Header.Set(extwire.HeaderPluginToken, roPluginTok.RawToken)
	streamResp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET vfs-stream with matching plugin token: %v", err)
	}
	streamResp.Body.Close()
	if streamResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 with matching plugin token, got %d", streamResp.StatusCode)
	}

	// 2c. Mismatched plugin token (ext-rw-editor token used on ext-ro-viewer ticket) -> 403.
	req, _ = http.NewRequest(http.MethodGet, tk.BaseURL+readTicket.StreamURL, nil)
	req.Header.Set(extwire.HeaderPluginToken, rwPluginTok.RawToken)
	streamResp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET vfs-stream with wrong plugin token: %v", err)
	}
	streamResp.Body.Close()
	if streamResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-plugin token mismatch, got %d", streamResp.StatusCode)
	}

	// 2d. Tampered ticket -> 401.
	tamperedResp, err := http.Get(tk.BaseURL + readTicket.StreamURL + "tampered")
	if err != nil {
		t.Fatalf("GET tampered vfs-stream: %v", err)
	}
	tamperedResp.Body.Close()
	if tamperedResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for tampered ticket, got %d", tamperedResp.StatusCode)
	}

	// 3. PUT /api/v1/ext/vfs-stream/{ticket}:
	// 3a. Read-only ticket MUST NOT write -> 403.
	putRO, _ := http.NewRequest(http.MethodPut, tk.BaseURL+readTicket.StreamURL, strings.NewReader("hacked"))
	putROResp, err := http.DefaultClient.Do(putRO)
	if err != nil {
		t.Fatalf("PUT with read ticket: %v", err)
	}
	putROResp.Body.Close()
	if putROResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 writing with read-only ticket, got %d", putROResp.StatusCode)
	}

	// 3b. Issue write ticket for ext-rw-editor.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/scoped-ticket", map[string]any{
		"rel_path":  "docs/proposal.txt",
		"plugin_id": "ext-rw-editor",
		"mode":      "write",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 issuing write ticket, got %d: %s", resp.StatusCode, raw)
	}
	var writeTicket apikb.ScopedFileTicketResponse
	if err := json.Unmarshal(raw, &writeTicket); err != nil {
		t.Fatalf("unmarshal write ticket: %v", err)
	}

	// 3c. Stale If-Match / X-Expected-SHA256 -> 409 Conflict.
	putConflict, _ := http.NewRequest(http.MethodPut, tk.BaseURL+writeTicket.StreamURL, strings.NewReader("updated-v2"))
	putConflict.Header.Set("If-Match", `"0000000000000000000000000000000000000000000000000000000000000000"`)
	putConflictResp, err := http.DefaultClient.Do(putConflict)
	if err != nil {
		t.Fatalf("PUT conflict: %v", err)
	}
	putConflictResp.Body.Close()
	if putConflictResp.StatusCode != http.StatusConflict {
		t.Fatalf("expected 409 Conflict for stale If-Match, got %d", putConflictResp.StatusCode)
	}

	// 3d. Matching X-Expected-SHA256 -> 200 OK, updates file, records version history & audit log.
	updatedContent := []byte("updated-binary-document-v2")
	putOK, _ := http.NewRequest(http.MethodPut, tk.BaseURL+writeTicket.StreamURL, bytes.NewReader(updatedContent))
	putOK.Header.Set("X-Expected-SHA256", initSHA)
	putOK.Header.Set(extwire.HeaderPluginToken, rwPluginTok.RawToken)
	putOKResp, err := http.DefaultClient.Do(putOK)
	if err != nil {
		t.Fatalf("PUT valid write: %v", err)
	}
	putOKBody, _ := io.ReadAll(putOKResp.Body)
	putOKResp.Body.Close()
	if putOKResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for valid VFS stream write, got %d: %s", putOKResp.StatusCode, string(putOKBody))
	}
	updSum := sha256.Sum256(updatedContent)
	updSHA := hex.EncodeToString(updSum[:])
	if !strings.Contains(string(putOKBody), updSHA) {
		t.Fatalf("expected updated sha256 %s in response, got %s", updSHA, string(putOKBody))
	}
	auditRes, err := tk.Audit.List(context.Background(), coreops.AuditListFilter{
		OrgID:  tk.Org.ID,
		Action: "kb.vfs_stream.write",
		Limit:  10,
	})
	if err != nil || len(auditRes.Items) == 0 {
		t.Fatalf("expected kb.vfs_stream.write audit record, got %+v err=%v", auditRes.Items, err)
	}

	// 4. Preview stream upload & same-origin delivery (strict anti-XSS MIME allowlist):
	// 4a. Reject text/html -> 415.
	htmlPut, _ := http.NewRequest(http.MethodPut, tk.BaseURL+readTicket.PreviewUploadURL, strings.NewReader("<html><script>alert(1)</script></html>"))
	htmlPut.Header.Set("Content-Type", "text/html")
	htmlResp, err := http.DefaultClient.Do(htmlPut)
	if err != nil {
		t.Fatalf("PUT text/html preview: %v", err)
	}
	htmlResp.Body.Close()
	if htmlResp.StatusCode != http.StatusUnsupportedMediaType {
		t.Fatalf("expected 415 for text/html preview upload, got %d", htmlResp.StatusCode)
	}

	// 4b. Reject image/svg+xml -> 415.
	svgPut, _ := http.NewRequest(http.MethodPut, tk.BaseURL+readTicket.PreviewUploadURL, strings.NewReader("<svg onload=alert(1)></svg>"))
	svgPut.Header.Set("Content-Type", "image/svg+xml")
	svgResp, err := http.DefaultClient.Do(svgPut)
	if err != nil {
		t.Fatalf("PUT svg preview: %v", err)
	}
	svgResp.Body.Close()
	if svgResp.StatusCode != http.StatusUnsupportedMediaType {
		t.Fatalf("expected 415 for image/svg+xml preview upload, got %d", svgResp.StatusCode)
	}

	// 4c. Reject HTML smuggled as application/pdf (magic bytes mismatch) -> 415.
	smugglePut, _ := http.NewRequest(http.MethodPut, tk.BaseURL+readTicket.PreviewUploadURL, strings.NewReader("<!doctype html><script>alert(1)</script>"))
	smugglePut.Header.Set("Content-Type", "application/pdf")
	smuggleResp, err := http.DefaultClient.Do(smugglePut)
	if err != nil {
		t.Fatalf("PUT smuggled pdf: %v", err)
	}
	smuggleResp.Body.Close()
	if smuggleResp.StatusCode != http.StatusUnsupportedMediaType {
		t.Fatalf("expected 415 for HTML disguised as application/pdf, got %d", smuggleResp.StatusCode)
	}

	// 4d. Upload valid PDF preview stream -> 200 OK.
	pdfBytes := []byte("%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n")
	pdfPut, _ := http.NewRequest(http.MethodPut, tk.BaseURL+readTicket.PreviewUploadURL, bytes.NewReader(pdfBytes))
	pdfPut.Header.Set("Content-Type", "application/pdf")
	pdfPut.Header.Set(extwire.HeaderPluginToken, roPluginTok.RawToken)
	pdfPutResp, err := http.DefaultClient.Do(pdfPut)
	if err != nil {
		t.Fatalf("PUT valid PDF preview: %v", err)
	}
	pdfPutResp.Body.Close()
	if pdfPutResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 uploading valid PDF preview, got %d", pdfPutResp.StatusCode)
	}

	// 4e. Unauthenticated user reading preview stream -> 401.
	unauthPrevResp, err := http.Get(tk.BaseURL + readTicket.PreviewStreamURL)
	if err != nil {
		t.Fatalf("GET unauth preview-stream: %v", err)
	}
	unauthPrevResp.Body.Close()
	if unauthPrevResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for unauthenticated preview-stream read, got %d", unauthPrevResp.StatusCode)
	}

	// 4f. Different authenticated user (viewer) replaying owner's ticket -> 403.
	crossUserResp, _ := doRawHTTP(t, tk, viewer, http.MethodGet, readTicket.PreviewStreamURL, nil, "")
	if crossUserResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-user ticket replay, got %d", crossUserResp.StatusCode)
	}

	// 4g. Cross-space ticket replay -> 403.
	crossSpaceURL := "/api/v1/spaces/other-space/files/preview-stream/" + readTicket.Ticket
	crossSpaceResp, _ := doRawHTTP(t, tk, tk.Owner, http.MethodGet, crossSpaceURL, nil, "")
	if crossSpaceResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for cross-space preview-stream replay, got %d", crossSpaceResp.StatusCode)
	}

	// 4h. Authenticated ticket owner reads preview stream -> 200 with SAMEORIGIN + nosniff + frame-ancestors 'self'.
	prevResp, prevBody := doRawHTTP(t, tk, tk.Owner, http.MethodGet, readTicket.PreviewStreamURL, nil, "")
	if prevResp.StatusCode != http.StatusOK || !bytes.Equal(prevBody, pdfBytes) {
		t.Fatalf("expected 200 & pdfBytes from preview-stream, got %d len=%d", prevResp.StatusCode, len(prevBody))
	}
	if got := prevResp.Header.Get("Content-Type"); got != "application/pdf" {
		t.Fatalf("preview-stream Content-Type = %q, want application/pdf", got)
	}
	if got := prevResp.Header.Get("X-Frame-Options"); got != "SAMEORIGIN" {
		t.Fatalf("preview-stream X-Frame-Options = %q, want SAMEORIGIN", got)
	}
	if got := prevResp.Header.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("preview-stream X-Content-Type-Options = %q, want nosniff", got)
	}
	if got := prevResp.Header.Get("Content-Security-Policy"); !strings.Contains(got, "frame-ancestors 'self'") {
		t.Fatalf("preview-stream CSP = %q, want frame-ancestors 'self'", got)
	}

	// 5. Expiry check: advance clock past 5m TTL -> both vfs-stream and preview-stream return 401.
	advanceClock(6 * time.Minute)
	expVFSResp, err := http.Get(tk.BaseURL + readTicket.StreamURL)
	if err != nil {
		t.Fatalf("GET expired vfs-stream: %v", err)
	}
	expVFSResp.Body.Close()
	if expVFSResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for expired vfs-stream ticket, got %d", expVFSResp.StatusCode)
	}
	expPrevResp, _ := doRawHTTP(t, tk, tk.Owner, http.MethodGet, readTicket.PreviewStreamURL, nil, "")
	if expPrevResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 for expired preview-stream ticket, got %d", expPrevResp.StatusCode)
	}
}
