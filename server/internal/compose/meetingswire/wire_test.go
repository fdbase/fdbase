package meetingswire

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
	"github.com/realchendahuang/fdbase/server/internal/testkernel"
)

func boolPtr(v bool) *bool { return &v }

func TestBuildAudioDeleter_NilAndEmpty(t *testing.T) {
	deleter := BuildAudioDeleter(nil)
	if err := deleter(context.Background(), "space-1", "file-1"); err != nil {
		t.Fatalf("nil vfs deleter returned error: %v", err)
	}
	if err := deleter(context.Background(), "space-1", "   "); err != nil {
		t.Fatalf("empty audioFileID deleter returned error: %v", err)
	}
}

func TestBuildAudioDeleter_RealVFSSoftDeletePG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	if err := kb.Migrate(ctx, tk.Pool); err != nil {
		t.Fatalf("kb.Migrate: %v", err)
	}
	vfs, err := kb.NewVFSService(kb.VFSConfig{
		DataDir:   tk.DataDir,
		Pool:      tk.Pool,
		EventBus:  tk.EventBus,
		BlobStore: tk.BlobStore,
	})
	if err != nil {
		t.Fatalf("NewVFSService: %v", err)
	}
	t.Cleanup(func() { _ = vfs.Close() })

	sp, err := tk.Store.GetSpaceBySlug(ctx, tk.Org.ID, "org-all")
	if err != nil {
		t.Fatalf("GetSpaceBySlug(org-all): %v", err)
	}
	if _, err := kb.EnsureSpaceRoot(tk.DataDir, sp.Slug, sp.Name, ""); err != nil {
		t.Fatalf("EnsureSpaceRoot: %v", err)
	}
	sf, err := vfs.WriteFile(ctx, sp.Slug, ".meetings/raw-audio.wav", []byte("RIFFmock"), "audio/wav", tk.Owner.User.ID)
	if err != nil {
		t.Fatalf("VFS.WriteFile: %v", err)
	}

	deleter := BuildAudioDeleter(vfs)
	if err := deleter(ctx, sp.ID, sf.ID); err != nil {
		t.Fatalf("BuildAudioDeleter soft-delete failed: %v", err)
	}
}

func TestBuildASRResolver_Unconfigured(t *testing.T) {
	resolver := BuildASRResolver(nil)
	client, status, err := resolver(context.Background(), "org-1")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if client != nil || status.Configured || status.Source != "unconfigured" {
		t.Fatalf("expected unconfigured status, got client=%v status=%+v", client, status)
	}

	client, status, err = resolver(context.Background(), "   ")
	if err != nil || client != nil || status.Configured {
		t.Fatalf("expected unconfigured on empty orgID, got client=%v status=%+v err=%v", client, status, err)
	}
}

func TestBuildASRResolver_GatewayAliasAndProviderHeuristicsPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	tk.GatewayStore.SetNetworkPolicy(gateway.NetworkPolicyConfig{AllowPrivateLAN: true})
	resolver := BuildASRResolver(tk.GatewayStore)

	// 1. No providers configured yet.
	cli, st, err := resolver(ctx, tk.Org.ID)
	if err != nil || cli != nil || st.Configured {
		t.Fatalf("empty org: want unconfigured, got cli=%v st=%+v err=%v", cli, st, err)
	}

	// 2. Register an enabled non-openai provider first so ResolveModel("asr") falls back to anthropic
	// and exercises BuildASRResolver's ListProviders scan & capability/URL heuristics!
	if _, err := tk.GatewayStore.CreateProvider(ctx, gateway.CreateProviderInput{
		OrgID:    tk.Org.ID,
		Slug:     "anthropic-primary",
		Name:     "Anthropic Primary",
		Protocol: "anthropic",
		BaseURL:  "https://api.anthropic.com",
		APIKey:   "sk-ant-test",
		Enabled:  boolPtr(true),
	}); err != nil {
		t.Fatalf("CreateProvider anthropic: %v", err)
	}

	// Non-ASR OpenAI provider without key -> skipped.
	if _, err := tk.GatewayStore.CreateProvider(ctx, gateway.CreateProviderInput{
		OrgID:    tk.Org.ID,
		Slug:     "openai-nokey",
		Name:     "OpenAI NoKey",
		Protocol: "openai",
		BaseURL:  "https://api.openai.com/v1",
		Enabled:  boolPtr(true),
	}); err != nil {
		t.Fatalf("CreateProvider openai-nokey: %v", err)
	}

	// Groq URL heuristic -> whisper-large-v3-turbo.
	groqProv, err := tk.GatewayStore.CreateProvider(ctx, gateway.CreateProviderInput{
		OrgID:    tk.Org.ID,
		Slug:     "groq-audio",
		Name:     "Groq Audio",
		Protocol: "openai",
		BaseURL:  "https://api.groq.com/openai/v1",
		APIKey:   "gsk-test-key",
		Enabled:  boolPtr(true),
	})
	if err != nil {
		t.Fatalf("CreateProvider groq: %v", err)
	}
	cli, st, err = resolver(ctx, tk.Org.ID)
	if err != nil || cli == nil || !st.Configured || st.Model != "whisper-large-v3-turbo" {
		t.Fatalf("groq fallback: want whisper-large-v3-turbo, got cli=%v st=%+v err=%v", cli, st, err)
	}

	// 3. Disable groq, add provider with explicit capabilities.asr_model.
	if _, err := tk.GatewayStore.UpdateProvider(ctx, gateway.UpdateProviderInput{
		OrgID:   tk.Org.ID,
		ID:      groqProv.ID,
		Enabled: boolPtr(false),
	}); err != nil {
		t.Fatalf("disable groq: %v", err)
	}
	capProv, err := tk.GatewayStore.CreateProvider(ctx, gateway.CreateProviderInput{
		OrgID:        tk.Org.ID,
		Slug:         "local-whisper",
		Name:         "Local Whisper",
		Protocol:     "openai",
		BaseURL:      "http://127.0.0.1:9911/v1",
		IsLocal:      boolPtr(true),
		Capabilities: map[string]any{"asr_model": "faster-whisper-v3"},
		Enabled:      boolPtr(true),
	})
	if err != nil {
		t.Fatalf("CreateProvider local-whisper: %v", err)
	}
	cli, st, err = resolver(ctx, tk.Org.ID)
	if err != nil || cli == nil || !st.Configured || st.Model != "faster-whisper-v3" {
		t.Fatalf("capabilities.asr_model: got cli=%v st=%+v err=%v", cli, st, err)
	}

	// 4. Bind explicit "asr" model alias -> alias path takes priority.
	if _, err := tk.GatewayStore.UpsertAlias(ctx, gateway.UpsertAliasInput{
		OrgID:         tk.Org.ID,
		Alias:         "asr",
		ProviderID:    capProv.ID,
		UpstreamModel: "whisper-alias-v1",
	}); err != nil {
		t.Fatalf("UpsertAlias asr: %v", err)
	}
	cli, st, err = resolver(ctx, tk.Org.ID)
	if err != nil || cli == nil || !st.Configured || st.Model != "whisper-alias-v1" || st.Source != "gateway" {
		t.Fatalf("alias resolution: got cli=%v st=%+v err=%v", cli, st, err)
	}
}

func TestBuildLLMEnhancer_NilStoreAndEmptyOrg(t *testing.T) {
	enhancer := BuildLLMEnhancer(nil)
	out, err := enhancer.Enhance(context.Background(), meetings.EnhanceRequest{
		Meeting: meetings.Meeting{OrgID: "org-1", Title: "Weekly Sync"},
	})
	if err != nil || out != nil {
		t.Fatalf("expected (nil, nil) on nil gwStore, got out=%+v err=%v", out, err)
	}

	out, err = enhancer.Enhance(context.Background(), meetings.EnhanceRequest{
		Meeting: meetings.Meeting{OrgID: "  "},
	})
	if err != nil || out != nil {
		t.Fatalf("expected (nil, nil) on blank OrgID, got out=%+v err=%v", out, err)
	}
}

func TestBuildLLMEnhancer_MockGatewaySuccessAndFallbacksPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()
	tk.GatewayStore.SetNetworkPolicy(gateway.NetworkPolicyConfig{AllowPrivateLAN: true})

	var mode string
	mockLLM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/chat/completions" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		switch mode {
		case "http500":
			w.WriteHeader(http.StatusInternalServerError)
			return
		case "bad_json":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{
					{"message": map[string]any{"content": "not valid json"}},
				},
			})
			return
		default:
			inner := "```json\n" + `{
				"enhanced_md": "## Weekly Architecture Sync\n<!-- anchor: t=00:01:20 -->\nAgreed on Layer 3 isolation.",
				"overview": "Finalized Layer 3 schema isolation and overlay merge.",
				"key_points": ["Zero cross-brick SQL", "RFC 7396 merge"],
				"decisions": ["Ship v1.1 fit-out bundle"],
				"risks": ["Cache invalidation"],
				"chapters": [{"id":"chap_1","title":"Overview","summary":"Scope alignment","start_ms":0,"end_ms":60000}],
				"keywords": [{"term":"overlay","count":3}],
				"action_items": [{"title":"Run E2E","owner":"alice","due_date":"2026-12-31","priority":"high","timestamp":"00:01:20","start_ms":80000}]
			}` + "\n```"
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []map[string]any{
					{"message": map[string]any{"content": inner}},
				},
			})
		}
	}))
	defer mockLLM.Close()

	gwClient := gateway.NewClient(tk.GatewayStore, gateway.WithClientAllowPrivateLAN(true))
	enhancer := BuildLLMEnhancer(gwClient)

	// Unconfigured org -> clean (nil, nil) fallback.
	if out, err := enhancer.Enhance(ctx, meetings.EnhanceRequest{
		Meeting: meetings.Meeting{OrgID: tk.Org.ID, Title: "Unconfigured"},
	}); err != nil || out != nil {
		t.Fatalf("unconfigured org: want (nil, nil), got out=%+v err=%v", out, err)
	}

	// Register local OpenAI provider WITHOUT default alias (exercises provider scan fallback!).
	_, err := tk.GatewayStore.CreateProvider(ctx, gateway.CreateProviderInput{
		OrgID:        tk.Org.ID,
		Slug:         "local-llm",
		Name:         "Local Mock LLM",
		Protocol:     "openai",
		BaseURL:      mockLLM.URL + "/v1",
		APIKey:       "sk-local-test",
		IsLocal:      boolPtr(true),
		Capabilities: map[string]any{"default_model": "mock-gpt-4o-mini"},
		Enabled:      boolPtr(true),
	})
	if err != nil {
		t.Fatalf("CreateProvider local-llm: %v", err)
	}

	req := meetings.EnhanceRequest{
		Meeting: meetings.Meeting{
			OrgID:        tk.Org.ID,
			Title:        "Layer 3 Seal Review",
			UserNotesMD:  "Remember to check overlay isolation.",
			TranscriptMD: "Alice: Let's finalize the Layer 3 isolation.",
		},
		TemplateKey:        "arch_review",
		Template:           &meetings.MeetingRule{PromptTemplate: "Highlight architectural decisions."},
		IncludeAttachments: true,
		Attachments: []meetings.Attachment{
			{Filename: "empty.txt", ExtractedText: "   "},
			{Filename: "spec.md", ExtractedText: "Overlay engine uses RFC 7396."},
		},
	}

	mode = "ok"
	out, err := enhancer.Enhance(ctx, req)
	if err != nil || out == nil {
		t.Fatalf("Enhance ok failed: out=%+v err=%v", out, err)
	}
	if !strings.Contains(out.EnhancedMD, "Layer 3 isolation") || out.Summary.Overview == "" || len(out.ActionItems) != 1 || len(out.Chapters) != 1 {
		t.Fatalf("unexpected Enhance output: %+v", out)
	}

	mode = "http500"
	if out500, err := enhancer.Enhance(ctx, req); err != nil || out500 != nil {
		t.Fatalf("Enhance http500: want (nil, nil), got out=%+v err=%v", out500, err)
	}

	mode = "bad_json"
	if outBad, err := enhancer.Enhance(ctx, req); err != nil || outBad != nil {
		t.Fatalf("Enhance bad_json: want (nil, nil), got out=%+v err=%v", outBad, err)
	}
}

func TestClipUTF8Runes(t *testing.T) {
	if got := clipUTF8Runes("hello", 0); got != "" {
		t.Fatalf("maxRunes=0: got %q, want empty", got)
	}
	if got := clipUTF8Runes("你好世界", 10); got != "你好世界" {
		t.Fatalf("within limit: got %q", got)
	}
	got := clipUTF8Runes("你好世界测试文本", 4)
	if !strings.HasPrefix(got, "你好世界") || !strings.Contains(got, "[truncated]") {
		t.Fatalf("unexpected clipped UTF-8 string: %q", got)
	}
}

func TestBuildLLMEnhancer_EnforcesGatewayGovernanceSSRFAndMeteringPG17(t *testing.T) {
	tk := testkernel.NewTestKernel(t)
	ctx := context.Background()

	var upstreamHits atomic.Int32
	mockLLM := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []map[string]any{
				{"message": map[string]any{"content": `{"enhanced_md":"## Governed Notes","overview":"Met governance"}`}},
			},
			"usage": map[string]any{
				"prompt_tokens":     120,
				"completion_tokens": 45,
			},
		})
	}))
	defer mockLLM.Close()

	// 1. Space local_only policy MUST block cloud (is_local=false) provider before hitting upstream.
	spLocal := tk.CreateSpace(t, "local-meetings-sec", "Local Meetings Sec")
	if _, err := tk.Pool.Exec(ctx, `UPDATE spaces SET model_policy = 'local_only' WHERE id = $1::uuid`, spLocal.ID); err != nil {
		t.Fatalf("set space local_only: %v", err)
	}

	cloudProv, err := tk.GatewayStore.CreateProvider(ctx, gateway.CreateProviderInput{
		OrgID:    tk.Org.ID,
		Slug:     "cloud-openai",
		Name:     "Cloud OpenAI",
		Protocol: "openai",
		BaseURL:  "https://api.openai.com/v1",
		APIKey:   "sk-cloud-secret",
		IsLocal:  boolPtr(false),
		Enabled:  boolPtr(true),
	})
	if err != nil {
		t.Fatalf("CreateProvider cloud: %v", err)
	}
	if _, err := tk.GatewayStore.UpsertAlias(ctx, gateway.UpsertAliasInput{
		OrgID:         tk.Org.ID,
		Alias:         "default",
		ProviderID:    cloudProv.ID,
		UpstreamModel: "gpt-4o-mini",
	}); err != nil {
		t.Fatalf("UpsertAlias default: %v", err)
	}

	strictClient := gateway.NewClient(tk.GatewayStore)
	enhancer := BuildLLMEnhancer(strictClient)

	_, err = enhancer.Enhance(ctx, meetings.EnhanceRequest{
		Meeting: meetings.Meeting{
			OrgID:        tk.Org.ID,
			SpaceID:      spLocal.ID,
			Title:        "Confidential Board Sync",
			TranscriptMD: "Confidential transcript.",
		},
	})
	if !errors.Is(err, gateway.ErrLocalOnlyViolation) {
		t.Fatalf("expected gateway.ErrLocalOnlyViolation for cloud provider in local_only space, got %v", err)
	}

	// 2. SSRF guard: cloud (is_local=false) provider pointing to loopback/metadata MUST be blocked by netsec.
	if _, err := tk.Pool.Exec(ctx, `UPDATE model_providers SET base_url = $1 WHERE id = $2::uuid`, mockLLM.URL+"/v1", cloudProv.ID); err != nil {
		t.Fatalf("tamper provider base_url to loopback: %v", err)
	}
	spNormal := tk.CreateSpace(t, "normal-meetings-sec", "Normal Meetings Sec")
	_, err = enhancer.Enhance(ctx, meetings.EnhanceRequest{
		Meeting: meetings.Meeting{
			OrgID:        tk.Org.ID,
			SpaceID:      spNormal.ID,
			Title:        "SSRF Attempt",
			TranscriptMD: "Should never reach loopback.",
		},
	})
	if !errors.Is(err, netsec.ErrSSRFBlocked) && !errors.Is(err, gateway.ErrSSRFBlocked) {
		t.Fatalf("expected SSRF block for non-local provider pointing to loopback, got %v", err)
	}
	if hits := upstreamHits.Load(); hits != 0 {
		t.Fatalf("SSRF bypass: loopback server received %d hits", hits)
	}

	// 3. Governed local provider succeeds AND writes metering record into llm_usage_logs.
	localProv, err := tk.GatewayStore.CreateProvider(ctx, gateway.CreateProviderInput{
		OrgID:    tk.Org.ID,
		Slug:     "local-ollama-meet",
		Name:     "Local Ollama",
		Protocol: "openai",
		BaseURL:  mockLLM.URL + "/v1",
		IsLocal:  boolPtr(true),
		Enabled:  boolPtr(true),
	})
	if err != nil {
		t.Fatalf("CreateProvider local: %v", err)
	}
	if _, err := tk.GatewayStore.UpsertAlias(ctx, gateway.UpsertAliasInput{
		OrgID:         tk.Org.ID,
		Alias:         "default",
		ProviderID:    localProv.ID,
		UpstreamModel: "qwen2.5:14b",
	}); err != nil {
		t.Fatalf("UpsertAlias local default: %v", err)
	}

	out, err := enhancer.Enhance(ctx, meetings.EnhanceRequest{
		Meeting: meetings.Meeting{
			OrgID:        tk.Org.ID,
			SpaceID:      spLocal.ID,
			CreatedBy:    tk.Owner.User.ID,
			Title:        "Local Governed Sync",
			TranscriptMD: "Local transcript.",
		},
	})
	if err != nil || out == nil || !strings.Contains(out.EnhancedMD, "Governed Notes") {
		t.Fatalf("expected governed local enhancement to succeed, got out=%+v err=%v", out, err)
	}

	var usageCount int
	if err := tk.Pool.QueryRow(ctx, `
		SELECT COUNT(*) FROM llm_usage_logs
		WHERE org_id = $1::uuid AND space_id = $2::uuid AND source = 'meetings_enhance'
	`, tk.Org.ID, spLocal.ID).Scan(&usageCount); err != nil {
		t.Fatalf("query llm_usage_logs: %v", err)
	}
	if usageCount != 1 {
		t.Fatalf("expected 1 metered llm_usage_logs row with source='meetings_enhance', got %d", usageCount)
	}
}
