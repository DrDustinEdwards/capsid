-- expand: which attempt of a workflow run a deploy outcome was read from. Re-running a workflow keeps its run id,
-- so the first outcome used to stand for good; the reader (src/deploy-outcomes.ts) now reads a higher attempt again
-- and replaces the row. Additive: one column, and every stored row is attempt 1.
ALTER TABLE deploy_outcomes ADD COLUMN run_attempt INTEGER NOT NULL DEFAULT 1;
