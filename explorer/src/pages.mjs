// Pure: no file, network or clock; build.mjs writes what these return. A private system has a page that says so, so no
// link 404s. Times of day never appear: the documents carry a date and nothing finer.
import { tiesOf } from "capsomer/behavior/system-map";
import { escapeHtml } from "@dustinedwards/site-runtime/html";
import { accessibilityStatement } from "@drdustinedwards/site-helpers/accessibility";
import {
  codeBySystem,
  codeHome,
  codeIndexPage,
  codePages,
  codePath,
  codeSummary,
  codeTotals,
  riskiest,
} from "./code.mjs";
import { homePage } from "./home.mjs";
import { numbersPage } from "./numbers.mjs";
import { searchIndex, searchPage } from "./search.mjs";
import { toolPages } from "./tools.mjs";
import {
  RING_NAMES,
  VERB,
  systemPath,
  containersPath,
  sitePath,
  flowPath,
  stepPath,
  layout,
  pageHead,
  scroller,
  STATEMENT_PATH,
} from "./layout.mjs";
import {
  mapData,
  familyMap,
  flowsOf,
  flowLinks,
  flowPage,
  flowsIndexPage,
  stepPage,
} from "./flow-pages.mjs";

/** @param {any} model @param {string} id @param {string} asOf @param {any[]} [maps] its code maps, if it has any @param {any} [home] the system whose code pages hold its repo, when it shares one */
function systemPage(model, id, asOf, maps = [], home) {
  const s = model.systems.find((/** @type {any} */ x) => x.id === id);
  if (!s) throw new Error(`no system ${id}`);
  const parts = model.containers.filter((/** @type {any} */ c) => c.system === id);
  const own = ownParts(parts);
  const repos = !s.private && !s.hide_repo_link ? (s.repos ?? []) : [];
  const ties = tiesOf(mapData(model)).get(id);
  const connections = (ties?.uses.length ?? 0) + (ties?.usedBy.length ?? 0);
  const facts = [
    ["Ring", RING_NAMES[/** @type {keyof typeof RING_NAMES} */ (s.ring)]],
    ["Kind", s.family],
    ...(s.domain
      ? [["Address", `<a href="https://${escapeHtml(s.domain)}">${escapeHtml(s.domain)}</a>`]]
      : []),
    ...(repos.length
      ? [
          [
            "Source",
            repos
              .map(
                (/** @type {string} */ r) =>
                  `<a href="${escapeHtml(r)}">${escapeHtml(r.replace(/^https:\/\/github\.com\//, "")).replace("/", "/<wbr>")}</a>`,
              )
              .join("<br>"),
          ],
        ]
      : []),
    ["Visibility", s.private ? "Private" : "Public"],
    ...(own.length ? [["Parts", `<a href="${containersPath(id)}">${own.length}</a>`]] : []),
    ["Connections", String(connections)],
    ...(maps.length
      ? [["Code", `<a href="${codePath(id)}">${escapeHtml(codeSummary(maps))}</a>`]]
      : home
        ? [
            [
              "Code",
              `<a href="${codePath(home.id)}">Measured with ${escapeHtml(home.name)}, which shares its repo</a>`,
            ],
          ]
        : []),
    ["Write-up", `<a href="${sitePath(id)}">${escapeHtml(s.name)} on dustinedwards.info</a>`],
  ];
  const lead = s.description
    ? escapeHtml(s.description)
    : s.private
      ? "Private: its repo is not public."
      : "";
  const drawing = `<div class="map-host">${familyMap(model, { id: "system-map", system: id, label: `${s.name} in the network`, headingLevel: 3 })}</div>`;
  const body = `${pageHead(
    [
      ["/", "Overview"],
      ["/systems/", "Systems"],
    ],
    s.name,
    escapeHtml(s.name),
    lead,
  )}
<dl class="readings readings-facts">${facts.map(([k, v]) => `<div class="reading"><dt>${escapeHtml(k)}</dt><dd>${v}</dd></div>`).join("")}</dl>
<section aria-labelledby="inside-title"><h2 id="inside-title">How it connects</h2>
${own.length ? `<p class="section-sub"><a href="${containersPath(id)}">Inside ${escapeHtml(s.name)}</a></p>` : ""}
${drawing}</section>
${flowLinks(model, id)}
${maps.length ? riskiest(id, maps) : ""}`;
  return layout({
    title: s.name,
    description: `${s.description ?? (s.private ? `${s.name} is private.` : s.name)} ${own.length ? `Its ${own.length} parts and ${connections} connections` : `Its ${connections} connections`}${maps.length ? ", and its code scored for risk" : ""}, on Capsid's map of the network.`,
    path: systemPath(id),
    body,
    asOf,
  });
}

/** @param {any[]} parts */
const ownParts = (parts) => parts.filter((c) => c.kind !== "external");

/** @param {any} model @param {string} id @param {string} asOf */
function containersPage(model, id, asOf) {
  const s = model.systems.find((/** @type {any} */ x) => x.id === id);
  const parts = model.containers.filter((/** @type {any} */ c) => c.system === id);
  if (!s || parts.length === 0) throw new Error(`no containers page for ${id}`);
  const own = ownParts(parts);
  const outside = parts.filter((/** @type {any} */ c) => c.kind === "external");
  const byId = new Map(parts.map((/** @type {any} */ c) => [c.id, c]));
  const wires = model.relationships.filter(
    (/** @type {any} */ r) => byId.has(r.from) && byId.has(r.to),
  );
  const inside = `${own.length === 1 ? "its one part, what it runs on, and how it connects" : `its ${own.length} parts, what each runs on, and how they connect`}${outside.length ? `, plus ${outside.length === 1 ? "the one outside system" : `the ${outside.length} outside systems`} it works with` : ""}`;
  const body = `${pageHead(
    [
      ["/", "Overview"],
      ["/systems/", "Systems"],
      [systemPath(id), s.name],
    ],
    "Inside",
    `Inside ${escapeHtml(s.name)}`,
    `${inside[0].toUpperCase()}${inside.slice(1)}.`,
  )}
${scroller(
  "parts",
  `<table class="cap-table"><caption>The parts of ${escapeHtml(s.name)}</caption>
<thead><tr><th scope="col">Part</th><th scope="col">Kind</th><th scope="col">Runs on</th><th scope="col">What it does</th></tr></thead>
<tbody>${own.map((/** @type {any} */ c) => `<tr id="part-${escapeHtml(c.id)}"><th scope="row">${escapeHtml(c.name)}</th><td>${escapeHtml(c.kind)}</td><td>${escapeHtml(c.technology)}</td><td data-wrap>${escapeHtml(c.description ?? "")}</td></tr>`).join("")}</tbody></table>`,
  `The parts of ${s.name}`,
)}
${
  outside.length
    ? `<section aria-labelledby="outside-title"><h2 id="outside-title">Outside it</h2>
<ul>${outside.map((/** @type {any} */ c) => `<li id="part-${escapeHtml(c.id)}"><strong>${escapeHtml(c.name)}</strong> (${escapeHtml(c.technology)})${c.description ? `: ${escapeHtml(c.description)}` : ""}</li>`).join("")}</ul>
</section>`
    : ""
}
<section aria-labelledby="wires-title"><h2 id="wires-title">How they connect</h2>
${wires.length ? `<ul class="wires">${wires.map((/** @type {any} */ r) => `<li>${escapeHtml(byId.get(r.from).name)} <span class="verb">${escapeHtml(VERB[/** @type {keyof typeof VERB} */ (r.kind)]?.[0] ?? r.kind)}</span> ${escapeHtml(byId.get(r.to).name)}</li>`).join("")}</ul>` : "<p>None drawn.</p>"}
</section>
${flowLinks(model, id)}`;
  return layout({
    title: `Inside ${s.name}`,
    description: `Inside ${s.name}: ${inside}, on Capsid's map of the network.`,
    path: containersPath(id),
    parent: [systemPath(id), s.name],
    body,
    asOf,
  });
}

/** @param {any} model @param {Map<string, any[]>} bySystem @param {string} asOf */
function systemsPage(model, bySystem, asOf) {
  const map = familyMap(model, {
    id: "family",
    label: "Every system, by what it is for",
    caption:
      "Capsid at the core, the shared packages around it, and what people use, by group, on the outside. Point at a system to light what it uses and what uses it, or open it.",
    headingLevel: 2,
  });
  const ties = tiesOf(mapData(model));
  const count = (/** @type {string} */ id) =>
    (ties.get(id)?.uses.length ?? 0) + (ties.get(id)?.usedBy.length ?? 0);
  const modules = (/** @type {string} */ id) =>
    (bySystem.get(id) ?? []).reduce((n, m) => n + m.modules.length, 0);
  const rows = model.systems
    .map(
      (/** @type {any} */ s) =>
        `<tr data-item data-kinds="${escapeHtml(s.ring)}${s.private ? " private" : ""}" data-text="${escapeHtml(`${s.name} ${s.domain ?? ""} ${s.family} ${s.description ?? ""}`.toLowerCase())}"><th scope="row"><a href="${systemPath(s.id)}">${escapeHtml(s.name)}</a></th><td>${escapeHtml(RING_NAMES[/** @type {keyof typeof RING_NAMES} */ (s.ring)])}</td><td>${escapeHtml(s.family)}</td><td>${s.domain ? escapeHtml(s.domain) : ""}</td><td data-sort="${ownParts(model.containers.filter((/** @type {any} */ c) => c.system === s.id)).length}">${ownParts(model.containers.filter((/** @type {any} */ c) => c.system === s.id)).length}</td><td data-sort="${count(s.id)}">${count(s.id)}</td><td data-sort="${modules(s.id)}">${modules(s.id) || ""}</td><td>${s.private ? "Private" : "Public"}</td></tr>`,
    )
    .join("");
  const chips = [
    ["all", "All"],
    ["core", "Runs everything"],
    ["shared", "Shared parts"],
    ["used", "What people use"],
    ["private", "Private"],
  ];
  const body = `${pageHead([], "Systems", "The network of systems")}
<section aria-labelledby="family-title">${map}</section>
<section aria-labelledby="table-title"><h2 id="table-title">Every system</h2>
<div class="filter-bar" data-filter="systems" hidden>
<label class="cap-sr-only" for="sys-q">Filter the systems</label>
<input class="cap-input" id="sys-q" type="search" placeholder="Filter by name, address or kind" autocomplete="off" data-filter-q>
<div class="chips" role="group" aria-label="Show">${chips.map(([k, label], i) => `<button type="button" class="cap-btn" data-size="sm" data-chip="${k}" aria-pressed="${i ? "false" : "true"}">${label}</button>`).join("")}</div>
<p class="hint" role="status" data-filter-count></p>
</div>
${scroller(
  "systems-table",
  `<table class="cap-table" data-sortable><caption>Every system, with its parts, connections and measured modules</caption>
<thead><tr><th scope="col">System</th><th scope="col">Ring</th><th scope="col">Kind</th><th scope="col">Address</th><th scope="col">Parts</th><th scope="col">Connections</th><th scope="col">Modules</th><th scope="col">Visibility</th></tr></thead>
<tbody>${rows}</tbody></table>`,
  "Every system table",
)}
<p class="hint" data-filter-empty hidden>No system matches that.</p>
</section>`;
  return layout({
    title: "Systems",
    description: `The ${model.systems.length} systems this Capsid server runs and how they connect, with Capsid at the core.`,
    path: "/systems/",
    body,
    asOf,
  });
}

/** @param {string} asOf */
function accessibilityPage(asOf) {
  const statement = accessibilityStatement({
    siteName: "The Capsid explorer",
    contact: {
      href: "https://dustinedwards.info/contact",
      label: "the contact page on dustinedwards.info",
    },
    date: "2026-11-01",
    capsomer: true,
    links: "marked",
  });
  return layout({
    title: statement.title,
    description: statement.description,
    path: STATEMENT_PATH,
    body: `<h1>${escapeHtml(statement.title)}</h1>\n<div class="statement">${statement.html}</div>`,
    asOf,
  });
}

/** @param {string} asOf */
function notFoundPage(asOf) {
  return layout({
    title: "Not found",
    description: "No page here.",
    path: "/404",
    body: `<h1>Nothing here</h1><p class="lead">No page lives at this address. Try <a href="/systems/">the systems</a> or <a href="/search/">search</a>.</p>`,
    asOf,
  });
}

/** @param {any} model @param {any} stats @param {any} [code] @param {any[]} [tools] @returns {Array<[string, string]>} */
export function allPages(model, stats, code = null, tools = []) {
  const asOf = stats.as_of;
  const bySystem = codeBySystem(model, code);
  const totals = codeTotals(model, bySystem);
  /** @type {Array<[string, string]>} */
  const pages = [
    ["/", homePage(model, stats, tools, totals)],
    ["/systems/", systemsPage(model, bySystem, asOf)],
    ["/flows/", flowsIndexPage(model, asOf)],
    ["/numbers/", numbersPage(stats)],
    ["/code/", codeIndexPage(model, bySystem, totals, asOf)],
    ["/search/", searchPage(asOf)],
  ];
  for (const s of model.systems) {
    pages.push([
      systemPath(s.id),
      systemPage(model, s.id, asOf, bySystem.get(s.id), codeHome(model, bySystem, s.id)),
    ]);
    if (model.containers.some((/** @type {any} */ c) => c.system === s.id))
      pages.push([containersPath(s.id), containersPage(model, s.id, asOf)]);
  }
  for (const f of flowsOf(model)) {
    pages.push([flowPath(f.id), flowPage(model, f, asOf)]);
    for (const st of f.steps) pages.push([stepPath(f.id, st.n), stepPage(model, f, st.n, asOf)]);
  }
  pages.push(...toolPages(tools, asOf));
  pages.push(...codePages(model, bySystem, asOf));
  pages.push([STATEMENT_PATH, accessibilityPage(asOf)]);
  pages.push(["/404", notFoundPage(asOf)]);
  return pages;
}

/** @param {any} model @param {any} code @param {any[]} tools */
export const searchDocument = (model, code, tools) =>
  searchIndex(model, codeBySystem(model, code), flowsOf(model), tools);
