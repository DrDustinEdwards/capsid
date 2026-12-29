import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { Agent } from "./agents";
import { errorMessage } from "@dustinedwards/site-runtime/log";
import {
  appendAudit,
  correlationId,
  loggedArgs,
  loggedResult,
  recordAudit,
  type AuditEnv,
} from "@dustinedwards/site-runtime/audit-log";
import { outsideResult, toolScopeChallenge } from "@dustinedwards/site-runtime/mcp-server";
import { describeScope } from "./agents-schema";
import { withCallSignal } from "./call-signal";
import {
  checkScope,
  declaredScope,
  needFor,
  needsStepUp,
  recordStepUp,
  requiredForAction,
  requiredGrant,
  SCOPES,
  sharedGrantRefusal,
} from "./scope";

// Credentials by name on every tool: capsid_admin_run_controls' confirm token is short enough to log whole.
const SECRET_ARGS = new Set(["token"]);
const withoutSecretArgs = (args: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(args).map(([k, v]) => [k, SECRET_ARGS.has(k) ? "[redacted]" : v]),
  );

// An agent key (agents-schema's mintAgentKey) is a credential by shape: the mint answers with one, and the shared
// log patterns do not know it. Cut from everything a row stores, before the row's own truncation.
const AGENT_KEY = /capsid_agent_[0-9a-f]{64}/g;
const withoutAgentKeys = <T>(value: T): T =>
  JSON.parse(JSON.stringify(value).replace(AGENT_KEY, "[key]")) as T;
const storedResult = (out: { isError?: boolean; content: Array<{ text: string }> }) =>
  loggedResult(withoutAgentKeys({ isError: out.isError, content: out.content }));

// Spelled here, not imported from tools/docs.ts, so the enforcement point does not import the modules it guards (a cycle).
function deny(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

// An omitted namespace means every namespace on tools such as capsid_find_docs: for a narrowed caller
// that is an unchecked hole, so it is refused.
function namespaceRefusal(agent: Agent, tool: string): string | null {
  if (agent.scopes.namespaces === "*") return null;
  return (
    `unauthorized: ${agent.actor} is scoped to ${describeScope(agent.scopes.namespaces)}, so it must name a namespace on '${tool}'. ` +
    `Omitting it asks for every namespace, which is wider than this caller's scope.`
  );
}

interface RegisteredConfig {
  inputSchema?: Record<string, unknown> | z.ZodObject;
  // Actions that take a namespace (src/tools/tool.ts): one that takes none (capsid_find_docs
  // action namespaces) is not refused for omitting it.
  namespaceActions?: readonly string[];
}

type ToolHandler = (...args: unknown[]) => unknown;
type ScopeChallengeHandler = (context: {
  request: { params?: Record<string, unknown> };
  authInfo?: { scopes: string[]; clientId?: string; extra?: Record<string, unknown> };
}) => ReturnType<ReturnType<typeof toolScopeChallenge>>;

// A domain refusal is an ordinary result whose JSON says ok:false: the call was legitimate and
// nothing was done.
function toolSucceeded(result: unknown): boolean {
  const r = result as { isError?: boolean; content?: Array<{ text?: unknown }> } | null;
  if (r?.isError === true) return false;
  const text = r?.content?.[0]?.text;
  if (typeof text !== "string" || !text.startsWith("{")) return true;
  try {
    return (JSON.parse(text) as { ok?: unknown }).ok !== false;
  } catch {
    // Text that looks like JSON and is not is no proof of success: it does not reset the clock.
    return false;
  }
}

// Read off the tool's own declared argument, so an unrelated property spelled "action" cannot narrow it.
function declaredShape(config: RegisteredConfig): Record<string, unknown> | undefined {
  const schema = config?.inputSchema;
  if (schema instanceof z.ZodObject) return schema.shape as Record<string, unknown>;
  return schema;
}

// The argument that names a tool's action, read with the schema's own default.
export const actionArgFor = (tool: string): string =>
  tool === "capsid_lint_namespace" ? "mode" : "action";

function actionOf(
  tool: string,
  config: RegisteredConfig,
  args: Record<string, unknown>,
): string | undefined {
  const key = actionArgFor(tool);
  const field = declaredShape(config)?.[key] as z.ZodType | undefined;
  if (!field) return undefined;
  const value = typeof args[key] === "string" ? args[key] : field.safeParse(undefined).data;
  return typeof value === "string" ? value : undefined;
}

// Wraps the registration method once, before any tool module runs, so a tool cannot forget the gate:
// it has to be registered to exist.
export interface CallLog {
  env: Partial<AuditEnv>;
  server: { name: string; version: string };
  clientId?: string;
  clientName?: string;
}

// Their answers carry text written outside Capsid by whoever can push or comment.
const OUTSIDE_TOOLS: Record<string, string> = {
  capsid_read_repo: "repo",
  capsid_inspect_repo: "repo",
};

function markOutside(tool: string, result: unknown): unknown {
  const label = Object.hasOwn(OUTSIDE_TOOLS, tool) ? OUTSIDE_TOOLS[tool] : undefined;
  const r = result as {
    isError?: boolean;
    content?: Array<{ text?: unknown }>;
    structuredContent?: unknown;
  } | null;
  if (!label || !r || r.isError === true || !Array.isArray(r.content)) return result;
  const structured = r.structuredContent;
  if (structured && typeof structured === "object" && !Array.isArray(structured))
    return outsideResult(label, structured as Record<string, unknown>);
  return outsideResult(
    label,
    r.content.map((c) => (typeof c.text === "string" ? c.text : "")).join("\n"),
  );
}

export type ToolIcon = { src: string; mimeType?: string; sizes?: string[] };

export function toolListed(agent: Agent, tool: string): boolean {
  const { grant } = needFor(requiredGrant(tool));
  return grant === undefined || agent.scopes.grants.includes(grant);
}

export function guardRegistrations(
  server: McpServer,
  agent: Agent,
  stepUpKv?: KVNamespace,
  log?: CallLog,
  icons?: readonly ToolIcon[],
): void {
  const original = server.registerTool.bind(server) as (
    name: string,
    config: unknown,
    handler: ToolHandler,
  ) => unknown;
  const patched = (name: string, config: RegisteredConfig, handler: ToolHandler) => {
    if (!toolListed(agent, name)) return undefined;
    const shape = declaredShape(config);
    const declared = Boolean(shape && Object.hasOwn(shape, "namespace"));
    const namespaceActions = config?.namespaceActions;
    const takesNamespace = (action: string | undefined): boolean =>
      namespaceActions && action !== undefined ? namespaceActions.includes(action) : declared;
    const refusalFor = async (
      args: Record<string, unknown>,
      action: string | undefined,
    ): Promise<string | null> => {
      const shared = sharedGrantRefusal(agent, name, action);
      if (shared) return shared;
      const namespace = typeof args.namespace === "string" ? args.namespace : undefined;
      // Only a full owner/name can be compared to the axis here; the repo tools
      // resolve the selector and check the namespace that maps it (src/tools/repo-guards.ts).
      const selector = typeof args.repo === "string" ? args.repo : undefined;
      const repo = selector?.includes("/") ? selector : undefined;
      const refusal = checkScope(agent, {
        tool: name,
        namespace,
        repo,
        path: typeof args.path === "string" ? args.path : undefined,
        action,
        stepUp: needsStepUp(name, action),
        // A tool whose requirement is "action" is checked by its handler, where the namespace is
        // known.
        ...needFor(requiredForAction(name, action)),
      });
      if (refusal) return refusal;
      if (takesNamespace(action) && namespace === undefined) {
        const missing = namespaceRefusal(agent, name);
        if (missing) return missing;
      }
      return null;
    };
    const run = async (
      callArgs: unknown[],
      action: string | undefined,
      signal: AbortSignal | undefined,
    ): Promise<unknown> => {
      const result = markOutside(name, await withCallSignal(signal, () => handler(...callArgs)));
      // A step-up action that succeeded resets the idle clock (STEP_UP). A refused or
      // failed one does not: it proves nothing about the person being there.
      const signedInAt = agent.signedInAt;
      if (
        stepUpKv &&
        signedInAt !== undefined &&
        signedInAt !== null &&
        needsStepUp(name, action) &&
        toolSucceeded(result)
      ) {
        await recordStepUp(stepUpKv, agent, signedInAt, Date.now());
      }
      return result;
    };
    // Every call is logged: one `refused` row, or `started` before the handler and `finished` after.
    const guarded: ToolHandler = async (...callArgs: unknown[]) => {
      const args = (callArgs[0] ?? {}) as Record<string, unknown>;
      const action = actionOf(name, config, args);
      const mcpReq = (
        callArgs[1] as
          | { mcpReq?: { _meta?: { traceparent?: unknown }; signal?: AbortSignal } }
          | undefined
      )?.mcpReq;
      const meta = mcpReq?._meta;
      const signal = mcpReq?.signal;
      const row = log && {
        callId: crypto.randomUUID(),
        caller: agent.actor,
        tool: name,
        args: await loggedArgs(withoutAgentKeys(withoutSecretArgs(args))),
        server: log.server,
        clientId: log.clientId,
        clientName: log.clientName,
        correlationId: correlationId(meta),
      };
      const refusal = await refusalFor(args, action);
      if (refusal) {
        const out = deny(refusal);
        if (log && row)
          await recordAudit(log.env, { ...row, phase: "refused", result: storedResult(out) });
        return out;
      }
      if (log && row) {
        try {
          await appendAudit(log.env, { ...row, phase: "started" });
        } catch (cause) {
          return deny(
            `refused: the tool-call log could not be written (${errorMessage(cause)}), and no tool runs unlogged. Nothing was done.`,
          );
        }
      }
      // A client that left before the handler ran gets nothing run; one that leaves during it is logged canceled.
      if (signal?.aborted) {
        const out = deny(
          "canceled: the client closed the call before the tool ran. Nothing was done.",
        );
        if (log && row)
          await recordAudit(log.env, {
            ...row,
            phase: "finished",
            result: { ...storedResult(out), canceled: true },
          });
        return out;
      }
      const canceled = () => (signal?.aborted ? { canceled: true } : {});
      let result: unknown;
      try {
        result = await run(callArgs, action, signal);
      } catch (error) {
        // A handler that throws still ends its call in the log, so no `started` row is left
        // without its `finished` (the log's /health check counts those).
        if (log && row)
          await recordAudit(log.env, {
            ...row,
            phase: "finished",
            result: {
              isError: true,
              text: `threw: ${errorMessage(error)}`.replace(AGENT_KEY, "[key]").slice(0, 1000),
              ...canceled(),
            },
          });
        throw error;
      }
      if (log && row)
        await recordAudit(log.env, {
          ...row,
          phase: "finished",
          result: {
            ...storedResult(result as { isError?: boolean; content: Array<{ text: string }> }),
            ...canceled(),
          },
        });
      return result;
    };
    // An OAuth token without the needed scope is answered 403 insufficient_scope, naming every scope,
    // so the client can step up instead of the person reconnecting by hand.
    const challenge =
      log &&
      toolScopeChallenge(
        log.env,
        { site: "Capsid", scopes: SCOPES, ...log.server },
        {
          name,
          scope: (args: Record<string, unknown>) =>
            declaredScope(name, actionOf(name, config, args)),
        },
      );
    const scopeChallenge: ScopeChallengeHandler | undefined =
      challenge &&
      ((context) =>
        challenge({
          ...context,
          authInfo: context.authInfo && {
            ...context.authInfo,
            scopes: context.authInfo.scopes.length > 0 ? context.authInfo.scopes : [SCOPES.read],
          },
        }));
    const { namespaceActions: _namespaceActions, ...declaredConfig } = config ?? {};
    const served =
      icons && !(declaredConfig as { icons?: unknown }).icons
        ? { ...declaredConfig, icons }
        : declaredConfig;
    return original(name, scopeChallenge ? { ...served, scopeChallenge } : served, guarded);
  };
  (server as unknown as { registerTool: unknown }).registerTool = patched;
}
