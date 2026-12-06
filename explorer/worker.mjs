// The explorer's Worker (README.md): site-runtime's staticSite with Prelum's training reservation on top. Reports go
// to Capsid's /csp-report, and the asset server keeps the trailing slash, so there is no canonical redirect.
import { serveMarkdownCopies } from "@drdustinedwards/site-helpers/llms";
import { TDM_RESERVATION_HEADERS } from "@drdustinedwards/site-helpers/robots";
import { preloads } from "@dustinedwards/site-runtime/preload";
import { capsid } from "@dustinedwards/site-runtime/sites";
import { staticSite } from "@dustinedwards/site-runtime/static-site";

/**
 * What every page blocks on or paints first: the two stylesheets and the Inter face
 * every page links (src/pages.mjs; enarratio.css only on a page with a chart, so it is not preloaded). The names are not hashed; the test holds them to the pages' links.
 */
export const PAGE_PRELOADS = preloads([
  { href: "/assets/capsomer.css", as: "style" },
  { href: "/assets/explorer.css", as: "style" },
  { href: "/fonts/inter-latin-wght-normal.woff2", as: "font", type: "font/woff2" },
]);

const site = staticSite({
  site: capsid,
  siteName: "Capsid",
  headers: TDM_RESERVATION_HEADERS,
  preload: PAGE_PRELOADS.header,
  reportPath: null,
  canonical: false,
  // No edge rewriting of a page, which dropped its ETag: src/layout.mjs writes the beacon and the search lines itself.
  untransformedPages: true,
});

// Each page's Markdown copy and llms-full.txt are files build.mjs writes; serveMarkdownCopies answers them.
export default { fetch: serveMarkdownCopies(site.fetch, { origin: capsid.origin }) };
