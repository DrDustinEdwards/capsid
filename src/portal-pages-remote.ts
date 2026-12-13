import { env } from "cloudflare:workers";

// The Portal's pages, rendered by their own Worker (capsid-portal-pages, dashboard/portal-worker.jsonc)
// through the PORTAL_PAGES service binding, so this Worker does not load the React Router build
// (0.8 MB) at start-up: the MCP door's first request after idle pays for what it runs, not for the
// Portal. wrangler.jsonc.example's alias names this file as "capsid-portal-pages"
// (src/portal-pages.d.ts); the tests resolve the same name to test/fixtures/portal-pages.ts.
interface PortalPages {
  render(
    request: Request,
    read: (path: string) => Promise<Response>,
    nonce: string,
  ): Promise<Response>;
  demo(
    request: Request,
    file: (path: string) => Promise<Response>,
    nonce: string,
  ): Promise<Response>;
}

const pages = () => (env as unknown as { PORTAL_PAGES: PortalPages }).PORTAL_PAGES;

export const renderPortalPage = (
  request: Request,
  read: (path: string) => Promise<Response>,
  nonce: string,
): Promise<Response> => pages().render(request, read, nonce);

export const renderDemoPage = (
  request: Request,
  file: (path: string) => Promise<Response>,
  nonce: string,
): Promise<Response> => pages().demo(request, file, nonce);
