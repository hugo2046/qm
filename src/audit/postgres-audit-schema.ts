export const AUDIT_LOG_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS audit_log(
        id BIGSERIAL PRIMARY KEY,
        at BIGINT NOT NULL,
        principal_id TEXT NOT NULL,
        action TEXT NOT NULL,
        resource TEXT NOT NULL,
        scope_label TEXT NOT NULL,
        status TEXT,
        detail TEXT
      )`,
  `ALTER TABLE audit_log ADD COLUMN IF NOT EXISTS idempotency_key TEXT`,
  `CREATE INDEX IF NOT EXISTS audit_log_by_at ON audit_log(at DESC)`,
  `CREATE INDEX IF NOT EXISTS audit_log_by_scope_at ON audit_log(scope_label, at DESC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS audit_log_by_idempotency_key ON audit_log(idempotency_key) WHERE idempotency_key IS NOT NULL`,
  `DO $$
      BEGIN
        PERFORM pg_advisory_xact_lock(hashtext('agent-platform:audit-log-migrate'));
        IF to_regclass('public.audit_events') IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM audit_log LIMIT 1) THEN
          INSERT INTO audit_log (at, principal_id, action, resource, scope_label, status, detail)
          SELECT (json->>'at')::bigint, json->>'principalId', json->>'action', json->>'resource',
                 json->>'scopeLabel', json->>'status', json->>'detail'
          FROM audit_events
          WHERE json ? 'at'
          ORDER BY (json->>'at')::bigint ASC;
        END IF;
      END $$`,
];
