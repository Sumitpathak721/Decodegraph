import assert from "node:assert/strict";
import test from "node:test";
import type { Flow, Step } from "../shared.js";
import { colors, combine } from "../src/combined.js";

function path(flowId: string, offsets: number[], stepId?: string) {
  const steps = offsets.map((start, i): Step => ({
    id: `s${i}`, label: `Action ${start}`, kind: "action", fields: ["edit"],
    source: { file: "shared.ts", line: 1, start, end: start + 1 },
  }));
  const flow: Flow = { id: flowId, name: flowId, kind: "journey", steps,
    edges: steps.slice(1).map((step, i) => ({ id: `e${i}`, from: steps[i].id, to: step.id, field: "swap" })) };
  return { location: { flowId, section: "root", stepId }, flow };
}

test("only exact compatible source spans merge; IDs, labels and line numbers are not evidence", () => {
  const a = path("a", [0, 1, 2, 3, 4, 5]), b = path("b", [0, 1, 2, 3, 4, 6]);
  b.flow.steps[0].label = "Different description";
  b.flow.steps[1].kind = "decision";
  b.flow.steps[2].source.end++;
  b.flow.steps[3].source.file = "other.ts";
  b.flow.steps[4].source.start--;
  b.flow.steps[5].label = a.flow.steps[5].label;
  const { flow, origins } = combine([a, b]);
  assert.equal(flow.steps.length, 11);
  assert.equal(new Set(flow.steps.map(s => s.id)).size, 11);
  assert.equal(flow.edges.length, 10);
  assert.equal(new Set(flow.edges.map(e => e.id)).size, 10);
  const shared = flow.steps[0];
  assert.deepEqual(shared.paths, [0, 1]);
  assert.deepEqual(origins.get(shared.id), [a, b].map(({ location }) => ({ ...location, stepId: "s0" })));
  assert.deepEqual(flow.edges.filter(e => e.from === shared.id).map(e => e.paths), [[0], [1]]);
});

test("overlapping step pins reuse originals and include only incident connections", () => {
  const a = path("a", [0, 1, 2, 3, 4], "s1");
  a.flow.edges.push({ id: "cross", from: "s0", to: "s2" });
  const single = combine([a]);
  assert.deepEqual(single.flow.steps.map(s => s.source.start), [1, 0, 2]);
  assert.equal(single.flow.edges.length, 2);
  const { flow, origins } = combine([a, { ...a, location: { ...a.location, stepId: "s2" } }]);
  assert.equal(flow.steps.length, 4);
  assert.equal(flow.edges.length, 4);
  assert.equal(flow.edges.filter(e => e.paths.length === 2).length, 1);
  assert.ok([...origins.values()].every(locations => locations.length === 1));
  assert.equal(combine([path("a", [0], "missing")]).flow.steps.length, 0);
});

test("ambiguous occurrences in one workflow stay distinct and never acquire a false loop", () => {
  const { flow } = combine([path("a", [1]), path("b", [1, 1])]);
  assert.equal(flow.steps.length, 3);
  assert.equal(flow.edges.length, 1);
  assert.notEqual(flow.edges[0].from, flow.edges[0].to);
});

test("read-only projection preserves change badges and source evidence without modifying inputs", () => {
  const a = path("a", [0, 1]), b = path("b", [0]);
  b.flow.steps[0].change = "modified";
  Object.assign(a.flow.steps[1], { opens: "child", section: "other", callEdit: "edit", insertCall: "insert", change: "added" });
  a.flow.edges[0].source = a.flow.steps[0].source;
  const before = structuredClone(a);
  const { flow } = combine([a, b]);
  assert.deepEqual(flow.steps.map(step => step.change), ["modified", "added"]);
  assert.ok(flow.steps.every(s => !s.fields.length && !s.opens && !s.section && !s.callEdit && !s.insertCall));
  assert.equal(flow.edges[0].field, undefined);
  assert.deepEqual(flow.edges[0].source, a.flow.edges[0].source);
  assert.deepEqual(a, before);
});

test("shared runs expand losslessly and focus never changes layout IDs or connectivity", () => {
  const items = [path("a", [0, 1, 2, 3]), path("b", [4, 1, 2, 5])];
  const { flow, origins } = combine(items);
  const run = flow.steps.find(s => s.paths.length === 2)!;
  assert.equal(flow.steps.length, 5);
  assert.deepEqual(run.members?.map(s => s.start), [1, 2]);
  assert.equal(origins.get(run.id)?.length, 4);
  assert.equal(origins.size, flow.steps.length);
  assert.equal(flow.edges.filter(e => e.to === run.id).length, 2);
  assert.equal(flow.edges.filter(e => e.from === run.id).length, 2);
  assert.equal(flow.edges.length, 4);
  const expanded = combine(items, undefined, false).flow;
  assert.equal(expanded.steps.length, 6);
  assert.equal(expanded.edges.length, 5);
  assert.notEqual(expanded.id, flow.id);
  assert.notEqual(combine(items.slice(1)).flow.id, flow.id);
  assert.deepEqual(combine(items, 0).flow, { ...flow, focus: 0 });
  assert.deepEqual(combine(items, 1).flow, { ...flow, focus: 1 });
  assert.equal(new Set(colors).size, 8);
});

test("cycles, branch labels, changed nodes and unequal memberships prevent unsafe folding", () => {
  const a = path("a", [0, 1]), b = path("b", [0, 1]);
  b.flow.edges[0].label = "Yes";
  a.flow.edges[0].label = "No";
  assert.deepEqual(combine([a, b]).flow.edges.map(e => e.label), ["No", "Yes"]);
  for (const { flow } of [a, b]) {
    delete flow.edges[0].label;
    flow.edges.push({ id: "back", from: "s1", to: "s0" });
  }
  assert.equal(combine([a, b]).flow.edges.length, 2);
  for (const { flow } of [a, b]) flow.edges[1].label = "Retry";
  assert.equal(combine([a, b]).flow.steps.length, 2);
  for (const { flow } of [a, b]) flow.edges.pop();
  assert.equal(combine([a, b, path("c", [0])]).flow.steps.length, 2);
  b.flow.steps[1].change = "modified";
  assert.equal(combine([a, b]).flow.steps.length, 2);
});

test("large paths are bounded without dropping other pins or producing dangling edges", () => {
  const huge = path("huge", Array.from({ length: 5000 }, (_, i) => i));
  const small = path("small", [5001]);
  const { flow, origins } = combine([huge, small]);
  assert.equal(flow.partial, true);
  assert.match(flow.name, /partial/i);
  assert.ok(flow.steps.length < huge.flow.steps.length);
  assert.ok(flow.steps.some(s => s.paths.includes(1)));
  assert.ok(flow.edges.every(e => origins.has(e.from) && origins.has(e.to)));
  const last = combine([{ ...huge, location: { ...huge.location, stepId: "s4999" } }]);
  assert.deepEqual(last.flow.steps.map(s => s.source.start), [4999, 4998]);
  assert.equal(last.flow.partial, false);
});
