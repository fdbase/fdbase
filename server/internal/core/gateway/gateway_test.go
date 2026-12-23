package gateway

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
)

func newTestVault(t *testing.T) *platformcrypto.Vault {
	t.Helper()
	v, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		DataDir:    t.TempDir(),
		DisableEnv: true,
	})
	if err != nil {
		t.Fatalf("new test vault: %v", err)
	}
	return v
}

func TestBuiltinPresetsSymmetryAndIsolation(t *testing.T) {
	required := []string{
		"openai", "anthropic", "gemini", "openrouter", "ollama",
		"deepseek", "bailian", "zhipu", "kimi", "doubao", "minimax",
	}

	presets := BuiltinPresets()
	if len(presets) != len(required) {
		t.Fatalf("expected %d builtin presets, got %d", len(required), len(presets))
	}

	seen := make(map[string]ProviderPreset, len(presets))
	for _, p := range presets {
		seen[p.Slug] = p
		if p.Name == "" || p.BaseURL == "" || p.PricingCurrency == "" {
			t.Errorf("preset %q missing required fields: %+v", p.Slug, p)
		}
		if p.Protocol != ProtocolOpenAI && p.Protocol != ProtocolAnthropic {
			t.Errorf("preset %q invalid protocol %q", p.Slug, p.Protocol)
		}
		if len(p.SampleModels) == 0 {
			t.Errorf("preset %q has empty sample_models", p.Slug)
		}
	}

	for _, slug := range required {
		if _, ok := seen[slug]; !ok {
			t.Errorf("missing required preset %q", slug)
		}
	}

	if !seen["ollama"].IsLocal || seen["ollama"].GatewayRewriteProfile != "ollama" {
		t.Errorf("expected ollama to be local with ollama rewrite profile: %+v", seen["ollama"])
	}
	if seen["deepseek"].GatewayRewriteProfile != "deepseek" || seen["deepseek"].PricingCurrency != "CNY" {
		t.Errorf("unexpected deepseek preset: %+v", seen["deepseek"])
	}
	if seen["bailian"].GatewayRewriteProfile != "qwen" || seen["zhipu"].GatewayRewriteProfile != "zai" || seen["kimi"].GatewayRewriteProfile != "kimi" {
		t.Errorf("unexpected domestic rewrite profiles: bailian=%q zhipu=%q kimi=%q",
			seen["bailian"].GatewayRewriteProfile, seen["zhipu"].GatewayRewriteProfile, seen["kimi"].GatewayRewriteProfile)
	}
	if seen["minimax"].Protocol != ProtocolAnthropic {
		t.Errorf("expected minimax to default to anthropic protocol, got %q", seen["minimax"].Protocol)
	}

	// Ensure BuiltinPresets returns a defensive copy.
	presets[0].SampleModels[0] = "mutated"
	again, ok := LookupPreset(presets[0].Slug)
	if !ok || again.SampleModels[0] == "mutated" {
		t.Fatalf("BuiltinPresets did not return a defensive copy")
	}
}

func TestRunTokenIssueVerifyRevokeAndRotation(t *testing.T) {
	key1 := bytes.Repeat([]byte{0x11}, 32)
	key2 := bytes.Repeat([]byte{0x22}, 32)

	v1, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		MasterKey:  string(key1),
		DisableEnv: true,
	})
	if err != nil {
		t.Fatalf("vault1: %v", err)
	}

	mgr, err := NewRunTokenManager(v1, 5*time.Minute)
	if err != nil {
		t.Fatalf("NewRunTokenManager: %v", err)
	}

	now := time.Date(2026, 12, 16, 12, 0, 0, 0, time.UTC)
	mgr.SetClock(func() time.Time { return now })

	tok, err := mgr.Issue(RunTokenClaims{
		RunID:          "run-100",
		OrgID:          "org-1",
		UserID:         "user-1",
		SpaceID:        "space-1",
		ConversationID: "conv-1",
		ModelPolicy:    ModelPolicyLocalOnly,
		Scopes:         []string{"gateway:invoke", "space:read"},
	}, 10*time.Minute)
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}

	claims, err := mgr.Verify(tok)
	if err != nil {
		t.Fatalf("Verify valid token: %v", err)
	}
	if claims.RunID != "run-100" || claims.OrgID != "org-1" || claims.UserID != "user-1" || claims.SpaceID != "space-1" || claims.ModelPolicy != ModelPolicyLocalOnly {
		t.Fatalf("unexpected claims: %+v", claims)
	}
	if len(claims.Scopes) != 2 || claims.Scopes[0] != "gateway:invoke" {
		t.Fatalf("unexpected scopes: %+v", claims.Scopes)
	}

	// Tampered token must fail.
	tampered := tok[:len(tok)-1] + "A"
	if tampered == tok {
		tampered = tok[:len(tok)-1] + "B"
	}
	if _, err := mgr.Verify(tampered); !errors.Is(err, ErrRunTokenInvalid) {
		t.Fatalf("expected ErrRunTokenInvalid on tampered token, got %v", err)
	}

	// Key rotation: vault with key2 primary + key1 prev must still verify tok.
	v2, err := platformcrypto.NewVault(platformcrypto.VaultConfig{
		MasterKey:     string(key2),
		MasterKeyPrev: string(key1),
		DisableEnv:    true,
	})
	if err != nil {
		t.Fatalf("vault2: %v", err)
	}
	mgr2, _ := NewRunTokenManager(v2, 5*time.Minute)
	mgr2.SetClock(func() time.Time { return now })
	if _, err := mgr2.Verify(tok); err != nil {
		t.Fatalf("expected token to verify across master key rotation: %v", err)
	}

	// RevokeRun must take effect immediately (<=1ms).
	startRevoke := time.Now()
	mgr.RevokeRun("run-100")
	_, err = mgr.Verify(tok)
	elapsed := time.Since(startRevoke)
	if !errors.Is(err, ErrRunTokenRevoked) {
		t.Fatalf("expected ErrRunTokenRevoked after RevokeRun, got %v", err)
	}
	if elapsed > 10*time.Millisecond {
		t.Fatalf("RevokeRun took unexpectedly long: %v", elapsed)
	}

	// RevokeUser must immediately revoke all existing tokens for that user without impacting others.
	tokUser1, err := mgr.Issue(RunTokenClaims{RunID: "run-101", OrgID: "org-1", UserID: "user-1"}, 10*time.Minute)
	if err != nil {
		t.Fatalf("Issue user1: %v", err)
	}
	tokUser2, err := mgr.Issue(RunTokenClaims{RunID: "run-102", OrgID: "org-1", UserID: "user-2"}, 10*time.Minute)
	if err != nil {
		t.Fatalf("Issue user2: %v", err)
	}
	mgr.RevokeUser("user-1")
	if _, err := mgr.Verify(tokUser1); !errors.Is(err, ErrRunTokenRevoked) {
		t.Fatalf("expected ErrRunTokenRevoked after RevokeUser, got %v", err)
	}
	if _, err := mgr.Verify(tokUser2); err != nil {
		t.Fatalf("user-2 token should remain valid: %v", err)
	}

	// Expiration check.
	now = now.Add(11 * time.Minute)
	if _, err := mgr.Verify(tokUser2); !errors.Is(err, ErrRunTokenExpired) {
		t.Fatalf("expected ErrRunTokenExpired, got %v", err)
	}
}

func TestWriteAndClearTokenFile0600(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "runtime", "token")

	if err := WriteTokenFile(path, "fdrt_v1.abc.def"); err != nil {
		t.Fatalf("WriteTokenFile: %v", err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat token file: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 permissions, got %#o", info.Mode().Perm())
	}
	got, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read token file: %v", err)
	}
	if string(got) != "fdrt_v1.abc.def" {
		t.Fatalf("unexpected token content: %q", string(got))
	}

	// Atomic hot-rotation overwrite.
	if err := WriteTokenFile(path, "fdrt_v1.rotated.sig"); err != nil {
		t.Fatalf("WriteTokenFile rotate: %v", err)
	}
	got, _ = os.ReadFile(path)
	if string(got) != "fdrt_v1.rotated.sig" {
		t.Fatalf("unexpected rotated content: %q", string(got))
	}

	// Idle clear leaves an empty 0600 file.
	if err := ClearTokenFile(path); err != nil {
		t.Fatalf("ClearTokenFile: %v", err)
	}
	info, err = os.Stat(path)
	if err != nil {
		t.Fatalf("stat cleared token file: %v", err)
	}
	if info.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600 after clear, got %#o", info.Mode().Perm())
	}
	got, _ = os.ReadFile(path)
	if len(got) != 0 {
		t.Fatalf("expected empty token file after clear, got %q", string(got))
	}
}

func TestWriteAndClearTokenFileForAgent0640(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "runtime", "tokens", "run-1.token")

	if err := WriteTokenFileForAgent(path, "fdrt_v1.agent.sig", -1); err != nil {
		t.Fatalf("WriteTokenFileForAgent: %v", err)
	}
	dirInfo, err := os.Stat(filepath.Dir(path))
	if err != nil {
		t.Fatalf("stat token dir: %v", err)
	}
	if perm := dirInfo.Mode().Perm(); perm != 0o750 {
		t.Fatalf("token dir perm = %04o, want 0750", perm)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatalf("stat token file: %v", err)
	}
	if perm := info.Mode().Perm(); perm != 0o640 {
		t.Fatalf("agent token file perm = %04o, want 0640 (group-readable by UID 10002, zero world bits)", perm)
	}
	got, err := os.ReadFile(path)
	if err != nil || string(got) != "fdrt_v1.agent.sig" {
		t.Fatalf("read token file: got=%q err=%v", string(got), err)
	}

	if err := ClearTokenFileForAgent(path, -1); err != nil {
		t.Fatalf("ClearTokenFileForAgent: %v", err)
	}
	info, err = os.Stat(path)
	if err != nil || info.Mode().Perm() != 0o640 {
		t.Fatalf("cleared agent token file perm = %04o, want 0640 (err=%v)", info.Mode().Perm(), err)
	}
	got, _ = os.ReadFile(path)
	if len(got) != 0 {
		t.Fatalf("expected empty token file after clear, got %q", string(got))
	}
}

func TestCompatRewriteProfiles(t *testing.T) {
	t.Run("deepseek", func(t *testing.T) {
		in := `{
			"model": "deepseek-reasoner",
			"store": true,
			"max_completion_tokens": 2048,
			"reasoning_effort": "high",
			"messages": [
				{"role": "user", "content": "hi"},
				{"role": "assistant", "content": "thinking...", "reasoning_content": "step 1"},
				{"role": "assistant", "content": null, "reasoning": "step 2", "tool_calls": [{"id": "call_1"}]},
				{"role": "assistant", "content": null, "tool_calls": [{"id": "call_2"}]}
			]
		}`
		out, err := RewriteRequest("deepseek", []byte(in))
		if err != nil {
			t.Fatalf("RewriteRequest deepseek: %v", err)
		}
		var m map[string]any
		if err := json.Unmarshal(out, &m); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if _, ok := m["store"]; ok {
			t.Errorf("store should be stripped")
		}
		if _, ok := m["max_completion_tokens"]; ok {
			t.Errorf("max_completion_tokens should be removed")
		}
		if m["max_tokens"] != float64(2048) {
			t.Errorf("expected max_tokens=2048, got %v", m["max_tokens"])
		}
		if _, ok := m["reasoning_effort"]; ok {
			t.Errorf("reasoning_effort should be stripped for deepseek")
		}
		msgs := m["messages"].([]any)
		if msgs[1].(map[string]any)["reasoning_content"] != "step 1" {
			t.Errorf("assistant reasoning_content should be preserved")
		}
		msg2 := msgs[2].(map[string]any)
		if msg2["reasoning_content"] != "step 2" {
			t.Errorf("assistant reasoning should be normalized to reasoning_content, got %v", msg2["reasoning_content"])
		}
		if _, hasLegacy := msg2["reasoning"]; hasLegacy {
			t.Errorf("legacy reasoning key should be removed")
		}
		msg3 := msgs[3].(map[string]any)
		if _, hasRC := msg3["reasoning_content"]; !hasRC {
			t.Errorf("assistant tool_calls message should have reasoning_content key")
		}
	})

	t.Run("qwen", func(t *testing.T) {
		in := `{
			"model": "qwen3-max",
			"store": true,
			"max_completion_tokens": 1024,
			"reasoning_effort": "medium",
			"messages": [{"role": "user", "content": "hello"}]
		}`
		out, err := RewriteRequest("qwen", []byte(in))
		if err != nil {
			t.Fatalf("RewriteRequest qwen: %v", err)
		}
		var m map[string]any
		_ = json.Unmarshal(out, &m)
		if _, ok := m["store"]; ok {
			t.Errorf("store should be stripped")
		}
		if m["max_tokens"] != float64(1024) {
			t.Errorf("expected max_tokens=1024, got %v", m["max_tokens"])
		}
		if m["enable_thinking"] != true || m["thinking_budget"] != float64(4096) {
			t.Errorf("expected enable_thinking=true & thinking_budget=4096, got %v / %v", m["enable_thinking"], m["thinking_budget"])
		}
		if _, ok := m["reasoning_effort"]; ok {
			t.Errorf("reasoning_effort should be normalized away")
		}

		// Effort "none" disables thinking.
		outOff, err := RewriteRequest("bailian", []byte(`{"model":"qwen3-plus","reasoning_effort":"none"}`))
		if err != nil {
			t.Fatalf("qwen off: %v", err)
		}
		var mOff map[string]any
		_ = json.Unmarshal(outOff, &mOff)
		if mOff["enable_thinking"] != false {
			t.Errorf("expected enable_thinking=false, got %v", mOff["enable_thinking"])
		}
	})

	t.Run("zai", func(t *testing.T) {
		in := `{
			"model": "glm-5",
			"store": true,
			"stream": true,
			"max_completion_tokens": 4096,
			"reasoning_effort": "high",
			"tools": [{"type": "function", "function": {"name": "search"}}]
		}`
		out, err := RewriteRequest("zai", []byte(in))
		if err != nil {
			t.Fatalf("RewriteRequest zai: %v", err)
		}
		var m map[string]any
		_ = json.Unmarshal(out, &m)
		if _, ok := m["store"]; ok {
			t.Errorf("store should be stripped")
		}
		if m["max_tokens"] != float64(4096) {
			t.Errorf("expected max_tokens=4096, got %v", m["max_tokens"])
		}
		thinking, ok := m["thinking"].(map[string]any)
		if !ok || thinking["type"] != "enabled" {
			t.Errorf("expected thinking.type=enabled, got %v", m["thinking"])
		}
		if m["tool_stream"] != true {
			t.Errorf("expected tool_stream=true for streaming tools, got %v", m["tool_stream"])
		}
	})

	t.Run("kimi", func(t *testing.T) {
		in := `{
			"model": "kimi-k2.5",
			"store": true,
			"max_completion_tokens": 8192,
			"tools": [
				{"type": "function", "strict": true, "function": {"name": "calc", "strict": true, "parameters": {}}}
			],
			"response_format": {
				"type": "json_schema",
				"json_schema": {"name": "out", "strict": true, "schema": {}}
			},
			"messages": [
				{"role": "assistant", "content": "ok", "reasoning_content": "chain"}
			]
		}`
		out, err := RewriteRequest("kimi", []byte(in))
		if err != nil {
			t.Fatalf("RewriteRequest kimi: %v", err)
		}
		var m map[string]any
		_ = json.Unmarshal(out, &m)
		if _, ok := m["store"]; ok {
			t.Errorf("store should be stripped")
		}
		if m["max_tokens"] != float64(8192) {
			t.Errorf("expected max_tokens=8192, got %v", m["max_tokens"])
		}
		tool := m["tools"].([]any)[0].(map[string]any)
		if _, ok := tool["strict"]; ok {
			t.Errorf("tool.strict should be removed")
		}
		fn := tool["function"].(map[string]any)
		if _, ok := fn["strict"]; ok {
			t.Errorf("tool.function.strict should be removed for kimi")
		}
		js := m["response_format"].(map[string]any)["json_schema"].(map[string]any)
		if _, ok := js["strict"]; ok {
			t.Errorf("response_format.json_schema.strict should be removed for kimi")
		}
		msg0 := m["messages"].([]any)[0].(map[string]any)
		if msg0["reasoning_content"] != "chain" {
			t.Errorf("assistant reasoning_content should be preserved for kimi")
		}
	})

	t.Run("ollama", func(t *testing.T) {
		in := `{"model":"qwen3:32b","store":true,"stream":true,"max_completion_tokens":512}`
		out, err := RewriteRequest("ollama", []byte(in))
		if err != nil {
			t.Fatalf("RewriteRequest ollama: %v", err)
		}
		var m map[string]any
		_ = json.Unmarshal(out, &m)
		if _, ok := m["store"]; ok {
			t.Errorf("store should be stripped")
		}
		if m["max_tokens"] != float64(512) {
			t.Errorf("expected max_tokens=512, got %v", m["max_tokens"])
		}
		so, ok := m["stream_options"].(map[string]any)
		if !ok || so["include_usage"] != true {
			t.Errorf("expected stream_options.include_usage=true, got %v", m["stream_options"])
		}

		// Non-streaming ollama strips stream_options.
		outNoStream, err := RewriteRequest("ollama", []byte(`{"model":"qwen3:32b","stream":false,"stream_options":{"include_usage":true}}`))
		if err != nil {
			t.Fatalf("ollama non-stream: %v", err)
		}
		var mNS map[string]any
		_ = json.Unmarshal(outNoStream, &mNS)
		if _, ok := mNS["stream_options"]; ok {
			t.Errorf("stream_options should be stripped when stream=false")
		}

		// Explicit disable via RewriteOptions.
		disable := false
		outOpt, err := RewriteRequestWithOptions("ollama", []byte(`{"model":"qwen3:32b","stream":true,"stream_options":{"include_usage":true}}`), RewriteOptions{
			OllamaIncludeUsage: &disable,
		})
		if err != nil {
			t.Fatalf("ollama opt: %v", err)
		}
		var mOpt map[string]any
		_ = json.Unmarshal(outOpt, &mOpt)
		if mOpt["stream_options"].(map[string]any)["include_usage"] != false {
			t.Errorf("expected include_usage=false when disabled via options")
		}
	})

	t.Run("passthrough and invalid json", func(t *testing.T) {
		raw := []byte(`{"model":"gpt-5.4","store":true}`)
		out, err := RewriteRequest("", raw)
		if err != nil || !bytes.Equal(out, raw) {
			t.Fatalf("expected passthrough unchanged, got %q err=%v", string(out), err)
		}
		if _, err := RewriteRequest("deepseek", []byte(`{invalid`)); err == nil {
			t.Fatalf("expected error on invalid json")
		}
	})
}

func TestMaskAPIKeyAndDefaultFXRate(t *testing.T) {
	if got := MaskAPIKey("sk-1234567890abcdef"); got != "sk-***cdef" {
		t.Fatalf("unexpected mask: %q", got)
	}
	if got := MaskAPIKey("sk-ant-api03-secret9999"); got != "sk-***9999" {
		t.Fatalf("unexpected anthropic mask: %q", got)
	}
	if got := MaskAPIKey("rawtoken12345678"); got != "***5678" {
		t.Fatalf("unexpected generic mask: %q", got)
	}
	if got := MaskAPIKey(""); got != "" {
		t.Fatalf("expected empty mask for empty input, got %q", got)
	}

	if r := DefaultFXRate("USD", "USD"); r != 1.0 {
		t.Fatalf("USD->USD expected 1.0, got %v", r)
	}
	if r := DefaultFXRate("USD", "CNY"); r != 7.25 {
		t.Fatalf("USD->CNY expected 7.25, got %v", r)
	}
	if r := DefaultFXRate("CNY", "USD"); r <= 0.13 || r >= 0.14 {
		t.Fatalf("CNY->USD expected ~0.1379, got %v", r)
	}
}
