import assert from "node:assert/strict";
import test from "node:test";
import type { Flow, Step } from "../shared.js";
import { actionTree, collapseSingles } from "../src/actionTree.js";
import { needsFocusView } from "../src/graphLayout.js";
import { collectionOverview, overview } from "../src/overview.js";

function step(id: string, file: string, start = 0): Step {
  return { id, label: id, kind: "action", fields: ["edit"], callEdit: "remove",
    source: { file, start, end: start + 1, line: 1 } };
}
function diagram(id: string, steps: Step[], kind: Flow["kind"] = "logic"): Flow {
  return { id, name: id, kind, steps, edges: [] };
}

test("collection overviews list their entries under browser navigation keys, without links", () => {
  const changes = collectionOverview({ kind: "changes", items: new Map([["one.ts", "modified"], ["two.ts", "added"]]) });
  assert.deepEqual(changes.flow.steps.map(s => [s.label, s.opens, s.change]),
    [["one.ts", "one.ts", "modified"], ["two.ts", "two.ts", "added"]]);
  const sections = collectionOverview({ kind: "sections", items: [{ id: "s1", name: "First" }, { id: "s3", name: "Other" }] });
  assert.deepEqual(sections.flow.steps.map(s => [s.label, s.opens]), [["First", "s1"], ["Other", "s3"]]);
  const saved = collectionOverview({ kind: "saved", items: [{ name: "One" }, { name: "Two" }] });
  assert.deepEqual(saved.flow.steps.map(s => s.opens), ["One", "Two"]);
  for (const { flow, origins } of [changes, sections, saved]) {
    assert.deepEqual(flow.edges, []);
    assert.equal(origins.size, 0);
    assert.equal(needsFocusView(flow), true);
  }
});

test("a group overview lists each entry once, with a precise drill target and no edit controls", () => {
  const a = diagram("logic:a", [step("first", "a.ts")]), b = diagram("logic:b", [step("first", "b.ts")]);
  const flows = [a, b];
  const before = structuredClone(flows);
  const result = overview("logic", "Methods", [{ flow: a, label: "run" }, { flow: b, label: "run" },
    { flow: a, label: "run" }, { flow: a, step: a.steps[0] }]);
  assert.deepEqual(result.flow.steps.map(s => s.label), ["run · a.ts", "run · b.ts", "logic:a"]);
  assert.deepEqual(result.flow.steps.map(s => result.origins.get(s.id)),
    [{ flowId: a.id, stepId: undefined }, { flowId: b.id, stepId: undefined }, { flowId: a.id, stepId: "first" }]);
  assert.ok(result.flow.steps.every(s => !s.fields.length && !s.callEdit && s.opens === result.origins.get(s.id)!.flowId));
  assert.deepEqual(result.flow.edges, []);
  assert.ok(result.flow.id.startsWith("overview:logic:"));
  assert.equal(needsFocusView(result.flow), true);
  assert.equal(needsFocusView(a), false);
  assert.deepEqual(flows, before);
});

test("trace choices are named by their step", () => {
  const trace = diagram("command:view", [step("orientation", "view.cpp"), step("side", "view.cpp", 1)], "journey");
  const result = overview("command", "View", trace.steps.map(step => ({ flow: trace, step })));
  assert.deepEqual(result.flow.steps.map(s => s.label), ["orientation", "side"]);
});

test("folders holding one entry give way to that entry", () => {
  const command = (id: string, ...path: string[]): Flow =>
    ({ ...diagram(`command:${id}`, [step("go", `${id}.ts`)], "journey"), entrances: [path] });
  const flows = [command("lone", "Menu", "Deep"), command("one", "Tools", "Only", "Inner"),
    command("two", "Tools", "Only", "Inner"), command("three", "Tools")];
  const root = collapseSingles(actionTree(flows, "").root);
  assert.deepEqual(root.items.map(i => [i.label, i.detail, i.folder]), [["command:lone", "Menu · Deep", "Menu / Deep"]]);
  assert.deepEqual([...root.children.keys()], ["Tools"]);
  const tools = root.children.get("Tools")!;
  assert.deepEqual([...tools.children.keys()], ["Only / Inner"]);
  assert.equal(tools.children.get("Only / Inner")!.items.length, 2);
  assert.equal(tools.items.length, 1);
});
