import type { Flow, Snapshot, Source, SourceChanges, Step } from "../shared.js";
import { lineChanges, statusAt } from "../lineDiff.js";
import { isModified, type Draft } from "./draft.js";
import { scriptLanguage } from "../server/extensions.js";

function flowKey(flow: Flow) {
  return JSON.stringify([flow.kind, flow.name, flow.scope]);
}

export function groupChange(statuses: Step["change"][]): Step["change"] {
  if (statuses.includes("modified")) return "modified";
  if (statuses.includes("added")) return statuses.includes(undefined) ? "modified" : "added";
}

function withChange(step: Step, status: Step["change"]): Step {
  if (step.change === status) return step;
  const { change, ...clean } = step;
  return status ? { ...clean, change: status } : clean;
}

function propagate(ids: Set<string>, parents: Map<string, string[]>) {
  // Set iteration also visits newly added ancestors, exactly once even in a cycle.
  for (const id of ids) for (const parent of parents.get(id) ?? []) ids.add(parent);
}

// Follow only the ancestors of a changed trace step. A sibling option, an
// unrelated IPC channel or a previous statement in a method isn't a parent.
function traceAncestors(flow: Flow, steps: Step[]) {
  if (flow.kind !== "journey" && flow.scope?.language !== "xml") return steps;
  const incoming = new Map<string, string[]>();
  for (const edge of flow.edges) {
    const parents = incoming.get(edge.to) ?? [];
    parents.push(edge.from);
    incoming.set(edge.to, parents);
  }
  const affected = new Set(steps.filter(s => s.change).map(s => s.id));
  const modified = new Set(steps.filter(s => s.change === "modified").map(s => s.id));
  propagate(affected, incoming);
  propagate(modified, incoming);
  return steps.map(step => affected.has(step.id) && (!step.change || modified.has(step.id))
    ? withChange(step, "modified") : step);
}

function preciseChannel(flow: Flow, file: string) {
  return flow.id.startsWith("ipc:channels:") && !!scriptLanguage(file);
}

function contains([start, end]: [number, number], site: Source) {
  return start <= site.start && site.end <= end;
}

function tracksChanges(flow: Flow) {
  return flow.kind !== "architecture" && !/^(projects|directory|build|cmake-api):/.test(flow.id);
}

function ownedStep(flow: Flow, step: Step, index: number) {
  if ((step.section && flow.kind !== "journey") || syntheticStep(flow, step) ||
    (flow.ownedCount !== undefined && index >= flow.ownedCount)) return false;
  return flow.kind !== "logic" || step.source.file === flow.steps[0].source.file;
}

// `opens` is also used for navigation from a call site or event registration.
// Only traces can follow those links; a declaration must own the implementation.
function childFlow(flow: Flow, step: Step, byId: Map<string, Flow>) {
  if (!step.opens || flow.kind === "logic") return;
  if (flow.kind === "journey") return preciseChannel(flow, step.source.file) ? undefined : step.opens;
  if (step.opens.startsWith("class:")) return step.opens;
  const child = byId.get(step.opens);
  const entry = child?.steps[0]?.source;
  if (child?.kind === "logic" && entry?.file === step.source.file && entry.start === step.source.start) return child.id;
}

export function syntheticStep(flow: Flow, step: Step) {
  return flow.kind === "logic" && flow.scope?.language !== "xml"
    && (step.kind === "entry" || (step.kind === "result" && step.label === "End"));
}

// Apply the same ownership rules to source deltas, diagram comparisons and drafts.
function rollUp(flows: Flow[]) {
  const byId = new Map(flows.map(flow => [flow.id, flow]));
  const parents = new Map<string, string[]>();
  const changed = new Set<string>();
  const modified = new Set<string>();
  for (const flow of flows) {
    if (!tracksChanges(flow)) continue;
    for (const [i, step] of flow.steps.entries()) {
      if (!ownedStep(flow, step, i)) continue;
      if (step.change) changed.add(flow.id);
      if (step.change === "modified") modified.add(flow.id);
      const child = childFlow(flow, step, byId);
      if (!child) continue;
      const list = parents.get(child) ?? [];
      list.push(flow.id);
      parents.set(child, list);
    }
  }
  propagate(changed, parents);
  propagate(modified, parents);
  return flows.map(flow => {
    const tracked = tracksChanges(flow);
    const steps = flow.steps.map((step, i) => {
      if (!tracked || !ownedStep(flow, step, i)) return withChange(step, undefined);
      const child = childFlow(flow, step, byId);
      return child && changed.has(child) && (!step.change || modified.has(child)) ? withChange(step, "modified") : step;
    });
    return { ...flow, steps: traceAncestors(flow, steps) };
  });
}

export function markChanges(previous: Flow[], next: Flow[], delta?: SourceChanges): Flow[] {
  if (delta) {
    const files = new Map(delta.files);
    const methods = new Map(delta.methods?.map(([file, spans]) => [file, spans.slice()] as const));
    // Small projects already include method spans. Large projects send
    // changed spans separately, even when their sections aren't open.
    for (const flow of next) {
      const entry = flow.steps[0];
      if (flow.kind !== "logic" || !tracksChanges(flow) || entry?.kind !== "entry") continue;
      const { file, start, end } = entry.source;
      if (!statusAt(files.get(file), entry.source)) continue;
      const spans = methods.get(file) ?? [];
      spans.push([start, end]);
      methods.set(file, spans);
    }
    return rollUp(next.map(flow => {
      if (!tracksChanges(flow)) return flow;
      // A trace may have several options in one handler. Only fall back to
      // the whole method when this trace has no precise hit in that method.
      const exact = new Map<string, Source[]>();
      if (flow.kind === "journey") {
        for (const step of flow.steps) {
          for (const site of [step.source, ...step.members ?? []]) {
            if (!statusAt(files.get(site.file), site)) continue;
            const hits = exact.get(site.file) ?? [];
            hits.push(site);
            exact.set(site.file, hits);
          }
        }
      }
      const steps = flow.steps.map(step => {
        // Class summaries can span unrelated definitions between two methods.
        if (step.opens?.startsWith("class:")) return withChange(step, undefined);
        const sites = [step.source, ...step.members ?? []];
        return withChange(step, groupChange(sites.map(site => {
          const direct = statusAt(files.get(site.file), site);
          if (direct || flow.kind !== "journey" || preciseChannel(flow, site.file)) return direct;
          const hits = exact.get(site.file);
          if (methods.get(site.file)?.some(span => contains(span, site) && !hits?.some(hit => contains(span, hit)))) return "modified";
        })));
      });
      return { ...flow, steps };
    }));
  }
  // If the client skipped a revision, compare the two available diagrams.
  const byId = new Map(previous.map(flow => [flow.id, flow]));
  const byName = new Map<string, Flow[]>();
  const used = new Set<Flow>();
  for (const flow of previous) {
    const key = flowKey(flow);
    const bucket = byName.get(key) ?? [];
    bucket.push(flow);
    byName.set(key, bucket);
  }
  const pairs = next.map(flow => {
    const old = byId.get(flow.id);
    if (old && flowKey(old) === flowKey(flow)) {
      used.add(old);
      return old;
    }
  });
  return rollUp(next.map((flow, i) => {
    let old = pairs[i];
    if (!old) {
      const bucket = byName.get(flowKey(flow));
      do { old = bucket?.pop(); } while (old && used.has(old));
    }
    const key = (step: Step) => JSON.stringify([step.source.file, step.kind, step.label]);
    const changes = lineChanges(old?.steps.map(key) ?? [], flow.steps.map(key));
    return { ...flow, steps: flow.steps.map((step, j) => withChange(step, changes[j])) };
  }));
}

export type ProjectView = Snapshot & { overviewExperiences?: Snapshot["experiences"] };

export function withTraces(snapshot: ProjectView, draft?: Draft) {
  const traces = (snapshot.overviewExperiences ?? snapshot.experiences ?? []).flatMap(e => e.trace ?? []);
  const flows = [...snapshot.flows, ...traces];
  if (!draft?.size) return flows;
  return rollUp(flows.map(flow => {
    const edited = new Set(flow.edges.filter(e => isModified(e, draft)).map(e => e.from));
    return { ...flow, steps: flow.steps.map(s => edited.has(s.id) || isModified(s, draft) ? withChange(s, "modified") : s) };
  }));
}

export function compareSnapshot(previous: ProjectView | undefined, next: ProjectView): ProjectView {
  // Git compares against the repository, not the last diagram the tab saw.
  // Even an empty delta is authoritative when HEAD changes under the same revision.
  let delta = next.sourceChanges;
  if (delta && !delta.base.startsWith("git:") && previous && previous.revision !== next.revision
    && previous.section === next.section && delta.base !== previous.revision) delta = undefined;
  if (!delta && (!previous || previous.section !== next.section)) return next;
  const marked = markChanges(!delta && previous ? withTraces(previous) : [], withTraces(next), delta);
  const field = next.overviewExperiences ? "overviewExperiences" : "experiences";
  let index = next.flows.length;
  return { ...next, flows: marked.slice(0, index),
    [field]: next[field]?.map(item => item.trace ? { ...item, trace: marked[index++] } : item) };
}
