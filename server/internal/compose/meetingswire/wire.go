package meetingswire

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/modules/kb"
	"github.com/realchendahuang/fdbase/server/internal/modules/meetings"
)

// BuildAudioDeleter returns a meetings.AudioDeleter backed by kb.VFSService
// so burn_24h/burn_7d PurgeExpiredRaw cleanly soft-deletes stored raw audio files without raw SQL.
func BuildAudioDeleter(vfs *kb.VFSService) meetings.AudioDeleter {
	return func(ctx context.Context, spaceID, audioFileID string) error {
		if vfs == nil || strings.TrimSpace(audioFileID) == "" {
			return nil
		}
		return vfs.SoftDeleteFileByID(ctx, spaceID, audioFileID, "system:meetings-retention")
	}
}

// BuildASRResolver builds a dynamic per-organization meetings.ASRResolver backed by the
// organization's Model Gateway providers so meetings can transcribe audio even when FDBASE_ASR_URL is unset.
func BuildASRResolver(gwStore *gateway.Store) meetings.ASRResolver {
	return func(ctx context.Context, orgID string) (meetings.ASRClient, meetings.ASRStatus, error) {
		if gwStore == nil || strings.TrimSpace(orgID) == "" {
			return nil, meetings.ASRStatus{Configured: false, Source: "unconfigured"}, nil
		}

		for _, alias := range []string{"asr", "whisper"} {
			if resolved, err := gwStore.ResolveModel(ctx, orgID, alias); err == nil && resolved != nil && resolved.Provider.Protocol == "openai" && strings.TrimSpace(resolved.Provider.BaseURL) != "" {
				model := strings.TrimSpace(resolved.UpstreamModel)
				if model == "" {
					model = meetings.DefaultASRModel
				}
				client, cErr := meetings.NewOpenAICompatibleASRClient(meetings.ASRConfig{
					BaseURL: resolved.Provider.BaseURL,
					APIKey:  resolved.APIKey,
					Model:   model,
				})
				if cErr == nil {
					return client, meetings.ASRStatus{
						Configured:   true,
						Source:       "gateway",
						Model:        model,
						ProviderName: resolved.Provider.Name,
					}, nil
				}
			}
		}

		providers, err := gwStore.ListProviders(ctx, orgID)
		if err != nil {
			return nil, meetings.ASRStatus{Configured: false, Source: "unconfigured"}, nil
		}
		for _, p := range providers {
			if !p.Enabled || p.Protocol != "openai" || strings.TrimSpace(p.BaseURL) == "" {
				continue
			}
			asrModel := ""
			if p.Capabilities != nil {
				if v, ok := p.Capabilities["asr_model"].(string); ok && strings.TrimSpace(v) != "" {
					asrModel = strings.TrimSpace(v)
				} else if v, ok := p.Capabilities["whisper_model"].(string); ok && strings.TrimSpace(v) != "" {
					asrModel = strings.TrimSpace(v)
				} else if audioFlag, ok := p.Capabilities["audio"].(bool); ok && audioFlag {
					asrModel = meetings.DefaultASRModel
				}
			}
			lowURL := strings.ToLower(strings.TrimSpace(p.BaseURL))
			if asrModel == "" {
				switch {
				case strings.Contains(lowURL, "api.openai.com"):
					asrModel = meetings.DefaultASRModel
				case strings.Contains(lowURL, "api.groq.com"):
					asrModel = "whisper-large-v3-turbo"
				}
			}
			if asrModel == "" {
				continue
			}
			sec, sErr := gwStore.GetProviderDecrypted(ctx, orgID, p.ID)
			if sErr != nil {
				continue
			}
			if sec.APIKey == "" && !p.IsLocal {
				continue
			}
			client, cErr := meetings.NewOpenAICompatibleASRClient(meetings.ASRConfig{
				BaseURL: sec.Provider.BaseURL,
				APIKey:  sec.APIKey,
				Model:   asrModel,
			})
			if cErr != nil {
				continue
			}
			return client, meetings.ASRStatus{
				Configured:   true,
				Source:       "gateway",
				Model:        asrModel,
				ProviderName: sec.Provider.Name,
			}, nil
		}

		return nil, meetings.ASRStatus{Configured: false, Source: "unconfigured"}, nil
	}
}

func clipUTF8Runes(s string, maxRunes int) string {
	if maxRunes <= 0 {
		return ""
	}
	runes := []rune(s)
	if len(runes) <= maxRunes {
		return s
	}
	return string(runes[:maxRunes]) + "\n...[truncated]"
}

// BuildLLMEnhancer builds a meetings.Enhancer backed by the organization's configured
// Gateway LLM provider. Returns (nil, nil) on unconfigured/error so mod-meetings falls back cleanly.
func BuildLLMEnhancer(gwStore *gateway.Store) meetings.Enhancer {
	client := &http.Client{Timeout: 90 * time.Second}
	return meetings.EnhancerFunc(func(ctx context.Context, req meetings.EnhanceRequest) (*meetings.EnhanceOutput, error) {
		if gwStore == nil || strings.TrimSpace(req.Meeting.OrgID) == "" {
			return nil, nil
		}
		resolved, err := gwStore.ResolveModel(ctx, req.Meeting.OrgID, "default")
		if err != nil || resolved == nil || resolved.Provider.BaseURL == "" {
			providers, pErr := gwStore.ListProviders(ctx, req.Meeting.OrgID)
			if pErr != nil {
				return nil, nil
			}
			for _, p := range providers {
				if !p.Enabled || p.Protocol != "openai" || strings.TrimSpace(p.BaseURL) == "" {
					continue
				}
				sec, sErr := gwStore.GetProviderDecrypted(ctx, req.Meeting.OrgID, p.ID)
				if sErr != nil {
					continue
				}
				if sec.APIKey == "" && !p.IsLocal {
					continue
				}
				model := "gpt-4o-mini"
				if sm, ok := p.Capabilities["default_model"].(string); ok && strings.TrimSpace(sm) != "" {
					model = strings.TrimSpace(sm)
				}
				resolved = &gateway.ResolvedModel{
					UpstreamModel: model,
					Provider:      sec.Provider,
					APIKey:        sec.APIKey,
				}
				break
			}
		}
		if resolved == nil || resolved.Provider.Protocol != "openai" || strings.TrimSpace(resolved.Provider.BaseURL) == "" {
			return nil, nil
		}

		tplPrompt := req.BuiltinTemplate.PromptZH
		if tplPrompt == "" {
			tplPrompt = "Produce structured meeting notes with timestamp anchors (<!-- anchor: t=HH:MM:SS -->), chapters, keywords, decisions, risks, and concrete action items."
		}
		if req.Template != nil && strings.TrimSpace(req.Template.PromptTemplate) != "" {
			tplPrompt = tplPrompt + "\nCustom Template:\n" + req.Template.PromptTemplate
		}

		transcript := clipUTF8Runes(req.Meeting.TranscriptMD, 16000)

		var attBuf strings.Builder
		if req.IncludeAttachments && len(req.Attachments) > 0 {
			for _, att := range req.Attachments {
				txt := strings.TrimSpace(att.ExtractedText)
				if txt == "" {
					continue
				}
				fmt.Fprintf(&attBuf, "### Attachment: %s\n%s\n\n", att.Filename, clipUTF8Runes(txt, 3000))
			}
		}

		userPrompt := fmt.Sprintf(
			"Meeting Title: %s\nScene Template Key: %s\n\nTemplate Instructions:\n%s\n\nUser Handwritten Notes (preserve & expand around these):\n%s\n\nReference Attachments:\n%s\n\nTranscript:\n%s\n\n"+
				"Respond ONLY with valid JSON matching: {\"enhanced_md\":\"...\",\"overview\":\"...\",\"key_points\":[\"...\"],\"decisions\":[\"...\"],\"risks\":[\"...\"],\"chapters\":[{\"id\":\"chap_1\",\"title\":\"...\",\"summary\":\"...\",\"start_ms\":0,\"end_ms\":60000}],\"keywords\":[{\"term\":\"...\",\"count\":2}],\"action_items\":[{\"title\":\"...\",\"owner\":\"...\",\"due_date\":\"...\",\"priority\":\"high|medium|low\",\"timestamp\":\"HH:MM:SS\",\"start_ms\":0}]}",
			req.Meeting.Title, req.TemplateKey, tplPrompt, req.Meeting.UserNotesMD, attBuf.String(), transcript,
		)

		payload, _ := json.Marshal(map[string]any{
			"model": resolved.UpstreamModel,
			"messages": []map[string]string{
				{"role": "system", "content": "You are an enterprise AI meeting analyst. Return strict JSON only."},
				{"role": "user", "content": userPrompt},
			},
			"temperature":     0.2,
			"response_format": map[string]string{"type": "json_object"},
		})

		endpoint := strings.TrimRight(resolved.Provider.BaseURL, "/") + "/chat/completions"
		httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(payload))
		if err != nil {
			return nil, nil
		}
		httpReq.Header.Set("Content-Type", "application/json")
		if resolved.APIKey != "" {
			httpReq.Header.Set("Authorization", "Bearer "+resolved.APIKey)
		}

		resp, err := client.Do(httpReq)
		if err != nil {
			return nil, nil
		}
		defer resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return nil, nil
		}

		var chatResp struct {
			Choices []struct {
				Message struct {
					Content string `json:"content"`
				} `json:"message"`
			} `json:"choices"`
		}
		if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&chatResp); err != nil || len(chatResp.Choices) == 0 {
			return nil, nil
		}

		content := strings.TrimSpace(chatResp.Choices[0].Message.Content)
		content = strings.TrimPrefix(content, "```json")
		content = strings.TrimPrefix(content, "```")
		content = strings.TrimSuffix(content, "```")
		content = strings.TrimSpace(content)

		var parsed struct {
			EnhancedMD  string                `json:"enhanced_md"`
			Overview    string                `json:"overview"`
			KeyPoints   []string              `json:"key_points"`
			Decisions   []string              `json:"decisions"`
			Risks       []string              `json:"risks"`
			Chapters    []meetings.Chapter    `json:"chapters"`
			Keywords    []meetings.Keyword    `json:"keywords"`
			ActionItems []meetings.ActionItem `json:"action_items"`
		}
		if err := json.Unmarshal([]byte(content), &parsed); err != nil || strings.TrimSpace(parsed.EnhancedMD) == "" {
			return nil, nil
		}

		return &meetings.EnhanceOutput{
			EnhancedMD: parsed.EnhancedMD,
			Summary: meetings.SummaryData{
				Overview:    parsed.Overview,
				KeyPoints:   parsed.KeyPoints,
				Decisions:   parsed.Decisions,
				Risks:       parsed.Risks,
				TemplateKey: req.TemplateKey,
				EnhancedAt:  time.Now().UTC().Format(time.RFC3339),
			},
			Chapters:    parsed.Chapters,
			Keywords:    parsed.Keywords,
			ActionItems: parsed.ActionItems,
			TemplateKey: req.TemplateKey,
		}, nil
	})
}
