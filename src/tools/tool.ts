import type { McpServer } from "@modelcontextprotocol/server";
import { z, type ZodType } from "zod";
import { errorMessage } from "@dustinedwards/site-runtime/log";
import { hintsFor, type ToolHints } from "../tool-annotations";
import { fail, type ToolCtx } from "./docs";

export type Shape = Record<string, ZodType>;
export type Result = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
};
// The served tool and action a handler runs as, for its own ctx.scope checks.
export type Served = { tool: string; action?: string };

export interface Action {
  input: z.ZodObject;
  // A strict action refuses an argument another action of the tool takes.
  strict?: boolean;
  run: (args: never, at: Served) => Result | Promise<Result>;
}

export function action<S extends Shape>(
  input: S,
  run: (args: z.infer<z.ZodObject<S>>, at: Served) => Result | Promise<Result>,
  strict = false,
): Action {
  return { input: z.object(input), run: run as Action["run"], strict };
}

export interface ToolSpec {
  title: string;
  description: string;
  defaultAction?: string;
  // Composite tools: each action with a one-line summary for the action argument and the explorer.
  actions?: Record<string, { summary: string; make: (ctx: ToolCtx) => Action }>;
  single?: (ctx: ToolCtx) => Action;
  annotations?: ToolHints;
}

const optional = (t: ZodType): boolean => t.safeParse(undefined).success;

// Descriptions are left out, so two actions' namespace is one parameter; search's and bing's
// report differ in values, so they become a union.
const shapeKey = (t: ZodType): string =>
  JSON.stringify(z.toJSONSchema(t, { unrepresentable: "any" }), (k, v) =>
    k === "description" ? undefined : v,
  );

// One input schema for the tool: every key any action takes, required only where every action
// requires it. Each action still parses its own.
function mergedShape(name: string, spec: ToolSpec, actions: Record<string, Action>): Shape {
  const list = Object.values(actions);
  const variants = new Map<string, Map<string, ZodType>>();
  const requiredBy = new Map<string, number>();
  for (const a of list) {
    for (const [key, type] of Object.entries(a.input.shape as Shape)) {
      const seen = variants.get(key) ?? new Map<string, ZodType>();
      const k = shapeKey(type);
      if (!seen.has(k)) seen.set(k, type);
      variants.set(key, seen);
      if (!optional(type)) requiredBy.set(key, (requiredBy.get(key) ?? 0) + 1);
    }
  }
  const names = Object.keys(actions) as [string, ...string[]];
  const choice = z
    .enum(names)
    .describe(names.map((n) => `${n}: ${spec.actions![n].summary}`).join("; "));
  const shape: Shape = {
    action: spec.defaultAction ? choice.default(spec.defaultAction) : choice,
  };
  for (const [key, seen] of variants) {
    const types = [...seen.values()];
    const type =
      types.length > 1
        ? types.every(optional)
          ? z.union(types as [ZodType, ZodType]).optional()
          : z.union(types as [ZodType, ZodType])
        : types[0];
    if (key === "action") throw new Error(`${name}: an action may not take its own 'action'`);
    shape[key] = requiredBy.get(key) === list.length || optional(type) ? type : type.optional();
  }
  return shape;
}

// Every tool declares an object output (the family's tools/list check), and every answer is
// JSON text, so it is also given as structuredContent.
const OUTPUT = z.looseObject({});

function withStructure(result: Result): Result {
  if (result.isError === true) return result;
  const text = result.content.map((c) => c.text).join("\n");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {}
  const structured =
    parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : { text };
  return { ...result, structuredContent: structured };
}

const issues = (error: z.ZodError): string =>
  error.issues.map((i) => `${i.path.join(".") || "(arguments)"}: ${i.message}`).join("; ");

export function serveTool(server: McpServer, ctx: ToolCtx, name: string, spec: ToolSpec): void {
  const guarded = async (run: () => Result | Promise<Result>): Promise<Result> => {
    try {
      return withStructure(await run());
    } catch (err) {
      return fail(errorMessage(err));
    }
  };
  const base = { title: spec.title, description: spec.description, outputSchema: OUTPUT };
  const annotations = spec.annotations ?? hintsFor(name);
  if (spec.single) {
    const single = spec.single(ctx);
    server.registerTool(
      name,
      { ...base, inputSchema: z.strictObject(single.input.shape), annotations },
      (args: Record<string, unknown>) => guarded(() => single.run(args as never, { tool: name })),
    );
    return;
  }
  const actions = Object.fromEntries(
    Object.entries(spec.actions!).map(([n, a]) => [n, a.make(ctx)]),
  );
  // Read by the registrar: an action that takes no namespace is not refused for omitting one.
  const namespaceActions = Object.keys(actions).filter((n) =>
    Object.hasOwn(actions[n].input.shape, "namespace"),
  );
  server.registerTool(
    name,
    {
      ...base,
      inputSchema: z.strictObject(mergedShape(name, spec, actions)),
      annotations,
      namespaceActions,
    } as never,
    ({ action: chosen, ...rest }: Record<string, unknown>) =>
      guarded(() => {
        const a = actions[chosen as string];
        const label = `${name} action '${String(chosen)}'`;
        const extra = Object.keys(rest).filter(
          (k) => !Object.hasOwn(a.input.shape, k) && rest[k] !== undefined,
        );
        if (a.strict && extra.length > 0)
          return fail(
            `${label} does not take ${extra.join(", ")}. It takes ${Object.keys(a.input.shape).join(", ")}.`,
          );
        const parsed = a.input.safeParse(rest);
        if (!parsed.success) return fail(`invalid arguments for ${label}: ${issues(parsed.error)}`);
        return a.run(parsed.data as never, { tool: name, action: chosen as string });
      }),
  );
}
