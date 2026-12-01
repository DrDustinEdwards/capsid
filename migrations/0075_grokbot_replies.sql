-- GROK BOT REPLY SLOTS (Dustin, 2026-12-01). capsid_message_grokbot opens one slot per message it
-- sends, holding only the sha256 of a one-time reply token; the Grok Bot answers once through
-- capsid_reply_grokbot within 24 hours, and the sending thread reads the answer with read_reply
-- (src/tools/grokbot.ts). Times are epoch milliseconds. The nightly backup prunes slots a week past
-- expiry (src/backup-prune.ts).
CREATE TABLE IF NOT EXISTS grokbot_replies (
  message_id TEXT PRIMARY KEY NOT NULL,
  thread_id TEXT NOT NULL,
  token_sha256 TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > created_at),
  reply TEXT,
  replied_at INTEGER
);
CREATE INDEX IF NOT EXISTS grokbot_replies_expires ON grokbot_replies (expires_at);
