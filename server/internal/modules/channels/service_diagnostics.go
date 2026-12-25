package channels

import (
	"context"
	"encoding/json"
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
		// Official builtin drivers: validate decrypted credentials schema + live supervised health
		if healthMap := s.BuiltinHealth(); len(healthMap) > 0 {
			if h, ok := healthMap[strings.ToLower(ch.Slug)]; ok {
				if h.State == "running" {
					res.OK = true
					res.Connected = true
					res.Status = "running"
					res.Detail = "Builtin driver running"
					res.Checks = append(res.Checks, ChannelDiagnosticCheck{
						Key:    "supervisor",
						OK:     true,
						Detail: "Supervised builtin driver active",
					})
					return recordAndReturn(res)
				}
				if h.State == "tripped" {
					res.OK = false
					res.Status = "tripped"
					res.Detail = firstNonEmpty(h.LastPanic, "Builtin driver circuit breaker tripped")
					res.Checks = append(res.Checks, ChannelDiagnosticCheck{
						Key:    "supervisor",
						OK:     false,
						Detail: res.Detail,
					})
					return recordAndReturn(res)
				}
			}
		}

		raw := sec.CredentialsRaw
		res.Checks = append(res.Checks, ChannelDiagnosticCheck{
			Key:    "credentials",
			OK:     len(raw) > 0,
			Detail: map[bool]string{true: "Encrypted credentials decrypted in memory", false: "No encrypted credentials configured"}[len(raw) > 0],
		})
		if len(raw) == 0 {
			res.OK = false
			res.Status = "missing_credentials"
			res.Detail = "No encrypted credentials configured for this builtin channel"
			return recordAndReturn(res)
		}
		var cfgErr error
		switch ch.Driver {
		case DriverFeishuLarkWS:
			var cfg FeishuConfig
			if err := json.Unmarshal(raw, &cfg); err != nil {
				cfgErr = err
			} else {
				cfgErr = cfg.Validate()
			}
		case DriverWeComOpenWS, DriverWeComApp:
			var cfg WeComConfig
			if err := json.Unmarshal(raw, &cfg); err != nil {
				cfgErr = err
			} else {
				// Backward compatibility if legacy UI stored app_id/app_secret
				if strings.TrimSpace(cfg.CorpID) == "" {
					if v, ok := sec.Credentials["app_id"].(string); ok {
						cfg.CorpID = strings.TrimSpace(v)
					}
				}
				if strings.TrimSpace(cfg.Secret) == "" {
					if v, ok := sec.Credentials["app_secret"].(string); ok {
						cfg.Secret = strings.TrimSpace(v)
					}
				}
				cfgErr = cfg.Validate()
			}
		case DriverEmailIMAPSMTP, DriverEmailOAuth2:
			var cfg EmailConfig
			if err := json.Unmarshal(raw, &cfg); err != nil {
				cfgErr = err
			} else {
				if cfg.Driver == "" {
					cfg.Driver = ch.Driver
				}
				if strings.TrimSpace(cfg.Username) == "" {
					if v, ok := sec.Credentials["app_id"].(string); ok {
						cfg.Username = strings.TrimSpace(v)
					}
				}
				if strings.TrimSpace(cfg.Password) == "" {
					if v, ok := sec.Credentials["app_secret"].(string); ok {
						cfg.Password = strings.TrimSpace(v)
					}
				}
				cfgErr = cfg.Validate()
			}
		}
		res.Checks = append(res.Checks, ChannelDiagnosticCheck{
			Key: "schema",
			OK:  cfgErr == nil,
			Detail: func() string {
				if cfgErr != nil {
					return cfgErr.Error()
				}
				return "Driver configuration schema validated"
			}(),
		})
		if cfgErr != nil {
			res.OK = false
			res.Status = "invalid_config"
			res.Detail = cfgErr.Error()
			return recordAndReturn(res)
		}
		res.OK = true
		res.Status = "ready"
		res.Detail = "Builtin driver credentials validated"
		return recordAndReturn(res)
	}
}

func transportLabel(isBuiltin bool) string {
	if isBuiltin {
		return TransportBuiltin
	}
	return TransportReverseWS
}
