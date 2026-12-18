-- 2026-12-18 write-time convergence measurements (spec 2026-12-18-write-time-convergence-design.md). Run against a scratch copy only.
.headers on
.mode column
SELECT status, decay_status, type, count(*) n FROM memories GROUP BY 1,2,3 ORDER BY n DESC;
SELECT scope, count(*) n, count(DISTINCT project_key) projects FROM memories WHERE status='active' AND decay_status IN ('active','probation') GROUP BY 1;
SELECT source, count(*) n FROM memories WHERE status='active' AND decay_status IN ('active','probation') GROUP BY 1 ORDER BY n DESC;
SELECT embedding_sig, count(*) n FROM memories WHERE status='active' AND decay_status IN ('active','probation') GROUP BY 1 ORDER BY n DESC LIMIT 5;
SELECT date(created_at/1000,'unixepoch','localtime') d, count(*) n, sum(source='auto_inferred') auto FROM memories WHERE created_at > (strftime('%s','now')-30*86400)*1000 GROUP BY 1 ORDER BY 1;
SELECT count(*) pending FROM contradiction_alerts WHERE acknowledged_at IS NULL;
SELECT action, count(*) n FROM audit_log WHERE ts > (strftime('%s','now')-30*86400)*1000 AND action IN ('summarize_skip_duplicate','summarize_pending_applied','quality_gate_reject','memory_replaced','contradiction_detected','contradiction_auto_resolve_shadow','summarize_refine_rejected') GROUP BY 1;
.headers on
.mode column
SELECT json_extract(details,'$.lane') lane, count(*) n, round(avg(json_extract(details,'$.cosine')),3) avg_cos, round(avg(json_extract(details,'$.jaccard')),3) avg_jac FROM audit_log WHERE action='summarize_skip_duplicate' AND ts > (strftime('%s','now')-30*86400)*1000 GROUP BY 1;
SELECT sum(json_extract(details,'$.inserted_count')) ins, sum(json_extract(details,'$.skipped_count')) skp, count(*) tasks FROM audit_log WHERE action='summarize_pending_applied' AND ts > (strftime('%s','now')-30*86400)*1000;
SELECT status, count(*) n, max(datetime(finished_at/1000,'unixepoch','localtime')) last FROM tasks WHERE type='contradiction_audit' GROUP BY 1;
SELECT count(*) alerts_total, sum(acknowledged_at IS NULL) pending, sum(json_extract(evidence,'$.direction') IN ('a_replaces_b','b_replaces_a')) directed FROM contradiction_alerts;
SELECT count(*) shadow_all FROM audit_log WHERE action='contradiction_auto_resolve_shadow';
SELECT json_extract(details,'$.by') by_, count(*) FROM audit_log WHERE action='memory_replaced' GROUP BY 1;
SELECT count(*) AS memory_replaced_audits FROM audit_log WHERE action='memory_replaced';
SELECT substr(details,1,400) AS run, datetime(ts/1000,'unixepoch','localtime') AS t FROM audit_log WHERE action='contradiction_audit_run' ORDER BY id DESC LIMIT 3;
SELECT count(*) AS rows_30d FROM memories WHERE created_at > (SELECT max(created_at) FROM memories) - 30*86400000;
