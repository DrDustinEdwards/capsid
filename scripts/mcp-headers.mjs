// Claude Code's headersHelper for .mcp.json: sends this machine's agent key to /ops/mcp, which takes a bearer key and never OAuth.
// With no key file it prints no headers (a cloud session's network secret adds the key on the way out).
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const dir = join(homedir(), ".capsid");
const file = (() => {
  try {
    return readdirSync(dir)
      .filter((n) => /^agent-.+\.key$/.test(n))
      .sort()[0];
  } catch {
    return undefined;
  }
})();
const key = file ? readFileSync(join(dir, file), "utf8").trim() : "";
process.stdout.write(JSON.stringify(key ? { Authorization: `Bearer ${key}` } : {}));
