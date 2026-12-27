import assert from "node:assert/strict";
import test from "node:test";
import type { Flow, Snapshot } from "../shared.js";
import { graphReader } from "../server/graph.js";

const file = "hidden/path.ts";
function flow(id: string, name: string, labels: string[]): Flow {
  return { id, name, kind: "logic", edges: [], steps: labels.map((label, i) => ({
    id: `s${i}`, kind: "action", label, fields: [], source: { file, line: i + 1, start: i, end: i + 1 },
  })) };
}

function snapshot(section: string, ...flows: Flow[]): Snapshot {
  return { section, flows, fields: [], diagnostics: [], project: "test", projectId: "test", revision: "1", fileCount: 1 };
}

test("grep matches literal labels and one entry per flow name, ignoring paths and IDs", async () => {
  const f = flow("hidden-id", `Checkout · ${file}`, ["Start", "Check [a+b]?", "Page " + file]);
  f.edges.push({ id: "edge", from: "s0", to: "s1", label: "[a+b]?" });
  const reader = graphReader(async () => snapshot("", f));
  const { nodes, edges, partial } = await reader.grep("", "  [A+b]? ", "both");
  assert.deepEqual(nodes.map(n => [n.flowId, n.stepId]), [[f.id, "s1"]]);
  assert.deepEqual(edges.map(e => [e.from.stepId, e.to.stepId, e.label]), [["s0", "s1", "[a+b]?"]]);
  assert.equal(partial, false);
  assert.deepEqual((await reader.grep("", "CHECKOUT", "nodes")).nodes.map(n => n.stepId), ["s0"]);
  for (const query of ["hidden", ".*", "  ", "Check a"]) {
    assert.deepEqual(await reader.grep("", query, "both"), { nodes: [], edges: [], partial: false });
  }
});

test("grep follows only indexed handoffs across overview, selected and previously read sections", async () => {
  const root = flow("root", "Entry", ["Start here", "Start elsewhere"]);
  root.kind = "journey";
  root.steps[0].opens = root.steps[1].opens = "work";
  root.steps[0].section = "chosen";
  root.steps[1].section = "unloaded";
  const loaded: string[] = [];
  const reader = graphReader(async section => {
    loaded.push(section);
    return snapshot(section, section ? flow("work", "Worker", ["Start task"]) : root);
  });
  await reader.read("prior");
  const { edges, nodes } = await reader.grep("chosen", "IMPLEMENTATION", "edges");
  assert.deepEqual(nodes, []);
  assert.deepEqual(edges.map(({ from, to }) => [from.section, from.flowId, from.stepId, to.section, to.flowId, to.stepId]),
    [["", "root", "s0", "chosen", "work", "s0"]]);
  const starts = await reader.grep("chosen", "start", "nodes");
  assert.deepEqual(starts.nodes.map(n => n.section).sort(), ["", "", "chosen", "prior"]);
  assert.deepEqual(loaded.sort(), ["", "chosen", "prior"]);
});

test("grep ranks late exact matches before substrings and flags only truncated targets", async () => {
  const f = flow("many", "Worker", [...Array<string>(12).fill("not ready"), "Ready"]);
  f.edges = f.steps.slice(1, 9).map((step, i) => ({ id: `e${i}`, from: "s0", to: step.id, label: "not ready" }));
  const reader = graphReader(async () => snapshot("", f));
  const nodes = await reader.grep("", "ready", "nodes");
  assert.equal(nodes.nodes.length, 12);
  assert.equal(nodes.nodes[0].label, "Ready");
  assert.deepEqual(nodes.edges, []);
  assert.equal(nodes.partial, true);
  const edges = await reader.grep("", "ready", "edges");
  assert.equal(edges.edges.length, 8);
  assert.equal(edges.partial, false);
  assert.equal((await reader.grep("", "not ready", "both")).partial, false);

  const more = { ...f, edges: [...f.edges, { id: "last", from: "s0", to: "s12", label: "Ready" }] };
  const result = await graphReader(async () => snapshot("", more)).grep("", "ready", "edges");
  assert.equal(result.edges.length, 8);
  assert.equal(result.edges[0].label, "Ready");
  assert.equal(result.partial, true);
});
