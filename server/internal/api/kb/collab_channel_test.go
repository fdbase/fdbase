package kb_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"

	apikb "github.com/fdbase/fdbase/server/internal/api/kb"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestCollabChannel_PermissionIntersectionRoomRelayAndLiveRevocation(t *testing.T) {
	tk, h, _, slug := setupKBAPIKernel(t, false)
	h.Vault = tk.Vault
	h.ExtRegistry = tk.ExtRegistry
	h.Container = tk.Container
	h.CollabRevalidateInterval = 50 * time.Millisecond

	var clockMu sync.Mutex
	curTime := time.Date(2026, 12, 25, 14, 0, 0, 0, time.UTC)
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

	registerTestPreviewPlugin(t, h, "ext-collab-ro", []string{"space:read"})
	registerTestPreviewPlugin(t, h, "ext-collab-rw", []string{"space:read", "space:write"})
	registerTestPreviewPlugin(t, h, "ext-collab-none", []string{"gateway:use"})

	editorUser := tk.CreateUser(t, "collab-ed", "collab-ed@testkernel.local", "EditorPass!2026", auth.RoleMember)
	viewerUser := tk.CreateUser(t, "collab-vw", "collab-vw@testkernel.local", "ViewerPass!2026", auth.RoleMember)
	tk.GrantSpaceAccess(t, slug, editorUser.User.ID, auth.PermWrite)
	tk.GrantSpaceAccess(t, slug, viewerUser.User.ID, auth.PermRead)

	// Seed a target resource file.
	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/spaces/"+slug+"/file", map[string]any{
		"path":    "board/canvas.bin",
		"content": "initial-state",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("seed file expected 200, got %d: %s", resp.StatusCode, raw)
	}

	// 1. Permission intersection checks (UserRBAC ∩ SpaceACL ∩ PluginScopes):
	// 1a. Owner requesting editor for read-only plugin -> 403.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/collab-ticket", map[string]any{
		"rel_path":  "board/canvas.bin",
		"plugin_id": "ext-collab-ro",
		"role":      "editor",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for editor on read-only plugin, got %d: %s", resp.StatusCode, raw)
	}

	// 1b. Owner requesting auto on read-only plugin -> 200 with role=viewer.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/collab-ticket", map[string]any{
		"rel_path":  "board/canvas.bin",
		"plugin_id": "ext-collab-ro",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 for auto on read-only plugin, got %d: %s", resp.StatusCode, raw)
	}
	var roAuto extsdk.CollabTicketResponse
	if err := json.Unmarshal(raw, &roAuto); err != nil {
		t.Fatalf("unmarshal roAuto: %v", err)
	}
	if roAuto.Role != extsdk.CollabRoleViewer {
		t.Fatalf("expected auto role=viewer on ro plugin, got %q", roAuto.Role)
	}

	// 1c. Plugin without file scopes -> 403.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/collab-ticket", map[string]any{
		"rel_path":  "board/canvas.bin",
		"plugin_id": "ext-collab-none",
		"role":      "viewer",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for plugin without file scopes, got %d: %s", resp.StatusCode, raw)
	}

	// 1d. Unregistered plugin -> 403.
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/collab-ticket", map[string]any{
		"rel_path":  "board/canvas.bin",
		"plugin_id": "ext-ghost",
		"role":      "viewer",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for unregistered plugin, got %d: %s", resp.StatusCode, raw)
	}

	// 1e. Viewer requesting editor on rw plugin -> 403.
	resp, raw = tk.AuthRequest(t, viewerUser, http.MethodPost, "/api/v1/spaces/"+slug+"/files/collab-ticket", map[string]any{
		"rel_path":  "board/canvas.bin",
		"plugin_id": "ext-collab-rw",
		"role":      "editor",
	})
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for viewer requesting editor, got %d: %s", resp.StatusCode, raw)
	}

	// 1f. Issue valid editor ticket for editorUser & viewer ticket for viewerUser.
	resp, raw = tk.AuthRequest(t, editorUser, http.MethodPost, "/api/v1/spaces/"+slug+"/files/collab-ticket", map[string]any{
		"rel_path":    "board/canvas.bin",
		"plugin_id":   "ext-collab-rw",
		"role":        "editor",
		"ttl_seconds": 60,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 issuing editor collab ticket, got %d: %s", resp.StatusCode, raw)
	}
	var edTicket extsdk.CollabTicketResponse
	if err := json.Unmarshal(raw, &edTicket); err != nil {
		t.Fatalf("unmarshal edTicket: %v", err)
	}
	if !strings.HasPrefix(edTicket.Ticket, extsdk.CollabTicketPrefix+".") ||
		edTicket.Role != extsdk.CollabRoleEditor ||
		edTicket.MaxFrameBytes != extsdk.CollabMaxFrameBytes ||
		edTicket.ChannelURL != extsdk.CollabChannelPathPrefix+edTicket.Ticket {
		t.Fatalf("unexpected editor ticket: %+v", edTicket)
	}

	resp, raw = tk.AuthRequest(t, viewerUser, http.MethodPost, "/api/v1/spaces/"+slug+"/files/collab-ticket", map[string]any{
		"rel_path":    "board/canvas.bin",
		"plugin_id":   "ext-collab-rw",
		"ttl_seconds": 60,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 issuing viewer collab ticket, got %d: %s", resp.StatusCode, raw)
	}
	var vwTicket extsdk.CollabTicketResponse
	if err := json.Unmarshal(raw, &vwTicket); err != nil {
		t.Fatalf("unmarshal vwTicket: %v", err)
	}
	if vwTicket.Role != extsdk.CollabRoleViewer || vwTicket.RoomID != edTicket.RoomID {
		t.Fatalf("expected viewer role in same room %q, got %+v", edTicket.RoomID, vwTicket)
	}

	wsBase := strings.Replace(tk.BaseURL, "http://", "ws://", 1)

	// 2. Security negative checks before WS upgrade:
	// 2a. Tampered ticket -> 401.
	{
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_, httpResp, err := websocket.Dial(ctx, wsBase+edTicket.ChannelURL+"tampered", nil)
		cancel()
		if err == nil || httpResp == nil || httpResp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("expected 401 for tampered ticket, err=%v resp=%v", err, httpResp)
		}
	}

	// 2b. Scoped file ticket (fdft_v1) MUST NOT work on collab-channel -> 401.
	{
		resp, raw = tk.AuthRequest(t, editorUser, http.MethodPost, "/api/v1/spaces/"+slug+"/files/scoped-ticket", map[string]any{
			"rel_path":  "board/canvas.bin",
			"plugin_id": "ext-collab-rw",
			"mode":      "write",
		})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("issue scoped-ticket: %d %s", resp.StatusCode, raw)
		}
		var st apikb.ScopedFileTicketResponse
		_ = json.Unmarshal(raw, &st)
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_, httpResp, err := websocket.Dial(ctx, wsBase+extsdk.CollabChannelPathPrefix+st.Ticket, nil)
		cancel()
		if err == nil || httpResp == nil || httpResp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("expected 401 when replaying scoped-ticket on collab-channel, err=%v resp=%v", err, httpResp)
		}
	}

	// 2c. Opaque sandbox origin ("null") MUST be rejected by WS upgrade.
	{
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_, httpResp, err := websocket.Dial(ctx, wsBase+edTicket.ChannelURL, &websocket.DialOptions{
			HTTPHeader: http.Header{"Origin": []string{"null"}},
		})
		cancel()
		if err == nil || httpResp == nil || httpResp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 for opaque null Origin, err=%v resp=%v", err, httpResp)
		}
	}

	// 2d. Cross-user session cookie mismatch -> 403.
	{
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_, httpResp, err := websocket.Dial(ctx, wsBase+edTicket.ChannelURL, &websocket.DialOptions{
			HTTPHeader: http.Header{"Cookie": []string{viewerUser.Cookie.String()}},
		})
		cancel()
		if err == nil || httpResp == nil || httpResp.StatusCode != http.StatusForbidden {
			t.Fatalf("expected 403 for cross-user session cookie mismatch, err=%v resp=%v", err, httpResp)
		}
	}

	// 3. Same-space plugin room binary transparent relay between editor & viewer.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	edConn, _, err := websocket.Dial(ctx, wsBase+edTicket.ChannelURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Cookie": []string{editorUser.Cookie.String()}},
	})
	if err != nil {
		t.Fatalf("dial editor WS: %v", err)
	}
	defer edConn.Close(websocket.StatusNormalClosure, "")

	vwConn, _, err := websocket.Dial(ctx, wsBase+vwTicket.ChannelURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Cookie": []string{viewerUser.Cookie.String()}},
	})
	if err != nil {
		t.Fatalf("dial viewer WS: %v", err)
	}
	defer vwConn.Close(websocket.StatusNormalClosure, "")

	binFrame := []byte{0x00, 0x01, 0xde, 0xad, 0xbe, 0xef, 0x42}
	// Periodically re-send until vwConn finishes server-side hub.join (eliminates CI Dial-vs-join race).
	sendDone := make(chan struct{})
	sendErrCh := make(chan error, 1)
	go func() {
		ticker := time.NewTicker(40 * time.Millisecond)
		defer ticker.Stop()
		for {
			if err := edConn.Write(ctx, websocket.MessageBinary, binFrame); err != nil {
				select {
				case sendErrCh <- err:
				default:
				}
				return
			}
			select {
			case <-sendDone:
				return
			case <-ctx.Done():
				return
			case <-ticker.C:
			}
		}
	}()
	gotType, gotData, err := vwConn.Read(ctx)
	close(sendDone)
	if err != nil {
		select {
		case wErr := <-sendErrCh:
			t.Fatalf("editor write binary frame: %v (viewer read: %v)", wErr, err)
		default:
		}
		t.Fatalf("viewer read relayed binary frame: %v", err)
	}
	if gotType != websocket.MessageBinary || !bytes.Equal(gotData, binFrame) {
		t.Fatalf("relayed frame mismatch: type=%v data=%x", gotType, gotData)
	}

	// 4. Live SpaceACL downgrade: downgrade editorUser from write -> read => active editor WS MUST close with 4403.
	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, slug)
	if err != nil {
		t.Fatalf("GetSpaceBySlug: %v", err)
	}
	if _, err := tk.Auth.UpsertSpaceGrant(ctx, tk.Owner.User, auth.UpsertSpaceGrantInput{
		SpaceID:     sp.ID,
		SubjectType: "user",
		SubjectID:   editorUser.User.ID,
		Permission:  auth.PermRead,
	}); err != nil {
		t.Fatalf("downgrade editor space grant: %v", err)
	}

	kickCtx, cancelKick := context.WithTimeout(context.Background(), 2*time.Second)
	_, _, readErr := edConn.Read(kickCtx)
	cancelKick()
	if websocket.CloseStatus(readErr) != websocket.StatusCode(extsdk.CollabCloseForbidden) {
		t.Fatalf("expected editor WS closed with 4403 after write downgrade, got status=%d err=%v", websocket.CloseStatus(readErr), readErr)
	}

	// 5. Live SpaceACL revocation: delete viewerUser grant completely => active viewer WS MUST close with 4403.
	if err := tk.Auth.DeleteSpaceGrant(ctx, tk.Owner.User, sp.ID, "user", viewerUser.User.ID); err != nil {
		t.Fatalf("revoke viewer space grant: %v", err)
	}
	kickCtx2, cancelKick2 := context.WithTimeout(context.Background(), 2*time.Second)
	_, _, readErr2 := vwConn.Read(kickCtx2)
	cancelKick2()
	if websocket.CloseStatus(readErr2) != websocket.StatusCode(extsdk.CollabCloseForbidden) {
		t.Fatalf("expected viewer WS closed with 4403 after grant revocation, got status=%d err=%v", websocket.CloseStatus(readErr2), readErr2)
	}

	// 6. Live ticket expiration kick (4401) & > 2 MiB frame rejection (1009).
	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/collab-ticket", map[string]any{
		"rel_path":    "board/canvas.bin",
		"plugin_id":   "ext-collab-rw",
		"role":        "editor",
		"ttl_seconds": 30,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("issue owner collab ticket: %d %s", resp.StatusCode, raw)
	}
	var ownerTicket extsdk.CollabTicketResponse
	_ = json.Unmarshal(raw, &ownerTicket)

	// 6a. Oversized frame (> 2 MiB) rejected with 1009 (StatusMessageTooBig).
	bigConn, _, err := websocket.Dial(ctx, wsBase+ownerTicket.ChannelURL, nil)
	if err != nil {
		t.Fatalf("dial owner WS for oversize test: %v", err)
	}
	oversized := make([]byte, extsdk.CollabMaxFrameBytes+1024)
	_ = bigConn.Write(ctx, websocket.MessageBinary, oversized)
	bigCtx, cancelBig := context.WithTimeout(context.Background(), 2*time.Second)
	_, _, bigReadErr := bigConn.Read(bigCtx)
	cancelBig()
	if websocket.CloseStatus(bigReadErr) != websocket.StatusMessageTooBig {
		t.Fatalf("expected 1009 StatusMessageTooBig for >2MiB frame, got status=%d err=%v", websocket.CloseStatus(bigReadErr), bigReadErr)
	}

	// 6b. Ticket expiration kicks active WS with 4401.
	expConn, _, err := websocket.Dial(ctx, wsBase+ownerTicket.ChannelURL, nil)
	if err != nil {
		t.Fatalf("dial owner WS for expiry test: %v", err)
	}
	defer expConn.Close(websocket.StatusNormalClosure, "")
	advanceClock(35 * time.Second)
	expCtx, cancelExp := context.WithTimeout(context.Background(), 2*time.Second)
	_, _, expReadErr := expConn.Read(expCtx)
	cancelExp()
	if websocket.CloseStatus(expReadErr) != websocket.StatusCode(extsdk.CollabCloseUnauthorized) {
		t.Fatalf("expected 4401 after ticket expiry, got status=%d err=%v", websocket.CloseStatus(expReadErr), expReadErr)
	}
}

func TestCollabChannel_DirectWSUpstreamBridgeAndWireHTTPRelay(t *testing.T) {
	tk, h, _, slug := setupKBAPIKernel(t, false)
	h.Vault = tk.Vault
	h.ExtRegistry = tk.ExtRegistry
	h.Container = tk.Container
	h.CollabRevalidateInterval = 50 * time.Millisecond

	registerTestPreviewPlugin(t, h, "ext-ws-upstream", []string{"space:read", "space:write"})
	registerTestPreviewPlugin(t, h, "ext-wire-collab", []string{"space:read", "space:write"})

	resp, raw := tk.AuthRequest(t, tk.Owner, http.MethodPut, "/api/v1/spaces/"+slug+"/file", map[string]any{
		"path":    "design/model.dat",
		"content": "v1",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("seed file: %d %s", resp.StatusCode, raw)
	}

	// --- Part A: Direct WS upstream bridge ---
	var (
		gotHeadersMu sync.Mutex
		gotHeaders   http.Header
	)
	upstreamSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotHeadersMu.Lock()
		gotHeaders = r.Header.Clone()
		gotHeadersMu.Unlock()
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.Close(websocket.StatusNormalClosure, "")
		for {
			mt, data, err := c.Read(r.Context())
			if err != nil {
				return
			}
			echoed := append([]byte("up:"), data...)
			if err := c.Write(r.Context(), mt, echoed); err != nil {
				return
			}
		}
	}))
	defer upstreamSrv.Close()
	upstreamWSURL := strings.Replace(upstreamSrv.URL, "http://", "ws://", 1)

	h.CollabUpstreamResolver = func(_ context.Context, claims apikb.CollabTicketClaims) (string, error) {
		if claims.PluginID == "ext-ws-upstream" {
			return upstreamWSURL, nil
		}
		return "", nil
	}

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/collab-ticket", map[string]any{
		"rel_path":  "design/model.dat",
		"plugin_id": "ext-ws-upstream",
		"role":      "editor",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("issue ws upstream ticket: %d %s", resp.StatusCode, raw)
	}
	var upTicket extsdk.CollabTicketResponse
	_ = json.Unmarshal(raw, &upTicket)

	wsBase := strings.Replace(tk.BaseURL, "http://", "ws://", 1)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	c1, _, err := websocket.Dial(ctx, wsBase+upTicket.ChannelURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Cookie": []string{tk.Owner.Cookie.String()}},
	})
	if err != nil {
		t.Fatalf("dial ws upstream bridge: %v", err)
	}
	if err := c1.Write(ctx, websocket.MessageBinary, []byte{1, 2, 3}); err != nil {
		t.Fatalf("write to bridge: %v", err)
	}
	mt, echoed, err := c1.Read(ctx)
	if err != nil {
		t.Fatalf("read from bridge: %v", err)
	}
	if mt != websocket.MessageBinary || !bytes.Equal(echoed, []byte{'u', 'p', ':', 1, 2, 3}) {
		t.Fatalf("unexpected upstream echo: mt=%v data=%v", mt, echoed)
	}
	_ = c1.Close(websocket.StatusNormalClosure, "done")

	gotHeadersMu.Lock()
	if gotHeaders.Get(extsdk.HeaderCollabRoomID) != upTicket.RoomID ||
		gotHeaders.Get(extsdk.HeaderCollabRole) != extsdk.CollabRoleEditor ||
		gotHeaders.Get(extsdk.HeaderCollabPluginID) != "ext-ws-upstream" {
		t.Fatalf("missing/wrong collab headers forwarded to upstream: %+v", gotHeaders)
	}
	if gotHeaders.Get("Cookie") != "" || gotHeaders.Get("Authorization") != "" {
		t.Fatalf("forbidden auth credentials leaked to upstream: Cookie=%q Auth=%q", gotHeaders.Get("Cookie"), gotHeaders.Get("Authorization"))
	}
	gotHeadersMu.Unlock()

	// --- Part B: Wire v2 http.invoke (/collab/frame) relay ---
	wireHub := extwire.NewHub(extwire.HubOptions{})
	defer wireHub.Close()
	h.WireHub = wireHub

	wireSrv := httptest.NewServer(extwire.WSHandler(wireHub, func(_ *http.Request) (string, error) {
		return "ext-wire-collab", nil
	}, extwire.PeerOptions{PluginSlug: "ext-wire-collab"}))
	defer wireSrv.Close()

	wireCtx, cancelWire := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelWire()

	wireWSURL := strings.Replace(wireSrv.URL, "http://", "ws://", 1)
	pluginPeer, err := extwire.DialWS(wireCtx, wireWSURL, "", extwire.PeerOptions{
		PluginSlug: "ext-wire-collab",
		Handler: func(_ context.Context, method string, params json.RawMessage, _ []extwire.AttachmentRef) (json.RawMessage, []extwire.AttachmentRef, error) {
			if method != extwire.MethodHTTPInvoke {
				return nil, nil, &extwire.RPCError{Code: extwire.CodeMethodNotFound, Message: "not found"}
			}
			var hp extwire.HTTPInvokeParams
			if err := json.Unmarshal(params, &hp); err != nil {
				return nil, nil, err
			}
			if hp.Path != extsdk.CollabUpstreamPathFrame {
				res, _ := json.Marshal(extwire.HTTPInvokeResult{StatusCode: http.StatusNotFound})
				return res, nil, nil
			}
			var req extsdk.CollabFrameRelayRequest
			if err := json.Unmarshal(hp.Body, &req); err != nil {
				return nil, nil, err
			}
			rawFrame, _ := base64.StdEncoding.DecodeString(req.PayloadBase64)
			replyPayload := append([]byte("ack:"), rawFrame...)
			replyBody, _ := json.Marshal(extsdk.CollabFrameRelayResponse{
				ReplyFrames: []extsdk.CollabRelayFrame{
					{MessageType: "binary", PayloadBase64: base64.StdEncoding.EncodeToString(replyPayload)},
				},
			})
			res, _ := json.Marshal(extwire.HTTPInvokeResult{
				StatusCode: http.StatusOK,
				Headers:    map[string]string{"Content-Type": "application/json"},
				Body:       replyBody,
			})
			return res, nil, nil
		},
	})
	if err != nil {
		t.Fatalf("DialWS wire plugin: %v", err)
	}
	defer pluginPeer.Close()

	// Wait briefly until hub registers the peer.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, ok := wireHub.GetPeer("ext-wire-collab"); ok {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}

	resp, raw = tk.AuthRequest(t, tk.Owner, http.MethodPost, "/api/v1/spaces/"+slug+"/files/collab-ticket", map[string]any{
		"rel_path":  "design/model.dat",
		"plugin_id": "ext-wire-collab",
		"role":      "editor",
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("issue wire collab ticket: %d %s", resp.StatusCode, raw)
	}
	var wireTicket extsdk.CollabTicketResponse
	_ = json.Unmarshal(raw, &wireTicket)

	c2, _, err := websocket.Dial(wireCtx, wsBase+wireTicket.ChannelURL, nil)
	if err != nil {
		t.Fatalf("dial wire collab ws: %v", err)
	}
	defer c2.Close(websocket.StatusNormalClosure, "")

	if err := c2.Write(wireCtx, websocket.MessageBinary, []byte{9, 8, 7}); err != nil {
		t.Fatalf("write wire collab frame: %v", err)
	}
	mt2, ackData, err := c2.Read(wireCtx)
	if err != nil {
		t.Fatalf("read wire collab reply: %v", err)
	}
	if mt2 != websocket.MessageBinary || !bytes.Equal(ackData, []byte{'a', 'c', 'k', ':', 9, 8, 7}) {
		t.Fatalf("unexpected wire collab reply: mt=%v data=%v", mt2, ackData)
	}
}
