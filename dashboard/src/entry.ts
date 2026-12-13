// The Portal's own Worker (capsid-portal-pages, portal-worker.jsonc): Capsid's Worker calls these two
// methods through its PORTAL_PAGES service binding (../src/portal-pages-remote.ts), passing the
// request and the read callbacks by reference. It answers no request of its own. The pages are the
// build in build/worker/portal.js (worker.ts), kept free of the Workers runtime so dev/serve.ts
// can load it in Node; wrangler bundles this file with it.
// @ts-expect-error: the Workers runtime module has no types in this package, and wrangler bundles it.
import { WorkerEntrypoint } from "cloudflare:workers";
// @ts-expect-error: the build exists only after `npm run build:worker`.
import { renderDemoPage, renderPortalPage } from "../build/worker/portal.js";

type Read = (path: string) => Promise<Response>;

export class PortalPages extends WorkerEntrypoint {
  // What Capsid's /health calls: the Worker is there and answers.
  ping(): string {
    return "ok";
  }

  render(request: Request, read: Read, nonce: string): Promise<Response> {
    return renderPortalPage(request, read, nonce) as Promise<Response>;
  }

  demo(request: Request, file: Read, nonce: string): Promise<Response> {
    return renderDemoPage(request, file, nonce) as Promise<Response>;
  }
}

export default {
  fetch: () => new Response("not found", { status: 404 }),
};
