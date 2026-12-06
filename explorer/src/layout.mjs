// The explorer's shared frame: addresses, navigation, the page layout, head and footer, and the small blocks every page uses. Pure.
import { patchSvg } from "capsomer/behavior/manual";
import { familyFooterHtml } from "capsomer/behavior/family-footer";
import { letterheadHtml } from "capsomer/behavior/site-header";
import { escapeHtml } from "@dustinedwards/site-runtime/html";
import { pageTagsHtml } from "@dustinedwards/site-runtime/page-tags";
import { defineHead, headHtml } from "@drdustinedwards/site-helpers/head";
import { sectionOf } from "@drdustinedwards/site-helpers/site-map";
import { iconLinks } from "@drdustinedwards/site-helpers/icons";
import { jsonLd } from "@drdustinedwards/site-helpers/schema";

export const SITE = "https://dustinedwards.info";

export const ORIGIN = "https://capsid.dustinedwards.info";

/**
 * The Search for Agents lines and the Web Analytics beacon, written here instead of by the edge (the token is
 * dustinedwards.info's, public in every page). Every page leaves the Worker with no-transform (worker.mjs), because
 * either edit dropped the page's ETag and a repeat visit downloaded the page again.
 */
const EDGE_TAGS = pageTagsHtml({ token: "000167977dd94619889112c24865d522", origin: ORIGIN });

export const INDEXNOW_KEY = "a2cbc5ceca2a712d80485582eb13b926";

export const RING_NAMES = {
  core: "Runs everything",
  shared: "Shared parts",
  used: "What people use",
};

export const VERB = {
  installs: ["installs", "is installed by"],
  "publishes-to": ["publishes to", "is published to by"],
  coordinates: ["coordinates", "is coordinated by"],
  watches: ["watches", "is watched by"],
  reads: ["reads", "is read by"],
  writes: ["writes to", "is written to by"],
  deploys: ["deploys", "is deployed by"],
  serves: ["serves", "is served by"],
};

/** @param {string} id */
export const systemPath = (id) => `/s/${id}/`;

/** @param {string} id */
export const containersPath = (id) => `/s/${id}/containers/`;

/** @param {string} id */
export const sitePath = (id) => `${SITE}/systems/${id}`;

/** @param {string} id */
export const flowPath = (id) => `/flows/${id}/`;

/** @param {string} id @param {number} n */
export const stepPath = (id, n) => `/flows/${id}/${n}/`;

/** @param {{ id: string, system: string }} c */
export const partPath = (c) => `${containersPath(c.system)}#part-${c.id}`;

const NAV = [
  ["/", "Overview"],
  ["/systems/", "Systems"],
  ["/flows/", "Flows"],
  ["/tools/", "Tools"],
  ["/numbers/", "Numbers"],
  ["/code/", "Code"],
];

const NAMES = Object.fromEntries(NAV);

const LISTS = ["/systems/", "/flows/", "/tools/", "/code/"];

const NAV_SECTIONS = [
  ...NAV.map(([href, heading]) => ({
    id: href,
    heading,
    to: href,
    roots: href === "/" ? ["/"] : href === "/systems/" ? ["/systems", "/s"] : [href.slice(0, -1)],
  })),
  { id: "", heading: "", to: null, roots: [] },
];

/** @param {string} path */
const navSection = (path) =>
  /^\/s\/[^/]+\/code\//.test(path) ? "/code/" : sectionOf(path, NAV_SECTIONS);

const CARD = {
  url: "/assets/og-card.png",
  width: 1200,
  height: 630,
  alt: "A travel poster: Visit Capsid. AI agents say it's done. Capsid checks.",
};

export const head = defineHead({
  origin: ORIGIN,
  siteName: "Capsid",
  image: CARD,
  suffix: ", Capsid",
  locale: "en_US",
});

const ICON_LINKS = iconLinks()
  .map(
    (link) =>
      `<link ${Object.entries(link)
        .map(([name, value]) => `${name}="${value}"`)
        .join(" ")}>`,
  )
  .join("\n");

// No inline script or style, so the policy in _headers needs no hash (JSON-LD is data, not script). The 404 says
// noindex and claims no canonical; `noindex` keeps the search page out of search, its results being already listed.
/** @param {{ title: string, description: string, path: string, body: string, asOf: string, wide?: boolean, data?: Record<string, unknown>[], fullTitle?: boolean, parent?: [string, string], noindex?: boolean }} page */
export function layout({
  title,
  description,
  path,
  body,
  asOf,
  wide = false,
  data = [],
  fullTitle,
  parent,
  noindex = false,
}) {
  const here = navSection(path);
  const missing = path === "/404";
  // Every page is served at its slash, so the canonical and the trail keep it (Prelum's own trail drops it).
  const section = here && here !== "/" && here !== path ? [[here, NAMES[here]]] : [];
  const trail = [["/", NAMES["/"]], ...section, ...(parent ? [parent] : []), [path, title]].map(
    ([href, name]) => ({ name, path: href }),
  );
  const pageType = LISTS.includes(path) ? "CollectionPage" : undefined;
  const tags = head({
    path,
    title,
    fullTitle,
    description,
    noindex: missing || noindex,
    keepTrailingSlash: true,
    breadcrumbs: path === "/" ? false : trail,
    pageType,
  });
  const headMarkup = headHtml([
    ...tags.filter((tag) => !(missing && "tagName" in tag && tag.rel === "canonical")),
    ...data.map(jsonLd),
  ]);
  return `<!doctype html>
<html lang="en" data-cap-site="capsid" data-family="teal">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="text-scale" content="scale">
${headMarkup}
${ICON_LINKS}
<link rel="preload" href="/fonts/inter-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="/assets/capsomer.css">
${body.includes('class="enarratio') ? '<link rel="stylesheet" href="/assets/enarratio.css">\n' : ""}<link rel="stylesheet" href="/assets/explorer.css">
<script src="/assets/theme.js"></script>
<script type="module" src="/assets/explorer.js"></script>
${EDGE_TAGS}
</head>
<body>
${header(here, path)}
<main id="main" tabindex="-1" class="${wide ? "wide" : "cap-page"}">
${path === "/" ? "" : manualHead(path)}${numbered(body, path)}
${titleBlock(path, asOf)}
</main>
${footer(asOf)}
</body>
</html>
`;
}

/** @param {string} here the current section @param {string} path */
function header(here, path) {
  const current = NAV.find(([href]) => href === here || href === path)?.[1];
  return letterheadHtml({
    name: "Capsid",
    mark: '<img src="/icon.svg" alt="" width="32" height="32">',
    links: NAV.map(([href, label]) => [href, href === "/" ? "Home" : label]),
    current: current === "Overview" ? "Home" : current,
    search: { action: "/search/", label: "Search Capsid" },
  });
}

// The section is n.0 and each heading n.1, n.2 and on, as the NASA Graphics Standards Manual numbers its parts.
const SECTIONS = [...NAV, ["/search/", "Search"]].map(([href, label], i) => ({
  href,
  label,
  no: i + 1,
}));

/** @param {string} href */
export const sectionAt = (href) => SECTIONS.find((section) => section.href === href);

/** @param {string} path */
const sectionFor = (path) => sectionAt(path === "/search/" ? path : navSection(path));

/** @param {string} path */
export function manualHead(path) {
  const section = sectionFor(path);
  if (!section) return "";
  return `<div class="cap-running-head" aria-hidden="true"><span class="cap-running-head-name"><span class="cap-running-head-no">${section.no}</span>${section.label}</span></div>`;
}

/** @param {string} path @param {string} asOf */
function titleBlock(path, asOf) {
  const section = sectionFor(path);
  if (!section) return "";
  const cell = (/** @type {string} */ label, /** @type {string} */ value, bold = false) =>
    `<div class="cap-form-boxes-box"${bold ? ' data-weight="bold"' : ""}><dt>${label}</dt><dd>${value}</dd></div>`;
  return `<dl class="cap-form-boxes title-block" aria-hidden="true">${cell("Site", ORIGIN.replace("https://", ""))}${cell("Section", `${section.no} ${section.label}`)}${cell("Data of", escapeHtml(asOf))}${cell("Page", section.href === path ? `${section.no}.0` : String(section.no), true)}</dl>`;
}

// A heading kept for screen readers alone keeps no number, nor does one inside a Capsomer component or one marked
// plain (a flow's steps, swapped in place).
/** @param {string} body @param {string} path */
function numbered(body, path) {
  const section = sectionFor(path);
  if (!section) return body;
  let n = 0;
  return body.replace(/<h2(\s[^>]*)?>/g, (tag, attrs = "") =>
    /class="cap-|data-plain/.test(attrs) ? tag : `<h2${attrs} data-no="${section.no}.${++n}">`,
  );
}

/** @param {string} asOf */
function footer(asOf) {
  /** @param {{ href: string, label: string, no: number }} s */
  const link = ({ href, label, no }) =>
    `<li><a href="${href}"><span class="foot-no" aria-hidden="true">${no}.0</span>${label}</a></li>`;
  const half = Math.ceil(SECTIONS.length / 2);
  const center = `<div class="cap-family-footer-center">
<div><p class="cap-family-footer-center-name">Capsid</p><p class="cap-family-footer-about">An open-source MCP server for AI coding agents. This site runs on one live Capsid server and rebuilds every day from its public data.</p></div>
<div class="cap-family-footer-columns">
<nav aria-label="Every section"><ul class="cap-family-footer-links">${SECTIONS.slice(0, half).map(link).join("")}</ul></nav>
<ul class="cap-family-footer-links" aria-label="More sections">${SECTIONS.slice(half).map(link).join("")}</ul>
<ul class="cap-family-footer-links"><li><a href="https://github.com/DrDustinEdwards/capsid">Source, MIT licensed</a></li><li><a href="https://github.com/DrDustinEdwards/capsid#installation">Install it</a></li></ul>
</div>
<p class="cap-family-footer-stamp"><span>Data as of ${escapeHtml(asOf)}</span><span>Days counted to midnight UTC</span><span>Private systems shown without links to their code</span></p>
</div>`;
  return `<footer class="foot"><div class="cap-page">${familyFooterHtml({ site: "capsid", center, statement: STATEMENT_PATH })}</div></footer>`;
}

/** @param {Array<[string, string]>} trail earlier pages as [href, name] @param {string} here @param {string} title @param {string} [lead] html */
export function pageHead(trail, here, title, lead) {
  const crumbs = trail.length
    ? `<nav class="cap-direction crumbs" aria-label="Breadcrumb"><ol>${trail.map(([href, name]) => `<li><a href="${href}">${escapeHtml(name)}</a></li>`).join("")}<li><span aria-current="page">${escapeHtml(here)}</span></li></ol></nav>`
    : "";
  return `<div class="page-head cap-layout-grid">${crumbs}<h1>${title}</h1>${lead ? `<p class="lead">${lead}</p>` : ""}</div>`;
}

/** @param {number} total @param {number} n */
export const rollBlocks = (total, n) =>
  `<ol class="cap-roll" aria-hidden="true">${Array.from({ length: total }, (_, i) => `<li data-state="${i + 1 < n ? "done" : i + 1 === n ? "now" : "ahead"}"></li>`).join("")}</ol>`;

/** @param {import("./flow-pages.mjs").Flow} f @param {string} no the flow's number, as 3.1 */
export const patch = (f, no) =>
  patchSvg({ id: f.id, name: f.name, foot: `Capsid ${no}`, count: f.steps.length, unit: "steps" });

/** @param {string} value @param {string} label @param {string} [href] */
export const readingBox = (value, label, href) =>
  `<div class="cap-form-boxes-box"><dt>${href ? `<a href="${href}">${escapeHtml(label)}</a>` : escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd></div>`;

// A table wider than a phone scrolls in its own box, which a keyboard can reach, rather than widening the page.
/** @param {string} id @param {string} inner @param {string} label */
export const scroller = (id, inner, label) =>
  `<div class="scroller" id="${id}" role="region" aria-label="${escapeHtml(label)}" tabindex="0">${inner}</div>`;

// The model writes each step as "Name: what happens"; one without a name is called by its number.
/** @param {{ n: number, text: string }} st */
export function stepWords(st) {
  const [head, ...rest] = st.text.split(": ");
  const said = rest.length ? rest.join(": ") : st.text;
  return {
    name: rest.length ? head : `Step ${st.n}`,
    text: said.charAt(0).toUpperCase() + said.slice(1),
  };
}

/** A rate as a whole percent, or to one place where rounding would say all or none when it was not (99.9% up). */
export const percent = (/** @type {number | null} */ rate) => {
  if (rate === null) return "not enough data yet";
  const whole = Math.round(rate * 100);
  return (whole === 100 && rate < 1) || (whole === 0 && rate > 0)
    ? `${(Math.floor(rate * 1000) / 10).toFixed(1)}%`
    : `${whole}%`;
};

export const STATEMENT_PATH = "/accessibility/";
