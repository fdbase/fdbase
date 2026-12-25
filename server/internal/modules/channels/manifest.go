package channels

import (
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// ManifestV2 returns the authoritative Cordis v2 manifest for mod-channels.
func ManifestV2() extsdk.ManifestV2 {
	return extsdk.ManifestV2{
		SchemaVersion: extsdk.SchemaVersionV2,
		ID:            ModuleID,
		Slug:          ModuleSlug,
		Version:       "1.0.0",
		Name: map[string]string{
			"en":    "IM Channels",
			"zh-CN": "消息渠道",
		},
		Description: map[string]string{
			"en":    "Omnichannel IM connectors (Reverse-WS/Webhook sidecar plugins) with interactive HITL approval cards.",
			"zh-CN": "全渠道消息连接器（Reverse-WS/Webhook 边车插件）与交互式审批卡片。",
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
		Provides: []string{"cap.channels"},
		Events: &extsdk.EventHooks{
			Subscribes: []string{
				contracts.EventSystemUpdateNotice,
				contracts.EventApprovalCardRequested,
			},
		},
	}
}
