// The flow pages: a flow's page, its steps, the flows index and the system map's flows. Pure.
import { modelMapData, systemMapHtml } from "capsomer/behavior/system-map";
import { escapeHtml } from "@dustinedwards/site-runtime/html";
import {
  systemPath,
  flowPath,
  stepPath,
  partPath,
  layout,
  sectionAt,
  pageHead,
  rollBlocks,
  patch,
  stepWords,
} from "./layout.mjs";

export const mapData = (/** @type {any} */ model) => modelMapData(model, systemPath);

/** @param {any} model @param {import("capsomer/behavior/system-map").SystemMapOptions} options */
export const familyMap = (model, options) =>
  systemMapHtml({ ...mapData(model), flows: mapFlows(flowsOf(model)) }, options);

// Everything is public (a private system only lacks its repo link), so the build stops only for a line the map
// lacks or a part it does not hold (design section 4).
/**
 * @typedef {{ id: string, system: string, name: string }} Part
 * @typedef {{ n: number, from: Part, to: Part, toward: string, kind: string, text: string, lights: Part[], touches: Part[] }} Step
 * @typedef {{ id: string, name: string, description?: string, steps: Step[] }} Flow
 */

/** @param {any} model @param {any} flow @returns {Flow} */
export function resolveFlow(model, flow) {
  const edges = new Map(model.relationships.map((/** @type {any} */ r) => [r.id, r]));
  const parts = new Map(model.containers.map((/** @type {any} */ c) => [c.id, c]));
  const steps = flow.steps.map((/** @type {any} */ st, /** @type {number} */ i) => {
    const where = `flow ${flow.id} step ${i + 1}`;
    /** @param {string} id @returns {Part} */
    const part = (id) => {
      const c = parts.get(id);
      if (!c) throw new Error(`${where} touches ${id}, which is not a part in the public model`);
      return { id: c.id, system: c.system, name: c.name };
    };
    const edge = edges.get(st.relationship);
    if (!edge)
      throw new Error(
        `${where} rides ${st.relationship}, which is not a relationship in the public model`,
      );
    if (st.toward !== edge.from && st.toward !== edge.to)
      throw new Error(`${where} goes toward ${st.toward}, which is not an end of ${edge.id}`);
    const from = part(edge.from);
    const to = part(edge.to);
    const lights = (st.lights ?? []).map(part);
    const touches = [from, to, ...lights].filter(
      (p, k, all) => all.findIndex((q) => q.id === p.id) === k,
    );
    return {
      n: i + 1,
      from,
      to,
      toward: st.toward,
      kind: edge.kind,
      text: st.text,
      lights,
      touches,
    };
  });
  return { id: flow.id, name: flow.name, description: flow.description, steps };
}

/** @param {any} model @returns {Flow[]} */
export const flowsOf = (model) =>
  (model.flows ?? []).map((/** @type {any} */ f) => resolveFlow(model, f));

/** @param {any} model @param {string} id */
export function flowLinks(model, id) {
  const flows = flowsOf(model).filter((f) =>
    f.steps.some((st) => st.touches.some((p) => p.system === id)),
  );
  if (!flows.length) return "";
  return `<section aria-labelledby="flows-title"><h2 id="flows-title">Flows through it</h2>
<ul>${flows.map((f) => `<li><a href="${flowPath(f.id)}">${escapeHtml(f.name)}</a>, in ${f.steps.length} steps${f.description ? `: ${escapeHtml(f.description)}` : ""}</li>`).join("")}</ul>
</section>`;
}

/** @param {Step} st @param {Part} p */
export function role(st, p) {
  const end = p.id === st.from.id || p.id === st.to.id;
  if (end && p.id === st.toward) return "step arrives";
  if (end) return "step starts";
  return "also used";
}

/** @param {Flow} f @param {number} [current] */
function stepList(f, current) {
  return `<ol class="flow-steps" data-swap="steps">${f.steps
    .map((st) => {
      const w = stepWords(st);
      return `<li><a href="${stepPath(f.id, st.n)}" data-go="${st.n}"${st.n === current ? ' aria-current="step"' : ""}><span class="step-name">${escapeHtml(w.name)}</span> ${escapeHtml(w.text)}</a></li>`;
    })
    .join("")}</ol>`;
}

/** @param {Flow[]} flows */
const mapFlows = (flows) =>
  flows.map((f) => ({
    id: f.id,
    name: f.name,
    description: f.description,
    steps: f.steps.map((x) => ({
      from: x.from.id,
      to: x.to.id,
      toward: x.toward,
      text: x.text,
      lights: x.lights.map((p) => p.id),
    })),
  }));

/** @param {any} model @param {Flow} f */
function flowHome(model, f) {
  /** @type {Map<string, number>} */
  const n = new Map();
  for (const st of f.steps) for (const p of st.touches) n.set(p.system, (n.get(p.system) ?? 0) + 1);
  const best = [...n].reduce((a, b) => (b[1] > a[1] ? b : a), ["", 0])[0];
  return model.systems.find((/** @type {any} */ s) => s.id === best);
}

/** @param {any} model @param {Flow} f @param {number} n @param {string} id @param {2 | 3} level */
function flowMap(model, f, n, id, level) {
  const home = flowHome(model, f);
  return systemMapHtml(
    { ...mapData(model), flows: mapFlows([f]) },
    {
      id,
      system: home.id,
      only: "inside",
      label: `${f.name}, over the parts of ${home.name}`,
      headingLevel: level,
      flow: { id: f.id, step: n },
    },
  );
}

/** @param {any} model @param {Flow} f @param {string} asOf */
export function flowPage(model, f, asOf) {
  const stage = flowStage(model, [f], f, "flow-map");
  const no = `${sectionAt("/flows/")?.no}.${flowsOf(model).findIndex((x) => x.id === f.id) + 1}`;
  const body = `<div class="patched">${pageHead(
    [
      ["/", "Overview"],
      ["/flows/", "Flows"],
    ],
    f.name,
    escapeHtml(f.name),
    escapeHtml(f.description ?? `${f.steps.length} steps.`),
  )}${patch(f, no)}</div>
${stage ? `<div class="flow-stage" data-ui>${stage}</div>` : ""}
<section aria-labelledby="steps-title"><h2 id="steps-title">Every step</h2>${bands(f)}</section>
<p><a class="cap-btn" data-variant="primary" href="${stepPath(f.id, 1)}">Step through it, one page a step</a></p>`;
  return layout({
    title: f.name,
    description: f.description ?? f.name,
    path: flowPath(f.id),
    body,
    asOf,
  });
}

/** @param {Flow} f @param {boolean} [brief] */
const bands = (f, brief = false) =>
  `<ol class="bands${brief ? " bands-brief" : ""}">${f.steps
    .map((st) => {
      const w = stepWords(st);
      return brief
        ? `<li><a href="${stepPath(f.id, st.n)}"><span class="band-name">${escapeHtml(w.name)}</span></a></li>`
        : `<li><a href="${stepPath(f.id, st.n)}"><span class="band-text"><span class="band-name">${escapeHtml(w.name)}</span>${escapeHtml(w.text)}</span><span class="band-parts">${st.touches.map((p) => `<span class="part-name">${escapeHtml(p.name)}</span>`).join("")}</span></a></li>`;
    })
    .join("")}</ol>`;

/** @param {any} model @param {Flow[]} flows every flow the drawing can switch to @param {Flow} shown @param {string} id @param {boolean} [play] whether a Play button follows it (the tour steps it by scrolling instead) */
export function flowStage(model, flows, shown, id, play = true) {
  const map = flowMap(model, shown, 1, id, 2);
  const host = `<div class="map-host flow-map" data-flow="${escapeHtml(shown.id)}" data-step="1" data-steps="${shown.steps.length}" data-player>${map}</div>`;
  if (!play) return host;
  return `${host}
<p class="hero-play"><button class="cap-btn" type="button" data-autoplay hidden>Play</button></p>`;
}

/** @param {any} model @param {string} asOf */
export function flowsIndexPage(model, asOf) {
  const flows = flowsOf(model);
  const body = `${pageHead([], "Flows", "What runs, step by step")}
<ul class="flow-cards">${flows
    .map((f, i) => {
      return `<li class="flow-card" data-livery>${patch(f, `${sectionAt("/flows/")?.no}.${i + 1}`)}<h2><a href="${flowPath(f.id)}">${escapeHtml(f.name)}</a></h2>
<p>${escapeHtml(f.description ?? "")}</p>
${bands(f, true)}
<p><a class="cap-btn" data-variant="primary" href="${flowPath(f.id)}">Watch it run</a></p></li>`;
    })
    .join("")}</ul>`;
  return layout({
    title: "Flows",
    description: `The ${flows.length} processes Capsid runs, each shown step by step on the parts of Capsid it uses.`,
    path: "/flows/",
    body,
    asOf,
  });
}

// Every other step is laid in the same grid cell, unseen and out of the accessibility tree, so the section is as tall
// as the longest step and stepping never moves the drawing (design section 6, CLS); the copies carry no id or link.
/** @param {Step} st @param {number} total @param {Map<string, any>} systems @param {boolean} shown @param {string} name the flow's */
function stepText(st, total, systems, shown, name) {
  const link = (/** @type {string} */ href, /** @type {string} */ text, cls = "") =>
    shown
      ? `<a${cls ? ` class="${cls}"` : ""} href="${href}">${text}</a>`
      : `<span${cls ? ` class="${cls}"` : ""}>${text}</span>`;
  const parts = st.touches
    .map(
      (p) =>
        `<li${shown ? ` data-part="${escapeHtml(p.id)}"` : ""}>${link(partPath(p), escapeHtml(p.name), "cap-cue-name")}<span class="cap-cue-value touch-role">${role(st, p)}</span><span class="touch-in">in ${link(systemPath(p.system), escapeHtml(systems.get(p.system)?.name ?? p.system))}</span></li>`,
    )
    .join("");
  return `<div class="${shown ? "cap-cue" : "cap-cue flow-unseen"}"${shown ? "" : ' aria-hidden="true" inert'}>
<p class="cap-cue-strip" aria-hidden="true"><span>${escapeHtml(name)}</span><span>Card ${st.n}</span></p>
${rollBlocks(total, st.n)}
<h2${shown ? ' id="step-title"' : ""} data-plain>Step ${st.n} of ${total}</h2>
<p class="cap-cue-title step-head">${escapeHtml(stepWords(st).name)}</p>
<p class="flow-text">${escapeHtml(stepWords(st).text)}</p>
<h3>What it touches</h3>
<ul class="cap-cue-lines flow-touches">${parts}</ul>
</div>`;
}

/** @param {any} model @param {Flow} f @param {number} n @param {string} asOf */
export function stepPage(model, f, n, asOf) {
  const st = f.steps[n - 1];
  if (!st) throw new Error(`flow ${f.id} has no step ${n}`);
  const total = f.steps.length;
  const systems = new Map(model.systems.map((/** @type {any} */ s) => [s.id, s]));
  const map = flowMap(model, f, n, "family", 3);
  const nav = [
    n > 1
      ? `<a rel="prev" href="${stepPath(f.id, n - 1)}" data-go="${n - 1}" class="cap-sign">Back<span class="cap-sr-only">: step ${n - 1}</span></a>`
      : "",
    n < total
      ? `<a rel="next" href="${stepPath(f.id, n + 1)}" data-go="${n + 1}" class="cap-sign">Next<span class="cap-sr-only">: step ${n + 1}</span></a>`
      : "",
  ].join("");
  const play = `<button class="cap-btn" type="button" data-autoplay hidden>Play</button>`;
  const body = `${pageHead(
    [
      ["/", "Overview"],
      ["/flows/", "Flows"],
      [flowPath(f.id), f.name],
    ],
    `Step ${n}`,
    escapeHtml(f.name),
  )}
<div class="step-layout step-layout-drawn">
<section class="flow-step" data-swap="step" aria-labelledby="step-title">
<div class="flow-stack">${f.steps.map((x) => stepText(x, total, systems, x.n === n, f.name)).join("")}</div>
<nav class="flow-nav" aria-label="Steps">${nav}${play}</nav>
</section>
<section class="step-drawing" aria-labelledby="drawing-title"><h2 id="drawing-title" class="cap-sr-only">The drawing</h2><div class="map-host flow-map" data-flow="${escapeHtml(f.id)}" data-step="${n}" data-steps="${total}">${map}</div><p class="hint" data-keys hidden>Number keys 1 to ${Math.min(total, 9)} go to that step.</p></section>
</div>
<section aria-labelledby="steps-title"><h2 id="steps-title">Every step</h2>${stepList(f, n)}</section>`;
  return layout({
    title: `${f.name}, step ${n} of ${total}`,
    parent: [flowPath(f.id), f.name],
    description: `${st.text} Step ${n} of ${total} of ${f.name}.`,
    path: stepPath(f.id, n),
    body,
    asOf,
  });
}
