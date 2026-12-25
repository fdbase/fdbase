package channels

import (
	"github.com/fdbase/fdbase/server/internal/ext/contracts"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// Manifest returns the authoritative v1 extension manifest for mod-channels.
func Manifest() extsdk.Manifest {
	return extsdk.Manifest{
		SchemaVersion: extsdk.SchemaVersionV1,
		ID:            ModuleID,
		Slug:          ModuleSlug,
		Version:       "1.0.0",
		Name: map[string]string{
			"en":    "IM Channels",
			"zh-CN": "消息渠道",
		},
		Description: map[string]string{
			"en":    "Omnichannel IM connectors (Feishu/Lark WS, WeCom, Email XOAUTH2, and Reverse-WS/Webhook sidecar plugins) with interactive HITL approval cards.",
			"zh-CN": "全渠道消息连接器（飞书长连接、企微、邮件 XOAUTH2 及 Reverse-WS/Webhook 边车插件）与交互式审批卡片。",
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
		Events: &extsdk.EventHooks{
			Subscribes: []string{
				contracts.EventSystemUpdateNotice,
				contracts.EventApprovalCardRequested,
			},
		},
	}
}

// ManifestV2 returns the authoritative Cordis v2 manifest for mod-channels.
func ManifestV2() extsdk.ManifestV2 {
	m := Manifest()
	v2 := *extsdk.FromManifestV1(&m)
	v2.Provides = append(v2.Provides, "cap.channels")
	return v2
}
