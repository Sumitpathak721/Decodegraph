import dagre from "@dagrejs/dagre";
import type { Flow, Step } from "../shared.js";

export type Placement = { x: number; y: number; width: number; height: number };
export type Layout = Map<string, Placement>;

// Overviews and large graphs are listed rather than drawn.
export function needsFocusView(flow: Flow) {
  return !flow.classDiagram && (flow.id.startsWith("overview:") || flow.steps.length > 150 || flow.edges.length > 300);
}

export function diagramKind(flow: Flow) {
  if (flow.id.startsWith("overview:")) return flow.id.split(":", 2)[1];
  if (flow.id.startsWith("build:")) return "build";
  if (flow.id.startsWith("cmake-api:")) return "cmake-api";
  if (flow.id.startsWith("projects:")) return "projects";
  if (flow.id.startsWith("directory:")) return "directory";
  if (flow.kind === "architecture" || flow.kind === "component") return flow.kind;
}

// Use the short dimension of a card for siblings in wide dependency trees.
export function horizontal(flow: Flow) {
  if (!diagramKind(flow) || flow.kind === "logic") return false;
  const degree = new Map<string, number>();
  for (const { from, to } of flow.edges) {
    for (const id of [from, to]) {
      const count = (degree.get(id) ?? 0) + 1;
      if (count >= 4) return true;
      degree.set(id, count);
    }
  }
  return false;
}

export function size(step: Step & { paths?: number[] }) {
  if (step.handoff) return { width: 312, height: 174 };
  return { width: step.paths ? 256 : 238, height: step.kind === "decision" && step.label.length > 48 ? 144 : 106 };
}

function grid(steps: Step[], top = 0): Layout {
  // Also places the unlinked steps below a Dagre graph.
  const columns = Math.ceil(Math.sqrt(steps.length * .8));
  const pitch = steps.reduce((max, step) => Math.max(max, size(step).width), 0) + 48;
  const layout: Layout = new Map();
  let rowHeight = 0;
  for (const [i, step] of steps.entries()) {
    const box = size(step);
    const column = i % columns;
    if (i && !column) {
      top += rowHeight + 48;
      rowHeight = 0;
    }
    layout.set(step.id, { x: column * pitch, y: top, ...box });
    rowHeight = Math.max(rowHeight, box.height);
  }
  return layout;
}

export function layout(flow: Flow): Layout {
  if (!flow.steps.length) return new Map();
  if (!flow.edges.length) return grid(flow.steps);
  const sideways = horizontal(flow);
  const graph = new dagre.graphlib.Graph().setGraph({
    rankdir: sideways ? "LR" : "TB", ranksep: sideways ? 192 : diagramKind(flow) ? 82 : 54, nodesep: 48,
  });
  const linked = new Set(flow.edges.flatMap(edge => [edge.from, edge.to]));
  const isolated: Step[] = [];
  for (const step of flow.steps) {
    if (linked.has(step.id)) graph.setNode(step.id, size(step));
    else isolated.push(step);
  }
  for (const edge of flow.edges) {
    if (graph.hasNode(edge.from) && graph.hasNode(edge.to)) graph.setEdge(edge.from, edge.to, {});
  }
  dagre.layout(graph);
  const result: Layout = new Map();
  let bottom = 0;
  for (const id of graph.nodes()) {
    const { x, y, width, height } = graph.node(id);
    result.set(id, { x: x - width / 2, y: y - height / 2, width, height });
    bottom = Math.max(bottom, y + height / 2);
  }
  for (const [id, box] of grid(isolated, bottom + 60)) result.set(id, box);
  return result;
}
