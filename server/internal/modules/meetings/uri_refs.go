package meetings

import (
	"context"
	"fmt"
	"strings"

	extruntime "github.com/realchendahuang/fdbase/server/internal/ext/runtime"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	canonicalFileURIPrefix  = "fdb://files/"
	canonicalTableURIPrefix = "fdb://tables/"
)

// CanonicalFileURI formats a non-empty VFS file UUID into the soft-reference URI `fdb://files/<uuid>`.
func CanonicalFileURI(fileID string) string {
	id := strings.TrimSpace(fileID)
	if id == "" {
		return ""
	}
	return canonicalFileURIPrefix + id
}

// CanonicalTableURI formats a non-empty table UUID into the soft-reference URI `fdb://tables/<uuid>`.
func CanonicalTableURI(tableID string) string {
	id := strings.TrimSpace(tableID)
	if id == "" {
		return ""
	}
	return canonicalTableURIPrefix + id
}

// ToResourceURI converts either a 4-segment `fdb://<space>/<provider>/<kind>/<id>` URI or a
// soft-reference `fdb://files/<uuid>` / `fdb://tables/<uuid>` URI (combined with spaceSlug) into
// a validated extsdk.ResourceURI ready for ResolverRegistry lookup.
func ToResourceURI(spaceSlug, rawURI string) (extsdk.ResourceURI, error) {
	trimmed := strings.TrimSpace(rawURI)
	if trimmed == "" {
		return extsdk.ResourceURI{}, fmt.Errorf("%w: empty resource URI", ErrInvalidInput)
	}
	if parsed, err := extsdk.ParseURI(trimmed); err == nil {
		return parsed, nil
	}

	sp := strings.TrimSpace(spaceSlug)
	if sp == "" {
		sp = "org-all"
	}

	switch {
	case strings.HasPrefix(trimmed, canonicalFileURIPrefix):
		id := strings.TrimSpace(strings.TrimPrefix(trimmed, canonicalFileURIPrefix))
		u := extsdk.ResourceURI{
			Space:      sp,
			Provider:   "vfs",
			Kind:       "file",
			ResourceID: id,
		}
		if err := u.Validate(); err != nil {
			return extsdk.ResourceURI{}, fmt.Errorf("%w: %v", ErrInvalidInput, err)
		}
		return u, nil
	case strings.HasPrefix(trimmed, canonicalTableURIPrefix):
		id := strings.TrimSpace(strings.TrimPrefix(trimmed, canonicalTableURIPrefix))
		u := extsdk.ResourceURI{
			Space:      sp,
			Provider:   "tables",
			Kind:       "table",
			ResourceID: id,
		}
		if err := u.Validate(); err != nil {
			return extsdk.ResourceURI{}, fmt.Errorf("%w: %v", ErrInvalidInput, err)
		}
		return u, nil
	default:
		return extsdk.ResourceURI{}, fmt.Errorf("%w: unsupported resource URI %q", ErrInvalidInput, rawURI)
	}
}

// WithResolverRegistry attaches a Cordis ResolverRegistry for soft cross-module fdb:// resource lookups.
func WithResolverRegistry(reg *extruntime.ResolverRegistry) ServiceOption {
	return func(s *Service) {
		s.resolvers = reg
	}
}

// SetResolverRegistry attaches (or detaches when nil) the Cordis ResolverRegistry on Service.
func (s *Service) SetResolverRegistry(reg *extruntime.ResolverRegistry) {
	if s == nil {
		return
	}
	s.mu.Lock()
	s.resolvers = reg
	s.mu.Unlock()
}

func (s *Service) resolveResolverRegistry() *extruntime.ResolverRegistry {
	if s == nil {
		return nil
	}
	s.mu.RLock()
	reg := s.resolvers
	s.mu.RUnlock()
	return reg
}

// ResolveLinkedURI resolves a soft-referenced fdb:// URI (`fdb://files/<uuid>`, `fdb://tables/<uuid>`,
// or full 4-segment `fdb://<space>/<provider>/<kind>/<id>`) through the active ResolverRegistry.
// Returns extruntime.ErrResolverNotFound when ResolverRegistry or the target sibling brick is absent.
func (s *Service) ResolveLinkedURI(
	ctx context.Context,
	principal extsdk.Principal,
	spaceSlug, rawURI string,
) (*extsdk.ResolvedResource, error) {
	u, err := ToResourceURI(spaceSlug, rawURI)
	if err != nil {
		return nil, err
	}
	reg := s.resolveResolverRegistry()
	if reg == nil {
		return nil, extruntime.ErrResolverNotFound
	}
	return reg.Resolve(ctx, principal, u)
}

// ResolveMeetingAudio resolves a meeting's soft-referenced audio file (`AudioFileURI` or `AudioFileID`)
// through the active ResolverRegistry without requiring a physical foreign key to `space_files`.
func (s *Service) ResolveMeetingAudio(
	ctx context.Context,
	principal extsdk.Principal,
	m Meeting,
) (*extsdk.ResolvedResource, error) {
	uri := strings.TrimSpace(m.AudioFileURI)
	if uri == "" {
		uri = CanonicalFileURI(m.AudioFileID)
	}
	return s.ResolveLinkedURI(ctx, principal, m.SpaceSlug, uri)
}

// ResolveAttachmentFile resolves a meeting attachment's soft-referenced VFS file (`FileURI` or `FileID`)
// through the active ResolverRegistry.
func (s *Service) ResolveAttachmentFile(
	ctx context.Context,
	principal extsdk.Principal,
	spaceSlug string,
	att Attachment,
) (*extsdk.ResolvedResource, error) {
	uri := strings.TrimSpace(att.FileURI)
	if uri == "" {
		uri = CanonicalFileURI(att.FileID)
	}
	return s.ResolveLinkedURI(ctx, principal, spaceSlug, uri)
}

// ResolveRuleTargetTable resolves a meeting rule's soft-referenced target table (`TargetTableURI` or `TargetTableID`)
// through the active ResolverRegistry without requiring a physical foreign key to `tables`.
func (s *Service) ResolveRuleTargetTable(
	ctx context.Context,
	principal extsdk.Principal,
	spaceSlug string,
	rule MeetingRule,
) (*extsdk.ResolvedResource, error) {
	uri := strings.TrimSpace(rule.TargetTableURI)
	if uri == "" {
		uri = CanonicalTableURI(rule.TargetTableID)
	}
	return s.ResolveLinkedURI(ctx, principal, spaceSlug, uri)
}
