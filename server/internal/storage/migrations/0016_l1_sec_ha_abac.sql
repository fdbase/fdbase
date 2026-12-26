-- 0016_l1_sec_ha_abac.sql:
--   1. Revoke PUBLIC execute on pg_catalog.pg_notify(text, text) (granting only to current_user)
--      so isolated role_app_<slug> plugin roles cannot forge cluster control signals.
--   2. Create cluster_nodes heartbeat table for zero-static-config multi-replica HA peer discovery.
--   3. Add controlled users.abac_attrs JSONB column and declarative Fit-Out business role tables
--      (fitout_business_roles, user_business_roles) for OSP principal.attrs.roles & HITL approverRoles.
--   4. Create system_restore_fence persistent outbound-pause fence for disaster recovery restores.
--   5. Attach BEFORE UPDATE/DELETE and BEFORE TRUNCATE immutability triggers to audit_merkle_epochs
--      and ensure all existing audit_logs partitions carry trg_audit_logs_no_truncate.
-- fdbase:risk=safe

-- ============================================================================
-- 1. Lock down pg_catalog.pg_notify(text, text) from PUBLIC / role_app_<slug>
-- ============================================================================
DO $$
DECLARE
    r RECORD;
BEGIN
    BEGIN
        REVOKE EXECUTE ON FUNCTION pg_catalog.pg_notify(text, text) FROM PUBLIC;
        EXECUTE format('GRANT EXECUTE ON FUNCTION pg_catalog.pg_notify(text, text) TO %I', current_user);
    EXCEPTION
        WHEN insufficient_privilege OR invalid_grant_operation THEN
            RAISE NOTICE 'skipping pg_catalog.pg_notify PUBLIC revoke on managed non-superuser instance (%): ControlBus HMAC enforcement remains active', SQLERRM;
    END;

    FOR r IN
        SELECT rolname FROM pg_roles WHERE rolname LIKE 'role\_app\_%' ESCAPE '\'
    LOOP
        BEGIN
            EXECUTE format('REVOKE EXECUTE ON FUNCTION pg_catalog.pg_notify(text, text) FROM %I', r.rolname);
        EXCEPTION
            WHEN insufficient_privilege OR invalid_grant_operation THEN
                NULL;
        END;
    END LOOP;
END $$;

-- ============================================================================
-- 2. Dynamic HA Peer Discovery Heartbeat Table
-- ============================================================================
CREATE TABLE IF NOT EXISTS cluster_nodes (
    node_id           TEXT PRIMARY KEY,
    peer_url          TEXT NOT NULL DEFAULT '',
    version           TEXT NOT NULL DEFAULT '',
    deploy_mode       TEXT NOT NULL DEFAULT '',
    started_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_cluster_nodes_last_heartbeat
    ON cluster_nodes (last_heartbeat_at DESC);

-- ============================================================================
-- 3. Controlled L1 User ABAC Attributes & Declarative Fit-Out Business Roles
-- ============================================================================
ALTER TABLE users
    ADD COLUMN IF NOT EXISTS abac_attrs JSONB NOT NULL DEFAULT '{}'::jsonb;

CREATE TABLE IF NOT EXISTS fitout_business_roles (
    id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id         UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    slug           TEXT NOT NULL,
    name           TEXT NOT NULL DEFAULT '',
    description    TEXT NOT NULL DEFAULT '',
    pack_slug      TEXT,
    default_scopes TEXT[] NOT NULL DEFAULT '{}'::text[],
    abac_defaults  JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (org_id, slug)
);

CREATE TABLE IF NOT EXISTS user_business_roles (
    org_id     UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role_slug  TEXT NOT NULL,
    granted_by UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, user_id, role_slug),
    FOREIGN KEY (org_id, role_slug) REFERENCES fitout_business_roles(org_id, slug) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_user_business_roles_org_role
    ON user_business_roles (org_id, role_slug);

-- ============================================================================
-- 4. Persistent Disaster-Recovery Outbound Pause Fence
-- ============================================================================
CREATE TABLE IF NOT EXISTS system_restore_fence (
    singleton       BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton = TRUE),
    outbound_paused BOOLEAN NOT NULL DEFAULT FALSE,
    reason          TEXT NOT NULL DEFAULT '',
    backup_id       TEXT NOT NULL DEFAULT '',
    updated_by      TEXT NOT NULL DEFAULT '',
    updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============================================================================
-- 5. Audit Merkle Epochs & Partition Truncate Immutability Triggers
-- ============================================================================
DO $$
DECLARE
    v_part RECORD;
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgname = 'trg_audit_merkle_epochs_immutable'
          AND tgrelid = 'audit_merkle_epochs'::regclass
    ) THEN
        CREATE TRIGGER trg_audit_merkle_epochs_immutable
            BEFORE UPDATE OR DELETE ON audit_merkle_epochs
            FOR EACH ROW
            EXECUTE FUNCTION fdbase_audit_logs_immutable();
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgname = 'trg_audit_merkle_epochs_immutable_stmt'
          AND tgrelid = 'audit_merkle_epochs'::regclass
    ) THEN
        CREATE TRIGGER trg_audit_merkle_epochs_immutable_stmt
            BEFORE UPDATE OR DELETE ON audit_merkle_epochs
            FOR EACH STATEMENT
            EXECUTE FUNCTION fdbase_audit_logs_immutable();
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger
        WHERE tgname = 'trg_audit_merkle_epochs_no_truncate'
          AND tgrelid = 'audit_merkle_epochs'::regclass
    ) THEN
        CREATE TRIGGER trg_audit_merkle_epochs_no_truncate
            BEFORE TRUNCATE ON audit_merkle_epochs
            FOR EACH STATEMENT
            EXECUTE FUNCTION fdbase_audit_logs_immutable();
    END IF;

    FOR v_part IN
        SELECT inhrelid::regclass AS part_rel, inhrelid
        FROM pg_inherits
        WHERE inhparent = 'audit_logs'::regclass
    LOOP
        IF NOT EXISTS (
            SELECT 1 FROM pg_trigger
            WHERE tgname = 'trg_audit_logs_no_truncate'
              AND tgrelid = v_part.inhrelid
        ) THEN
            EXECUTE format(
                'CREATE TRIGGER trg_audit_logs_no_truncate BEFORE TRUNCATE ON %s FOR EACH STATEMENT EXECUTE FUNCTION fdbase_audit_logs_immutable()',
                v_part.part_rel
            );
        END IF;
    END LOOP;
END $$;
