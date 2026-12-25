package channels

import (
	"context"
	"fmt"
	"strings"
	"time"
)

// ChannelTestResult summarizes a non-destructive channel connectivity & configuration self-check.
// ChannelDiagnosticCheck reports a granular sub-check item for channel diagnostics UI.
type ChannelDiagnosticCheck struct {
	Key    string `json:"key"`
	OK     bool   `json:"ok"`
	Detail string `json:"detail,omitempty"`
}

// ChannelTestResult reports a non-destructive connectivity / configuration self-check result for a channel.
type ChannelTestResult struct {
	OK        bool                     `json:"ok"`
	Status    string                   `json:"status"`
	Connected bool                     `json:"connected,omitempty"`
	LatencyMS int64                    `json:"latency_ms,omitempty"`
	Detail    string                   `json:"detail,omitempty"`
	Driver    string                   `json:"driver,omitempty"`
	Transport string                   `json:"transport,omitempty"`
	CheckedAt time.Time                `json:"checked_at,omitempty"`
	Checks    []ChannelDiagnosticCheck `json:"checks,omitempty"`
}

// TestChannel validates stored channel configuration, live Reverse WS connectivity, or builtin driver health.
func (s *Service) TestChannel(ctx context.Context, orgID, id string) (ChannelTestResult, error) {
	if s == nil || s.store == nil {
		return ChannelTestResult{}, fmt.Errorf("%w: channels store is not configured", ErrInvalidInput)
	}
	started := time.Now()
	sec, err := s.store.GetSecrets(ctx, orgID, id)
	if err != nil {
		return ChannelTestResult{}, err
	}
	ch := sec.Channel
	res := ChannelTestResult{
		Driver:    ch.Driver,
		Transport: ch.Transport,
		LatencyMS: time.Since(started).Milliseconds(),
		CheckedAt: time.Now().UTC(),
		Checks:    make([]ChannelDiagnosticCheck, 0, 4),
	}
	recordAndReturn := func(r ChannelTestResult) (ChannelTestResult, error) {
		r.LatencyMS = time.Since(started).Milliseconds()
		r.CheckedAt = time.Now().UTC()
		s.store.RecordLastCheck(ch.ID, r)
		return r, nil
	}

	res.Checks = append(res.Checks, ChannelDiagnosticCheck{
		Key:    "enabled",
		OK:     ch.Enabled,
		Detail: map[bool]string{true: "Channel is enabled", false: "Channel is disabled"}[ch.Enabled],
	})
	if !ch.Enabled {
		res.OK = false
		res.Status = "disabled"
		res.Detail = "Channel is currently disabled"
		return recordAndReturn(res)
	}

	switch ch.Transport {
	case TransportReverseWS:
		res.Checks = append(res.Checks, ChannelDiagnosticCheck{
			Key:    "credentials",
			OK:     ch.HasCredentials || ch.HasWebhookSecret,
			Detail: map[bool]string{true: "Encrypted credentials stored", false: "No credentials stored (optional for custom sidecar)"}[ch.HasCredentials || ch.HasWebhookSecret],
		})
		connected := s.hub != nil && s.hub.IsConnected(ch.Slug)
		res.Connected = connected
		res.Checks = append(res.Checks, ChannelDiagnosticCheck{
			Key:    "reverse_ws",
			OK:     connected,
			Detail: map[bool]string{true: "Reverse WS tunnel active", false: fmt.Sprintf("Awaiting sidecar on /api/v1/ext/channels/%s/ws", ch.Slug)}[connected],
		})
		if connected {
			healthCtx, hCancel := context.WithTimeout(ctx, 3*time.Second)
			hRes, hErr := s.hub.CheckHealth(healthCtx, ch.Slug)
			hCancel()
			if hErr != nil {
				res.Checks = append(res.Checks, ChannelDiagnosticCheck{
					Key:    "channel_health",
					OK:     false,
					Detail: fmt.Sprintf("channel.health RPC failed: %v", hErr),
				})
				res.OK = false
				res.Status = "unhealthy"
				res.Detail = fmt.Sprintf("Reverse WS connected, but channel.health failed: %v", hErr)
				return recordAndReturn(res)
			}
			res.Checks = append(res.Checks, ChannelDiagnosticCheck{
				Key:    "channel_health",
				OK:     hRes.OK,
				Detail: fmt.Sprintf("channel.health ok=%v slug=%s version=%s", hRes.OK, firstNonEmpty(hRes.Slug, ch.Slug), hRes.Version),
			})
			res.OK = hRes.OK
			if hRes.OK {
				res.Status = "connected"
				res.Detail = "Reverse WebSocket sidecar connected and healthy"
			} else {
				res.Status = "unhealthy"
				res.Detail = "Reverse WebSocket sidecar reported unhealthy"
			}
		} else {
			res.OK = false
			res.Status = "waiting_connection"
			res.Detail = fmt.Sprintf("Waiting for sidecar Reverse WS connection on /api/v1/ext/channels/%s/ws", ch.Slug)
		}
		return recordAndReturn(res)

	case TransportWebhook:
		urlValid := true
		urlDetail := "Endpoint URL syntax & SSRF policy valid"
		if endpoint := strings.TrimSpace(ch.PluginEndpointURL); endpoint != "" {
			if _, vErr := s.currentOutboundPolicy().ValidateURL(endpoint); vErr != nil {
				urlValid = false
				urlDetail = vErr.Error()
			}
		}
		res.Checks = append(res.Checks, ChannelDiagnosticCheck{
			Key:    "endpoint_url",
			OK:     urlValid,
			Detail: urlDetail,
		})
		if !urlValid {
			res.OK = false
			res.Status = "invalid_config"
			res.Detail = urlDetail
			return recordAndReturn(res)
		}
		res.Checks = append(res.Checks, ChannelDiagnosticCheck{
			Key:    "webhook_hmac",
			OK:     ch.HasWebhookSecret,
			Detail: map[bool]string{true: "HMAC signing secret configured", false: "Missing HMAC webhook_secret"}[ch.HasWebhookSecret],
		})
		if !ch.HasWebhookSecret {
			res.OK = false
			res.Status = "missing_secret"
			res.Detail = "HMAC webhook_secret is required to verify inbound events"
			return recordAndReturn(res)
		}
		res.OK = true
		res.Status = "ready"
		res.Detail = "Webhook endpoint & HMAC verification configured"
		return recordAndReturn(res)

	default:
		// Legacy in-process builtin channels (Feishu/WeCom/Email) were extracted to external
		// fdbase/plugins/channel-* Reverse WS sidecars per ADR-0006 & DECISIONS #24.
		raw := sec.CredentialsRaw
		res.Checks = append(res.Checks, ChannelDiagnosticCheck{
			Key:    "credentials",
			OK:     len(raw) > 0,
			Detail: map[bool]string{true: "Encrypted credentials stored in im_channels", false: "No encrypted credentials configured"}[len(raw) > 0],
		})
		res.Checks = append(res.Checks, ChannelDiagnosticCheck{
			Key:    "transport",
			OK:     false,
			Detail: fmt.Sprintf("In-process builtin driver %q was moved to external fdbase/plugins/channel-* (switch transport to reverse_ws or webhook)", ch.Driver),
		})
		res.OK = false
		res.Status = "migrated_to_plugin"
		res.Detail = fmt.Sprintf("Builtin driver %q is now provided by external fdbase/plugins/channel-* over reverse_ws or webhook", ch.Driver)
		return recordAndReturn(res)
	}
}
