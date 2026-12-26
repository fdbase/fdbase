package wire

import (
	"fmt"
	"strings"
	"sync/atomic"
)

// WireMetrics tracks lock-free atomic counters for ext/wire v2 frames, dual-lane scheduling,
// RPC errors, active peers, and Scale-to-Zero wakeups, formatted in Prometheus exposition text.
type WireMetrics struct {
	FramesSentTotal        atomic.Int64
	FramesRecvTotal        atomic.Int64
	ControlLaneFramesTotal atomic.Int64
	DataLaneFramesTotal    atomic.Int64
	RPCErrorsTotal         atomic.Int64
	ActivePeers            atomic.Int64
	HibernatedPlugins      atomic.Int64
	WakeupsTotal           atomic.Int64
	StreamChunksTotal      atomic.Int64
	ZeroCopyFDSentTotal    atomic.Int64
}

// DefaultMetrics is the process-wide Wire v2 observability counters exported via /metrics.
var DefaultMetrics = &WireMetrics{}

// WireMetricsSnapshot is a point-in-time JSON-friendly view of WireMetrics.
type WireMetricsSnapshot struct {
	FramesSentTotal        int64 `json:"frames_sent_total"`
	FramesRecvTotal        int64 `json:"frames_recv_total"`
	ControlLaneFramesTotal int64 `json:"control_lane_frames_total"`
	DataLaneFramesTotal    int64 `json:"data_lane_frames_total"`
	RPCErrorsTotal         int64 `json:"rpc_errors_total"`
	ActivePeers            int64 `json:"active_peers"`
	HibernatedPlugins      int64 `json:"hibernated_plugins"`
	WakeupsTotal           int64 `json:"wakeups_total"`
	StreamChunksTotal      int64 `json:"stream_chunks_total"`
	ZeroCopyFDSentTotal    int64 `json:"zero_copy_fd_sent_total"`
}

// Snapshot returns a point-in-time copy of all counters.
func (m *WireMetrics) Snapshot() WireMetricsSnapshot {
	if m == nil {
		return WireMetricsSnapshot{}
	}
	return WireMetricsSnapshot{
		FramesSentTotal:        m.FramesSentTotal.Load(),
		FramesRecvTotal:        m.FramesRecvTotal.Load(),
		ControlLaneFramesTotal: m.ControlLaneFramesTotal.Load(),
		DataLaneFramesTotal:    m.DataLaneFramesTotal.Load(),
		RPCErrorsTotal:         m.RPCErrorsTotal.Load(),
		ActivePeers:            m.ActivePeers.Load(),
		HibernatedPlugins:      m.HibernatedPlugins.Load(),
		WakeupsTotal:           m.WakeupsTotal.Load(),
		StreamChunksTotal:      m.StreamChunksTotal.Load(),
		ZeroCopyFDSentTotal:    m.ZeroCopyFDSentTotal.Load(),
	}
}

// FormatPrometheus renders wire metrics in standard Prometheus text exposition format.
func (m *WireMetrics) FormatPrometheus() string {
	s := m.Snapshot()
	var b strings.Builder
	b.WriteString("# HELP fdbase_wire_frames_sent_total Total ext/wire v2 frames sent.\n")
	b.WriteString("# TYPE fdbase_wire_frames_sent_total counter\n")
	fmt.Fprintf(&b, "fdbase_wire_frames_sent_total %d\n", s.FramesSentTotal)
	b.WriteString("# HELP fdbase_wire_frames_recv_total Total ext/wire v2 frames received.\n")
	b.WriteString("# TYPE fdbase_wire_frames_recv_total counter\n")
	fmt.Fprintf(&b, "fdbase_wire_frames_recv_total %d\n", s.FramesRecvTotal)
	b.WriteString("# HELP fdbase_wire_lane_frames_total Total outbound frames scheduled per priority lane.\n")
	b.WriteString("# TYPE fdbase_wire_lane_frames_total counter\n")
	fmt.Fprintf(&b, "fdbase_wire_lane_frames_total{lane=\"control\"} %d\n", s.ControlLaneFramesTotal)
	fmt.Fprintf(&b, "fdbase_wire_lane_frames_total{lane=\"data\"} %d\n", s.DataLaneFramesTotal)
	b.WriteString("# HELP fdbase_wire_rpc_errors_total Total ext/wire v2 RPC errors.\n")
	b.WriteString("# TYPE fdbase_wire_rpc_errors_total counter\n")
	fmt.Fprintf(&b, "fdbase_wire_rpc_errors_total %d\n", s.RPCErrorsTotal)
	b.WriteString("# HELP fdbase_wire_active_peers Currently connected ext/wire v2 plugin peers.\n")
	b.WriteString("# TYPE fdbase_wire_active_peers gauge\n")
	fmt.Fprintf(&b, "fdbase_wire_active_peers %d\n", s.ActivePeers)
	b.WriteString("# HELP fdbase_wire_hibernated_plugins Currently hibernated Scale-to-Zero plugins.\n")
	b.WriteString("# TYPE fdbase_wire_hibernated_plugins gauge\n")
	fmt.Fprintf(&b, "fdbase_wire_hibernated_plugins %d\n", s.HibernatedPlugins)
	b.WriteString("# HELP fdbase_wire_wakeups_total Total Scale-to-Zero on-demand plugin wakeups.\n")
	b.WriteString("# TYPE fdbase_wire_wakeups_total counter\n")
	fmt.Fprintf(&b, "fdbase_wire_wakeups_total %d\n", s.WakeupsTotal)
	b.WriteString("# HELP fdbase_wire_zero_copy_fd_sent_total Total read-only CAS file descriptors passed via UDS SCM_RIGHTS.\n")
	b.WriteString("# TYPE fdbase_wire_zero_copy_fd_sent_total counter\n")
	fmt.Fprintf(&b, "fdbase_wire_zero_copy_fd_sent_total %d\n", s.ZeroCopyFDSentTotal)
	return b.String()
}
