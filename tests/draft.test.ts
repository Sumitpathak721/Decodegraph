import assert from "node:assert/strict";
import test from "node:test";
import { analyze } from "../server/analyze.js";
import { patch } from "../server/sync.js";
import { editsFor, isModified, updateDraft, visibleLabel, type Draft } from "../src/draft.js";

function fixture() {
  const files = new Map([["size.ts", `function size(n: number) { if (n < 2) return "small"; return "large"; }`]]);
  const { flows, fields } = analyze(files);
  const { steps, edges } = flows.find(flow => flow.kind === "logic")!;
  const decision = steps.find(step => step.kind === "decision")!;
  const limit = fields.find(field => field.kind === "number")!;
  const invert = fields.find(field => field.kind === "invert")!;
  const yes = edges.find(edge => edge.label === "Yes")!;
  const no = edges.find(edge => edge.label === "No")!;
  return { files, fields, steps, edges, decision, limit, invert, yes, no };
}

test("a node edit flags only steps referencing its field, including another view", () => {
  const { steps, edges, decision, limit } = fixture();
  const draft = updateDraft(new Map(), limit, "3");
  assert.deepEqual(steps.filter(step => isModified(step, draft)), [decision]);
  assert.ok(isModified({ ...decision, id: "another-view" }, draft));
  assert.deepEqual(edges.filter(edge => isModified(edge, draft)), []);
});

test("inverting a branch flags both linked edges and swaps only their Yes/No labels", () => {
  const { invert, steps, edges, yes, no } = fixture();
  const draft = updateDraft(new Map(), invert, "true");
  assert.deepEqual(edges.filter(edge => isModified(edge, draft)), [yes, no]);
  assert.deepEqual(steps.filter(step => isModified(step, draft)), []);
  assert.deepEqual([visibleLabel(yes, draft), visibleLabel(no, draft)], ["No", "Yes"]);
  assert.equal(visibleLabel({ ...yes, field: "other" }, draft), "Yes");
  assert.equal(visibleLabel({ ...yes, label: "Next" }, draft), "Next");
  assert.equal(visibleLabel({ id: "plain", from: "a", to: "b" }, draft), "");
  assert.deepEqual(editsFor(draft), [{ id: invert.id, value: "true" }]);

  const reverted = updateDraft(draft, invert, invert.value);
  assert.deepEqual([visibleLabel(yes, reverted), visibleLabel(no, reverted)], ["Yes", "No"]);
  assert.ok(edges.every(edge => !isModified(edge, reverted)));
  assert.deepEqual(editsFor(reverted), []);
});

test("moving or resizing a node does not flag it or create a code edit", () => {
  const { decision } = fixture();
  const draft: Draft = new Map();
  const moved = { ...decision, position: { x: 100, y: 200 }, width: 320, height: 80 };
  assert.equal(isModified(moved, draft), false);
  assert.deepEqual(editsFor(draft), []);
});

test("draft snapshots retain only the latest changed values and serialize to source edits", () => {
  const { files, fields, steps, limit, invert, decision } = fixture();
  const text = fields.find(field => field.value === "small")!;
  const initial = updateDraft(new Map(), limit, limit.value);
  const first = updateDraft(initial, limit, "4");
  const second = updateDraft(first, limit, "5");
  const both = updateDraft(second, invert, "true");
  const reverted = updateDraft(both, limit, limit.value);
  assert.deepEqual(editsFor(initial), []);
  assert.deepEqual(editsFor(first), [{ id: limit.id, value: "4" }]);
  assert.deepEqual(editsFor(both), [{ id: limit.id, value: "5" }, { id: invert.id, value: "true" }]);
  assert.equal(isModified(decision, reverted), false);
  const draft = updateDraft(reverted, text, "");
  assert.ok(isModified(steps.find(step => step.fields.includes(text.id))!, draft));
  assert.deepEqual(editsFor(draft), [{ id: invert.id, value: "true" }, { id: text.id, value: "" }]);
  assert.equal(patch(files, fields, editsFor(draft)).get("size.ts"),
    `function size(n: number) { if (!(n < 2)) return ""; return "large"; }`);
});
