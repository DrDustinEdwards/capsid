-- contract: drops grokbot_replies.token_sha256, since a reply is now keyed by message_id and the bot's agent key
-- (src/tools/grokbot.ts), and adds bot-started messages. Hand run (a drop) before the merge deploys, with its
-- d1_migrations row.
ALTER TABLE grokbot_replies DROP COLUMN token_sha256;
ALTER TABLE grokbot_replies ADD COLUMN started_by_bot INTEGER NOT NULL DEFAULT 0;
ALTER TABLE grokbot_replies ADD COLUMN taken_at INTEGER;
