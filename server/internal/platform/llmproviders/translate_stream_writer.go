package llmproviders

import (
	"io"
	"net/http"
	"strconv"
	"unicode/utf8"
)

type openAIStreamToolFunc struct {
	Name      string `json:"name,omitempty"`
	Arguments string `json:"arguments"`
}

type openAIStreamToolCall struct {
	Index    int                  `json:"index"`
	ID       string               `json:"id,omitempty"`
	Type     string               `json:"type,omitempty"`
	Function openAIStreamToolFunc `json:"function"`
}

type openAIStreamDelta struct {
	Role             string                 `json:"role,omitempty"`
	Content          *string                `json:"content,omitempty"`
	ReasoningContent string                 `json:"reasoning_content,omitempty"`
	ToolCalls        []openAIStreamToolCall `json:"tool_calls,omitempty"`
}

type openAIStreamChoice struct {
	Index        int               `json:"index"`
	Delta        openAIStreamDelta `json:"delta"`
	FinishReason *string           `json:"finish_reason"`
}

type openAIStreamPromptDetails struct {
	CachedTokens int `json:"cached_tokens"`
}

type openAIStreamCompletionDetails struct {
	ReasoningTokens int `json:"reasoning_tokens"`
}

type openAIStreamUsage struct {
	PromptTokens            int                            `json:"prompt_tokens"`
	CompletionTokens        int                            `json:"completion_tokens"`
	TotalTokens             int                            `json:"total_tokens"`
	PromptTokensDetails     *openAIStreamPromptDetails     `json:"prompt_tokens_details,omitempty"`
	CompletionTokensDetails *openAIStreamCompletionDetails `json:"completion_tokens_details,omitempty"`
}

type openAIStreamChunk struct {
	ID      string               `json:"id"`
	Object  string               `json:"object"`
	Created int64                `json:"created"`
	Model   string               `json:"model"`
	Choices []openAIStreamChoice `json:"choices"`
	Usage   *openAIStreamUsage   `json:"usage,omitempty"`
}

// appendJSONString appends s as a RFC 8259 / encoding/json-compatible quoted JSON string to dst
// with zero heap allocations on the fast path.
func appendJSONString(dst []byte, s string) []byte {
	const hexDigits = "0123456789abcdef"
	dst = append(dst, '"')
	start := 0
	for i := 0; i < len(s); {
		b := s[i]
		if b < utf8.RuneSelf {
			if b >= 0x20 && b != '\\' && b != '"' && b != '<' && b != '>' && b != '&' {
				i++
				continue
			}
			if start < i {
				dst = append(dst, s[start:i]...)
			}
			switch b {
			case '\\', '"':
				dst = append(dst, '\\', b)
			case '\n':
				dst = append(dst, '\\', 'n')
			case '\r':
				dst = append(dst, '\\', 'r')
			case '\t':
				dst = append(dst, '\\', 't')
			default:
				dst = append(dst, '\\', 'u', '0', '0', hexDigits[b>>4], hexDigits[b&0x0f])
			}
			i++
			start = i
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && size == 1 {
			if start < i {
				dst = append(dst, s[start:i]...)
			}
			dst = append(dst, `\ufffd`...)
			i++
			start = i
			continue
		}
		if r == '\u2028' || r == '\u2029' {
			if start < i {
				dst = append(dst, s[start:i]...)
			}
			dst = append(dst, `\u202`...)
			dst = append(dst, hexDigits[r&0x0f])
			i += size
			start = i
			continue
		}
		i += size
	}
	if start < len(s) {
		dst = append(dst, s[start:]...)
	}
	dst = append(dst, '"')
	return dst
}

// openAISSEChunkWriter emits OpenAI chat.completion.chunk SSE frames into a single reusable
// buffer using a pre-encoded static header prefix, eliminating per-chunk json.Marshal reflection.
type openAISSEChunkWriter struct {
	w            io.Writer
	flusher      http.Flusher
	onFirstChunk func()
	firstSent    bool

	msgID   string
	model   string
	created int64

	// prefix = `data: {"id":"...","object":"chat.completion.chunk","created":...,"model":"...","choices":[`
	prefix []byte
	buf    []byte
}

func newOpenAISSEChunkWriter(w io.Writer, flusher http.Flusher, msgID, model string, created int64, onFirstChunk func()) openAISSEChunkWriter {
	cw := openAISSEChunkWriter{
		w:            w,
		flusher:      flusher,
		onFirstChunk: onFirstChunk,
		msgID:        msgID,
		model:        model,
		created:      created,
		prefix:       make([]byte, 0, 192),
		buf:          make([]byte, 0, 384),
	}
	cw.rebuildPrefix()
	return cw
}

func (cw *openAISSEChunkWriter) setIdentity(msgID, model string) {
	changed := false
	if msgID != "" && msgID != cw.msgID {
		cw.msgID = msgID
		changed = true
	}
	if model != "" && model != cw.model {
		cw.model = model
		changed = true
	}
	if changed {
		cw.rebuildPrefix()
	}
}

func (cw *openAISSEChunkWriter) rebuildPrefix() {
	b := cw.prefix[:0]
	b = append(b, `data: {"id":`...)
	b = appendJSONString(b, cw.msgID)
	b = append(b, `,"object":"chat.completion.chunk","created":`...)
	b = strconv.AppendInt(b, cw.created, 10)
	b = append(b, `,"model":`...)
	b = appendJSONString(b, cw.model)
	b = append(b, `,"choices":[`...)
	cw.prefix = b
}

func (cw *openAISSEChunkWriter) flushBuf() error {
	if !cw.firstSent {
		cw.firstSent = true
		if cw.onFirstChunk != nil {
			cw.onFirstChunk()
		}
	}
	if _, err := cw.w.Write(cw.buf); err != nil {
		return err
	}
	if cw.flusher != nil {
		cw.flusher.Flush()
	}
	return nil
}

func (cw *openAISSEChunkWriter) writeRole(includeEmptyContent bool) error {
	b := append(cw.buf[:0], cw.prefix...)
	if includeEmptyContent {
		b = append(b, `{"index":0,"delta":{"role":"assistant","content":""},"finish_reason":null}]}`+"\n\n"...)
	} else {
		b = append(b, `{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}`+"\n\n"...)
	}
	cw.buf = b
	return cw.flushBuf()
}

func appendJSONBytes(dst, s []byte) []byte {
	const hexDigits = "0123456789abcdef"
	dst = append(dst, '"')
	start := 0
	for i := 0; i < len(s); {
		b := s[i]
		if b < utf8.RuneSelf {
			if b >= 0x20 && b != '\\' && b != '"' && b != '<' && b != '>' && b != '&' {
				i++
				continue
			}
			if start < i {
				dst = append(dst, s[start:i]...)
			}
			switch b {
			case '\\', '"':
				dst = append(dst, '\\', b)
			case '\n':
				dst = append(dst, '\\', 'n')
			case '\r':
				dst = append(dst, '\\', 'r')
			case '\t':
				dst = append(dst, '\\', 't')
			default:
				dst = append(dst, '\\', 'u', '0', '0', hexDigits[b>>4], hexDigits[b&0x0f])
			}
			i++
			start = i
			continue
		}
		r, size := utf8.DecodeRune(s[i:])
		if r == utf8.RuneError && size == 1 {
			if start < i {
				dst = append(dst, s[start:i]...)
			}
			dst = append(dst, `\ufffd`...)
			i++
			start = i
			continue
		}
		if r == '\u2028' || r == '\u2029' {
			if start < i {
				dst = append(dst, s[start:i]...)
			}
			dst = append(dst, `\u202`...)
			dst = append(dst, hexDigits[r&0x0f])
			i += size
			start = i
			continue
		}
		i += size
	}
	if start < len(s) {
		dst = append(dst, s[start:]...)
	}
	dst = append(dst, '"')
	return dst
}

func (cw *openAISSEChunkWriter) writeTextDeltaBytes(txt []byte) error {
	b := append(cw.buf[:0], cw.prefix...)
	b = append(b, `{"index":0,"delta":{"content":`...)
	b = appendJSONBytes(b, txt)
	b = append(b, `},"finish_reason":null}]}`+"\n\n"...)
	cw.buf = b
	return cw.flushBuf()
}

func (cw *openAISSEChunkWriter) writeTextDelta(txt string) error {
	b := append(cw.buf[:0], cw.prefix...)
	b = append(b, `{"index":0,"delta":{"content":`...)
	b = appendJSONString(b, txt)
	b = append(b, `},"finish_reason":null}]}`+"\n\n"...)
	cw.buf = b
	return cw.flushBuf()
}

func (cw *openAISSEChunkWriter) writeReasoningDelta(think string) error {
	b := append(cw.buf[:0], cw.prefix...)
	b = append(b, `{"index":0,"delta":{"reasoning_content":`...)
	b = appendJSONString(b, think)
	b = append(b, `},"finish_reason":null}]}`+"\n\n"...)
	cw.buf = b
	return cw.flushBuf()
}

func (cw *openAISSEChunkWriter) writeToolCallDelta(index int, id, name, args string) error {
	b := append(cw.buf[:0], cw.prefix...)
	b = append(b, `{"index":0,"delta":{"tool_calls":[{"index":`...)
	b = strconv.AppendInt(b, int64(index), 10)
	if id != "" {
		b = append(b, `,"id":`...)
		b = appendJSONString(b, id)
		b = append(b, `,"type":"function"`...)
	}
	b = append(b, `,"function":{`...)
	if name != "" {
		b = append(b, `"name":`...)
		b = appendJSONString(b, name)
		b = append(b, `,"arguments":`...)
	} else {
		b = append(b, `"arguments":`...)
	}
	b = appendJSONString(b, args)
	b = append(b, `}}]},"finish_reason":null}]}`+"\n\n"...)
	cw.buf = b
	return cw.flushBuf()
}

func (cw *openAISSEChunkWriter) writeFinish(reason string, inlineUsage *openAIStreamUsage) error {
	b := append(cw.buf[:0], cw.prefix...)
	b = append(b, `{"index":0,"delta":{},"finish_reason":`...)
	b = appendJSONString(b, reason)
	b = append(b, `}]`...)
	if inlineUsage != nil {
		b = appendOpenAIUsageFields(b, inlineUsage)
	}
	b = append(b, "}\n\n"...)
	cw.buf = b
	return cw.flushBuf()
}

func (cw *openAISSEChunkWriter) writeUsageChunk(u *openAIStreamUsage) error {
	b := append(cw.buf[:0], cw.prefix...)
	b = append(b, ']')
	b = appendOpenAIUsageFields(b, u)
	b = append(b, "}\n\n"...)
	cw.buf = b
	return cw.flushBuf()
}

func appendOpenAIUsageFields(b []byte, u *openAIStreamUsage) []byte {
	b = append(b, `,"usage":{"prompt_tokens":`...)
	b = strconv.AppendInt(b, int64(u.PromptTokens), 10)
	b = append(b, `,"completion_tokens":`...)
	b = strconv.AppendInt(b, int64(u.CompletionTokens), 10)
	b = append(b, `,"total_tokens":`...)
	b = strconv.AppendInt(b, int64(u.TotalTokens), 10)
	if u.PromptTokensDetails != nil {
		b = append(b, `,"prompt_tokens_details":{"cached_tokens":`...)
		b = strconv.AppendInt(b, int64(u.PromptTokensDetails.CachedTokens), 10)
		b = append(b, '}')
	}
	if u.CompletionTokensDetails != nil {
		b = append(b, `,"completion_tokens_details":{"reasoning_tokens":`...)
		b = strconv.AppendInt(b, int64(u.CompletionTokensDetails.ReasoningTokens), 10)
		b = append(b, '}')
	}
	b = append(b, '}')
	return b
}
