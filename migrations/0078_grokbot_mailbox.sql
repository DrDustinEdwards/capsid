-- expand: who sent a waiting message and whom it is for, so the other models Dustin signs in share the mailbox with
-- the Grok Bots (src/tools/grokbot.ts). Both are null on older rows: from a bot, for Claude.
ALTER TABLE grokbot_replies ADD COLUMN sender TEXT;
ALTER TABLE grokbot_replies ADD COLUMN recipient TEXT;
