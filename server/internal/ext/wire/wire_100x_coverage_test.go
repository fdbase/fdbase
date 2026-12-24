package wire

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	extregistry "github.com/realchendahuang/fdbase/server/internal/ext/registry"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

type nonFlusherWriter struct {
	header http.Header
	code   int
	body   bytes.Buffer
}

func (w *nonFlusherWriter) Header() http.Header {
	if w.header == nil {
		w.header = make(http.Header)
	}
	return w.header
}
func (w *nonFlusherWriter) Write(p []byte) (int, error) { return w.body.Write(p) }
func (w *nonFlusherWriter) WriteHeader(code int)        { w.code = code }

type errResponseWriter struct {
	header http.Header
	err    error
}

func (w *errResponseWriter) Header() http.Header {
	if w.header == nil {
		w.header = make(http.Header)
	}
	return w.header
}
func (w *errResponseWriter) Write([]byte) (int, error) { return 0, w.err }
func (w *errResponseWriter) WriteHeader(int)           {}
func (w *errResponseWriter) Flush()                    {}

type errBodyReader struct {
	err error
}

func (r errBodyReader) Read([]byte) (int, error) { return 0, r.err }
func (r errBodyReader) Close() error             { return nil }

func TestWire100x_HTTPStreamUnitEdgePaths(t *testing.T) {
	// Default maxBytes/writeTimeout and large maxBytes clamping maxQueuedBytes.
	trDefault := newHTTPStreamServerTransport("s1", "  slug-a ", 0, 0)
	if trDefault.Kind() != extsdk.TransportStreamableHTTP {
		t.Fatalf("unexpected kind: %v", trDefault.Kind())
	}
	if trDefault.maxBytes != DefaultMaxFrameBytes || trDefault.writeTimeout != defaultWriteTimeout {
		t.Fatalf("unexpected defaults: maxBytes=%d writeTimeout=%v", trDefault.maxBytes, trDefault.writeTimeout)
	}
	trHuge := newHTTPStreamServerTransport("s2", "", defaultMaxHTTPQueuedBytes+1024, time.Second)
	if trHuge.maxQueuedBytes != defaultMaxHTTPQueuedBytes+1024 {
		t.Fatalf("expected maxQueuedBytes raised, got %d", trHuge.maxQueuedBytes)
	}

	// effectivePinnedSlug fallback via peer.PluginSlug() and tr.pinnedSlug.
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()
	p := NewPeer(newUDSTransport(c1, DefaultMaxFrameBytes, time.Second), PeerOptions{})
	defer p.Close()
	p.SetPluginSlug("peer-only-slug")
	trDefault.setPeer(p)
	if got := trDefault.effectivePinnedSlug(); got != "peer-only-slug" {
		t.Fatalf("expected peer-only-slug, got %q", got)
	}
	trDefault.setPeer(nil)
	if got := trDefault.effectivePinnedSlug(); got != "slug-a" {
		t.Fatalf("expected slug-a fallback, got %q", got)
	}

	// ReadFrame with nil ctx, canceled ctx, and closed transport.
	if err := trDefault.pushInbound(context.Background(), []byte(`{"ok":1}`)); err != nil {
		t.Fatalf("pushInbound: %v", err)
	}
	got, err := trDefault.ReadFrame(nil) //nolint:staticcheck
	if err != nil || string(got) != `{"ok":1}` {
		t.Fatalf("ReadFrame(nil): got=%q err=%v", got, err)
	}
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := trDefault.ReadFrame(canceledCtx); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}

	// WriteFrame / WriteFrameDeadline oversized & ctx canceled / expired deadline.
	trSmall := newHTTPStreamServerTransport("s3", "", 8, time.Second)
	if err := trSmall.WriteFrame(nil, make([]byte, 9)); err == nil { //nolint:staticcheck
		t.Fatal("expected oversized WriteFrame error")
	}
	if err := trSmall.WriteFrameDeadline(time.Now().Add(time.Second), make([]byte, 9)); err == nil {
		t.Fatal("expected oversized WriteFrameDeadline error")
	}
	if err := trSmall.WriteFrame(canceledCtx, []byte("ok")); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled on sendSSE, got %v", err)
	}
	if err := trSmall.WriteFrameDeadline(time.Now().Add(-time.Millisecond), []byte("ok")); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded on WriteFrameDeadline, got %v", err)
	}

	// Ping with nil ctx served by serveSSE.
	rec := httptest.NewRecorder()
	sseCtx, sseCancel := context.WithCancel(context.Background())
	doneServe := make(chan struct{})
	go func() {
		trSmall.serveSSE(sseCtx, rec, rec)
		close(doneServe)
	}()
	if err := trSmall.Ping(nil); err != nil { //nolint:staticcheck
		t.Fatalf("Ping(nil): %v", err)
	}
	if err := trSmall.WriteFrame(nil, []byte(`{"a":1}`)); err != nil { //nolint:staticcheck
		t.Fatalf("WriteFrame(nil): %v", err)
	}
	if err := trSmall.WriteFrameDeadline(time.Now().Add(time.Second), []byte(`{"b":2}`)); err != nil {
		t.Fatalf("WriteFrameDeadline: %v", err)
	}
	sseCancel()
	<-doneServe
	if !strings.Contains(rec.Body.String(), "event: ping\ndata: {}\n\n") {
		t.Fatalf("missing ping frame in SSE output: %q", rec.Body.String())
	}

	// sendSSE / WriteFrameDeadline / pushInbound on closed transport.
	_ = trSmall.Close()
	if err := trSmall.WriteFrame(context.Background(), []byte("ok")); !errors.Is(err, ErrPeerClosed) {
		t.Fatalf("expected ErrPeerClosed on closed WriteFrame, got %v", err)
	}
	if err := trSmall.WriteFrameDeadline(time.Now().Add(time.Second), []byte("ok")); !errors.Is(err, ErrPeerClosed) {
		t.Fatalf("expected ErrPeerClosed on closed WriteFrameDeadline, got %v", err)
	}
	if err := trSmall.pushInbound(context.Background(), []byte("ok")); !errors.Is(err, ErrPeerClosed) {
		t.Fatalf("expected ErrPeerClosed on closed pushInbound, got %v", err)
	}
	if _, err := trSmall.ReadFrame(context.Background()); !errors.Is(err, io.EOF) {
		t.Fatalf("expected io.EOF on closed ReadFrame, got %v", err)
	}

	// pushInbound queue byte cap and channel full ctx cancellation / close.
	trFull := newHTTPStreamServerTransport("s4", "", 16, time.Second)
	trFull.maxQueuedBytes = 10
	if err := trFull.pushInbound(context.Background(), []byte("12345678901")); !errors.Is(err, errHTTPStreamQueueFull) {
		t.Fatalf("expected errHTTPStreamQueueFull, got %v", err)
	}
	trChanFull := newHTTPStreamServerTransport("s5", "", 16, time.Second)
	trChanFull.inboundCh = make(chan []byte, 1)
	if err := trChanFull.pushInbound(context.Background(), []byte("a")); err != nil {
		t.Fatalf("first pushInbound: %v", err)
	}
	if err := trChanFull.pushInbound(canceledCtx, []byte("b")); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled on full inboundCh, got %v", err)
	}
	go func() {
		time.Sleep(10 * time.Millisecond)
		_ = trChanFull.Close()
	}()
	if err := trChanFull.pushInbound(context.Background(), []byte("c")); !errors.Is(err, ErrPeerClosed) {
		t.Fatalf("expected ErrPeerClosed while blocked on full inboundCh, got %v", err)
	}

	// sendSSE / sendSSEDeadline blocked on full outboundCh.
	trOutFull := newHTTPStreamServerTransport("s6", "", 16, time.Second)
	trOutFull.outboundCh = make(chan sseOutboundItem, 1)
	trOutFull.outboundCh <- sseOutboundItem{event: sseEventPing, done: make(chan error, 1)}
	if err := trOutFull.WriteFrameDeadline(time.Now().Add(10*time.Millisecond), []byte("x")); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected DeadlineExceeded on full outboundCh, got %v", err)
	}
	go func() {
		time.Sleep(10 * time.Millisecond)
		_ = trOutFull.Close()
	}()
	if err := trOutFull.WriteFrameDeadline(time.Now().Add(time.Second), []byte("x")); !errors.Is(err, ErrPeerClosed) {
		t.Fatalf("expected ErrPeerClosed on full outboundCh, got %v", err)
	}
}

func TestWire100x_SSEFramingAndParserEdgePaths(t *testing.T) {
	// writeSSEEvent: custom event, empty event, multiline \r\n + \r + \n, error writer.
	rec := httptest.NewRecorder()
	if err := writeSSEEvent(rec, rec, "custom", []byte("line1\r\nline2\rline3\nline4")); err != nil {
		t.Fatalf("writeSSEEvent multiline: %v", err)
	}
	ev, data, err := readSSEFrame(bufio.NewReader(bytes.NewReader(rec.Body.Bytes())), 1024)
	if err != nil || ev != "custom" || string(data) != "line1\nline2\nline3\nline4" {
		t.Fatalf("multiline roundtrip mismatch: ev=%q data=%q err=%v", ev, data, err)
	}

	rec2 := httptest.NewRecorder()
	if err := writeSSEEvent(rec2, rec2, "", []byte("plain")); err != nil {
		t.Fatalf("writeSSEEvent empty event: %v", err)
	}
	ev2, data2, err := readSSEFrame(bufio.NewReader(bytes.NewReader(rec2.Body.Bytes())), 0)
	if err != nil || ev2 != "" || string(data2) != "plain" {
		t.Fatalf("empty event roundtrip mismatch: ev=%q data=%q err=%v", ev2, data2, err)
	}

	ew := &errResponseWriter{err: errors.New("write boom")}
	if err := writeSSEEvent(ew, ew, sseEventPing, nil); err == nil {
		t.Fatal("expected ping write error")
	}
	if err := writeSSEEvent(ew, ew, sseEventFrame, []byte("abc")); err == nil {
		t.Fatal("expected frame write error")
	}

	// readSSEFrame: comments, EOF after comment, EOF with trailing data, maxBytes exceeded (single & multi), long line spanning small bufio.Reader.
	rComment := bufio.NewReader(strings.NewReader(": keepalive\n\n: eof-comment"))
	if _, _, err := readSSEFrame(rComment, 128); !errors.Is(err, io.EOF) {
		t.Fatalf("expected io.EOF after comment, got %v", err)
	}

	rEOFData := bufio.NewReader(strings.NewReader("event: frame\ndata: {\"eof\":true}"))
	ev3, data3, err := readSSEFrame(rEOFData, 128)
	if err != nil || ev3 != sseEventFrame || string(data3) != `{"eof":true}` {
		t.Fatalf("EOF trailing data mismatch: ev=%q data=%q err=%v", ev3, data3, err)
	}

	rOverSingle := bufio.NewReader(strings.NewReader("event: frame\ndata: 123456789\n\n"))
	if _, _, err := readSSEFrame(rOverSingle, 4); err == nil {
		t.Fatal("expected single-line maxBytes error")
	}

	rOverMulti := bufio.NewReader(strings.NewReader("data: 123\ndata: 456\n\n"))
	if _, _, err := readSSEFrame(rOverMulti, 5); err == nil {
		t.Fatal("expected multi-line maxBytes error")
	}

	rOverMulti3 := bufio.NewReader(strings.NewReader("data: 12\ndata: 34\ndata: 5678\n\n"))
	if _, _, err := readSSEFrame(rOverMulti3, 6); err == nil {
		t.Fatal("expected 3rd-line maxBytes error")
	}

	// Line longer than bufio.Reader internal buffer (16 bytes) exercises bufio.ErrBufferFull path.
	longPayload := strings.Repeat("a", 60)
	rSpan := bufio.NewReaderSize(strings.NewReader("event: frame\ndata: "+longPayload+"\n\n"), 16)
	ev4, data4, err := readSSEFrame(rSpan, 256)
	if err != nil || ev4 != sseEventFrame || string(data4) != longPayload {
		t.Fatalf("ErrBufferFull span mismatch: ev=%q len=%d err=%v", ev4, len(data4), err)
	}
	// EOF mid-line spanning bufio.ErrBufferFull.
	rSpanEOF := bufio.NewReaderSize(strings.NewReader("data: "+longPayload), 16)
	_, data5, err := readSSEFrame(rSpanEOF, 256)
	if err != nil || string(data5) != longPayload {
		t.Fatalf("ErrBufferFull EOF mismatch: len=%d err=%v", len(data5), err)
	}
	// Exceeding maxLineBytes across ErrBufferFull.
	rTooLong := bufio.NewReaderSize(strings.NewReader("data: "+strings.Repeat("z", 200)+"\n"), 16)
	if _, _, err := readSSEFrame(rTooLong, 32); err == nil {
		t.Fatal("expected readBoundedLine maxLineBytes error")
	}
}

func TestWire100x_HTTPStreamHandlerAndClientEdgePaths(t *testing.T) {
	// nil hub -> 503.
	hNil := HTTPStreamHandler(nil, nil, PeerOptions{})
	rec := httptest.NewRecorder()
	hNil.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 for nil hub, got %d", rec.Code)
	}

	hub := NewHub(HubOptions{})
	defer hub.Close()

	// Auth errors: 401 & 403, plus 405 Method Not Allowed, plus non-Flusher 500.
	hAuth := HTTPStreamHandler(hub, func(r *http.Request) (string, error) {
		switch ExtractPluginToken(r) {
		case "forbidden":
			return "", ErrForbidden
		case "ok":
			return "", nil
		default:
			return "", ErrUnauthorized
		}
	}, PeerOptions{MaxFrameBytes: 64})

	rec = httptest.NewRecorder()
	hAuth.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}

	reqForb := httptest.NewRequest(http.MethodGet, "/", nil)
	reqForb.Header.Set(HeaderPluginToken, "forbidden")
	rec = httptest.NewRecorder()
	hAuth.ServeHTTP(rec, reqForb)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("expected 403, got %d", rec.Code)
	}

	reqPut := httptest.NewRequest(http.MethodPut, "/", nil)
	reqPut.Header.Set("Authorization", "bearer ok")
	rec = httptest.NewRecorder()
	hAuth.ServeHTTP(rec, reqPut)
	if rec.Code != http.StatusMethodNotAllowed || rec.Header().Get("Allow") == "" {
		t.Fatalf("expected 405 with Allow header, got %d %q", rec.Code, rec.Header().Get("Allow"))
	}

	reqNoFlush := httptest.NewRequest(http.MethodGet, "/", nil)
	reqNoFlush.Header.Set(HeaderPluginToken, "ok")
	nfw := &nonFlusherWriter{}
	hAuth.ServeHTTP(nfw, reqNoFlush)
	if nfw.code != http.StatusInternalServerError {
		t.Fatalf("expected 500 for non-flusher, got %d", nfw.code)
	}

	// POST & DELETE validation paths: missing header, unknown session, empty body, bad body reader, oversized body, long token (>256B).
	longTok := strings.Repeat("t", 300)
	reg := &httpStreamRegistry{
		hub:      hub,
		auth:     func(r *http.Request) (string, error) { return "", nil },
		opts:     PeerOptions{MaxFrameBytes: 32},
		sessions: make(map[string]*httpStreamServerTransport),
	}
	tr := newHTTPStreamServerTransport("sess-1", "", 32, time.Second)
	tr.setTokenBinding(longTok)
	reg.sessions["sess-1"] = tr

	if reg.authorizeSession(tr, "", "") {
		t.Fatal("empty token must fail token binding")
	}
	if !reg.authorizeSession(tr, "", longTok) {
		t.Fatal("matching >256 byte token must pass token binding")
	}
	if reg.authorizeSession(tr, "", strings.Repeat("x", 300)) {
		t.Fatal("mismatched >256 byte token must fail")
	}

	// Missing header on POST/DELETE.
	for _, m := range []string{http.MethodPost, http.MethodDelete} {
		rec = httptest.NewRecorder()
		r := httptest.NewRequest(m, "/", strings.NewReader("{}"))
		reg.serveHTTP(rec, r)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s missing header: expected 400, got %d", m, rec.Code)
		}
	}
	// Unknown session on DELETE.
	rec = httptest.NewRecorder()
	rDel404 := httptest.NewRequest(http.MethodDelete, "/", nil)
	rDel404.Header.Set(HeaderWireSession, "missing")
	reg.serveHTTP(rec, rDel404)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("DELETE missing session: expected 404, got %d", rec.Code)
	}

	// POST empty body (400), bad body reader (400), oversized body (413), chunked valid body (202), closed session (410).
	makePost := func(body io.Reader, cl int64) *http.Request {
		r := httptest.NewRequest(http.MethodPost, "/", body)
		r.ContentLength = cl
		r.Header.Set(HeaderWireSession, "sess-1")
		r.Header.Set(HeaderPluginToken, longTok)
		return r
	}
	rec = httptest.NewRecorder()
	reg.serveHTTP(rec, makePost(strings.NewReader("   "), 3))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("POST whitespace body: expected 400, got %d", rec.Code)
	}

	rec = httptest.NewRecorder()
	reg.serveHTTP(rec, makePost(errBodyReader{err: errors.New("read failed")}, 10))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("POST error reader: expected 400, got %d", rec.Code)
	}

	rec = httptest.NewRecorder()
	reg.serveHTTP(rec, makePost(strings.NewReader(strings.Repeat("a", 64)), 64))
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("POST oversized: expected 413, got %d", rec.Code)
	}

	// Short ContentLength (EOF before declared length) still reads cleanly.
	rec = httptest.NewRecorder()
	reg.serveHTTP(rec, makePost(strings.NewReader(`{"ok":1}`), 20))
	if rec.Code != http.StatusAccepted {
		t.Fatalf("POST short body: expected 202, got %d", rec.Code)
	}
	// Chunked (ContentLength = -1).
	rec = httptest.NewRecorder()
	reg.serveHTTP(rec, makePost(strings.NewReader(`{"ok":2}`), -1))
	if rec.Code != http.StatusAccepted {
		t.Fatalf("POST chunked body: expected 202, got %d", rec.Code)
	}

	// Closed session -> 410 Gone.
	_ = tr.Close()
	rec = httptest.NewRecorder()
	reg.serveHTTP(rec, makePost(strings.NewReader(`{"ok":3}`), 8))
	if rec.Code != http.StatusGone {
		t.Fatalf("POST closed session: expected 410, got %d", rec.Code)
	}

	// DialHTTPStream error branches.
	if _, err := DialHTTPStream(context.Background(), "   ", "", PeerOptions{}); err == nil {
		t.Fatal("expected empty endpointURL error")
	}
	if _, err := DialHTTPStream(nil, "://bad-url", "", PeerOptions{}); err == nil { //nolint:staticcheck
		t.Fatal("expected bad URL error")
	}
	badSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/no-session" {
			w.WriteHeader(http.StatusOK)
			return
		}
		if r.URL.Path == "/post-fail" && r.Method == http.MethodPost {
			http.Error(w, "boom", http.StatusInternalServerError)
			return
		}
		if r.URL.Path == "/post-fail" && r.Method == http.MethodGet {
			w.Header().Set(HeaderWireSession, "s-post-fail")
			w.WriteHeader(http.StatusOK)
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			return
		}
		http.Error(w, "nope", http.StatusTeapot)
	}))
	defer badSrv.Close()

	if _, err := DialHTTPStream(context.Background(), badSrv.URL+"/teapot", "", PeerOptions{}); err == nil {
		t.Fatal("expected HTTP 418 error")
	}
	if _, err := DialHTTPStream(context.Background(), badSrv.URL+"/no-session", "", PeerOptions{}); err == nil {
		t.Fatal("expected missing session header error")
	}

	// Client transport edge paths: ReadFrame nil/canceled ctx, WriteFrame oversized/nil ctx/non-2xx/closed.
	pFail, err := DialHTTPStream(context.Background(), badSrv.URL+"/post-fail", "tok-1", PeerOptions{MaxFrameBytes: 32})
	if err != nil {
		t.Fatalf("DialHTTPStream(/post-fail): %v", err)
	}
	ct := pFail.transport.(*httpStreamClientTransport)
	if ct.Kind() != extsdk.TransportStreamableHTTP {
		t.Fatalf("unexpected client transport kind: %v", ct.Kind())
	}
	if err := ct.WriteFrame(context.Background(), make([]byte, 33)); err == nil {
		t.Fatal("expected client oversized WriteFrame error")
	}
	if err := ct.WriteFrame(nil, []byte(`{"x":1}`)); err == nil { //nolint:staticcheck
		t.Fatal("expected HTTP 500 error from POST")
	}
	cctx, ccancel := context.WithCancel(context.Background())
	ccancel()
	if _, err := ct.ReadFrame(cctx); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled from client ReadFrame, got %v", err)
	}
	_ = pFail.Close()
	if err := ct.WriteFrame(context.Background(), []byte(`{"x":1}`)); !errors.Is(err, ErrPeerClosed) {
		t.Fatalf("expected ErrPeerClosed on closed client WriteFrame, got %v", err)
	}
}

func TestWire100x_ProtocolAndLifecycleEdgePaths(t *testing.T) {
	// ExtractPluginToken edge cases.
	if got := ExtractPluginToken(nil); got != "" {
		t.Fatalf("nil request should return empty, got %q", got)
	}
	reqRaw := httptest.NewRequest(http.MethodGet, "/", nil)
	reqRaw.Header[HeaderPluginToken] = []string{" raw-tok "}
	if got := ExtractPluginToken(reqRaw); got != "raw-tok" {
		t.Fatalf("raw non-canonical key mismatch: %q", got)
	}
	reqNonBearer := httptest.NewRequest(http.MethodGet, "/", nil)
	reqNonBearer.Header.Set("Authorization", "Basic abc")
	if got := ExtractPluginToken(reqNonBearer); got != "" {
		t.Fatalf("non-bearer should return empty, got %q", got)
	}

	// unmarshalFrame fast-path edge cases & fallback parity.
	if err := unmarshalFrame([]byte(`{}`), nil); err == nil {
		t.Fatal("expected error for nil dst")
	}
	cases := []struct {
		raw     string
		wantErr bool
	}{
		{`{}`, false},
		{`{"jsonrpc":"2.0","id":0,"method":"tool.call","params":"hello"}`, false},
		{`{"jsonrpc":"2.0","id":1,"method":"tool.call","params":"esc\"quote"}`, false},
		{`{"jsonrpc":"2.0","id":1,"method":"tool.call","params":true}`, false},
		{`{"jsonrpc":"2.0","id":1,"method":"tool.call","params":123}`, false},
		{`{"jsonrpc":"2.0","id":1,"method":"tool.call","params":[1,{"a":"b"}]}`, false},
		{`{"jsonrpc":"2.0","id":1,"result":"ok"}`, false},
		{`{"jsonrpc":"2.0","id":01,"method":"tool.call"}`, true},
		{`{"jsonrpc":"2.0","id":1.5,"method":"tool.call"}`, true},
		{`{"jsonrpc":"2.0","id":99999999999999999999999,"method":"tool.call"}`, true},
		{`{"jsonrpc":"2.0","id":1,"method":"tool.call","params":{"bad":}`, true},
		{`{"jsonrpc":"2.0","id":1,"method":"tool.call","params":"unterminated}`, true},
		{`{"jsonrpc":"2.0","id":1,"method":"tool.call","params":tru}`, true},
		{`{"jsonrpc":"2.0","id":1,"method":"tool.call","params":`, true},
		{`{"jsonrpc":"2.0","jsonrpc":"2.0"}`, false},
		{`{"jsonrpc":"2.0","id":1,"id":2}`, false},
		{`{"jsonrpc":"2.0","method":"a","method":"b"}`, false},
		{`{"jsonrpc":"2.0","params":{},"params":{}}`, false},
		{`{"jsonrpc":"2.0","result":{},"result":{}}`, false},
		{`{} trailing`, true},
		{`{"jsonrpc":"2.0" "id":1}`, true},
	}
	for _, tc := range cases {
		var f Frame
		err := unmarshalFrame([]byte(tc.raw), &f)
		if (err != nil) != tc.wantErr {
			t.Fatalf("unmarshalFrame(%s): err=%v wantErr=%v", tc.raw, err, tc.wantErr)
		}
	}

	// Runtime lifecycle: mountPeer, closeAll, validateRegisterParams, handleHealthReport errors.
	container := extruntime.NewContainer()
	reg := extregistry.New()
	hub := NewHub(HubOptions{})
	defer hub.Close()
	unmounted := 0
	hub.BindRuntime(BindOptions{
		Container: container,
		Registry:  reg,
		OnUnmount: func(string) { unmounted++ },
	})

	// Direct mountPeer & closeAll coverage.
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()
	p1 := NewPeer(newUDSTransport(c1, DefaultMaxFrameBytes, time.Second), PeerOptions{})
	defer p1.Close()
	p2 := NewPeer(newUDSTransport(c2, DefaultMaxFrameBytes, time.Second), PeerOptions{})
	defer p2.Close()

	if err := hub.binding.mountPeer(context.Background(), "direct-plug", p1, &RegisterParams{
		PluginSlug: "direct-plug",
		Version:    "1.0.0",
		Tools: []extsdk.ToolSpec{{
			Name:       "direct_tool",
			PluginSlug: "direct-plug",
		}},
		Capabilities: []string{"search", "resource"},
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "fdbase.direct-plug",
			Slug:          "direct-plug",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "Direct"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket, Endpoint: "unix:///tmp/x.sock"},
			Events:        &extsdk.EventHooks{Subscribes: []string{"doc.updated"}},
		},
	}); err != nil {
		t.Fatalf("mountPeer: %v", err)
	}
	if err := hub.binding.closeAll(); err != nil {
		t.Fatalf("closeAll: %v", err)
	}
	if unmounted == 0 {
		t.Fatal("expected OnUnmount to be called by closeAll")
	}

	// validateRegisterParams rejections (wildcard & reserved namespace).
	if err := validateRegisterParams("bad-ev", &RegisterParams{
		PluginSlug: "bad-ev",
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "fdbase.bad-ev",
			Slug:          "bad-ev",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "Bad"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket, Endpoint: "unix:///tmp/x.sock"},
			Events:        &extsdk.EventHooks{Subscribes: []string{"doc.*"}},
		},
	}, true); err == nil {
		t.Fatal("expected wildcard subscription rejection")
	}
	if err := validateRegisterParams("res-ev", &RegisterParams{
		PluginSlug: "res-ev",
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "fdbase.res-ev",
			Slug:          "res-ev",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "Res"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket, Endpoint: "unix:///tmp/x.sock"},
			Events:        &extsdk.EventHooks{Subscribes: []string{"core.audit.secret"}},
		},
	}, true); err == nil {
		t.Fatal("expected host-reserved event namespace rejection")
	}

	// handleRegister error branches: invalid JSON, invalid slug, hub closed, invalid tool spec, tool ownership conflict.
	if _, _, err := hub.handleRegister(context.Background(), p1, json.RawMessage(`{bad`)); err == nil {
		t.Fatal("expected invalid JSON register error")
	}
	if _, _, err := hub.handleRegister(context.Background(), p1, json.RawMessage(`{"plugin_slug":"INVALID SLUG!"}`)); err == nil {
		t.Fatal("expected invalid slug error")
	}
	if _, _, err := hub.handleRegister(context.Background(), p1, json.RawMessage(`{"plugin_slug":"bad-tool","tools":[{"name":""}],"manifest":{"schema_version":"fdbase.ext/v2","id":"fdbase.bad-tool","slug":"bad-tool","version":"1.0.0","name":{"en":"Bad"},"license":"Apache-2.0","runtime":{"tier":"sidecar","transport":"unix_socket","endpoint":"unix:///tmp/a.sock"}}}`)); err == nil {
		t.Fatal("expected invalid tool spec error")
	}
	// Register a valid peer on hub, then verify tool conflict from another slug is rejected cleanly.
	p1.SetPluginSlug("")
	cA, cB := net.Pipe()
	defer cA.Close()
	defer cB.Close()
	peerA := NewPeer(newUDSTransport(cA, DefaultMaxFrameBytes, time.Second), PeerOptions{})
	defer peerA.Close()
	peerB := NewPeer(newUDSTransport(cB, DefaultMaxFrameBytes, time.Second), PeerOptions{})
	defer peerB.Close()
	regOwner, _ := json.Marshal(RegisterParams{
		PluginSlug: "owner-plug",
		Version:    "1.0.0",
		Tools:      []extsdk.ToolSpec{{Name: "shared_tool", PluginSlug: "owner-plug"}},
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "fdbase.owner-plug",
			Slug:          "owner-plug",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "Owner"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket, Endpoint: "unix:///tmp/o.sock"},
		},
	})
	if _, _, err := hub.handleRegister(context.Background(), peerA, regOwner); err != nil {
		t.Fatalf("handleRegister owner-plug: %v", err)
	}
	regHijack, _ := json.Marshal(RegisterParams{
		PluginSlug: "hijack-plug",
		Version:    "1.0.0",
		Tools:      []extsdk.ToolSpec{{Name: "shared_tool", PluginSlug: "hijack-plug"}},
		Manifest: &extsdk.ManifestV2{
			SchemaVersion: extsdk.SchemaVersionV2,
			ID:            "fdbase.hijack-plug",
			Slug:          "hijack-plug",
			Version:       "1.0.0",
			Name:          map[string]string{"en": "Hijack"},
			License:       "Apache-2.0",
			Runtime:       extsdk.RuntimeSpec{Tier: extsdk.TierSidecar, Transport: extsdk.TransportUnixSocket, Endpoint: "unix:///tmp/h.sock"},
		},
	})
	if _, _, err := hub.handleRegister(context.Background(), peerB, regHijack); err == nil {
		t.Fatal("expected tool ownership conflict error")
	}
	// Closed hub rejects registration.
	hubClosed := NewHub(HubOptions{})
	_ = hubClosed.Close()
	if _, _, err := hubClosed.handleRegister(context.Background(), peerB, regOwner); err == nil {
		t.Fatal("expected closed hub registration error")
	}

	// handleHealthReport error paths.
	if _, _, err := hub.handleHealthReport(nil, nil); err == nil {
		t.Fatal("expected nil peer error")
	}
	if _, _, err := hub.handleHealthReport(p1, json.RawMessage(`{bad`)); err == nil {
		t.Fatal("expected invalid health JSON error")
	}
	if _, _, err := hub.handleHealthReport(p1, nil); err == nil {
		t.Fatal("expected unregistered peer error")
	}
	p1.SetPluginSlug("slug-health")
	if _, _, err := hub.handleHealthReport(p1, json.RawMessage(`{"plugin_slug":"other"}`)); err == nil {
		t.Fatal("expected slug mismatch error")
	}

	// UDS transport oversized write & ListenUDS bad dir.
	u1, u2 := net.Pipe()
	defer u1.Close()
	defer u2.Close()
	ut := newUDSTransport(u1, 16, time.Second)
	if err := ut.WriteFrame(context.Background(), make([]byte, 17)); err == nil {
		t.Fatal("expected UDS WriteFrame oversized error")
	}
	if err := ut.WriteFrameDeadline(time.Now().Add(time.Second), make([]byte, 17)); err == nil {
		t.Fatal("expected UDS WriteFrameDeadline oversized error")
	}
	if _, err := ListenUDS(filepath.Join(t.TempDir(), "nonexistent", "deep", "sock.sock"), hub, PeerOptions{}); err == nil {
		t.Fatal("expected ListenUDS error for nonexistent parent dir")
	}
}
