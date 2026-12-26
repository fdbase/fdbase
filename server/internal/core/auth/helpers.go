package auth

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

func nullableEmail(raw string) *string {
	e := strings.ToLower(strings.TrimSpace(raw))
	if e == "" {
		return nil
	}
	return &e
}

func normalizeEmail(raw, username string) string {
	e := strings.ToLower(strings.TrimSpace(raw))
	if e == "" {
		return username + "@fdbase.local"
	}
	return e
}

func parseNullableIP(raw string) *string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil
	}
	if host, _, err := net.SplitHostPort(s); err == nil {
		s = host
	}
	if idx := strings.IndexByte(s, '%'); idx >= 0 {
		s = s[:idx]
	}
	addr, err := netip.ParseAddr(s)
	if err != nil {
		return nil
	}
	canonical := addr.String()
	return &canonical
}

func scanUser(row pgx.Row, u *User) error {
	var rawABAC []byte
	if err := row.Scan(
		&u.ID, &u.OrgID, &u.DepartmentID, &u.Username, &u.Email, &u.DisplayName,
		&u.Role, &u.Locale, &u.Timezone, &u.Status, &u.AuthVersion,
		&u.MustChangePassword, &u.HasPassword, &u.Preferences, &rawABAC,
		&u.MonthlyBudgetCents, &u.CreatedAt, &u.UpdatedAt,
	); err != nil {
		return err
	}
	applyUserABACBytes(u, rawABAC)
	return nil
}

func mapPGError(op string, err error) error {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "23505":
			return fmt.Errorf("%w: %s (%s)", ErrConflict, op, pgErr.ConstraintName)
		case "23503":
			return fmt.Errorf("%w: %s (%s)", ErrNotFound, op, pgErr.ConstraintName)
		case "22P02", "23514":
			return fmt.Errorf("%w: %s (%s)", ErrInvalidInput, op, pgErr.Message)
		}
	}
	return fmt.Errorf("auth: %s: %w", op, err)
}

func sanitizeUsernameCandidate(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '.' || r == '_' || r == '-' {
			b.WriteRune(r)
		} else if r == ' ' {
			b.WriteRune('_')
		}
	}
	out := strings.TrimLeft(b.String(), "._-")
	if len(out) > 24 {
		out = out[:24]
	}
	if len(out) < 2 {
		return ""
	}
	return out
}

func normalizeOIDCSlug(raw string) (string, error) {
	s := strings.ToLower(strings.TrimSpace(raw))
	if !oidcSlugRe.MatchString(s) {
		return "", fmt.Errorf("%w: oidc slug must match ^[a-z0-9][a-z0-9_-]{0,62}$", ErrInvalidInput)
	}
	return s, nil
}

func (s *OIDCService) validateOutboundURL(raw, field string) error {
	if s == nil || s.netsecPolicy == nil {
		return nil
	}
	if _, err := s.netsecPolicy.ValidateURL(strings.TrimSpace(raw)); err != nil {
		return fmt.Errorf("auth/oidc: %s rejected: %w", field, err)
	}
	return nil
}

func normalizeOIDCURL(raw, field string) (string, error) {
	s := strings.TrimSpace(raw)
	u, err := url.Parse(s)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", fmt.Errorf("%w: %s must be a valid http or https URL", ErrInvalidInput, field)
	}
	if u.User != nil {
		return "", fmt.Errorf("%w: %s must not contain userinfo", ErrInvalidInput, field)
	}
	if u.Fragment != "" || strings.Contains(s, "#") {
		return "", fmt.Errorf("%w: %s must not contain fragment", ErrInvalidInput, field)
	}
	return strings.TrimRight(u.String(), "/"), nil
}

func normalizeOIDCScopes(in []string) []string {
	if len(in) == 0 {
		return []string{"openid", "profile", "email"}
	}
	seen := make(map[string]struct{}, len(in)+1)
	out := make([]string, 0, len(in)+1)
	for _, raw := range in {
		for _, tok := range strings.Fields(raw) {
			if tok == "" {
				continue
			}
			if _, ok := seen[tok]; !ok {
				seen[tok] = struct{}{}
				out = append(out, tok)
			}
		}
	}
	if _, hasOpenID := seen["openid"]; !hasOpenID {
		out = append([]string{"openid"}, out...)
	}
	return out
}

func pkceChallengeS256(verifier string) string {
	sum := sha256.Sum256([]byte(verifier))
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

func randomURLToken(numBytes int) (string, error) {
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func randomHexSuffix(numBytes int) (string, error) {
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", buf), nil
}
