package wire

import (
	"bufio"
	"bytes"
	"context"
	"encoding/binary"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"
)

func canonicalizeRawJSON(raw json.RawMessage) any {
	if len(raw) == 0 {
		return nil
	}
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		return string(raw)
	}
	return v
}

// FuzzWireFrameDecode verifies that unmarshalFrame never panics/hangs and maintains
// 100% semantic parity with encoding/json.Unmarshal, plus marshalFrame round-trip safety.
func FuzzWireFrameDecode(f *testing.F) {
	seeds := [][]byte{
		[]byte(`{}`),
		[]byte(`{"jsonrpc":"2.0","id":1,"method":"tool.invoke","params":{"tool":"echo","n":42}}`),
		[]byte(`{"jsonrpc":"2.0","id":99,"result":{"ok":true,"items":[1,2,3]}}`),
		[]byte(`{"jsonrpc":"2.0","id":5,"error":{"code":-32601,"message":"not found"}}`),
		[]byte(`{"jsonrpc":"2.0","method":"rpc.cancel","params":{"id":7,"reason":"timeout"}}`),
		[]byte(`{"jsonrpc":"2.0","id":1,"method":"tool.invoke","params":null}`),
		[]byte(`{"jsonrpc":"2.0","id":0,"method":"plugin.health"}`),
		[]byte(`{"jsonrpc":"2.0","id":18446744073709551615,"method":"http.invoke","params":{"path":"/a"}}`),
		[]byte(`{"jsonrpc":"2.0","id":1,"method":"bad\u0020escape","params":{}}`),
		[]byte(`{"jsonrpc":"2.0","id":-1,"method":"tool.invoke"}`),
		[]byte(`{"jsonrpc":"2.0","id":1,"params":{broken`),
		[]byte(`{"jsonrpc":"2.0"} trailing`),
		[]byte(`not json at all`),
		[]byte(``),
		[]byte(`null`),
		[]byte(`[]`),
	}
	for _, s := range seeds {
		f.Add(s)
	}

	f.Fuzz(func(t *testing.T, data []byte) {
		var fastFrame Frame
		fastErr := unmarshalFrame(data, &fastFrame)

		var stdFrame Frame
		stdErr := json.Unmarshal(data, &stdFrame)

		if (fastErr == nil) != (stdErr == nil) {
			t.Fatalf("error mismatch for %q: fastErr=%v stdErr=%v", string(data), fastErr, stdErr)
		}
		if fastErr != nil {
			return
		}
		if fastFrame.JSONRPC != stdFrame.JSONRPC ||
			fastFrame.ID != stdFrame.ID ||
			fastFrame.Method != stdFrame.Method {
			t.Fatalf("header mismatch for %q: fast=%+v std=%+v", string(data), fastFrame, stdFrame)
		}
		if !reflect.DeepEqual(canonicalizeRawJSON(fastFrame.Params), canonicalizeRawJSON(stdFrame.Params)) {
			t.Fatalf("params mismatch for %q: fast=%s std=%s", string(data), string(fastFrame.Params), string(stdFrame.Params))
		}
		if !reflect.DeepEqual(canonicalizeRawJSON(fastFrame.Result), canonicalizeRawJSON(stdFrame.Result)) {
			t.Fatalf("result mismatch for %q: fast=%s std=%s", string(data), string(fastFrame.Result), string(stdFrame.Result))
		}
		if !reflect.DeepEqual(fastFrame.Error, stdFrame.Error) {
			t.Fatalf("error obj mismatch for %q: fast=%+v std=%+v", string(data), fastFrame.Error, stdFrame.Error)
		}
		if !reflect.DeepEqual(fastFrame.Attachments, stdFrame.Attachments) {
			t.Fatalf("attachments mismatch for %q: fast=%+v std=%+v", string(data), fastFrame.Attachments, stdFrame.Attachments)
		}

		// Re-marshal must never panic and must match json.Marshal validity.
		mFast, mFastErr := marshalFrame(fastFrame)
		mStd, mStdErr := json.Marshal(stdFrame)
		if (mFastErr == nil) != (mStdErr == nil) {
			t.Fatalf("marshal error mismatch: fast=%v std=%v", mFastErr, mStdErr)
		}
		if mFastErr == nil && (!json.Valid(mFast) || !json.Valid(mStd)) {
			t.Fatalf("marshal produced invalid JSON: fast=%s", string(mFast))
		}
	})
}

// FuzzWireUDSFraming fuzzes arbitrary length-prefixed byte streams fed into udsTransport.ReadFrame
// to guarantee 0 panics, 0 hangs, strict maxBytes enforcement, and safe partial/truncated reads.
func FuzzWireUDSFraming(f *testing.F) {
	makeFramed := func(payload []byte) []byte {
		var hdr [4]byte
		binary.BigEndian.PutUint32(hdr[:], uint32(len(payload)))
		return append(hdr[:], payload...)
	}
	f.Add(makeFramed([]byte(`{"jsonrpc":"2.0","id":1,"method":"plugin.health"}`)))
	f.Add([]byte{0, 0, 0, 0})
	f.Add([]byte{0xff, 0xff, 0xff, 0xff})
	f.Add([]byte{0, 0, 0, 10, '{', '}'})
	f.Add([]byte{0, 1})
	f.Add([]byte{})

	f.Fuzz(func(t *testing.T, stream []byte) {
		if len(stream) > 8192 {
			stream = stream[:8192]
		}
		c1, c2 := net.Pipe()
		defer c1.Close()
		defer c2.Close()

		const maxBytes = 4096
		tr := newUDSTransport(c2, maxBytes, 50*time.Millisecond)

		go func() {
			_, _ = c1.Write(stream)
			_ = c1.Close()
		}()

		ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
		defer cancel()

		for {
			frame, err := tr.ReadFrame(ctx)
			if err != nil {
				break
			}
			if len(frame) == 0 || len(frame) > maxBytes {
				t.Fatalf("ReadFrame violated bounds: len=%d max=%d", len(frame), maxBytes)
			}
			var decoded Frame
			_ = unmarshalFrame(frame, &decoded)
		}
	})
}

// FuzzWireHTTPRequest fuzzes HTTPStreamHandler (methods, headers, body) and SSE frame decoding
// to guarantee 0 panics, 0 hangs, and bounded memory usage on hostile inputs.
func FuzzWireHTTPRequest(f *testing.F) {
	f.Add("POST", "sess-1", "tok-valid", []byte(`{"jsonrpc":"2.0","id":1,"method":"plugin.health"}`), []byte("event: frame\ndata: {\"jsonrpc\":\"2.0\"}\n\n"))
	f.Add("DELETE", "", "", []byte{}, []byte(": comment\n\n"))
	f.Add("PUT", "sess-bad", "tok-bad", []byte(`not-json`), []byte("data: line1\ndata: line2\n\n"))
	f.Add("POST", "sess-1", "tok-valid", bytes.Repeat([]byte("A"), 2048), []byte("data: "+string(bytes.Repeat([]byte("B"), 2048))+"\n\n"))

	hub := NewHub(HubOptions{})
	defer hub.Close()
	auth := func(r *http.Request) (string, error) {
		switch ExtractPluginToken(r) {
		case "tok-valid":
			return "fuzz-slug", nil
		case "tok-forbid":
			return "", ErrForbidden
		default:
			return "", ErrUnauthorized
		}
	}
	handler := HTTPStreamHandler(hub, auth, PeerOptions{MaxFrameBytes: 1024})

	f.Fuzz(func(t *testing.T, method, sessionID, token string, body []byte, sseRaw []byte) {
		if len(body) > 4096 {
			body = body[:4096]
		}
		if len(sseRaw) > 4096 {
			sseRaw = sseRaw[:4096]
		}

		// Skip GET on httptest.ResponseRecorder since an open SSE stream blocks waiting for ctx cancel.
		switch method {
		case http.MethodPost, http.MethodDelete, http.MethodPut, http.MethodPatch, http.MethodOptions, "INVALID":
		default:
			method = http.MethodPost
		}

		req := httptest.NewRequest(method, "/api/v1/ext/wire/stream", bytes.NewReader(body))
		if sessionID != "" {
			req.Header.Set(HeaderWireSession, sessionID)
		}
		if token != "" {
			req.Header.Set(HeaderPluginToken, token)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code < 100 || rec.Code >= 600 {
			t.Fatalf("unexpected HTTP status %d", rec.Code)
		}

		// Also fuzz SSE frame parsing with strict maxBytes bound.
		const maxSSE = 1024
		r := bufio.NewReader(bytes.NewReader(sseRaw))
		for i := 0; i < 64; i++ {
			_, data, err := readSSEFrame(r, maxSSE)
			if err != nil {
				break
			}
			if len(data) > maxSSE {
				t.Fatalf("readSSEFrame exceeded maxBytes: %d > %d", len(data), maxSSE)
			}
		}
	})
}
