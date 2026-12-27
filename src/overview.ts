import type { Flow, Step } from "../shared.js";
import { groupChange } from "./changes.js";

export type OverviewItem = { flow: Flow; step?: Step; label?: string };
type Origin = { flowId: string; stepId?: string };
const noSource = { file: "", line: 0, start: 0, end: 0 };

// An overview is a list, not a diagram: entries with no links between them.
function list(id: string, name: string, steps: Step[]): Flow {
  return { id: `overview:${id}`, name, kind: "architecture", steps, edges: [] };
}

export type Collection =
  | { kind: "sections"; items: { id: string; name: string }[] }
  | { kind: "changes"; items: Map<string, Step["change"]> }
  | { kind: "saved"; items: { name: string }[] };

// These entries aren't flow IDs. Never pass a filename, section name or
// browser collection key to Chat or the references endpoint as a workflow.
export function collectionOverview(collection: Collection) {
  const names = { sections: "Repository sections", changes: "Changed files", saved: "Saved canvases" };
  const entries: [key: string, label: string, change?: Step["change"]][] =
    collection.kind === "sections" ? collection.items.map(({ id, name }) => [id, name])
      : collection.kind === "changes" ? [...collection.items].map(([file, change]) => [file, file, change])
        : collection.items.map(({ name }) => [name, name]);
  const steps = entries.map(([opens, label, change], i): Step =>
    ({ id: `item:${i}`, label, kind: "action", opens, fields: [], source: noSource, change }));
  return { flow: list(`${collection.kind}:list`, names[collection.kind], steps),
    origins: new Map<string, Origin>(), collection: collection.kind };
}

export function overview(kind: string, name: string, items: OverviewItem[]) {
  const origins = new Map<string, Origin>();
  const steps: Step[] = [];
  const labels = new Map<string, number>();
  for (const { flow, step, label } of items) {
    const id = `item:${encodeURIComponent(JSON.stringify([flow.id, step?.id]))}`;
    if (origins.has(id)) continue;
    origins.set(id, { flowId: flow.id, stepId: step?.id });
    const title = label ?? (kind === "command" && step ? step.label : flow.name);
    labels.set(title, (labels.get(title) ?? 0) + 1);
    const site = step ?? flow.steps[0];
    steps.push({ id, label: title, kind: "action", fields: [], opens: flow.id, source: site?.source ?? noSource,
      members: site?.members, scope: site?.scope, restricted: site?.restricted,
      change: step ? step.change : groupChange(flow.steps.slice(0, flow.ownedCount).map(s => s.change)) });
  }
  for (const step of steps) {
    if (labels.get(step.label)! > 1 && step.source.file) step.label += ` · ${step.source.file}`;
  }
  return { flow: list(`${kind}:${name}`, name, steps), origins };
}
