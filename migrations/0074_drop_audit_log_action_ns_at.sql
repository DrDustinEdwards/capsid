-- contract: audit_log_action_ns_at (action, namespace, at), added in 0060 for the job queue's circuit breaker, serves no
-- read now. The breaker retired with the queue on 2026-11-28 (migration 0072), and no query in src/ or test names the
-- index. Dustin approved dropping it in the thread (2026-11-29 06:35 UTC): an index, no row touched, no backup wanted.
--
-- Hand run (a drop): applied 2026-11-29 with its d1_migrations row.
DROP INDEX IF EXISTS audit_log_action_ns_at;
