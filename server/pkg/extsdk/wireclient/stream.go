package wireclient

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"sync"
	"sync/atomic"
)

// HTTPStreamWriter streams HTTP response headers and ordered chunks back to the FDBase host
// over wire v2 (`http.stream.open` -> `http.stream.chunk` -> `http.stream.close`).
type HTTPStreamWriter interface {
	SendHeaders(statusCode int, headers map[string]string) error
	WriteChunk(data []byte, flush bool) error
	WriteText(text string, flush bool) error
}

// HTTPStreamHandler serves an `http.stream.open` streaming HTTP/SSE request.
type HTTPStreamHandler func(ctx context.Context, req HTTPStreamOpenParams, w HTTPStreamWriter) error

// HandleHTTPStream registers the plugin's streaming HTTP/SSE handler (`http.stream.open`).
func (c *Client) HandleHTTPStream(fn HTTPStreamHandler) *Client {
	c.mu.Lock()
	c.httpStreamHandler = fn
	c.mu.Unlock()
	return c
}

type sessionHTTPStreamWriter struct {
	sess       *activeSession
	streamCtx  context.Context
	reqID      uint64
	streamID   string
	headerOnce sync.Once
	headerSent atomic.Bool
	seq        atomic.Uint64
}

func (w *sessionHTTPStreamWriter) SendHeaders(statusCode int, headers map[string]string) error {
	var sendErr error
	w.headerOnce.Do(func() {
		if statusCode <= 0 {
			statusCode = 200
		}
		resBytes, err := json.Marshal(HTTPStreamOpenResult{
			Accepted:   true,
			StatusCode: statusCode,
			Headers:    headers,
		})
		if err != nil {
			sendErr = err
			return
		}
		w.headerSent.Store(true)
		if w.reqID != 0 {
			sendErr = w.sess.enqueue(w.streamCtx, Frame{
				JSONRPC: JSONRPCVersion,
				ID:      w.reqID,
				Result:  resBytes,
			})
		}
	})
	return sendErr
}

func (w *sessionHTTPStreamWriter) WriteChunk(data []byte, flush bool) error {
	if !w.headerSent.Load() {
		if err := w.SendHeaders(200, map[string]string{"Content-Type": "application/octet-stream"}); err != nil {
			return err
		}
	}
	rawParams, err := json.Marshal(HTTPStreamChunkParams{
		StreamID:   w.streamID,
		Seq:        w.seq.Add(1),
		DataBase64: base64.StdEncoding.EncodeToString(data),
		Flush:      flush,
	})
	if err != nil {
		return err
	}
	return w.sess.enqueue(w.streamCtx, Frame{
		JSONRPC: JSONRPCVersion,
		Method:  MethodHTTPStreamChunk,
		Params:  rawParams,
	})
}

func (w *sessionHTTPStreamWriter) WriteText(text string, flush bool) error {
	if !w.headerSent.Load() {
		if err := w.SendHeaders(200, map[string]string{"Content-Type": "text/event-stream; charset=utf-8"}); err != nil {
			return err
		}
	}
	rawParams, err := json.Marshal(HTTPStreamChunkParams{
		StreamID: w.streamID,
		Seq:      w.seq.Add(1),
		DataText: text,
		Flush:    flush,
	})
	if err != nil {
		return err
	}
	return w.sess.enqueue(w.streamCtx, Frame{
		JSONRPC: JSONRPCVersion,
		Method:  MethodHTTPStreamChunk,
		Params:  rawParams,
	})
}

func (c *Client) handleHTTPStreamOpen(s *activeSession, sessReqCtx context.Context, frame Frame) {
	c.mu.RLock()
	fn := c.httpStreamHandler
	c.mu.RUnlock()
	if fn == nil {
		if frame.ID != 0 {
			_ = s.enqueue(s.ctx, Frame{
				JSONRPC: JSONRPCVersion,
				ID:      frame.ID,
				Error:   &RPCError{Code: CodeMethodNotFound, Message: "no handler registered for \"http.stream.open\""},
			})
		}
		return
	}
	var openReq HTTPStreamOpenParams
	if err := json.Unmarshal(frame.Params, &openReq); err != nil || strings.TrimSpace(openReq.StreamID) == "" {
		if frame.ID != 0 {
			_ = s.enqueue(s.ctx, Frame{
				JSONRPC: JSONRPCVersion,
				ID:      frame.ID,
				Error:   &RPCError{Code: CodeInvalidParams, Message: "invalid http.stream.open params"},
			})
		}
		return
	}
	streamCtx, streamCancel := context.WithCancel(sessReqCtx)
	s.registerStream(openReq.StreamID, streamCancel)
	defer func() {
		s.clearStream(openReq.StreamID)
		streamCancel()
	}()

	writer := &sessionHTTPStreamWriter{
		sess:      s,
		streamCtx: streamCtx,
		reqID:     frame.ID,
		streamID:  openReq.StreamID,
	}
	err := fn(streamCtx, openReq, writer)
	if !writer.headerSent.Load() {
		if err != nil {
			if frame.ID != 0 {
				_ = s.enqueue(s.ctx, Frame{
					JSONRPC: JSONRPCVersion,
					ID:      frame.ID,
					Error:   toRPCError(err),
				})
			}
			return
		}
		if frame.ID != 0 {
			resBytes, _ := json.Marshal(HTTPStreamOpenResult{
				Accepted:   true,
				StatusCode: 200,
				Done:       true,
			})
			_ = s.enqueue(s.ctx, Frame{
				JSONRPC: JSONRPCVersion,
				ID:      frame.ID,
				Result:  resBytes,
			})
		}
		return
	}
	closePayload := HTTPStreamCloseParams{StreamID: openReq.StreamID}
	if err != nil && !errors.Is(err, context.Canceled) {
		closePayload.Error = err.Error()
	}
	closeBytes, _ := json.Marshal(closePayload)
	_ = s.enqueue(s.ctx, Frame{
		JSONRPC: JSONRPCVersion,
		Method:  MethodHTTPStreamClose,
		Params:  closeBytes,
	})
}

func (s *activeSession) registerStream(streamID string, cancel context.CancelFunc) {
	s.streamsMu.Lock()
	if prev, exists := s.streams[streamID]; exists && prev != nil {
		prev()
	}
	s.streams[streamID] = cancel
	s.streamsMu.Unlock()
}

func (s *activeSession) clearStream(streamID string) {
	s.streamsMu.Lock()
	delete(s.streams, streamID)
	s.streamsMu.Unlock()
}

func (s *activeSession) cancelStream(streamID string) {
	s.streamsMu.Lock()
	cancel, ok := s.streams[streamID]
	if ok {
		delete(s.streams, streamID)
	}
	s.streamsMu.Unlock()
	if ok && cancel != nil {
		cancel()
	}
}

func (s *activeSession) cancelAllStreams() {
	s.streamsMu.Lock()
	for id, cancel := range s.streams {
		if cancel != nil {
			cancel()
		}
		delete(s.streams, id)
	}
	s.streamsMu.Unlock()
}
