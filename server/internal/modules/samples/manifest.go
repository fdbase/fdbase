package samples

import (
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

const (
	// ModuleSlug is the canonical extension slug for built-in zero-key sample kits.
	ModuleSlug = "samples"
	// ModuleID is the globally unique extension ID for built-in zero-key sample kits.
	ModuleID = "fdbase.samples"
)

// Manifest returns the authoritative v1 extension manifest for mod-samples.
func Manifest() extsdk.Manifest {
	return extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            ModuleID,
		Slug:          ModuleSlug,
		Version:       "1.0.0",
		Name: map[string]string{
			"en":    "Sample Kits",
			"zh-CN": "零配置示例包",
		},
		Description: map[string]string{
			"en":    "Zero-API-key bilingual sample kits seeding realistic workspace files, multi-dimensional tables, and HITL approval workflows.",
			"zh-CN": "零密钥中英双语示例套件，一键初始化真实工作区文档、多维表与人工审批演示流。",
		},
		License: "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierInProcess,
			Transport: extsdk.TransportBuiltin,
		},
	}
}

// ManifestV2 returns the authoritative Cordis v2 manifest for mod-samples.
func ManifestV2() extsdk.ManifestV2 {
	m := Manifest()
	v2 := *extsdk.FromManifestV1(&m)
	v2.Provides = append(v2.Provides, "cap.samples")
	return v2
}
