package gateway

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestProbeProvider_OpenAIModelsAndAuthFailure(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/models" {
			http.NotFound(w, r)
			return
		}
		if r.Header.Get("Authorization") != "Bearer sk-valid" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusUnauthorized)
			fmt.Fprint(w, `{"error":{"message":"Incorrect API key provided"}}`)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"data":[{"id":"gpt-5.4"},{"id":"gpt-4.1-mini"},{"id":"text-embedding-3-small"}]}`)
	}))
	defer srv.Close()

	// Use IsLocal: true so httptest 127.0.0.1 passes SSRF check during local unit test.
	okRes := ProbeProvider(context.Background(), &ProviderSecret{
		Provider: Provider{
			Slug:     "openai-test",
			Protocol: ProtocolOpenAI,
			BaseURL:  srv.URL + "/v1",
			IsLocal:  true,
		},
		APIKey: "sk-valid",
	}, nil)
	if !okRes.OK || okRes.StatusCode != 200 || len(okRes.ModelsSample) != 3 {
		t.Fatalf("expected OK with 3 models, got %+v", okRes)
	}
	if okRes.ModelsSample[0] != "gpt-5.4" {
		t.Fatalf("unexpected model sample: %+v", okRes.ModelsSample)
	}

	failRes := ProbeProvider(context.Background(), &ProviderSecret{
		Provider: Provider{
			Slug:     "openai-test",
			Protocol: ProtocolOpenAI,
			BaseURL:  srv.URL + "/v1",
			IsLocal:  true,
		},
		APIKey: "sk-wrong",
	}, nil)
	if failRes.OK || failRes.StatusCode != 401 || !strings.Contains(failRes.Message, "Incorrect API key") {
		t.Fatalf("expected 401 auth failure, got %+v", failRes)
	}
}

func TestProbeProvider_AnthropicModelsAnd404Fallback(t *testing.T) {
	t.Run("models endpoint", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/v1/models" {
				http.NotFound(w, r)
				return
			}
			if r.Header.Get("x-api-key") != "sk-ant-ok" || r.Header.Get("anthropic-version") == "" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprint(w, `{"data":[{"id":"claude-sonnet-4-6"},{"id":"claude-opus-4-6"}]}`)
		}))
		defer srv.Close()

		res := ProbeProvider(context.Background(), &ProviderSecret{
			Provider: Provider{
				Slug:     "anthropic",
				Protocol: ProtocolAnthropic,
				BaseURL:  srv.URL,
				IsLocal:  true,
			},
			APIKey: "sk-ant-ok",
		}, nil)
		if !res.OK || res.StatusCode != 200 || len(res.ModelsSample) != 2 {
			t.Fatalf("expected anthropic OK, got %+v", res)
		}
	})

	t.Run("404 models fallback to messages reachability", func(t *testing.T) {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/v1/models" {
				http.NotFound(w, r)
				return
			}
			if r.URL.Path == "/v1/messages" && r.Method == http.MethodPost {
				if r.Header.Get("x-api-key") != "sk-mm-ok" {
					w.WriteHeader(http.StatusUnauthorized)
					fmt.Fprint(w, `{"error":{"type":"authentication_error","message":"invalid x-api-key"}}`)
					return
				}
				w.WriteHeader(http.StatusBadRequest)
				fmt.Fprint(w, `{"error":{"type":"invalid_request_error","message":"model __fdbase_probe__ not found"}}`)
				return
			}
			http.NotFound(w, r)
		}))
		defer srv.Close()

		res := ProbeProvider(context.Background(), &ProviderSecret{
			Provider: Provider{
				Slug:     "minimax",
				Protocol: ProtocolAnthropic,
				BaseURL:  srv.URL,
				IsLocal:  true,
			},
			APIKey: "sk-mm-ok",
		}, nil)
		if !res.OK {
			t.Fatalf("expected reachable anthropic fallback OK=true, got %+v", res)
		}

		bad := ProbeProvider(context.Background(), &ProviderSecret{
			Provider: Provider{
				Slug:     "minimax",
				Protocol: ProtocolAnthropic,
				BaseURL:  srv.URL,
				IsLocal:  true,
			},
			APIKey: "sk-mm-bad",
		}, nil)
		if bad.OK || bad.StatusCode != 401 {
			t.Fatalf("expected auth error on bad key, got %+v", bad)
		}
	})
}

func TestProbeProvider_OllamaTags(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/tags" {
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprint(w, `{"models":[{"name":"qwen3:32b"},{"name":"bge-m3"}]}`)
			return
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	res := ProbeProvider(context.Background(), &ProviderSecret{
		Provider: Provider{
			Slug:           "ollama",
			ProviderPreset: "ollama",
			Protocol:       ProtocolOpenAI,
			BaseURL:        srv.URL + "/v1",
			IsLocal:        true,
		},
	}, nil)
	if !res.OK || len(res.ModelsSample) != 2 || res.ModelsSample[0] != "qwen3:32b" {
		t.Fatalf("expected ollama tags discovery, got %+v", res)
	}
}

func TestProbeProvider_SSRFGuard(t *testing.T) {
	blockedForRemote := []string{
		"http://127.0.0.1:8080/v1",
		"http://localhost:11434/v1",
		"http://169.254.169.254/latest/meta-data",
		"http://10.0.0.5:8000/v1",
	}
	for _, u := range blockedForRemote {
		res := ProbeProvider(context.Background(), &ProviderSecret{
			Provider: Provider{
				Slug:     "remote-evil",
				Protocol: ProtocolOpenAI,
				BaseURL:  u,
				IsLocal:  false,
			},
		}, nil)
		if res.OK || !strings.Contains(res.Message, "ssrf guard") {
			t.Fatalf("expected SSRF block for remote URL %s, got %+v", u, res)
		}
	}

	// Cloud metadata IP must STILL be blocked even when IsLocal=true.
	metaRes := ProbeProvider(context.Background(), &ProviderSecret{
		Provider: Provider{
			Slug:     "local-meta",
			Protocol: ProtocolOpenAI,
			BaseURL:  "http://169.254.169.254/latest/meta-data",
			IsLocal:  true,
		},
	}, nil)
	if metaRes.OK || !strings.Contains(metaRes.Message, "ssrf guard") {
		t.Fatalf("expected SSRF block for cloud metadata even with IsLocal=true, got %+v", metaRes)
	}
}
