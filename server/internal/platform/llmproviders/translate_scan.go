package llmproviders

import (
	"bufio"
	"bytes"
	"context"
	"io"
	"sync"
)

const (
	MaxSSELineBytes       = 4 << 20 // 4 MiB per SSE frame
	sseScannerInitBufSize = 64 * 1024
)

var (
	SSEEventPrefixBytes = []byte("event:")
	SSEDataPrefixBytes  = []byte("data:")
	SSEDoneBytes        = []byte("[DONE]")
)

var sseScannerBufPool = sync.Pool{
	New: func() any {
		b := make([]byte, 0, sseScannerInitBufSize)
		return &b
	},
}

// ScanSSEEvents scans a Server-Sent Events stream line by line with a 4 MiB max frame buffer,
// invoking onEvent for each non-empty data payload (stopping on "[DONE]", EOF, or ctx cancel).
func ScanSSEEvents(ctx context.Context, r io.Reader, onEvent func(eventType, data string) (stop bool, err error)) error {
	return ScanSSEEventBytes(ctx, r, func(eventType, data []byte) (bool, error) {
		return onEvent(string(eventType), string(data))
	})
}

// ScanSSEEventBytes is the zero-copy byte-slice counterpart of ScanSSEEvents.
// Callers must not retain eventType or data beyond the callback return.
func ScanSSEEventBytes(ctx context.Context, r io.Reader, onEvent func(eventType, data []byte) (stop bool, err error)) error {
	scanner := bufio.NewScanner(r)
	bufPtr := sseScannerBufPool.Get().(*[]byte)
	buf := (*bufPtr)[:0]
	scanner.Buffer(buf, MaxSSELineBytes)
	defer func() {
		if cap(buf) == sseScannerInitBufSize {
			*bufPtr = buf[:0]
			sseScannerBufPool.Put(bufPtr)
		}
	}()

	var eventStack [64]byte
	currentEvent := eventStack[:0]
	for scanner.Scan() {
		if ctx != nil {
			if err := ctx.Err(); err != nil {
				return err
			}
		}
		line := bytes.TrimRight(scanner.Bytes(), "\r")
		if len(line) == 0 {
			currentEvent = currentEvent[:0]
			continue
		}
		if line[0] == ':' {
			continue
		}
		if bytes.HasPrefix(line, SSEEventPrefixBytes) {
			ev := bytes.TrimSpace(line[len(SSEEventPrefixBytes):])
			currentEvent = append(currentEvent[:0], ev...)
			continue
		}
		if !bytes.HasPrefix(line, SSEDataPrefixBytes) {
			continue
		}
		data := bytes.TrimSpace(line[len(SSEDataPrefixBytes):])
		if len(data) == 0 {
			continue
		}
		if bytes.Equal(data, SSEDoneBytes) {
			break
		}
		stop, err := onEvent(currentEvent, data)
		if err != nil {
			return err
		}
		if stop {
			break
		}
	}
	if err := scanner.Err(); err != nil {
		if ctx != nil && ctx.Err() != nil {
			return ctx.Err()
		}
		return err
	}
	return nil
}

// SkipJSONWS advances past ASCII JSON whitespace bytes.
func SkipJSONWS(raw []byte, i int) int {
	for i < len(raw) && (raw[i] == ' ' || raw[i] == '\t' || raw[i] == '\r' || raw[i] == '\n') {
		i++
	}
	return i
}

// ScanJSONSimpleKey scans an unescaped JSON string key starting at raw[i] == '"'.
func ScanJSONSimpleKey(raw []byte, i int) ([]byte, int, bool) {
	if i >= len(raw) || raw[i] != '"' {
		return nil, 0, false
	}
	start := i + 1
	for j := start; j < len(raw); j++ {
		c := raw[j]
		if c == '\\' || c < 0x20 {
			return nil, 0, false
		}
		if c == '"' {
			return raw[start:j], j + 1, true
		}
	}
	return nil, 0, false
}

// ScanJSONStringByteLen scans a JSON string literal without \u escapes and returns its unescaped byte length.
func ScanJSONStringByteLen(raw []byte, i int) (int, int, bool) {
	if i >= len(raw) || raw[i] != '"' {
		return 0, 0, false
	}
	i++
	n := 0
	for i < len(raw) {
		c := raw[i]
		if c == '"' {
			return n, i + 1, true
		}
		if c < 0x20 {
			return 0, 0, false
		}
		if c == '\\' {
			i++
			if i >= len(raw) || raw[i] == 'u' {
				return 0, 0, false
			}
			n++
			i++
			continue
		}
		n++
		i++
	}
	return 0, 0, false
}

// SkipJSONValue skips one complete JSON value starting at or after raw[i].
func SkipJSONValue(raw []byte, i int) (int, bool) {
	i = SkipJSONWS(raw, i)
	if i >= len(raw) {
		return 0, false
	}
	switch raw[i] {
	case '"':
		i++
		for i < len(raw) {
			c := raw[i]
			if c == '"' {
				return i + 1, true
			}
			if c == '\\' {
				i += 2
				continue
			}
			if c < 0x20 {
				return 0, false
			}
			i++
		}
		return 0, false
	case '{', '[':
		depth := 0
		inStr := false
		for i < len(raw) {
			c := raw[i]
			if inStr {
				if c == '\\' {
					i += 2
					continue
				}
				if c == '"' {
					inStr = false
				}
				i++
				continue
			}
			switch c {
			case '"':
				inStr = true
			case '{', '[':
				depth++
			case '}', ']':
				depth--
				if depth == 0 {
					return i + 1, true
				}
			}
			i++
		}
		return 0, false
	default:
		start := i
		for i < len(raw) && raw[i] != ',' && raw[i] != '}' && raw[i] != ']' && raw[i] != ' ' && raw[i] != '\t' && raw[i] != '\r' && raw[i] != '\n' {
			i++
		}
		if i == start {
			return 0, false
		}
		return i, true
	}
}
