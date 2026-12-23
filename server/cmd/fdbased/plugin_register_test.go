package main

import (
	"testing"

	"github.com/realchendahuang/fdbase/server/internal/config"
	"github.com/realchendahuang/fdbase/server/pkg/extsdk"
)

func TestBuildReverseWSEndpointURL_ManifestValid(t *testing.T) {
	cases := []struct {
		name      string
		publicURL string
		port      string
		slug      string
		want      string
	}{
		{
			name:      "http public url converts to ws",
			publicURL: "http://127.0.0.1:18102",
			port:      "18102",
			slug:      "channel-all",
			want:      "ws://127.0.0.1:18102/api/v1/ext/channels/channel-all/ws",
		},
		{
			name:      "https public url with trailing slash converts to wss",
			publicURL: "https://box.fdbase.com/",
			port:      "8080",
			slug:      "channel-slack",
			want:      "wss://box.fdbase.com/api/v1/ext/channels/channel-slack/ws",
		},
		{
			name:      "empty public url falls back to loopback port",
			publicURL: "",
			port:      "18101",
			slug:      "channel-telegram",
			want:      "ws://127.0.0.1:18101/api/v1/ext/channels/channel-telegram/ws",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := buildReverseWSEndpointURL(config.Config{
				PublicURL: tc.publicURL,
				Port:      tc.port,
			}, tc.slug)
			if got != tc.want {
				t.Fatalf("buildReverseWSEndpointURL() = %q, want %q", got, tc.want)
			}
			m := &extsdk.Manifest{
				SchemaVersion: extsdk.SchemaVersionV1,
				ID:            "ext.channel." + tc.slug,
				Slug:          tc.slug,
				Version:       "0.3.0",
				Name:          map[string]string{"en": tc.slug},
				Description:   map[string]string{"en": "test"},
				License:       "Apache-2.0",
				Runtime: extsdk.RuntimeSpec{
					Tier:      extsdk.TierSidecar,
					Transport: extsdk.TransportReverseWS,
					Endpoint:  got,
				},
				Contributes: extsdk.Contributes{
					Channels: []extsdk.ChannelContribution{{Driver: "slack", SupportsCards: true, SupportsButtons: true}},
				},
			}
			if err := m.Validate(); err != nil {
				t.Fatalf("Manifest.Validate() rejected built endpoint %q: %v", got, err)
			}
		})
	}
}
