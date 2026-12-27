import { locationKey, type Connection, type Flow, type GraphLocation, type Source, type Step } from "../shared.js";

export const colors = ["#00765f", "#345bc4", "#a4480b", "#8040ad", "#b53263", "#007992", "#647515", "#994438"];

type Item = { location: GraphLocation; flow: Flow };
type Routed<T> = T & { paths: number[] };
type Origins = Map<string, GraphLocation[]>;
type CombinedFlow = Omit<Flow, "steps" | "edges"> & {
  steps: Routed<Step>[]; edges: Routed<Connection>[]; focus?: number; partial: boolean;
};

// Leave room for each selection, even if one of them is an enormous project map.
// Graph's paged focus view handles results too large for automatic layout.
const maxSteps = 1000, maxEdges = 2000;
function portion({ location, flow }: Item) {
  const { stepId } = location;
  const steps = new Map<string, Step>();
  const edges: Connection[] = [];
  let partial = false;
  if (stepId === undefined) {
    for (const step of flow.steps.slice(0, maxSteps)) steps.set(step.id, step);
    partial = flow.steps.length > maxSteps;
  } else {
    const center = flow.steps.find(step => step.id === stepId);
    if (!center) return { location, steps, edges, partial: true };
    steps.set(stepId, center);
    const neighbors = new Set<string>();
    for (const edge of flow.edges) {
      if (edge.from === stepId) neighbors.add(edge.to);
      if (edge.to === stepId) neighbors.add(edge.from);
      if (neighbors.size >= maxSteps) break;
    }
    for (const step of flow.steps) {
      if (neighbors.has(step.id) && steps.size < maxSteps) steps.set(step.id, step);
    }
  }
  for (const edge of flow.edges) {
    if (stepId !== undefined && edge.from !== stepId && edge.to !== stepId) continue;
    if (edges.length >= maxEdges) { partial = true; break; }
    if (steps.has(edge.from) && steps.has(edge.to)) edges.push(edge);
    else partial = true;
  }
  return { location, steps, edges, partial };
}

function span({ file, line, start, end }: Source) {
  return [file, line, start, end];
}

function evidence(step: Step) {
  const { source, kind, members, opens } = step;
  if ((step.section && !step.id.startsWith("command:")) || kind === "unknown" || !source.file || source.end <= source.start) return;
  // A type or module summary can start at its first method's exact span.
  return JSON.stringify([kind, span(source), members?.map(span), opens]);
}

function collapseRuns(flow: CombinedFlow, origins: Origins, pinned: Set<string>) {
  const actions = new Map(flow.steps.filter(step => step.kind === "action" && step.paths.length > 1
    && !pinned.has(step.id) && !step.change).map(step => [step.id, step]));
  const incoming = new Map<string, number>(), outgoing = new Map<string, string[]>();
  for (const { from, to } of flow.edges) {
    if (!outgoing.has(from)) outgoing.set(from, []);
    outgoing.get(from)!.push(to);
    incoming.set(to, (incoming.get(to) ?? 0) + 1);
  }
  const next = new Map<string, string>(), hasPrevious = new Set<string>();
  for (const { from, to, label, paths } of flow.edges) {
    if ((label && label !== "calls") || outgoing.get(from)!.length !== 1 || incoming.get(to) !== 1) continue;
    // Edge memberships are subsets of both endpoints. Equal sizes imply identical paths.
    if (actions.get(from)?.paths.length !== paths.length || actions.get(to)?.paths.length !== paths.length) continue;
    next.set(from, to);
    hasPrevious.add(to);
  }
  const replacements = new Map<string, Routed<Step>>();
  for (const [head, first] of actions) {
    if (hasPrevious.has(head) || !next.has(head)) continue; // Never fold a closed cycle.
    const run = [first];
    for (let id = next.get(head); id; id = next.get(id)) run.push(actions.get(id)!);
    const last = run.at(-1)!;
    if (outgoing.get(last.id)?.includes(head)) continue; // A labelled return would become a self-loop.
    const summary = {
      ...first, id: `run:${head}`, label: `${run.length} shared steps · ${first.label} → ${last.label}`,
      members: run.flatMap(step => step.members ?? [step.source]),
    };
    origins.set(summary.id, run.flatMap(step => origins.get(step.id)!));
    for (const step of run) {
      replacements.set(step.id, summary);
      origins.delete(step.id);
    }
  }
  flow.steps = [...new Set(flow.steps.map(step => replacements.get(step.id) ?? step))];
  flow.edges = flow.edges.filter(edge => next.get(edge.from) !== edge.to || !replacements.has(edge.from))
    .map(edge => ({ ...edge, from: replacements.get(edge.from)?.id ?? edge.from, to: replacements.get(edge.to)?.id ?? edge.to }));
}

export function combine(items: Item[], focus?: number, collapse = true) {
  const parts = items.slice(0, colors.length).map(portion);
  const partial = parts.length < items.length || parts.some(p => p.partial);
  const flow: CombinedFlow = {
    id: `combined:${JSON.stringify([collapse, parts.map(p => locationKey(p.location))])}`,
    name: partial ? "Combined workflows · Partial view" : "Combined workflows",
    kind: "journey", steps: [], edges: [], partial,
    focus: focus !== undefined && parts[focus] ? focus : undefined,
  };
  const origins: Origins = new Map();
  const pinned = new Set<string>();
  const nodes = new Map<string, Routed<Step>>(), links = new Map<string, Routed<Connection>>();
  // Repeated occurrences in a single workflow are ambiguous, even if another
  // workflow has only one occurrence. Overlapping pins of the same ID are fine.
  const seen = new Map<string, string>(), ambiguous = new Set<string>();
  for (const { steps, location: { section, flowId } } of parts) {
    for (const step of steps.values()) {
      const site = evidence(step);
      if (!site) continue;
      const key = JSON.stringify([section, flowId, site]);
      if (seen.has(key) && seen.get(key) !== step.id) ambiguous.add(site);
      seen.set(key, step.id);
    }
  }
  parts.forEach(({ steps, edges, location }, path) => {
    const { section, flowId } = location;
    const ids = new Map<string, string>();
    for (const step of steps.values()) {
      const origin = { section, flowId, stepId: step.id };
      const site = evidence(step);
      const key = site && !ambiguous.has(site) ? site : locationKey(origin);
      let node = nodes.get(key);
      if (!node) {
        const { fields, callEdit, insertCall, section, opens, ...display } = step;
        node = { ...display, id: `n${path}:${encodeURIComponent(JSON.stringify(step.id))}`, fields: [], paths: [] };
        nodes.set(key, node);
        origins.set(node.id, []);
      }
      node.paths.push(path);
      if (step.change && node.change !== "modified") node.change = step.change;
      const originals = origins.get(node.id)!;
      if (!originals.some(o => o.section === section && o.flowId === flowId)) originals.push(origin);
      if (location.stepId === step.id) pinned.add(node.id);
      ids.set(step.id, node.id);
    }
    for (const edge of edges) {
      const from = ids.get(edge.from)!, to = ids.get(edge.to)!;
      const key = JSON.stringify([from, to, edge.label, edge.source && span(edge.source)]);
      let link = links.get(key);
      if (!link) {
        const { field, ...display } = edge;
        link = { ...display, id: `e${path}:${encodeURIComponent(JSON.stringify(edge.id))}`, from, to, paths: [] };
        links.set(key, link);
      }
      if (link.paths.at(-1) !== path) link.paths.push(path);
    }
  });
  flow.steps = [...nodes.values()];
  flow.edges = [...links.values()];
  if (collapse && !flow.partial) collapseRuns(flow, origins, pinned);
  return { flow, origins };
}
