package apibridge

import (
	"context"

	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	moddevstudio "github.com/fdbase/fdbase/server/internal/modules/devstudio"
)

// --- DevStudio Skill Catalog Reader Adapter (ADR-0006 P2) ---

type skillCatalogAdapter struct {
	svc *moddevstudio.Service
}

// NewSkillCatalog adapts devstudio.Service into contracts.SkillCatalogReader.
func NewSkillCatalog(svc *moddevstudio.Service) contracts.SkillCatalogReader {
	if svc == nil {
		return nil
	}
	return &skillCatalogAdapter{svc: svc}
}

func (a *skillCatalogAdapter) ListEnabledSkills(ctx context.Context, orgID, spaceID string, limit int) ([]contracts.SkillEntry, error) {
	if a == nil || a.svc == nil {
		return nil, nil
	}
	if limit <= 0 {
		limit = 100
	}
	skills, err := a.svc.ListSkills(ctx, moddevstudio.ListSkillsFilter{
		OrgID:       orgID,
		SpaceID:     spaceID,
		EnabledOnly: true,
		Limit:       limit,
	})
	if err != nil {
		return nil, err
	}
	out := make([]contracts.SkillEntry, 0, len(skills))
	for _, sk := range skills {
		out = append(out, contracts.SkillEntry{
			Slug:        sk.Slug,
			Name:        sk.Name,
			Description: sk.Description,
			ContentMD:   sk.ContentMD,
		})
	}
	return out, nil
}
