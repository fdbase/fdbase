package gateway

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

type mockPIIProxyBackend struct {
	*mockProxyBackend
	piiPolicy map[string]string
}

func (m *mockPIIProxyBackend) SpacePIIPolicy(_ context.Context, spaceID string) (string, error) {
	if p, ok := m.piiPolicy[spaceID]; ok {
		return p, nil
	}
	return PIIPolicyOff, nil
}

// TestProxyPIIRestore_ContentLengthRecalculatedOverRealHTTP verifies that when L0 PII redaction
// and response restoration change the response body byte length (shorter OR longer than upstream's
// Content-Length), real HTTP/1.1 clients never hit IncompleteRead / unexpected EOF or truncation.
func TestProxyPIIRestore_ContentLengthRecalculatedOverRealHTTP(t *testing.T) {
	cases := []struct {
		name      string
		prompt    string
		wantEmail string
		wantPhone string
		stream    bool
	}{
		{
			name:      "non-sse shorter restored body than placeholders",
			prompt:    "Contact a@b.co or 13812345678",
			wantEmail: "a@b.co",
			wantPhone: "13812345678",
			stream:    false,
		},
		{
			name:      "non-sse longer restored body than placeholders",
			prompt:    "Reach executive.director.very.long.email@enterprise-example.org or 13987654321",
			wantEmail: "executive.director.very.long.email@enterprise-example.org",
			wantPhone: "13987654321",
			stream:    false,
		},
		{
			name:      "sse streaming restored body",
			prompt:    "Stream a@b.co and 13812345678",
			wantEmail: "a@b.co",
			wantPhone: "13812345678",
			stream:    true,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var upstreamSeenBody string
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				raw, _ := io.ReadAll(r.Body)
				upstreamSeenBody = string(raw)

				var req struct {
					Messages []struct {
						Content string `json:"content"`
					} `json:"messages"`
				}
				_ = json.Unmarshal(raw, &req)
				echoed := ""
				if len(req.Messages) > 0 {
					echoed = req.Messages[0].Content
				}

				if tc.stream {
					w.Header().Set("Content-Type", "text/event-stream")
					flusher := w.(http.Flusher)
					chunk, _ := json.Marshal(map[string]any{
						"id":      "chatcmpl-pii-sse",
						"object":  "chat.completion.chunk",
						"choices": []map[string]any{{"index": 0, "delta": map[string]any{"content": "Echo: " + echoed}}},
					})
					_, _ = w.Write([]byte("data: " + string(chunk) + "\n\n"))
					flusher.Flush()
					_, _ = w.Write([]byte("data: [DONE]\n\n"))
					flusher.Flush()
					return
				}

				respPayload, _ := json.Marshal(map[string]any{
					"id":      "chatcmpl-pii-json",
					"object":  "chat.completion",
					"choices": []map[string]any{{"index": 0, "message": map[string]any{"role": "assistant", "content": "Echo: " + echoed}}},
				})
				// Explicitly set upstream Content-Length to reproduce real HTTP/1.1 framing.
				w.Header().Set("Content-Type", "application/json")
				w.Header().Set("Content-Length", strconv.Itoa(len(respPayload)))
				w.WriteHeader(http.StatusOK)
				_, _ = w.Write(respPayload)
			}))
			defer upstream.Close()

			vault := newTestVault(t)
			tokens, err := NewRunTokenManager(vault, 10*time.Minute)
			if err != nil {
				t.Fatalf("NewRunTokenManager: %v", err)
			}

			baseBackend := newMockProxyBackend()
			baseBackend.resolved["default"] = &ResolvedModel{
				Alias:         "default",
				UpstreamModel: "mock-gpt",
				Provider: Provider{
					ID:       "00000000-0000-0000-0000-000000000199",
					Slug:     "mock-openai",
					Protocol: ProtocolOpenAI,
					BaseURL:  upstream.URL + "/v1",
					IsLocal:  true,
					Enabled:  true,
				},
				APIKey: "sk-upstream-test",
			}
			backend := &mockPIIProxyBackend{
				mockProxyBackend: baseBackend,
				piiPolicy:        map[string]string{"space-pii": PIIPolicyRedact},
			}

			proxyHandler, err := NewProxyHandler(tokens, backend, WithAllowPrivateLAN(true))
			if err != nil {
				t.Fatalf("NewProxyHandler: %v", err)
			}
			gwServer := httptest.NewServer(proxyHandler)
			defer gwServer.Close()

			runTok, err := tokens.Issue(RunTokenClaims{
				RunID:   "run-pii-cl",
				OrgID:   "org-1",
				SpaceID: "space-pii",
			}, time.Minute)
			if err != nil {
				t.Fatalf("Issue run token: %v", err)
			}

			reqBody, _ := json.Marshal(map[string]any{
				"model":    "default",
				"stream":   tc.stream,
				"messages": []map[string]any{{"role": "user", "content": tc.prompt}},
			})
			httpReq, err := http.NewRequest(http.MethodPost, gwServer.URL+OpenAIGatewayPrefix+"/chat/completions", bytes.NewReader(reqBody))
			if err != nil {
				t.Fatalf("NewRequest: %v", err)
			}
			httpReq.Header.Set("Authorization", "Bearer "+runTok)
			httpReq.Header.Set("Content-Type", "application/json")

			resp, err := gwServer.Client().Do(httpReq)
			if err != nil {
				t.Fatalf("proxy HTTP call failed: %v", err)
			}
			defer resp.Body.Close()

			body, readErr := io.ReadAll(resp.Body)
			if readErr != nil {
				t.Fatalf("reading proxied body failed (Content-Length mismatch?): %v", readErr)
			}
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("status=%d body=%s", resp.StatusCode, string(body))
			}

			// Upstream must NOT have seen raw PII.
			if strings.Contains(upstreamSeenBody, tc.wantEmail) || strings.Contains(upstreamSeenBody, tc.wantPhone) {
				t.Fatalf("upstream saw unredacted PII: %s", upstreamSeenBody)
			}
			// Downstream client must receive fully restored PII without truncation or EOF.
			got := string(body)
			if !strings.Contains(got, tc.wantEmail) || !strings.Contains(got, tc.wantPhone) {
				t.Fatalf("downstream response missing restored PII: got=%s", got)
			}
		})
	}
}
