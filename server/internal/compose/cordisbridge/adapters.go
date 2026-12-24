package cordisbridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/core/approvals"
	"github.com/realchendahuang/fdbase/server/internal/core/auth"
	coreops "github.com/realchendahuang/fdbase/server/internal/core/ops"
	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	platformcrypto "github.com/realchendahuang/fdbase/server/internal/platform/crypto"
	platformjobs "github.com/realchendahuang/fdbase/server/internal/platform/jobs"
	"github.com/realchendahuang/fdbase/server/internal/storage"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

var (
	ErrKernelUnauthorized = errors.New("kernel: unauthorized")
	ErrKernelForbidden    = errors.New("kernel: forbidden")
)

type prodScopedDB struct{}

func (prodScopedDB) SchemaName() string                    { return "public" }
func (prodScopedDB) IsolationMode() extsdk.PGIsolationMode { return extsdk.IsolationModuleNamespace }

type prodSafeFS struct{ root *os.Root }

func (s prodSafeFS) Open(name string) (fs.File, error)     { return s.root.Open(name) }
func (s prodSafeFS) Stat(name string) (fs.FileInfo, error) { return s.root.Stat(name) }

// ProdKernelFacade bridges Layer 1 microkernel security primitives into Cordis plugin Scopes
// without leaking global *pgxpool.Pool, chi.Router, or raw master keys.
type ProdKernelFacade struct {
	dataDir      string
	store        storage.Store
	auth         *auth.Service
	vault        *platformcrypto.Vault
	audit        *coreops.AuditService
	approvals    *approvals.Service
	defaultOrgID func(context.Context) string
	secMu        sync.RWMutex
	secrets      map[string]string
	rootsMu      sync.Mutex
	roots        map[string]*os.Root
}

var _ extruntime.KernelFacade = (*ProdKernelFacade)(nil)

func NewProdKernelFacade(dataDir string, store storage.Store, authSvc *auth.Service, vault *platformcrypto.Vault, auditSvc *coreops.AuditService, approvalSvc *approvals.Service, defaultOrgID func(context.Context) string) *ProdKernelFacade {
	return &ProdKernelFacade{dataDir: dataDir, store: store, auth: authSvc, vault: vault, audit: auditSvc, approvals: approvalSvc, defaultOrgID: defaultOrgID, secrets: map[string]string{}, roots: map[string]*os.Root{}}
}

func (f *ProdKernelFacade) Close() {
	if f == nil {
		return
	}
	f.rootsMu.Lock()
	defer f.rootsMu.Unlock()
	for k, r := range f.roots {
		if r != nil {
			_ = r.Close()
		}
		delete(f.roots, k)
	}
}

func (f *ProdKernelFacade) resolveOrgID(ctx context.Context) string {
	if p, ok := auth.PrincipalFromContext(ctx); ok && strings.TrimSpace(p.User.OrgID) != "" {
		return p.User.OrgID
	}
	if f.defaultOrgID != nil {
		return strings.TrimSpace(f.defaultOrgID(ctx))
	}
	return ""
}

func (f *ProdKernelFacade) ScopedDB(_ context.Context) (extruntime.ScopedDB, error) {
	return prodScopedDB{}, nil
}

func (f *ProdKernelFacade) Authorize(ctx context.Context, spaceIDOrSlug string, requiredScopes ...string) (extsdk.Principal, error) {
	p, ok := auth.PrincipalFromContext(ctx)
	if !ok {
		return extsdk.Principal{}, ErrKernelUnauthorized
	}
	requiredPerm := "read"
	for _, sc := range requiredScopes {
		if strings.HasSuffix(sc, ":admin") {
			requiredPerm = "admin"
			break
		}
		if strings.HasSuffix(sc, ":write") || strings.HasSuffix(sc, ":delete") {
			requiredPerm = "write"
		}
	}
	var spaceRoles map[string]string
	if spaceIDOrSlug != "" {
		if f.auth == nil {
			return extsdk.Principal{}, ErrKernelForbidden
		}
		spaceID := spaceIDOrSlug
		if f.store != nil {
			if sp, err := f.store.GetSpaceBySlug(ctx, p.User.OrgID, spaceIDOrSlug); err == nil {
				spaceID = sp.ID
			}
		}
		if allowed, err := f.auth.CanAccessSpace(ctx, p.User, spaceID, requiredPerm); err != nil {
			return extsdk.Principal{}, fmt.Errorf("%w: %v", ErrKernelForbidden, err)
		} else if !allowed {
			return extsdk.Principal{}, fmt.Errorf("%w: user %q lacks %s access to space %q", ErrKernelForbidden, p.User.Username, requiredPerm, spaceIDOrSlug)
		}
		spaceRoles = map[string]string{spaceID: requiredPerm}
	}
	return extsdk.Principal{UserID: p.User.ID, OrgID: p.User.OrgID, Role: p.User.Role, SpaceRoles: spaceRoles}, nil
}

func (f *ProdKernelFacade) Secrets() extsdk.SecretVault    { return f }
func (f *ProdKernelFacade) Audit() extsdk.AuditRecorder    { return f }
func (f *ProdKernelFacade) Approvals() extsdk.ApprovalGate { return f }

func (f *ProdKernelFacade) GetSecret(_ context.Context, key string) (string, error) {
	if key = strings.TrimSpace(key); key == "" || f.vault == nil {
		return "", errors.New("kernel: secret vault unavailable or empty key")
	}
	f.secMu.RLock()
	enc, ok := f.secrets[key]
	f.secMu.RUnlock()
	if !ok {
		return "", errors.New("kernel: secret not found")
	}
	plain, err := f.vault.DecryptSecret(enc, []byte("plugin_secret:"+key))
	return string(plain), err
}

func (f *ProdKernelFacade) SetSecret(_ context.Context, key, value string) error {
	if key = strings.TrimSpace(key); key == "" || f.vault == nil {
		return errors.New("kernel: secret vault unavailable or empty key")
	}
	enc, err := f.vault.EncryptSecret([]byte(value), []byte("plugin_secret:"+key))
	if err != nil {
		return err
	}
	f.secMu.Lock()
	f.secrets[key] = enc
	f.secMu.Unlock()
	return nil
}

func (f *ProdKernelFacade) DeleteSecret(_ context.Context, key string) error {
	f.secMu.Lock()
	delete(f.secrets, strings.TrimSpace(key))
	f.secMu.Unlock()
	return nil
}

func (f *ProdKernelFacade) Record(ctx context.Context, entry extsdk.AuditEntry) error {
	if f.audit == nil {
		return errors.New("kernel: audit service unavailable")
	}
	actorType, actorID := "system", strings.TrimSpace(entry.ActorID)
	if actorID != "" {
		actorType = "user"
	} else if slug := strings.TrimSpace(entry.PluginSlug); slug != "" {
		actorType, actorID = "plugin", slug
	}
	detail := make(map[string]any, len(entry.Metadata)+2)
	for k, v := range entry.Metadata {
		detail[k] = v
	}
	if out := strings.TrimSpace(entry.Outcome); out != "" {
		detail["outcome"] = out
	}
	if !entry.OccurredAt.IsZero() {
		detail["occurred_at"] = entry.OccurredAt.UTC().Format(time.RFC3339Nano)
	}
	return f.audit.RecordStrict(ctx, coreops.AuditWriteInput{
		OrgID: f.resolveOrgID(ctx), SpaceID: entry.SpaceID, ActorType: actorType, ActorID: actorID,
		Action: entry.Action, TargetType: entry.PluginSlug, TargetID: entry.SubjectURI, Detail: detail,
	})
}

func (f *ProdKernelFacade) CreateApproval(ctx context.Context, req extsdk.ApprovalRequest) (*extsdk.ApprovalDecision, error) {
	if f.approvals == nil {
		return nil, errors.New("kernel: approvals service unavailable")
	}
	summary := map[string]string{"summary": req.Summary}
	if uri := strings.TrimSpace(req.SubjectURI); uri != "" {
		summary["subject_uri"] = uri
	}
	summaryJSON, _ := json.Marshal(summary)
	apv, err := f.approvals.Create(ctx, approvals.CreateInput{
		OrgID: f.resolveOrgID(ctx), SpaceID: req.SpaceID, Kind: req.Kind, ContextSummary: summaryJSON,
		Payload: req.Payload, RequestedBy: req.ActorID, ActorID: req.ActorID,
	})
	if err != nil {
		return nil, err
	}
	return &extsdk.ApprovalDecision{ApprovalID: apv.ID, Status: apv.Status}, nil
}

func (f *ProdKernelFacade) GetApproval(ctx context.Context, approvalID string) (*extsdk.ApprovalDecision, error) {
	if f.approvals == nil {
		return nil, errors.New("kernel: approvals service unavailable")
	}
	apv, err := f.approvals.Get(ctx, approvalID)
	if err != nil {
		return nil, err
	}
	dec := &extsdk.ApprovalDecision{ApprovalID: apv.ID, Status: apv.Status, DecidedBy: apv.DecidedBy}
	if apv.DecidedAt != nil {
		dec.DecidedAt = *apv.DecidedAt
	}
	return dec, nil
}

func (f *ProdKernelFacade) SpaceRoot(_ context.Context, spaceID string) (extsdk.SafeFS, error) {
	if trimmed := strings.TrimSpace(spaceID); trimmed == "" || trimmed != spaceID || trimmed == "." || strings.ContainsAny(spaceID, "\x00/\\") || strings.Contains(spaceID, "..") {
		return nil, errors.New("kernel: invalid spaceID")
	}
	f.rootsMu.Lock()
	defer f.rootsMu.Unlock()
	if existing := f.roots[spaceID]; existing != nil {
		return prodSafeFS{root: existing}, nil
	}
	dir := filepath.Join(f.dataDir, "spaces", spaceID)
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return nil, err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, err
	}
	f.roots[spaceID] = root
	return prodSafeFS{root: root}, nil
}

// WorkerPoolJobBackend adapts platformjobs.WorkerPool to Cordis extruntime.JobBackend with dynamic unregistration.
type WorkerPoolJobBackend struct {
	pool     *platformjobs.WorkerPool
	mu       sync.RWMutex
	handlers map[string]extsdk.JobHandler
}

var _ extruntime.JobBackend = (*WorkerPoolJobBackend)(nil)

func NewWorkerPoolJobBackend(pool *platformjobs.WorkerPool) *WorkerPoolJobBackend {
	return &WorkerPoolJobBackend{pool: pool, handlers: map[string]extsdk.JobHandler{}}
}

func (b *WorkerPoolJobBackend) RegisterHandler(queue, kind string, fn extsdk.JobHandler) error {
	if b == nil || b.pool == nil || fn == nil {
		return errors.New("kernel: job worker pool and handler are required")
	}
	key := queue + "\x00" + kind
	b.mu.Lock()
	b.handlers[key] = fn
	b.mu.Unlock()
	b.pool.Register(queue, kind, func(ctx context.Context, job *platformjobs.Job) error {
		b.mu.RLock()
		h := b.handlers[key]
		b.mu.RUnlock()
		if h == nil {
			return fmt.Errorf("%w: queue=%q kind=%q", extruntime.ErrJobHandlerNotFound, job.Queue, job.Kind)
		}
		return h(ctx, extsdk.JobMessage{ID: job.ID, Queue: job.Queue, Kind: job.Kind, Payload: job.Payload, Attempt: job.Attempt, MaxAttempts: job.MaxAttempts})
	})
	return nil
}

func (b *WorkerPoolJobBackend) UnregisterHandler(queue, kind string) {
	if b == nil {
		return
	}
	b.mu.Lock()
	delete(b.handlers, queue+"\x00"+kind)
	b.mu.Unlock()
}
