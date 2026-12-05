# CLAUDE.md - capsid

A Cloudflare Worker serving the portfolio's knowledge base (D1, R2) over MCP. Live: https://mcp.dustinedwards.info/mcp; Portal https://portal.dustinedwards.info. Public MIT repo.

## Rules for this repo

- **Tool surface.** A new served tool needs Dustin's yes first (TOOL_GRANTS and `src/tools/surface.ts` list them).
- **Public repo.** Never commit `wrangler.jsonc` or real vault content; fixtures use fake data (example.com, namespace "sample").
- **Production.** Never deploy, tag, release or run production DDL from a session, except a table drop Dustin approved on a card with row counts; a merge deploys. Back up and restore D1 only with d1-dump.

## Commands

- `npm run check` locally; CI also runs `npm run test:integration` and `npm run test:browser`.
