-- The audit log viewer (GET /admin/audit-logs) filters and pages a table that only grows and had no index beyond its primary key.
-- Newest-first paging, by actor, by record (entity + id) and by action, each ending in created_at so the newest rows come out in order.
CREATE INDEX "audit_logs_created_at_id_idx" ON "audit_logs"("created_at" DESC, "id" DESC);

CREATE INDEX "audit_logs_actor_created_at_idx" ON "audit_logs"("actor", "created_at" DESC);

CREATE INDEX "audit_logs_entity_entity_id_created_at_idx" ON "audit_logs"("entity", "entity_id", "created_at" DESC);

CREATE INDEX "audit_logs_action_created_at_idx" ON "audit_logs"("action", "created_at" DESC);
