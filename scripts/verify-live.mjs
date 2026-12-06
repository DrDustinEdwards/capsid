#!/usr/bin/env node
// Exercises capsid's OAuth consent surface against a deployed worker. Read-only; stops at the Access 302 and never drives Access.
// Two requirements, or the gate passes against a broken server: (1) a form, never a redirect: a 302 at gate 3 means consent was
// skipped and the run is VOID, and the probe client is a fixed metadata document (scripts/cimd-probe-lib.mjs); (2) poll header
// assertions, never single-fetch: the first post-deploy read can return the previous version's headers.

import {
  COULD_NOT_RUN,
  EXIT_COULD_NOT_RUN,
  EXIT_REFUSED,
  ORIGIN,
  record,
  results,
} from "./live-gates/context.mjs";
import {
  gateAccessRedirect,
  gateConsentForm,
  gateCsp,
  gateSecurityHeaders,
} from "./live-gates/consent.mjs";
import { gateMcpCall, gatePortalHost } from "./live-gates/portal.mjs";
import {
  gateBackupFreshness,
  gateCanary,
  gateCimdAndDcr,
  gateHealth,
} from "./live-gates/service.mjs";

const clientId = await (async () => {
  await gateHealth();
  await gateBackupFreshness();
  await gateCanary();
  return gateCimdAndDcr();
})();

const upstream = (gate) =>
  results.find((r) => r.gate === gate)?.passed === COULD_NOT_RUN ? COULD_NOT_RUN : false;

if (clientId && clientId !== COULD_NOT_RUN) {
  const form = await gateConsentForm(clientId);
  await gateCsp(clientId);
  await gateSecurityHeaders(clientId);
  if (form && form !== COULD_NOT_RUN) await gateAccessRedirect(clientId, form);
  else
    record(
      "5 approve redirects to Access",
      upstream("3 consent form renders"),
      "skipped: gate 3 did not yield a usable form",
    );
} else {
  record(
    "3 consent form renders",
    upstream("2 CIMD, DCR allowlisted"),
    "skipped: no probe client from gate 2",
  );
}
await gatePortalHost();
await gateMcpCall();

const failed = results.filter((r) => r.passed === false);
const norun = results.filter((r) => r.passed === COULD_NOT_RUN);
console.log(
  `\n${results.length - failed.length - norun.length}/${results.length} gates passed against ${ORIGIN}`,
);
if (failed.length) {
  console.log(`FAILED GATES: ${failed.map((f) => f.gate).join(", ")}`);
  if (norun.length) console.log(`COULD NOT RUN: ${norun.map((f) => f.gate).join(", ")}`);
  process.exitCode = EXIT_REFUSED;
} else if (norun.length) {
  console.log(
    `COULD NOT RUN: ${norun.map((f) => f.gate).join(", ")}. No gate refused this deploy; exiting ${EXIT_COULD_NOT_RUN} so it is not rolled back.`,
  );
  process.exitCode = EXIT_COULD_NOT_RUN;
}
