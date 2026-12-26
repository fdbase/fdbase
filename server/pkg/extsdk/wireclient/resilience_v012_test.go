package wireclient_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
	"github.com/fdbase/fdbase/server/pkg/extsdk/wireclient"
)

func TestHTTPInvokeParamsDecodeBodyLosslessBinary(t *testing.T) {
	rawBin := []byte{0xff, 0xfe, 0x00, 0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}
	p := wireclient.HTTPInvokeParams{
		Method:     http.MethodPost,
		Path:       "/upload",
		BodyBase64: base64.StdEncoding.EncodeToString(rawBin),
	}
	got, err := p.DecodeBody()
	if err != nil {
		t.Fatalf("DecodeBody error: %v", err)
	}
	if !bytes.Equal(got, rawBin) {
		t.Fatalf("DecodeBody corrupted binary bytes: got %x, want %x", got, rawBin)
	}

	jsonReq := wireclient.HTTPInvokeParams{
		Method: http.MethodPost,
		Path:   "/items",
		Body:   json.RawMessage(`{"title":"hello"}`),
	}
	gotJSON, err := jsonReq.DecodeBody()
	if err != nil || string(gotJSON) != `{"title":"hello"}` {
		t.Fatalf("DecodeBody JSON = %q, err=%v", string(gotJSON), err)
	}
}

func TestDialEnforcesHandshakeTimeout(t *testing.T) {
	cli := wireclient.New(wireclient.Config{
		Slug:             "workspace-hang",
		Version:          "0.12.0",
		HandshakeTimeout: 60 * time.Millisecond,
		Dialer: func(ctx context.Context) (wireclient.Transport, error) {
			if _, ok := ctx.Deadline(); !ok {
				t.Error("expected HandshakeTimeout deadline on dial ctx")
			}
			<-ctx.Done()
			return nil, ctx.Err()
		},
	})
	start := time.Now()
	err := cli.Run(context.Background())
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded, got %v", err)
	}
	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("dial took too long (%s), expected ~60ms timeout", elapsed)
	}
}

func TestHTTPStreamTransportDownlinkIdleWatchdog(t *testing.T) {
	blockCh := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodDelete {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set(wireclient.HeaderWireSession, "sess-watchdog-1")
		w.WriteHeader(http.StatusOK)
		if f, ok := w.(http.Flusher); ok {
			_, _ = io.WriteString(w, ": connected\n\n")
			f.Flush()
		}
		select {
		case <-blockCh:
		case <-r.Context().Done():
		}
	}))
	defer srv.Close()
	defer close(blockCh)

	tr, err := wireclient.DialHTTPStreamWithIdleTimeout(
		context.Background(),
		srv.URL,
		"tok-test",
		wireclient.DefaultMaxFrameBytes,
		70*time.Millisecond,
	)
	if err != nil {
		t.Fatalf("DialHTTPStreamWithIdleTimeout: %v", err)
	}
	defer func() { _ = tr.Close() }()

	_, err = tr.ReadFrame(context.Background())
	if !errors.Is(err, wireclient.ErrStreamIdleTimeout) {
		t.Fatalf("expected ErrStreamIdleTimeout, got %v", err)
	}
}

type pipeTransport struct {
	inCh   chan []byte
	outCh  chan []byte
	closed chan struct{}
	once   sync.Once
}

func newPipeTransport() *pipeTransport {
	return &pipeTransport{
		inCh:   make(chan []byte, 64),
		outCh:  make(chan []byte, 64),
		closed: make(chan struct{}),
	}
}

func (p *pipeTransport) Kind() extsdk.TransportType { return extsdk.TransportReverseWS }

func (p *pipeTransport) ReadFrame(ctx context.Context) ([]byte, error) {
	select {
	case b := <-p.inCh:
		return b, nil
	case <-p.closed:
		return nil, io.EOF
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (p *pipeTransport) WriteFrame(ctx context.Context, payload []byte) error {
	cp := append([]byte(nil), payload...)
	select {
	case p.outCh <- cp:
		return nil
	case <-p.closed:
		return io.EOF
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (p *pipeTransport) Close() error {
	p.once.Do(func() { close(p.closed) })
	return nil
}

func TestHandleHTTPStreamOpenChunkAndCancel(t *testing.T) {
	pt := newPipeTransport()
	streamCanceled := make(chan struct{})

	cli := wireclient.New(wireclient.Config{
		Slug:              "workspace-hub-chat",
		Version:           "0.12.0",
		HeartbeatInterval: -1,
		Dialer: func(context.Context) (wireclient.Transport, error) {
			return pt, nil
		},
	})
	cli.HandleHTTPStream(func(ctx context.Context, req wireclient.HTTPStreamOpenParams, w wireclient.HTTPStreamWriter) error {
		if err := w.SendHeaders(200, map[string]string{"Content-Type": "text/event-stream"}); err != nil {
			return err
		}
		if err := w.WriteText("event: delta\ndata: hello\n\n", true); err != nil {
			return err
		}
		<-ctx.Done()
		close(streamCanceled)
		return ctx.Err()
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = cli.Run(ctx) }()

	// 1. Complete plugin.register handshake.
	regRaw := <-pt.outCh
	var regFrame wireclient.Frame
	if err := json.Unmarshal(regRaw, &regFrame); err != nil || regFrame.Method != wireclient.MethodPluginRegister {
		t.Fatalf("expected plugin.register, got %s err=%v", string(regRaw), err)
	}
	ackBytes, _ := json.Marshal(wireclient.Frame{
		JSONRPC: wireclient.JSONRPCVersion,
		ID:      regFrame.ID,
		Result:  json.RawMessage(`{"accepted":true,"plugin_slug":"workspace-hub-chat","protocol_version":"fdbase.wire/v2"}`),
	})
	pt.inCh <- ackBytes
	<-cli.Ready()

	// 2. Host sends http.stream.open.
	openParams, _ := json.Marshal(wireclient.HTTPStreamOpenParams{
		StreamID: "st-1",
		Method:   http.MethodGet,
		Path:     "/conversations/c1/events",
	})
	openFrame, _ := json.Marshal(wireclient.Frame{
		JSONRPC: wireclient.JSONRPCVersion,
		ID:      42,
		Method:  wireclient.MethodHTTPStreamOpen,
		Params:  openParams,
	})
	pt.inCh <- openFrame

	// Expect HTTPStreamOpenResult response for ID 42, followed by http.stream.chunk.
	var gotOpenAck, gotChunk bool
	deadline := time.After(2 * time.Second)
	for !(gotOpenAck && gotChunk) {
		select {
		case raw := <-pt.outCh:
			var f wireclient.Frame
			if err := json.Unmarshal(raw, &f); err != nil {
				t.Fatalf("unmarshal frame: %v", err)
			}
			if f.ID == 42 && f.Error == nil {
				gotOpenAck = true
			}
			if f.Method == wireclient.MethodHTTPStreamChunk {
				var cp wireclient.HTTPStreamChunkParams
				_ = json.Unmarshal(f.Params, &cp)
				if cp.StreamID == "st-1" && cp.DataText == "event: delta\ndata: hello\n\n" {
					gotChunk = true
				}
			}
		case <-deadline:
			t.Fatalf("timed out waiting for stream open ack (%v) & chunk (%v)", gotOpenAck, gotChunk)
		}
	}

	// 3. Host sends http.stream.close on client disconnect -> handler ctx must cancel promptly.
	closeParams, _ := json.Marshal(wireclient.HTTPStreamCloseParams{StreamID: "st-1"})
	closeFrame, _ := json.Marshal(wireclient.Frame{
		JSONRPC: wireclient.JSONRPCVersion,
		Method:  wireclient.MethodHTTPStreamClose,
		Params:  closeParams,
	})
	pt.inCh <- closeFrame

	select {
	case <-streamCanceled:
	case <-time.After(2 * time.Second):
		t.Fatal("expected stream context cancellation on http.stream.close")
	}
}

func TestBootstrapSidecarHMACAndExchange(t *testing.T) {
	const secret = "boot-secret-test-1234567890"
	manifest := &extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            "fdbase.workspace-meetings",
		Slug:          "workspace-meetings",
		Version:       "0.10.0",
		Name:          map[string]string{"en": "Workspace Meetings"},
		License:       "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierSidecar,
			Transport: extsdk.TransportReverseWS,
		},
		Storage: &extsdk.StorageSpec{
			PGIsolation: extsdk.IsolationAppSchema,
			SchemaName:  "app_workspace_meetings",
		},
	}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != wireclient.SidecarBootstrapPath {
			http.NotFound(w, r)
			return
		}
		body, _ := io.ReadAll(r.Body)
		var req wireclient.SidecarBootstrapRequest
		if err := json.Unmarshal(body, &req); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		ts := r.Header.Get(wireclient.HeaderSidecarBootstrapTS)
		nonce := r.Header.Get(wireclient.HeaderSidecarBootstrapNonce)
		sig := r.Header.Get(wireclient.HeaderSidecarBootstrapSig)
		if !wireclient.VerifySidecarBootstrapHMAC(secret, req.Slug, ts, nonce, body, sig) {
			http.Error(w, "bad hmac", http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(wireclient.SidecarBootstrapResponse{
			Slug:              req.Slug,
			PluginToken:       "fdb_wire_tok_1",
			TokenExpiresAt:    time.Now().UTC().Add(24 * time.Hour),
			WireWSEndpoint:    "ws://127.0.0.1:8080/api/v1/ext/wire/ws",
			SchemaName:        "app_workspace_meetings",
			RoleName:          "role_app_workspace_meetings",
			ScopedDatabaseURL: "postgres://role_app_workspace_meetings:pw@127.0.0.1:5432/fdbase",
		})
	}))
	defer srv.Close()

	res, err := wireclient.BootstrapSidecar(context.Background(), srv.URL, secret, manifest, srv.Client())
	if err != nil {
		t.Fatalf("BootstrapSidecar error: %v", err)
	}
	if res.PluginToken != "fdb_wire_tok_1" || res.SchemaName != "app_workspace_meetings" {
		t.Fatalf("unexpected bootstrap response: %+v", res)
	}
	if wireclient.VerifySidecarBootstrapHMAC(secret, "workspace-meetings", "1700000000", "n1", []byte("{}"), "deadbeef") {
		t.Fatal("VerifySidecarBootstrapHMAC accepted forged signature")
	}
}
