// Read at build from the Worker's own registrations (src/tools/surface.ts), against a context that holds nothing: no
// handler is ever called here. The source is public, so the tools page says no more than the repo does.
import {
  CAPSID_ADMIN_TOOLS,
  CAPSID_TOOLS,
  registerCapsidAdminTools,
  registerCapsidTools,
  TOOLS,
} from "../../src/tools/surface.ts";
import { TOOL_GRANTS } from "../../src/scope.ts";

/**
 * @typedef {{ name: string, type: string, required: boolean, description: string, values: string[] }} Param
 * @typedef {{ name: string, summary: string, params: string[] }} Action
 * @typedef {{ name: string, server: "Capsid" | "Capsid Admin", title: string, description: string, grant: string, hints: { readOnlyHint: boolean, destructiveHint: boolean, idempotentHint: boolean, openWorldHint: boolean }, actions: Action[], params: Param[] }} Tool
 */

/** @param {any} s @returns {string} */
function typeOf(s) {
  if (!s || typeof s !== "object") return "any";
  if (s.enum) return "one of";
  if (s.anyOf || s.oneOf) return [...new Set((s.anyOf ?? s.oneOf).map(typeOf))].join(" or ");
  if (s.type === "array") return `list of ${typeOf(s.items)}`;
  if (s.type === "integer") return "whole number";
  if (Array.isArray(s.type)) return s.type.join(" or ");
  return s.type ?? "any";
}

/** @param {any} s @returns {string[]} */
function valuesOf(s) {
  if (!s || typeof s !== "object") return [];
  if (s.enum) return s.enum.map(String);
  if (s.anyOf || s.oneOf) return [...new Set((s.anyOf ?? s.oneOf).flatMap(valuesOf))];
  if (s.type === "array") return valuesOf(s.items);
  return [];
}

/** @param {string} key @param {any} type @returns {Param} */
function param(key, type) {
  // The schema's own method, so the zod that made it writes it (the explorer installs its own).
  const json = type.toJSONSchema({ unrepresentable: "any", io: "input" });
  return {
    name: key,
    type: typeOf(json),
    required: !type.safeParse(undefined).success,
    description: json.description ?? "",
    values: valuesOf(json),
  };
}

/** @returns {Tool[]} */
export function servedTools() {
  /** @type {Array<{ name: string, config: any }>} */
  const registered = [];
  const server = /** @type {any} */ ({
    registerTool: (/** @type {string} */ name, /** @type {any} */ config) =>
      registered.push({ name, config }),
  });
  const ctx = /** @type {any} */ ({ env: {}, db: {}, actor: "", agent: {}, scope: () => null });
  registerCapsidTools(server, ctx, false);
  registerCapsidAdminTools(server, ctx);
  const admin = new Set(/** @type {readonly string[]} */ (CAPSID_ADMIN_TOOLS));
  const order = [...CAPSID_TOOLS, ...CAPSID_ADMIN_TOOLS];
  return registered
    .sort(
      (a, b) =>
        order.indexOf(/** @type {any} */ (a.name)) - order.indexOf(/** @type {any} */ (b.name)),
    )
    .map(({ name, config }) => {
      const params = Object.entries(config.inputSchema.shape).map(([key, type]) =>
        param(key, type),
      );
      const actions = Object.entries(TOOLS[name].actions ?? {}).map(([action, a]) => ({
        name: action,
        summary: a.summary,
        params: Object.keys(a.make(ctx).input.shape),
      }));
      return {
        name,
        server: admin.has(name) ? "Capsid Admin" : "Capsid",
        title: config.title,
        description: config.description,
        grant: TOOL_GRANTS[name] ?? "write",
        hints: config.annotations,
        actions,
        params,
      };
    });
}
