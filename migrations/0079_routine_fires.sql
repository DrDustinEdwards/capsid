-- expand: one record per routine wake, so a message can start at most one Claude thread (site-runtime ./routine
-- fireOnce, src/tools/grokbot.ts). The columns are that module's ROUTINE_FIRES_SQL.
CREATE TABLE IF NOT EXISTS routine_fires (key TEXT PRIMARY KEY, value TEXT NOT NULL);
