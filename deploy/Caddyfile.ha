# Caddy v2 High-Availability Reverse Proxy for FDBase Rust 2-Node Cluster
# ==============================================================================
# Key HA design invariants:
#   1. Sticky session cookie (`fdbase_node`) routes repeat browser/SSE connections
#      to the same `fdbased` replica for low-latency streaming affinity.
#   2. `flush_interval -1` disables response buffering for real-time LLM SSE.
#   3. Active health checks probe `/healthz` (returns 503 when PG17 is degraded)
#      so rolling upgrades drain cleanly with zero dropped requests.
#   4. Security headers harden edge responses without stripping app CSP headers.
#
# For automatic HTTPS with Let's Encrypt, set FDBASE_HA_SITE_ADDRESS=fdbase.example.com
# ==============================================================================

{
	admin off
	servers {
		timeouts {
			read_body 60s
			read_header 15s
			write 0s
			idle 120s
		}
	}
}

{$FDBASE_HA_SITE_ADDRESS::8088} {
	encode zstd gzip

	header {
		X-Content-Type-Options nosniff
		Referrer-Policy strict-origin-when-cross-origin
		-Server
	}

	reverse_proxy fdbased-a:8080 fdbased-b:8080 {
		# Sticky cookie load balancing for multi-node SSE affinity
		lb_policy cookie fdbase_node
		lb_try_duration 3s
		lb_try_interval 250ms

		# Disable buffering so SSE token streams flush immediately
		flush_interval -1

		# Active liveness + database readiness probe
		health_uri /healthz
		health_interval 10s
		health_timeout 3s
		health_status 200

		# Passive failover
		fail_duration 15s
		max_fails 3

		header_up Host {host}
		header_up X-Real-IP {remote_host}
		header_up X-Forwarded-For {remote_host}
		header_up X-Forwarded-Proto {scheme}
	}
}
