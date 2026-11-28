import { defaultScopes, type AgentGrant } from "../src/agents-schema";
import { adminAgentForEmail, type Agent } from "../src/agents";

// An unrestricted caller at one grant: write is the admin with no sign-in time (so exempt from
// step-up); read reads everything and holds no flag.
export function grantAgent(grant: AgentGrant, actor: string): Agent {
  const name = actor.includes(":") ? actor.slice(0, actor.indexOf(":")) : actor;
  const base = { ...adminAgentForEmail("test@example.com"), id: actor, name, actor };
  if (grant === "write") return { ...base, kind: "session" };
  return {
    ...base,
    kind: "session",
    admin: false,
    scopes: { ...defaultScopes([]), namespaces: "*" },
  };
}
