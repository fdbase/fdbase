package approvals

import (
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	callbackPrefixApprove = "apv:ok:"
	callbackPrefixReject  = "apv:no:"
	shortIDLength         = 12
)

// ShortApprovalID returns a compact, URL/callback-safe identifier (<= 12 bytes)
// derived from an approval request ID so callback tokens stay strictly <= 32 bytes.
func ShortApprovalID(id string) string {
	cleaned := strings.ReplaceAll(strings.TrimSpace(id), "-", "")
	if len(cleaned) > shortIDLength {
		return cleaned[:shortIDLength]
	}
	return cleaned
}

// ParseCallbackToken decodes a channel callback token produced by BuildAbstractCard.
// Returns decision ("approved" | "rejected"), shortID, and ok.
func ParseCallbackToken(token string) (decision, shortID string, ok bool) {
	token = strings.TrimSpace(token)
	switch {
	case strings.HasPrefix(token, callbackPrefixApprove):
		shortID = strings.TrimPrefix(token, callbackPrefixApprove)
		return DecisionApproved, shortID, shortID != ""
	case strings.HasPrefix(token, callbackPrefixReject):
		shortID = strings.TrimPrefix(token, callbackPrefixReject)
		return DecisionRejected, shortID, shortID != ""
	default:
		return "", "", false
	}
}

// BuildAbstractCard builds a Channel Protocol v1.0 channel-agnostic AbstractCardIR
// for Feishu / WeCom / Telegram / PWA 3-tier degradation with <= 32B callback tokens.
func BuildAbstractCard(req ApprovalRequest, publicBaseURL string) (*extsdk.AbstractCardIR, error) {
	shortID := ShortApprovalID(req.ID)
	if shortID == "" {
		return nil, fmt.Errorf("%w: approval request id is required to build card", ErrInvalidInput)
	}

	ctxMap := parseContextSummaryMap(req.ContextSummary)
	title := extractString(ctxMap, "title", "title_en", "title_zh")
	if title == "" {
		title = defaultCardTitle(req.Kind)
	}
	summary := extractString(ctxMap, "summary", "summary_en", "summary_zh", "reason")
	if summary == "" {
		summary = fmt.Sprintf("Approval request %s (%s) is %s.", shortID, req.Kind, req.Status)
	}

	fields := make(map[string]string)
	keys := make([]string, 0, len(ctxMap))
	for k := range ctxMap {
		switch k {
		case "title", "title_en", "title_zh", "summary", "summary_en", "summary_zh":
			continue
		default:
			keys = append(keys, k)
		}
	}
	sort.Strings(keys)
	for _, k := range keys {
		if formatted := formatFieldValue(ctxMap[k]); formatted != "" {
			fields[k] = formatted
		}
	}
	if req.SpaceSlug != "" {
		if _, exists := fields["space"]; !exists {
			fields["space"] = req.SpaceSlug
		}
	}
	fields["kind"] = req.Kind
	fields["status"] = req.Status

	sections := []extsdk.CardSection{
		{
			Heading:  "Decision Context / 决策上下文",
			Markdown: summary,
			Fields:   fields,
		},
	}

	if req.Status != StatusPending {
		decFields := map[string]string{
			"status": req.Status,
		}
		if req.DecidedBy != "" {
			decFields["decided_by"] = req.DecidedBy
		}
		if req.DecisionNote != "" {
			decFields["note"] = req.DecisionNote
		}
		if req.DecidedAt != nil {
			decFields["decided_at"] = req.DecidedAt.UTC().Format("2006-01-02T15:04:05Z")
		}
		sections = append(sections, extsdk.CardSection{
			Heading: "Outcome / 审批结果",
			Fields:  decFields,
		})
	}

	var actions []extsdk.CardAction
	if req.Status == StatusPending {
		actions = []extsdk.CardAction{
			{
				ID:            "approve",
				Label:         "Approve / 批准",
				Style:         "primary",
				CallbackToken: callbackPrefixApprove + shortID,
			},
			{
				ID:            "reject",
				Label:         "Reject / 驳回",
				Style:         "danger",
				CallbackToken: callbackPrefixReject + shortID,
			},
		}
	}

	fallbackURL := buildFallbackURL(publicBaseURL, req.ID)
	fallbackText := buildFallbackText(title, summary, shortID, req.Status, fallbackURL)

	card := &extsdk.AbstractCardIR{
		CardID:       "apv_" + shortID,
		Title:        title,
		Summary:      summary,
		Sections:     sections,
		Actions:      actions,
		FallbackText: fallbackText,
		FallbackURL:  fallbackURL,
	}
	if err := card.Validate(); err != nil {
		return nil, fmt.Errorf("approvals: validate abstract card: %w", err)
	}
	return card, nil
}

// BuildAbstractCard is a convenience method on Service delegating to BuildAbstractCard.
func (s *Service) BuildAbstractCard(req ApprovalRequest, publicBaseURL string) (*extsdk.AbstractCardIR, error) {
	return BuildAbstractCard(req, publicBaseURL)
}

func defaultCardTitle(kind string) string {
	switch kind {
	case KindToolL3:
		return "Approval Required: High-Risk Action / 高危动作待拍板"
	case KindWorkflowGate:
		return "Approval Required: Workflow Gate / 流程节点待拍板"
	case KindExtractImport:
		return "Review Required: AI Table Import / AI 批量写表待确认"
	case KindDevWorkPublish:
		return "Review Required: App Publish / 应用发布待审核"
	case KindGitWrite:
		return "Approval Required: Git Write / 代码写回待拍板"
	default:
		return "Approval Required / 待我拍板"
	}
}

func buildFallbackURL(publicBaseURL, approvalID string) string {
	base := strings.TrimRight(strings.TrimSpace(publicBaseURL), "/")
	if base == "" {
		return "/approvals/" + approvalID
	}
	return base + "/approvals/" + approvalID
}

func buildFallbackText(title, summary, shortID, status, fallbackURL string) string {
	var b strings.Builder
	b.WriteString(title)
	if summary != "" {
		b.WriteString("\n")
		b.WriteString(summary)
	}
	if status == StatusPending {
		b.WriteString(fmt.Sprintf("\nReply: /approve %s | /reject %s", shortID, shortID))
	} else {
		b.WriteString(fmt.Sprintf("\nStatus: %s", status))
	}
	if fallbackURL != "" {
		b.WriteString("\nOpen: ")
		b.WriteString(fallbackURL)
	}
	return b.String()
}

func parseContextSummaryMap(raw json.RawMessage) map[string]any {
	if len(raw) == 0 {
		return map[string]any{}
	}
	var m map[string]any
	if err := json.Unmarshal(raw, &m); err != nil || m == nil {
		return map[string]any{}
	}
	return m
}

func extractString(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if v, ok := m[k]; ok {
			if s, ok := v.(string); ok {
				if trimmed := strings.TrimSpace(s); trimmed != "" {
					return trimmed
				}
			}
		}
	}
	return ""
}

func formatFieldValue(v any) string {
	switch val := v.(type) {
	case nil:
		return ""
	case string:
		return strings.TrimSpace(val)
	case bool:
		return strconv.FormatBool(val)
	case float64:
		return strconv.FormatFloat(val, 'f', -1, 64)
	case int:
		return strconv.Itoa(val)
	case int64:
		return strconv.FormatInt(val, 10)
	default:
		raw, err := json.Marshal(val)
		if err != nil {
			return ""
		}
		return string(raw)
	}
}
