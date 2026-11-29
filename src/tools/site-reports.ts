import { action } from "./tool";
import { z } from "zod";
import { bounded, dayParam, nsName } from "../limits";
import { ok, type ToolCtx } from "./docs";
import { siteCheck } from "../site-check";
import { BING_REPORTS, bingWebmaster, MAX_BING_ROWS } from "../bing-webmaster";
import {
  MAX_ROW_LIMIT,
  SEARCH_DIMENSIONS,
  SEARCH_REPORTS,
  SEARCH_TYPES,
  searchConsole,
} from "../search-console";
import { MAX_TRAFFIC_DAYS, MAX_TRAFFIC_ROWS, siteTraffic, TRAFFIC_REPORTS } from "../site-traffic";
import { MAX_AUDIT_FINDINGS, MAX_AUDIT_PAGES, siteAudit } from "../site-audit";

const INSPECT_PAGE = "inspect: the page to inspect, a whole https address on the site.";

export function siteReportActions(ctx: ToolCtx) {
  const { env } = ctx;

  return {
    site_check: action(
      {
        namespace: nsName,
        page: bounded(200)
          .optional()
          .describe("The page to read, a path such as /about. Defaults to /."),
        probe: bounded(200)
          .optional()
          .describe(
            "A path that must answer 401 or 403 to a caller with no credential. Defaults to the site's operator API path.",
          ),
      },
      async ({ namespace, page, probe }) => {
        return ok(await siteCheck(env, namespace, { page, probe }));
      },
    ),

    search_console: action(
      {
        namespace: nsName,
        report: z.enum(SEARCH_REPORTS).optional().describe("Defaults to performance."),
        start_date: dayParam
          .optional()
          .describe("performance: first day, YYYY-MM-DD. Defaults to 27 days before end_date."),
        end_date: dayParam
          .optional()
          .describe("performance: last day, YYYY-MM-DD. Defaults to 3 days ago."),
        dimensions: z
          .array(z.enum(SEARCH_DIMENSIONS))
          .min(1)
          .max(3)
          .optional()
          .describe("performance: what to group by, in order. Defaults to [query]."),
        search_type: z
          .enum(SEARCH_TYPES)
          .optional()
          .describe("performance: which Google results. Defaults to web."),
        query_contains: bounded(200)
          .optional()
          .describe("performance: only queries containing this text."),
        page_contains: bounded(200)
          .optional()
          .describe("performance: only pages whose URL contains this text."),
        row_limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_ROW_LIMIT)
          .optional()
          .describe("performance: defaults to 25."),
        url: bounded(2048)
          .regex(/^https:\/\//, "an https address")
          .optional()
          .describe(INSPECT_PAGE),
      },
      async ({ namespace, ...args }) => {
        return ok(await searchConsole(env, namespace, args));
      },
    ),

    bing_webmaster: action(
      {
        namespace: nsName,
        report: z.enum(BING_REPORTS).optional().describe("Defaults to queries."),
        start_date: dayParam
          .optional()
          .describe(
            "queries, pages, traffic: first day, YYYY-MM-DD. Defaults to 27 days before end_date.",
          ),
        end_date: dayParam
          .optional()
          .describe("queries, pages, traffic: last day, YYYY-MM-DD. Defaults to 3 days ago."),
        row_limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_BING_ROWS)
          .optional()
          .describe("queries, pages, crawl_issues: defaults to 25."),
        url: bounded(2048)
          .regex(/^https:\/\//, "an https address")
          .optional()
          .describe(INSPECT_PAGE),
      },
      async ({ namespace, ...args }) => {
        return ok(await bingWebmaster(env, namespace, args));
      },
    ),

    site_traffic: action(
      {
        namespace: nsName,
        report: z.enum(TRAFFIC_REPORTS).optional().describe("Defaults to not_found."),
        days: z.number().int().min(1).max(MAX_TRAFFIC_DAYS).optional().describe("Defaults to 7."),
        row_limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_TRAFFIC_ROWS)
          .optional()
          .describe("Paths; defaults to 25."),
      },
      async ({ namespace, ...args }) => {
        return ok(await siteTraffic(env, namespace, args));
      },
    ),

    site_audit: action(
      {
        namespace: nsName,
        max_pages: z
          .number()
          .int()
          .min(1)
          .max(MAX_AUDIT_PAGES)
          .optional()
          .describe("Most fetches, redirects and link checks included. Defaults to 50."),
        row_limit: z
          .number()
          .int()
          .min(1)
          .max(MAX_AUDIT_FINDINGS)
          .optional()
          .describe("Findings; defaults to 50."),
      },
      async ({ namespace, ...args }) => {
        return ok(await siteAudit(env, namespace, args));
      },
    ),
  };
}
