package wire

import (
	"context"
	"encoding/json"
	"net"
	"sync"
	"testing"
	"time"

	"github.com/fdbase/fdbase/server/pkg/extsdk"
)

func TestHub_ApprovalDecided_DurableFallbackAndOfflineReconnectFlush(t *testing.T) {
	var (
		mu       sync.Mutex
		enqueued []extsdk.ApprovalDecidedNotification
		received []extsdk.ApprovalDecidedNotification
		recvCh   = make(chan extsdk.ApprovalDecidedNotification, 4)
	)

	// Hub starts with EMPTY approvalOwners (simulating host restart or cross-replica HA failover).
	hub := NewHub(HubOptions{
		ApprovalOwnerResolver: func(_ context.Context, approvalID string) (string, string, bool) {
			if approvalID == "appr-restarted-1" || approvalID == "appr-offline-2" {
				return "ext-approval-flow", "org-1", true
			}
			return "", "", false
		},
		ApprovalDecidedEnqueuer: func(_ context.Context, slug string, note extsdk.ApprovalDecidedNotification) error {
			mu.Lock()
			enqueued = append(enqueued, note)
			mu.Unlock()
			return nil
		},
	})
	defer hub.Close()

	// Even with empty in-memory approvalOwners, HandlesApprovalKind must return true when ApprovalOwnerResolver is configured.
	if !hub.HandlesApprovalKind("ext.approval_flow.stage") {
		t.Fatalf("expected HandlesApprovalKind=true when ApprovalOwnerResolver is set")
	}

	// 1. Plugin is currently offline -> DispatchApprovalDecided must NOT error when durable enqueuer succeeds,
	//    and must both invoke ApprovalDecidedEnqueuer AND queue for reconnect flush.
	err := hub.DispatchApprovalDecided(context.Background(), extsdk.ApprovalEvent{
		ApprovalID: "appr-offline-2",
		Kind:       "ext.approval_flow.stage",
		SpaceID:    "space-1",
		Status:     "approved",
		ActorID:    "user-cfo",
	})
	if err != nil {
		t.Fatalf("expected durable outbox acceptance on offline peer, got %v", err)
	}
	mu.Lock()
	enqCount := len(enqueued)
	mu.Unlock()
	if enqCount != 1 {
		t.Fatalf("expected 1 enqueued durable approval notification, got %d", enqCount)
	}

	// 2. Connect plugin peer via net.Pipe -> plugin.register should automatically flush the queued approval!
	c1, c2 := net.Pipe()
	hub.AttachTransport(newUDSTransport(c1, 0, 0), PeerOptions{})
	clientPeer := NewPeer(newUDSTransport(c2, 0, 0), PeerOptions{
		Handler: func(_ context.Context, method string, params json.RawMessage, _ []AttachmentRef) (json.RawMessage, []AttachmentRef, error) {
			if method == MethodApprovalDecided {
				var p ApprovalDecidedParams
				if err := json.Unmarshal(params, &p); err == nil {
					mu.Lock()
					received = append(received, p.Notification)
					mu.Unlock()
					recvCh <- p.Notification
				}
				return json.RawMessage(`{"ok":true}`), nil, nil
			}
			return nil, nil, &RPCError{Code: CodeMethodNotFound, Message: method}
		},
	})
	defer clientPeer.Close()

	regRaw, _ := json.Marshal(RegisterParams{PluginSlug: "ext-approval-flow", Version: "1.0.0"})
	if _, _, err := clientPeer.Call(context.Background(), MethodPluginRegister, regRaw); err != nil {
		t.Fatalf("plugin.register: %v", err)
	}

	select {
	case got := <-recvCh:
		if got.ApprovalID != "appr-offline-2" || got.OrgID != "org-1" || got.Status != "approved" {
			t.Fatalf("unexpected flushed approval notification: %+v", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for reconnect flush of appr-offline-2")
	}

	// 3. Dispatch another approval (NOT in RAM approvalOwners) while plugin is online -> resolves via ApprovalOwnerResolver and delivers immediately!
	err = hub.DispatchApprovalDecided(context.Background(), extsdk.ApprovalEvent{
		ApprovalID: "appr-restarted-1",
		Kind:       "ext.approval_flow.stage",
		SpaceID:    "space-2",
		Status:     "rejected",
		ActorID:    "user-vp",
	})
	if err != nil {
		t.Fatalf("DispatchApprovalDecided(appr-restarted-1): %v", err)
	}
	select {
	case got := <-recvCh:
		if got.ApprovalID != "appr-restarted-1" || got.Status != "rejected" || got.DecidedBy != "user-vp" {
			t.Fatalf("unexpected restarted approval notification: %+v", got)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("timed out waiting for appr-restarted-1 delivery")
	}
}
