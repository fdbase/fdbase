# Caddy v2 High-Availability Reverse Proxy for FDBase 2-Node Cluster
# ==============================================================================
# Key HA design invariants (ARCHITECTURE.md §1.2):
#   1. Sticky session cookie (`fdbase_node`) routes repeat browser/SSE connections
#      to the same fdbased node, avoiding unnecessary cross-node stream hops.
#   2. `flush_interval -1` disables response buffering for real-time LLM SSE.
#   3. Active health checks probe `/api/v1/readyz` (returns 503 during migrations)
#      so rolling upgrades drain cleanly with zero dropped requests.
#   4. If a sticky node dies or a client hits a peer node, fdbased transparently
#      proxies SSE streams to `agent_runs.owner_node` via internal peer URL.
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

	# Security headers (preserve CSP set by fdbased for micro-apps)
	header {
		X-Content-Type-Options nosniff
		Referrer-Policy strict-origin-when-cross-origin
		-Server
	}

	reverse_proxy fdbase-a:8080 fdbase-b:8080 {
		# Sticky cookie load balancing for multi-node SSE affinity
		lb_policy cookie fdbase_node
		lb_try_duration 3s
		lb_try_interval 250ms

		# Disable buffering so SSE token streams flush immediately
		flush_interval -1

		# Active readiness probe (/api/v1/readyz returns 503 while migrating)
		health_uri /api/v1/readyz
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
