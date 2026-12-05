# CLAUDE.md - capsid

A Cloudflare Worker serving the portfolio's knowledge base (D1, R2) over MCP. Live: https://mcp.dustinedwards.info/mcp; Portal https://portal.dustinedwards.info. Public MIT repo.

## Rules for this repo

- **Tool surface.** A new served tool needs Dustin's yes first (TOOL_GRANTS and `src/tools/surface.ts` list them).
- **Public repo.** Never commit `wrangler.jsonc` or real vault content; fixtures use fake data (example.com, namespace "sample").
- **Production.** Deploy, release, tag or change a live database only when Dustin tells you to; otherwise a merge deploys. Back up and restore D1 only with d1-dump.

## Commands

- `npm run check` locally; CI also runs `npm run test:integration` and `npm run test:browser`.
