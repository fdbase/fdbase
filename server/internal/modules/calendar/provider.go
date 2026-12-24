package calendar

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/platform/netsec"
)

// ProviderCaps advertises capabilities of a calendar provider adapter.
type ProviderCaps struct {
	DeltaSync bool `json:"delta_sync"`
	PushWatch bool `json:"push_watch"`
	RRule     bool `json:"rrule"`
	FreeBusy  bool `json:"freebusy"`
	Writable  bool `json:"writable"`
}

// ProviderAdapter is the extensible abstraction for local and external calendar providers
// (Phase 1: local + SSRF-safe read-only ICS feed; Phase 2: CalDAV / Google / Microsoft / Feishu).
type ProviderAdapter interface {
	ProviderID() string
	Capabilities() ProviderCaps
}

// LocalProvider is the first-party PostgreSQL 17 backed calendar provider.
type LocalProvider struct{}

func (LocalProvider) ProviderID() string { return ProviderLocal }
func (LocalProvider) Capabilities() ProviderCaps {
	return ProviderCaps{
		DeltaSync: false,
		PushWatch: false,
		RRule:     true,
		FreeBusy:  true,
		Writable:  true,
	}
}

// ICSFeedProvider fetches read-only external .ics subscription feeds with full SSRF hardening.
type ICSFeedProvider struct {
	Policy  netsec.Policy
	Timeout time.Duration
}

func (ICSFeedProvider) ProviderID() string { return ProviderICS }
func (ICSFeedProvider) Capabilities() ProviderCaps {
	return ProviderCaps{
		DeltaSync: false,
		PushWatch: false,
		RRule:     true,
		FreeBusy:  true,
		Writable:  false,
	}
}

// ValidateICSFeedURL validates that rawURL is an HTTP(S) URL permitted by netsec.Policy.
func ValidateICSFeedURL(rawURL string, policy netsec.Policy) (*url.URL, error) {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil || u.Scheme == "" || u.Host == "" {
		return nil, fmt.Errorf("%w: invalid feed_url", ErrUnsafeFeedURL)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return nil, fmt.Errorf("%w: feed_url scheme %q not allowed (http/https only)", ErrUnsafeFeedURL, u.Scheme)
	}
	if netsec.IsBlockedMetadataHost(u.Hostname()) {
		return nil, fmt.Errorf("%w: metadata host is blocked", ErrUnsafeFeedURL)
	}
	if _, err := policy.ValidateURL(rawURL); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrUnsafeFeedURL, err)
	}
	return u, nil
}

// FetchFeed retrieves an external .ics feed using netsec.NewSafeHTTPClient (DNS rebinding + SSRF safe)
// and enforces MaxICSPayloadBytes.
func (p ICSFeedProvider) FetchFeed(ctx context.Context, rawURL string) (string, error) {
	u, err := ValidateICSFeedURL(rawURL, p.Policy)
	if err != nil {
		return "", err
	}
	timeout := p.Timeout
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	client := netsec.NewSafeHTTPClient(p.Policy, timeout)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return "", fmt.Errorf("%w: %v", ErrUnsafeFeedURL, err)
	}
	req.Header.Set("Accept", "text/calendar, text/plain;q=0.9")
	req.Header.Set("User-Agent", "FDBase-Calendar/1.0")

	resp, err := client.Do(req)
	if err != nil {
		return "", fmt.Errorf("fetch ICS feed failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", fmt.Errorf("fetch ICS feed HTTP %d", resp.StatusCode)
	}
	limited := io.LimitReader(resp.Body, MaxICSPayloadBytes+1)
	body, err := io.ReadAll(limited)
	if err != nil {
		return "", fmt.Errorf("read ICS feed body: %w", err)
	}
	if len(body) > MaxICSPayloadBytes {
		return "", fmt.Errorf("%w: ICS feed exceeds %d bytes", ErrPayloadTooLarge, MaxICSPayloadBytes)
	}
	return string(body), nil
}
