# Capsid screenshots

`health-light.png` is the Portal's Health view (light theme, 1440 x 900) drawn from sample data only:
`dashboard/dev/sample-feed.json` and the fixtures in `dashboard/dev/fixtures/`. None of it comes from
the live Worker, and none may. Hosts are `*.example.com`, people are `@example.com`, namespaces are
`sample-*`. To redraw it, run `npm --prefix dashboard run build && npm --prefix dashboard run serve`
and capture http://localhost:4174/health.

`explorer-light.png` (1440 x 900, light theme) is not the Portal and is the one exception to the
sample-data rule above. It shows the system explorer's home page, built locally from master with
`explorer/build.mjs` from public data only: the model from `system/model.json` passed through
`toPublic` (12 public systems and 5 private ones, the counts the live document reports) and the
numbers from the live `/public/stats/v1.json` document as of 2026-10-14. Everything in it is
already published at capsid.dustinedwards.info. The README links it to the live explorer.
