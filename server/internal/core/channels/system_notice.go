package channels

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

// SystemNotice describes a structured system update, security advisory, or lifecycle notice
// pushed through FDBase's 10 official channels (3 builtins + 7 Tier-C Reverse WS plugins).
type SystemNotice struct {
	// NoticeKey uniquely identifies this notice for deduplication (e.g. "update:0.5.0:info").
	// If empty, derived automatically from Kind + TargetVersion + Severity.
	NoticeKey      string   `json:"notice_key,omitempty"`
	Kind           string   `json:"kind"` // update_available | security_advisory | version_yanked | upgrade_completed | upgrade_rolled_back
	Severity       string   `json:"severity,omitempty"`
	Title          string   `json:"title"`
	Summary        string   `json:"summary"`
	CurrentVersion string   `json:"current_version,omitempty"`
	TargetVersion  string   `json:"target_version,omitempty"`
	DeployMode     string   `json:"deploy_mode,omitempty"`
	MigrationRisk  string   `json:"migration_risk,omitempty"`
	Highlights     []string `json:"highlights,omitempty"`
	CVEIDs         []string `json:"cve_ids,omitempty"`
	ActionURL      string   `json:"action_url,omitempty"`
	// Force bypasses in-memory deduplication for this NoticeKey.
	Force bool `json:"force,omitempty"`
}

// EffectiveNoticeKey returns the normalized deduplication key for notice.
func (n SystemNotice) EffectiveNoticeKey() string {
	if k := strings.TrimSpace(n.NoticeKey); k != "" {
		return k
	}
	return strings.ToLower(fmt.Sprintf("%s:%s:%s:%s",
		strings.TrimSpace(n.Kind),
		strings.TrimSpace(n.TargetVersion),
		strings.TrimSpace(n.Severity),
		strings.Join(n.CVEIDs, ","),
	))
}

// BuildSystemNoticeCard renders a SystemNotice into a valid extsdk.AbstractCardIR compatible
// with all 3 builtin drivers (Feishu/WeCom/Email) and all 7 Tier-C channel plugins via 3-tier degradation.
func (s *Service) BuildSystemNoticeCard(notice SystemNotice) (*extsdk.AbstractCardIR, error) {
	title := strings.TrimSpace(notice.Title)
	if title == "" {
		return nil, fmt.Errorf("%w: system notice title is required", ErrInvalidInput)
	}
	summary := strings.TrimSpace(notice.Summary)
	if summary == "" {
		summary = title
	}

	fields := make(map[string]string)
	if v := strings.TrimSpace(notice.CurrentVersion); v != "" {
		fields["Current Version"] = v
	}
	if v := strings.TrimSpace(notice.TargetVersion); v != "" {
		fields["Target Version"] = v
	}
	if v := strings.TrimSpace(notice.DeployMode); v != "" {
		fields["Deploy Mode"] = v
	}
	if v := strings.TrimSpace(notice.MigrationRisk); v != "" {
		fields["Migration Risk"] = v
	}
	if v := strings.TrimSpace(notice.Severity); v != "" {
		fields["Severity"] = strings.ToUpper(v)
	}
	if len(notice.CVEIDs) > 0 {
		fields["Advisories"] = strings.Join(notice.CVEIDs, ", ")
	}

	sections := make([]extsdk.CardSection, 0, 2)
	if len(fields) > 0 {
		sections = append(sections, extsdk.CardSection{
			Heading: "Release Details",
			Fields:  fields,
		})
	}
	if len(notice.Highlights) > 0 {
		var md strings.Builder
		for _, h := range notice.Highlights {
			if trimmed := strings.TrimSpace(h); trimmed != "" {
				md.WriteString("- ")
				md.WriteString(trimmed)
				md.WriteByte('\n')
			}
		}
		if md.Len() > 0 {
			sections = append(sections, extsdk.CardSection{
				Heading:  "Highlights",
				Markdown: strings.TrimSpace(md.String()),
			})
		}
	}

	fallbackURL := strings.TrimSpace(notice.ActionURL)
	if fallbackURL == "" && s != nil && s.publicBaseURL != "" {
		fallbackURL = s.publicBaseURL + "/settings?tab=system-update"
	}

	var fb strings.Builder
	fb.WriteString(title)
	if summary != title {
		fb.WriteString("\n")
		fb.WriteString(summary)
	}
	if notice.CurrentVersion != "" && notice.TargetVersion != "" {
		fmt.Fprintf(&fb, "\nVersion: %s -> %s", notice.CurrentVersion, notice.TargetVersion)
	}
	if len(notice.CVEIDs) > 0 {
		fmt.Fprintf(&fb, "\nCVEs: %s", strings.Join(notice.CVEIDs, ", "))
	}
	if fallbackURL != "" {
		fmt.Fprintf(&fb, "\nDetails: %s", fallbackURL)
	}

	card := &extsdk.AbstractCardIR{
		CardID:       "sysnotice:" + notice.EffectiveNoticeKey(),
		Title:        title,
		Summary:      summary,
		Sections:     sections,
		FallbackText: fb.String(),
		FallbackURL:  fallbackURL,
	}
	if err := card.Validate(); err != nil {
		return nil, err
	}
	return card, nil
}

// BroadcastSystemNoticeCard pushes a structured system update / CVE notice card across all
// registered builtin drivers (Feishu, WeCom, Email) and all connected Mode A Reverse WS channel
// plugins (DingTalk, Discord, Slack, Teams, Telegram, WeChat Clawbot, WhatsApp Cloud) using
// extsdk.AbstractCardIR, with automatic in-memory deduplication by NoticeKey.
// Returns (results, deduplicated, error).
func (s *Service) BroadcastSystemNoticeCard(ctx context.Context, notice SystemNotice) ([]BroadcastResult, bool, error) {
	if s == nil {
		return nil, false, fmt.Errorf("%w: channel service is nil", ErrInvalidInput)
	}
	card, err := s.BuildSystemNoticeCard(notice)
	if err != nil {
		return nil, false, err
	}

	key := notice.EffectiveNoticeKey()
	if !notice.Force && !s.claimSystemNotice(key) {
		return nil, true, nil
	}

	results, err := s.BroadcastApprovalCard(ctx, card)
	if err != nil {
		s.releaseSystemNotice(key)
		return nil, false, err
	}

	// If channels were present and ALL deliveries failed, release dedup key so next check can retry.
	if len(results) > 0 {
		anyOK := false
		for _, r := range results {
			if r.OK {
				anyOK = true
				break
			}
		}
		if !anyOK {
			s.releaseSystemNotice(key)
		}
	}

	s.publishChannelEvent(ctx, "channel.system_notice.broadcast", "system", map[string]any{
		"notice_key": key,
		"kind":       notice.Kind,
		"severity":   notice.Severity,
		"targets":    len(results),
	})
	return results, false, nil
}

// HasSentSystemNotice reports whether noticeKey has already been broadcast.
func (s *Service) HasSentSystemNotice(noticeKey string) bool {
	if s == nil {
		return false
	}
	s.mu.RLock()
	defer s.mu.RUnlock()
	_, ok := s.seenNotices[strings.TrimSpace(noticeKey)]
	return ok
}

// ResetSystemNoticeDedupe clears deduplication state for noticeKey (or all keys if empty).
func (s *Service) ResetSystemNoticeDedupe(noticeKey string) {
	if s == nil {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if strings.TrimSpace(noticeKey) == "" {
		clear(s.seenNotices)
		return
	}
	delete(s.seenNotices, strings.TrimSpace(noticeKey))
}

func (s *Service) claimSystemNotice(key string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.seenNotices == nil {
		s.seenNotices = make(map[string]time.Time)
	}
	if _, exists := s.seenNotices[key]; exists {
		return false
	}
	s.seenNotices[key] = time.Now().UTC()
	return true
}

func (s *Service) releaseSystemNotice(key string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	delete(s.seenNotices, key)
}
