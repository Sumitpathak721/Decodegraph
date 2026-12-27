import assert from "node:assert/strict";
import test from "node:test";
import type { Flow, Step } from "../shared.js";
import { diagramKind, horizontal, layout, needsFocusView } from "../src/graphLayout.js";

function collection(id: string, total: number): Flow {
  const steps = Array.from({ length: total }, (_, i): Step => ({
    id: i ? `step:${i}` : "group", label: `Target ${i}`, kind: i ? "action" : "entry", fields: [],
    source: { file: "build.txt", line: i + 1, start: i, end: i + 1 },
  }));
  return { id, kind: "architecture", name: "Targets", steps, edges: steps.slice(1).map(step => ({
    id: `edge:${step.id}`, from: "group", to: step.id, kind: "contains", label: "contains",
  })) };
}

test("explorer overviews and large graphs are listed, and class diagrams keep their own view", () => {
  assert.equal(needsFocusView(collection("overview:build:Targets", 2)), true);
  assert.equal(needsFocusView(collection("build:overview", 2)), false);
  assert.equal(needsFocusView(collection("build:overview", 151)), true);
  assert.equal(needsFocusView({ ...collection("class:a", 151), classDiagram: { nodes: [] } as never }), false);
});

test("dependency fans use the short axis for siblings, while isolated components wrap", () => {
  const flow = collection("cmake-api:0", 10);
  assert.equal(diagramKind(flow), "cmake-api");
  assert.equal(horizontal(flow), true);
  const places = layout(flow);
  const root = places.get("group")!;
  for (const step of flow.steps.slice(1)) assert.ok(places.get(step.id)!.x > root.x + root.width);
  const isolated = { ...flow, id: "architecture", edges: [] };
  const grid = layout(isolated);
  assert.ok(new Set([...grid.values()].map(p => p.y)).size > 1);
  assert.deepEqual(isolated.edges, []);
  assert.equal(diagramKind({ ...flow, kind: "logic", id: "logic:fn:1" }), undefined);
});
