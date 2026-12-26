package bootstrap

import (
	"context"
	"encoding/json"
	"log/slog"
	"os"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/fdbase/fdbase/server/internal/compose/providers"
	"github.com/fdbase/fdbase/server/internal/core/approvals"
	"github.com/fdbase/fdbase/server/internal/core/auth"
	"github.com/fdbase/fdbase/server/internal/ext/netsecproxy"
	"github.com/fdbase/fdbase/server/internal/ext/registry"
	extruntime "github.com/fdbase/fdbase/server/internal/ext/runtime"
	extwire "github.com/fdbase/fdbase/server/internal/ext/wire"
	"github.com/fdbase/fdbase/server/internal/modules/channels"
	platformha "github.com/fdbase/fdbase/server/internal/platform/ha"
	platformjobs "github.com/fdbase/fdbase/server/internal/platform/jobs"
	"github.com/fdbase/fdbase/server/internal/platform/netsec"
	"github.com/fdbase/fdbase/server/internal/storage"
	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

// wireApprovalOutboxPayload is persisted in PG `fdbase_jobs` and broadcast over `ha.ControlBus`
// when a plugin peer is offline or connected to a different HA replica during approval.decided.
type wireApprovalOutboxPayload struct {
	WireApprovalDecided bool                               `json:"wire_approval_decided"`
	PluginSlug          string                             `json:"plugin_slug"`
	Notification        extsdk.ApprovalDecidedNotification `json:"notification"`
}

// NewCordisWireHub creates the unified ext/wire v2 Hub bound to Cordis Container & extRegistry.
func NewCordisWireHub(container *extruntime.Container, extRegistry *registry.Registry) *extwire.Hub {
	hub := extwire.NewHub(extwire.HubOptions{
		OnConnect: func(slug string, peer *extwire.Peer, _ *extwire.RegisterParams) {
			slog.Info("ext/wire v2 plugin connected", "slug", slug, "transport", peer.TransportKind())
		},
		OnHealth: func(slug string, _ *extwire.Peer, st extsdk.HealthStatus) {
			slog.Debug("ext/wire v2 plugin health heartbeat", "slug", slug, "healthy", st.Healthy, "state", st.State)
		},
		OnDisconnect: func(slug string, _ *extwire.Peer) { slog.Info("ext/wire v2 plugin disconnected", "slug", slug) },
	})
	if container != nil {
		hub.BindRuntime(extwire.BindOptions{
			Container: container,
			Registry:  extRegistry,
			OnMount: func(slug string, scope *extruntime.Scope, params *extwire.RegisterParams) {
				channels.MountWireChannelDriver(hub, slug, scope, params)
			},
		})
		BindCordisWireChannels(hub, container)
	}
	return hub
}

// BindCordisWireApprovals connects host L1 approvals to hub for `approval.create` RPCs
// and persistent PG `approval_requests.context_summary` ownership lookup on `approval.decided`.
func BindCordisWireApprovals(hub *extwire.Hub, approvalSvc *approvals.Service, authSvc *auth.Service, store storage.Store) {
	if hub != nil && approvalSvc != nil {
		hub.SetApprovalCreator(providers.NewWireApprovalCreator(approvalSvc, authSvc, store))
		hub.SetApprovalOwnerResolver(providers.NewWireApprovalOwnerResolver(approvalSvc))
	}
}

// BindCordisWireApprovalHA attaches durable outbox retries (PG fdbase_jobs) and cross-replica
// ha.ControlBus forwarding for `approval.decided` callbacks when a plugin peer is offline or on another replica.
func BindCordisWireApprovalHA(hub *extwire.Hub, haBus *platformha.ControlBus, jobPool *platformjobs.WorkerPool) func() {
	if hub == nil {
		return nil
	}
	hub.SetApprovalDecidedEnqueuer(func(ctx context.Context, pluginSlug string, note extsdk.ApprovalDecidedNotification) error {
		payload := wireApprovalOutboxPayload{
			WireApprovalDecided: true,
			PluginSlug:          strings.TrimSpace(pluginSlug),
			Notification:        note,
		}
		raw, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		// 1. Broadcast cross-replica over HA ControlBus so any replica holding the active peer delivers immediately.
		if haBus != nil {
			pubCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			_ = haBus.Publish(pubCtx, platformha.ControlSignal{
				Type:       platformha.EventApprovalDecided,
				OrgID:      note.OrgID,
				ApprovalID: note.ApprovalID,
				Decision:   note.Status,
				Data:       raw,
			})
			cancel()
		}
		// 2. Persist durable outbox retry job in PG fdbase_jobs if available.
		if jobPool != nil {
			enqCtx := ctx
			if enqCtx == nil {
				enqCtx = context.Background()
			}
			_, enqErr := jobPool.Enqueue(enqCtx, platformjobs.JobInput{
				Queue:       platformjobs.QueueHITLResume,
				Kind:        "wire_approval_decided",
				Payload:     raw,
				MaxAttempts: 12,
				DedupeKey:   "wire-approval-decided:" + note.ApprovalID + ":" + pluginSlug,
			})
			return enqErr
		}
		return nil
	})

	if haBus == nil {
		return nil
	}
	return haBus.Subscribe(platformha.EventApprovalDecided, func(sCtx context.Context, sig platformha.ControlSignal) {
		if len(sig.Data) == 0 {
			return
		}
		var outbox wireApprovalOutboxPayload
		if err := json.Unmarshal(sig.Data, &outbox); err != nil || !outbox.WireApprovalDecided || outbox.PluginSlug == "" {
			return
		}
		callCtx, cancel := context.WithTimeout(sCtx, 5*time.Second)
		defer cancel()
		_ = hub.DeliverApprovalNotification(callCtx, outbox.PluginSlug, outbox.Notification)
	})
}

// startDaemonNetsecProxy starts the real HTTP/HTTPS CONNECT egress proxy backed by
// supervised plugin wire tokens, API token fallback (`ext:manage:<slug>`), and live manifest
// `Permissions.EgressDomains` lookup across extRegistry + wireHub.
func startDaemonNetsecProxy(
	listenAddr string,
	tokenStore *netsecproxy.MemoryTokenStore,
	authSvc *auth.Service,
	extRegistry *registry.Registry,
	wireHub *extwire.Hub,
	blockedPorts []int,
	allowPrivateLAN bool,
) (*netsecproxy.Server, error) {
	var auths []netsecproxy.TokenAuthenticator
	if tokenStore != nil {
		auths = append(auths, tokenStore)
	}
	if authSvc != nil {
		auths = append(auths, netsecproxy.TokenAuthenticatorFunc(func(ctx context.Context, slugHint, rawToken string) (string, bool) {
			p, err := authSvc.AuthenticateAPIToken(ctx, rawToken)
			if err != nil {
				return "", false
			}
			hint := strings.TrimSpace(slugHint)
			for _, sc := range p.Scopes {
				sc = strings.TrimSpace(sc)
				if sc == "*" || sc == "ext:manage:*" {
					if hint != "" {
						return hint, true
					}
					continue
				}
				if strings.HasPrefix(sc, "ext:manage:") {
					bound := strings.TrimSpace(strings.TrimPrefix(sc, "ext:manage:"))
					if bound != "" && (hint == "" || hint == bound) {
						return bound, true
					}
				}
			}
			return "", false
		}))
	}

	policyResolver := netsecproxy.EgressPolicyResolverFunc(func(slug string) ([]string, bool) {
		slug = strings.TrimSpace(slug)
		if slug == "" {
			return nil, false
		}
		if wireHub != nil {
			if meta, ok := wireHub.PeerRegistration(slug); ok && meta.Manifest != nil {
				return append([]string(nil), meta.Manifest.Permissions.EgressDomains...), true
			}
		}
		if extRegistry != nil {
			if snap, ext, ok := extRegistry.Get(slug); ok {
				if snap.Manifest != nil {
					return append([]string(nil), snap.Manifest.Permissions.EgressDomains...), true
				}
				if ext != nil {
					if m := ext.Manifest(); m != nil {
						return append([]string(nil), m.Permissions.EgressDomains...), true
					}
				}
			}
		}
		return nil, false
	})

	srv := netsecproxy.New(netsecproxy.Config{
		ListenAddr:     listenAddr,
		Authenticator:  netsecproxy.ChainAuthenticator(auths),
		PolicyResolver: policyResolver,
		NetsecPolicy: netsec.Policy{
			AllowPrivateLAN: allowPrivateLAN,
			BlockedPorts:    blockedPorts,
			DisableProxy:    true,
		},
	})
	if _, err := srv.ListenAndServe(); err != nil {
		return nil, err
	}
	return srv, nil
}

// BindCordisWireCluster attaches persistent PG approval ownership tracking and multi-replica HA
// WireClusterBridge routing to hub (bound cleanly to Container.RootScope teardown).
func BindCordisWireCluster(
	hub *extwire.Hub,
	container *extruntime.Container,
	directPool *pgxpool.Pool,
	haBus *platformha.ControlBus,
	selfPeerURL string,
) *extwire.WireClusterBridge {
	if hub == nil || directPool == nil {
		return nil
	}
	hub.SetApprovalOwnerStore(extwire.NewPGApprovalOwnerStore(directPool))
	if haBus == nil {
		return nil
	}
	cb := extwire.AttachClusterBridge(context.Background(), extwire.WireClusterBridgeConfig{
		Hub:         hub,
		LeaseStore:  extwire.NewPGWireLeaseStore(directPool),
		HABus:       haBus,
		NodeID:      haBus.NodeID(),
		SelfPeerURL: selfPeerURL,
	})
	if cb != nil && container != nil {
		container.RootScope().Defer(func(context.Context) error { return cb.Close() })
	}
	return cb
}

// BindCordisWireChannels bridges `channel.inbound` and `channel.ping` on hub into CapChannelsService.
func BindCordisWireChannels(hub *extwire.Hub, container *extruntime.Container) {
	var lookup func() (*channels.Service, bool)
	if container != nil {
		lookup = func() (*channels.Service, bool) { return extruntime.LookupOne(container, CapChannelsService) }
	}
	channels.BindWireChannels(hub, lookup)
}

func bindCordisWireRuntime(rt ControlPlaneRuntime) {
	if rt.WireHub == nil {
		return
	}
	BindCordisWireChannels(rt.WireHub, rt.CordisContainer)
	if !rt.IncludeAllForOpenAPI {
		clusterPool := rt.DirectPool
		if clusterPool == nil {
			clusterPool = rt.Pool
		}
		BindCordisWireCluster(rt.WireHub, rt.CordisContainer, clusterPool, rt.HABus, strings.TrimSpace(os.Getenv("FDBASE_NODE_PEER_URL")))
	}
}
