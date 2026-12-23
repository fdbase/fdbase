package channels

import (
	"context"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
)

// SupportBundleSectionFilename is the sanitized channels diagnostic ZIP entry name.
const SupportBundleSectionFilename = "channels_sanitized.json"

// SanitizedChannelEntry describes a secret-free channel metadata record for Day-2 support bundles.
type SanitizedChannelEntry struct {
	ID                string     `json:"id"`
	OrgID             string     `json:"org_id"`
	Kind              string     `json:"kind"`
	Driver            string     `json:"driver"`
	Transport         string     `json:"transport"`
	Slug              string     `json:"slug"`
	Name              string     `json:"name"`
	PluginEndpointURL string     `json:"plugin_endpoint_url,omitempty"`
	RiskLevel         string     `json:"risk_level"`
	Enabled           bool       `json:"enabled"`
	HasCredentials    bool       `json:"has_credentials"`
	HasWebhookSecret  bool       `json:"has_webhook_secret"`
	RiskAckAt         *time.Time `json:"risk_ack_at,omitempty"`
	CreatedAt         time.Time  `json:"created_at"`
	UpdatedAt         time.Time  `json:"updated_at"`
}

// NewSupportBundleSectionProvider returns a coreops.SupportBundleSectionProvider backed by pool
// that exports sanitized im_channels metadata (zero credentials or webhook secrets).
func NewSupportBundleSectionProvider(pool *pgxpool.Pool) coreops.SupportBundleSectionProvider {
	return func(ctx context.Context, orgID string) (any, error) {
		out := make([]SanitizedChannelEntry, 0)
		if pool == nil {
			return out, nil
		}

		var (
			query string
			args  []any
		)
		if strings.TrimSpace(orgID) != "" {
			query = `
				SELECT id::text, org_id::text, kind, driver, transport, slug, name,
				       plugin_endpoint_url, risk_level, enabled,
				       (credentials_enc IS NOT NULL AND credentials_enc <> '') AS has_credentials,
				       (webhook_secret_enc IS NOT NULL AND webhook_secret_enc <> '') AS has_webhook_secret,
				       risk_ack_at, created_at, updated_at
				FROM im_channels
				WHERE org_id = $1::uuid
				ORDER BY created_at DESC
				LIMIT 200
			`
			args = []any{orgID}
		} else {
			query = `
				SELECT id::text, org_id::text, kind, driver, transport, slug, name,
				       plugin_endpoint_url, risk_level, enabled,
				       (credentials_enc IS NOT NULL AND credentials_enc <> '') AS has_credentials,
				       (webhook_secret_enc IS NOT NULL AND webhook_secret_enc <> '') AS has_webhook_secret,
				       risk_ack_at, created_at, updated_at
				FROM im_channels
				ORDER BY created_at DESC
				LIMIT 200
			`
		}

		rows, err := pool.Query(ctx, query, args...)
		if err != nil {
			return out, err
		}
		defer rows.Close()

		for rows.Next() {
			var item SanitizedChannelEntry
			if err := rows.Scan(
				&item.ID, &item.OrgID, &item.Kind, &item.Driver, &item.Transport, &item.Slug, &item.Name,
				&item.PluginEndpointURL, &item.RiskLevel, &item.Enabled,
				&item.HasCredentials, &item.HasWebhookSecret,
				&item.RiskAckAt, &item.CreatedAt, &item.UpdatedAt,
			); err != nil {
				continue
			}
			item.PluginEndpointURL = coreops.RedactSensitiveText(item.PluginEndpointURL)
			out = append(out, item)
		}
		return out, rows.Err()
	}
}
