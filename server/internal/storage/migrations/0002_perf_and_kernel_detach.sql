-- fdbase:risk=safe
-- Historical Expand-and-Contract placeholder retained for schema_migrations compatibility
-- with existing deployments that already applied 0002_perf_and_kernel_detach.sql.
-- All Layer 3 index DDL has been moved into the owning module migrations
-- (internal/modules/{tables,conversations,ragpgvector}/migrations/).
SELECT 1;
