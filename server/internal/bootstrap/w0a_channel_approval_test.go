package bootstrap

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/storage"
)

func openW0ABootstrapPG(t *testing.T) *pgxpool.Pool {
	t.Helper()
	var candidates []string
	for _, key := range []string{"TEST_DATABASE_URL", "FDBASE_DATABASE_URL", "DATABASE_URL"} {
		if v := strings.TrimSpace(os.Getenv(key)); v != "" {
			candidates = append(candidates, v)
		}
	}
	if len(candidates) == 0 {
		candidates = []string{
			"postgres://fdbase:fdbase_change_me@127.0.0.1:5435/fdbase?sslmode=disable",
			"postgres://fdbox:fdbox_change_me@127.0.0.1:5435/fdbox?sslmode=disable",
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	var adminPool *pgxpool.Pool
	var baseDSN string
	var lastErr error
	for _, cand := range candidates {
		p, err := pgxpool.New(ctx, cand)
		if err != nil {
			lastErr = err
			continue
		}
		if err := p.Ping(ctx); err != nil {
			lastErr = err
			p.Close()
			continue
		}
		adminPool = p
		baseDSN = cand
		break
	}
	if adminPool == nil {
		t.Skipf("PG17 unreachable: %v", lastErr)
	}

	var rnd [6]byte
	_, _ = rand.Read(rnd[:])
	tempDB := "fdbase_w0a_boot_" + hex.EncodeToString(rnd[:])
	if _, err := adminPool.Exec(ctx, fmt.Sprintf(`CREATE DATABASE %s`, tempDB)); err != nil {
		adminPool.Close()
		t.Fatalf("create temp db %s: %v", tempDB, err)
	}
	t.Cleanup(func() {
		defer adminPool.Close()
		cCtx, cCancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cCancel()
		_, _ = adminPool.Exec(cCtx, fmt.Sprintf(`DROP DATABASE IF EXISTS %s WITH (FORCE)`, tempDB))
	})

	u, err := url.Parse(baseDSN)
	if err != nil {
		t.Fatalf("parse dsn: %v", err)
	}
	u.Path = "/" + tempDB
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("connect temp db: %v", err)
	}
	t.Cleanup(pool.Close)

	if err := storage.Migrate(ctx, pool); err != nil {
		t.Fatalf("storage.Migrate: %v", err)
	}
	return pool
}

func TestChannelApprovalAdapter_ShortIDOrgScopeSoDAndApproverRoles(t *testing.T) {
	pool := openW0ABootstrapPG(t)
	ctx := context.Background()

	authSvc := auth.NewService(pool, nil)
	defer func() { _ = authSvc.Close(ctx) }()
	approvalSvc := approvals.NewService(pool, nil)
	approvalSvc.SetBusinessRoleResolver(authSvc.ResolveUsersByBusinessRoles)

	boot, err := authSvc.Bootstrap(ctx, auth.BootstrapInput{
		OrgName:     "W0A Trade Corp",
		Mode:        auth.ModeEnterprise,
		Username:    "corp_owner",
		DisplayName: "Corp Owner",
		Password:    "OwnerStrongPass!1",
	})
	if err != nil {
		t.Fatalf("Bootstrap: %v", err)
	}

	requester, err := authSvc.CreateUser(ctx, boot.User, auth.CreateUserInput{
		OrgID:    boot.Org.ID,
		Username: "sales_rep",
		Email:    "sales_rep@example.com",
		Role:     auth.RoleMember,
		Password: "MemberPass!123",
	})
	if err != nil {
		t.Fatalf("CreateUser requester: %v", err)
	}
	bystander, err := authSvc.CreateUser(ctx, boot.User, auth.CreateUserInput{
		OrgID:    boot.Org.ID,
		Username: "bystander_member",
		Email:    "bystander@example.com",
		Role:     auth.RoleMember,
		Password: "MemberPass!123",
	})
	if err != nil {
		t.Fatalf("CreateUser bystander: %v", err)
	}
	director, err := authSvc.CreateUser(ctx, boot.User, auth.CreateUserInput{
		OrgID:    boot.Org.ID,
		Username: "trade_director",
		Email:    "director@example.com",
		Role:     auth.RoleMember,
		Password: "MemberPass!123",
	})
	if err != nil {
		t.Fatalf("CreateUser director: %v", err)
	}

	roles := []string{"foreign_trade_director"}
	if _, err := authSvc.UpdateUserABAC(ctx, boot.User, director.ID, auth.UpdateUserABACInput{
		BusinessRoles: &roles,
	}); err != nil {
		t.Fatalf("UpdateUserABAC director: %v", err)
	}

	var orgSpaceID string
	if err := pool.QueryRow(ctx, `SELECT id::text FROM spaces WHERE org_id = $1::uuid AND slug = 'org-all'`, boot.Org.ID).Scan(&orgSpaceID); err != nil {
		t.Fatalf("lookup org-all space: %v", err)
	}

	// Custom external approval kind defaults Fail-Closed to RiskHigh and enforces approverRoles.
	created, err := approvalSvc.Create(ctx, approvals.CreateInput{
		OrgID:          boot.Org.ID,
		SpaceID:        orgSpaceID,
		Kind:           "fitout.customs_export",
		RequestedBy:    requester.ID,
		ContextSummary: json.RawMessage(`{"title":"Export Order #88","approverRoles":["foreign_trade_director"]}`),
	})
	if err != nil {
		t.Fatalf("approvalSvc.Create: %v", err)
	}
	if created.RiskLevel != approvals.RiskHigh {
		t.Fatalf("expected custom external approval kind to fail-closed to RiskHigh, got %q", created.RiskLevel)
	}

	adapter := &ChannelApprovalAdapter{
		Approvals: approvalSvc,
		Auth:      authSvc,
		OrgID:     boot.Org.ID,
	}
	compactID := strings.ReplaceAll(created.ID, "-", "")

	// 1. Short ID < 8 chars MUST be rejected.
	if _, err := adapter.DecideByShortID(ctx, compactID[:6], director.Username, approvals.DecisionApproved, "too short"); !errors.Is(err, approvals.ErrInvalidInput) {
		t.Fatalf("expected <8 char short ID to fail with ErrInvalidInput, got %v", err)
	}

	// 2. Cross-org adapter MUST not see or decide this org's request.
	otherOrgAdapter := &ChannelApprovalAdapter{
		Approvals: approvalSvc,
		Auth:      authSvc,
		OrgID:     "00000000-0000-0000-0000-000000000099",
	}
	if _, err := otherOrgAdapter.DecideByShortID(ctx, compactID[:10], director.Username, approvals.DecisionApproved, "cross org"); err == nil {
		t.Fatalf("expected cross-org DecideByShortID to fail")
	}

	// 3. Before space grant, even a Fit-Out business role holder WITHOUT space read access MUST be blocked with auth.ErrForbidden!
	if _, err := adapter.DecideByShortID(ctx, compactID[:10], director.Username, approvals.DecisionApproved, "no space grant"); !errors.Is(err, auth.ErrForbidden) {
		t.Fatalf("expected director without space grant to fail with auth.ErrForbidden, got %v", err)
	}

	// Grant org-wide read access on org-all space so space visibility gate is satisfied.
	if _, err := authSvc.UpsertSpaceGrant(ctx, boot.User, auth.UpsertSpaceGrantInput{
		SpaceID:     orgSpaceID,
		SubjectType: auth.SubjectOrg,
		SubjectID:   boot.Org.ID,
		Permission:  auth.PermRead,
	}); err != nil {
		t.Fatalf("UpsertSpaceGrant: %v", err)
	}

	// 4. Requester holding the business role still CANNOT self-approve RiskHigh request (even via username alias!).
	if _, err := authSvc.UpdateUserABAC(ctx, boot.User, requester.ID, auth.UpdateUserABACInput{
		BusinessRoles: &roles,
	}); err != nil {
		t.Fatalf("UpdateUserABAC requester: %v", err)
	}
	if _, err := adapter.DecideByShortID(ctx, compactID[:10], requester.Username, approvals.DecisionApproved, "self approve via username"); !errors.Is(err, approvals.ErrSelfApprovalForbidden) {
		t.Fatalf("expected SoD self-approval block via canonical UUID resolution, got %v", err)
	}

	// 5. Member without foreign_trade_director business role MUST be rejected with ErrUnauthorizedApprover.
	if _, err := adapter.DecideByShortID(ctx, compactID[:10], bystander.ID, approvals.DecisionApproved, "no biz role"); !errors.Is(err, approvals.ErrUnauthorizedApprover) {
		t.Fatalf("expected bystander without approverRoles to fail with ErrUnauthorizedApprover, got %v", err)
	}

	// 6. Authorized Fit-Out business role holder approves cleanly using 10-char short ID prefix.
	res, err := adapter.DecideByShortID(ctx, compactID[:10], director.Username, approvals.DecisionApproved, "customs cleared")
	if err != nil {
		t.Fatalf("expected foreign_trade_director to approve via DecideByShortID, got %v", err)
	}
	if res.Status != approvals.StatusApproved {
		t.Fatalf("expected approved status, got %+v", res)
	}
}
