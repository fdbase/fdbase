package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/realchendahuang/fdbase/server/internal/modules/conversations"
	"github.com/realchendahuang/fdbase/server/internal/core/gateway"
	"github.com/realchendahuang/fdbase/server/internal/ext/bridge"
	"github.com/realchendahuang/fdbase/server/internal/modules/devstudio"
	platformha "github.com/realchendahuang/fdbase/server/internal/platform/ha"
)

// clusterComputeNodeBridge adapts a local bridge.ComputeNodeWSHub with optional HA peer
// forwarding keyed by compute_nodes.labels["connected_control_node"]. High-frequency run
// streams and local LLM proxy payloads travel over direct HMAC-authenticated HTTP between
// fdbased peers — never through PG17 LISTEN/NOTIFY.
type clusterComputeNodeBridge struct {
	local     *bridge.ComputeNodeWSHub
	getNode   func(ctx context.Context, slug string) (*devstudio.ComputeNode, error)
	getHABus  func() *platformha.ControlBus
	nodeID    string
	httpCli   *http.Client
	streamCli *http.Client
}

var (
	_ conversations.NodeDispatchBridge = (*clusterComputeNodeBridge)(nil)
	_ gateway.LocalLLMNodeProxy        = (*clusterComputeNodeBridge)(nil)
)

func newClusterComputeNodeBridge(
	local *bridge.ComputeNodeWSHub,
	getNode func(ctx context.Context, slug string) (*devstudio.ComputeNode, error),
	getHABus func() *platformha.ControlBus,
	nodeID string,
) *clusterComputeNodeBridge {
	return &clusterComputeNodeBridge{
		local:     local,
		getNode:   getNode,
		getHABus:  getHABus,
		nodeID:    strings.TrimSpace(nodeID),
		httpCli:   &http.Client{Timeout: 120 * time.Second},
		streamCli: &http.Client{Timeout: 0},
	}
}

func (b *clusterComputeNodeBridge) IsNodeOnline(slug string) bool {
	if b.local != nil && b.local.IsNodeOnline(slug) {
		return true
	}
	if peerNode, _, ok := b.resolveRemotePeer(context.Background(), slug); ok && peerNode != "" {
		return true
	}
	return false
}

func (b *clusterComputeNodeBridge) ListOnlineNodes() []conversations.OnlineComputeNode {
	if b.local == nil {
		return nil
	}
	return b.local.ListOnlineNodes()
}

func (b *clusterComputeNodeBridge) DispatchRun(
	ctx context.Context,
	req conversations.RemoteDispatchRequest,
	emit func(conversations.RunEvent),
	approve conversations.HITLApprovalFunc,
) (conversations.RunResult, error) {
	if b.local != nil && b.local.IsNodeOnline(req.NodeSlug) {
		return b.local.DispatchRun(ctx, req, emit, approve)
	}
	ownerNode, peerURL, ok := b.resolveRemotePeer(ctx, req.NodeSlug)
	if !ok {
		return conversations.RunResult{}, bridge.ErrComputeNodeNotConnected
	}
	haBus := b.getHABus()
	resp, err := platformha.DoSignedPeerJSON(ctx, peerURL, platformha.InternalNodeDispatchPath, req, haBus.NodeID(), haBus.ClusterSecret(), b.streamCli)
	if err != nil {
		return conversations.RunResult{}, fmt.Errorf("ha dispatch to peer %s: %w", ownerNode, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		rawErr, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return conversations.RunResult{}, fmt.Errorf("ha dispatch to peer %s returned HTTP %d: %s", ownerNode, resp.StatusCode, strings.TrimSpace(string(rawErr)))
	}

	scanner := bufio.NewScanner(resp.Body)
	scanner.Buffer(make([]byte, 0, 64*1024), 4<<20)
	var finalRes conversations.RunResult
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "data:") {
			continue
		}
		rawData := strings.TrimSpace(strings.TrimPrefix(line, "data:"))
		if rawData == "" || rawData == "[DONE]" {
			continue
		}
		var frame struct {
			Type   string                  `json:"type"`
			Event  *conversations.RunEvent `json:"event,omitempty"`
			Result *conversations.RunResult `json:"result,omitempty"`
			Error  string                  `json:"error,omitempty"`
		}
		if err := json.Unmarshal([]byte(rawData), &frame); err != nil {
			continue
		}
		switch frame.Type {
		case "event":
			if frame.Event != nil && emit != nil {
				emit(*frame.Event)
			}
		case "result":
			if frame.Result != nil {
				finalRes = *frame.Result
			}
		case "error":
			return finalRes, errors.New(frame.Error)
		}
	}
	if err := scanner.Err(); err != nil {
		return finalRes, err
	}
	return finalRes, nil
}

func (b *clusterComputeNodeBridge) CancelRun(ctx context.Context, nodeSlug, runID, reason string) error {
	if b.local != nil && b.local.IsNodeOnline(nodeSlug) {
		return b.local.CancelRun(ctx, nodeSlug, runID, reason)
	}
	ownerNode, peerURL, ok := b.resolveRemotePeer(ctx, nodeSlug)
	if !ok {
		return bridge.ErrComputeNodeNotConnected
	}
	haBus := b.getHABus()
	if err := platformha.SendInternalNodeCancel(ctx, peerURL, platformha.InternalNodeCancelRequest{
		NodeSlug: nodeSlug,
		RunID:    runID,
		Reason:   reason,
	}, haBus.NodeID(), haBus.ClusterSecret(), b.httpCli); err != nil {
		return fmt.Errorf("ha cancel on peer %s: %w", ownerNode, err)
	}
	return nil
}

func (b *clusterComputeNodeBridge) ProxyLocalLLM(ctx context.Context, nodeSlug string, req gateway.LocalLLMProxyRequest) (gateway.LocalLLMProxyResponse, error) {
	if b.local != nil && b.local.IsNodeOnline(nodeSlug) {
		resp, err := b.local.ProxyLocalLLM(ctx, nodeSlug, bridge.LocalLLMProxyRequest{
			RequestID: req.RequestID,
			Engine:    req.Engine,
			Method:    req.Method,
			Path:      req.Path,
			Body:      req.Body,
			TimeoutMs: req.TimeoutMs,
		})
		if err != nil {
			return gateway.LocalLLMProxyResponse{}, err
		}
		return gateway.LocalLLMProxyResponse{
			Status:      resp.Status,
			ContentType: resp.ContentType,
			Body:        resp.Body,
		}, nil
	}

	ownerNode, peerURL, ok := b.resolveRemotePeer(ctx, nodeSlug)
	if !ok {
		return gateway.LocalLLMProxyResponse{}, bridge.ErrComputeNodeNotConnected
	}
	haBus := b.getHABus()
	payload := map[string]any{
		"node_slug": nodeSlug,
		"request":   req,
	}
	resp, err := platformha.DoSignedPeerJSON(ctx, peerURL, platformha.InternalNodeLocalLLMPath, payload, haBus.NodeID(), haBus.ClusterSecret(), b.httpCli)
	if err != nil {
		return gateway.LocalLLMProxyResponse{}, fmt.Errorf("ha local_llm proxy to peer %s: %w", ownerNode, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		rawErr, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return gateway.LocalLLMProxyResponse{}, fmt.Errorf("ha local_llm proxy to peer %s returned HTTP %d: %s", ownerNode, resp.StatusCode, strings.TrimSpace(string(rawErr)))
	}
	var out gateway.LocalLLMProxyResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return gateway.LocalLLMProxyResponse{}, err
	}
	return out, nil
}

func (b *clusterComputeNodeBridge) resolveRemotePeer(ctx context.Context, slug string) (ownerNode string, peerURL string, ok bool) {
	if b.getNode == nil || b.getHABus == nil {
		return "", "", false
	}
	haBus := b.getHABus()
	if haBus == nil {
		return "", "", false
	}
	lCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	node, err := b.getNode(lCtx, strings.ToLower(strings.TrimSpace(slug)))
	if err != nil || node == nil || !strings.EqualFold(node.Status, devstudio.NodeStatusOnline) {
		return "", "", false
	}
	rawOwner, _ := node.Labels["connected_control_node"].(string)
	ownerNode = strings.TrimSpace(rawOwner)
	if ownerNode == "" || ownerNode == b.nodeID || ownerNode == haBus.NodeID() {
		return "", "", false
	}
	peerURL, ok = haBus.ResolvePeerURL(ownerNode)
	if !ok || strings.TrimSpace(peerURL) == "" {
		return "", "", false
	}
	return ownerNode, peerURL, true
}
