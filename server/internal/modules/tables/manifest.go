package tables

import (
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// ManifestV2 returns the authoritative Cordis v2 manifest for mod-tables.
func ManifestV2() extsdk.ManifestV2 {
	return extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            ModuleID,
		Slug:          ModuleSlug,
		Version:       "1.0.0",
		Name: map[string]string{
			"en":    "Multi-Dimensional Tables",
			"zh-CN": "多维表",
		},
		Description: map[string]string{
			"en":    "Relational multi-dimensional tables with formulas, views, CSV aggregation, sensitive column redaction, and HITL staged batch imports.",
			"zh-CN": "关系型多维表引擎，支持公式计算、多视图、CSV 聚合、敏感列脱敏与人工审批暂存导入。",
		},
		License: "Apache-2.0",
		Runtime: extsdk.RuntimeSpec{
			Tier:      extsdk.TierInProcess,
			Transport: extsdk.TransportBuiltin,
		},
		Storage: &extsdk.StorageSpec{
			PGIsolation:   extsdk.IsolationModuleNamespace,
			MigrationsDir: "./migrations",
		},
		Provides: []string{"cap.tables"},
		Events: &extsdk.EventHooks{
			Emits: []string{
				extsdk.EventBaseRecordUpserted,
				extsdk.EventBaseRecordDeleted,
				extsdk.EventBaseFieldSchemaChanged,
			},
		},
	}
}
