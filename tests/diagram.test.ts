import assert from "node:assert/strict";
import test from "node:test";
import { applyDiagram, createDiagram } from "../src/diagram.js";
import type { Flow } from "../shared.js";
import { analyze } from "../server/analyze.js";

function logic(code: string) {
  return analyze(new Map([["demo.ts", code]])).flows.find(flow => flow.kind === "logic")!;
}

function example(name = "calculate", value = "5") {
  return logic(`function ${name}() { const total = ${value}; return format(total, "original text"); }`);
}

function fixture(base = example()) {
  const data = new Map<string, string>();
  const storage = () => ({
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => { data.set(key, value); },
    removeItem: (key: string) => { data.delete(key); },
  });
  const open = (flow = base, project = "first") => createDiagram(flow, project, storage).getSnapshot;
  return { base, data, open, read: open() };
}

test("removals never change the base flow or persist source text", () => {
  const { base, read, data } = fixture();
  const original = structuredClone(base);
  read().remove("node", base.steps[1].id);
  assert.equal(read().changed, true);
  assert.deepEqual(base, original);
  assert.doesNotMatch([...data.values()][0], /calculate|format|original text|total|source|fields|draft/);
});

test("redo restores removals in order", () => {
  const { read, base, open } = fixture();
  read().remove("edge", base.edges[0].id);
  read().remove("node", base.steps[2].id);
  const expected = read().flow;
  read().undo();
  read().undo();
  assert.equal(read().flow, base);
  assert.equal(read().canUndo, false);
  assert.equal(read().canRedo, true);
  read().redo();
  read().redo();
  assert.equal(read().canRedo, false);
  assert.deepEqual(read().flow, expected);
  assert.deepEqual(open()().flow, expected);
});

test("successful edits and reset invalidate redo, ignored edits do not", () => {
  const { read, base } = fixture();
  read().remove("node", base.steps[1].id);
  read().undo();
  read().remove("node", "missing");
  assert.equal(read().canRedo, true);
  read().remove("node", base.steps[2].id);
  assert.equal(read().canRedo, false);
  read().undo();
  read().reset();
  assert.equal(read().canRedo, false);
  read().redo();
  assert.equal(read().flow, base);
});

test("hiding a node removes all incident edges and undo survives a view switch", () => {
  const { read, base, open, data } = fixture();
  const middle = base.steps[1].id;
  read().remove("node", middle);
  assert.equal(read().flow!.steps.some(s => s.id === middle), false);
  assert.deepEqual(read().flow!.edges, []);
  assert.equal(open(base, "second")().changed, false);
  assert.equal(open({ ...base, id: "other" })().changed, false);
  const restored = open();
  assert.deepEqual(restored().flow, read().flow);
  assert.equal(restored().canUndo, true);
  restored().undo();
  assert.equal(restored().flow, base);
  restored().redo();
  restored().reset();
  assert.equal(restored().flow, base);
  assert.equal(restored().canUndo, false);
  assert.equal(data.size, 0);
});

test("removing something twice or an unknown item is rejected or ignored", () => {
  const { base } = fixture();
  const { id } = base.edges[0];
  const remove = { type: "remove", target: "edge", id } as const;
  assert.throws(() => applyDiagram(base, [remove, remove]), /no longer exists/);
  assert.throws(() => applyDiagram(base, [{ type: "remove", target: "node", id: "missing" }]), /no longer exists/);
});

test("literal sync preserves removals, but reassigned function, step and edge IDs do not", () => {
  const { base, open, read } = fixture();
  read().remove("node", base.steps[1].id);
  const synced = example("calculate", "123.45");
  const restored = open(synced)();
  assert.equal(restored.flow!.steps.length, synced.steps.length - 1);
  assert.equal(restored.warning, "");
  const renamed = example("other");
  const changed = structuredClone(base);
  changed.steps[1].label = "const price = 5;";
  const rewired = structuredClone(base);
  rewired.edges[0].to = base.steps[2].id;
  for (const flow of [renamed, changed, rewired]) {
    assert.equal(flow.id, base.id);
    const state = open(flow)();
    assert.equal(state.flow, flow);
    assert.equal(state.canUndo, false);
    assert.match(state.warning, /structure changed/);
  }
});

test("a structure mismatch protects saved history until an explicit diagram reset", () => {
  const { base, read, open, data } = fixture();
  read().remove("node", base.steps[1].id);
  const saved = new Map(data);
  const changed = example("other");
  const current = open(changed);
  assert.match(current().warning, /Reset diagram/);
  assert.throws(() => current().remove("node", changed.steps[0].id), /Reset diagram/);
  assert.equal(current().canUndo, false);
  assert.deepEqual(data, saved);
  assert.equal(open()().flow!.steps.length, base.steps.length - 1);

  current().reset();
  assert.equal(current().warning, "");
  assert.equal(data.size, 0);
  current().remove("node", changed.steps[0].id);
  assert.equal(open(changed)().flow!.steps.length, changed.steps.length - 1);
});

test("an unchanged component name cannot hide a different function assigned the same ID", () => {
  const { base, open } = fixture();
  const component: Flow = { ...base, kind: "component", name: "demo.ts" };
  open(component)().remove("node", component.steps[0].id);
  const otherComponent = { ...component, steps: example("other").steps };
  assert.equal(open(otherComponent)().flow, otherComponent);
  assert.equal(open(component)().changed, true);
});

for (const [first, second] of [
  ["notify('first')", "notify('second')"],
  ["fetch('/foo')", "fetch('/bar')"],
  ["notify(10)", "notify(20)"],
]) {
  test(`reordering ${first} and ${second} cannot transfer a hidden node`, () => {
    const { base, read, open, data } = fixture(logic(`function send() { ${first}; ${second}; }`));
    read().remove("node", base.steps[1].id);
    assert.equal(open()().flow!.steps[1].label, `${second};`);
    const reversed = logic(`function send() { ${second}; ${first}; }`);
    assert.equal(reversed.steps[1].id, base.steps[1].id);
    const restored = open(reversed)();
    assert.equal(restored.flow, reversed);
    assert.match(restored.warning, /structure changed/);
    assert.doesNotMatch([...data.values()][0], /notify|fetch|first|second|foo|bar/);
  });
}

test("a changed structural string invalidates even a unique call with another editable argument", () => {
  for (const body of ["fetch('/foo')", "notify('/foo', 1)", "notify({ method: 'GET', retries: 1 })"]) {
    const { base, read, open } = fixture(logic(`function send() { ${body}; }`));
    read().remove("node", base.steps[1].id);
    const changed = logic(`function send() { ${body.replace("/foo", "/bar").replace("GET", "POST")}; }`);
    assert.equal(open(changed)().flow, changed);
  }
});

test("changing unrelated editable literals retains the intended hidden call", () => {
  const send = (message: string, count: number) => logic(`function send() {
    log('${message}', ${count}); notify('first'); notify('second'); fetch('/foo');
    notify({ method: 'GET', retries: ${count} });
  }`);
  const { base, read, open } = fixture(send("before", 1));
  read().remove("node", base.steps[2].id);
  const restored = open(send("after", 123))();
  assert.equal(restored.warning, "");
  assert.deepEqual(restored.flow!.steps.slice(1, 4).map(s => s.label), [
    "log('after', 123);", "notify('second');", "fetch('/foo');",
  ]);
});

test("malformed or forged storage is rejected as a whole", () => {
  const { base, open, read, data } = fixture();
  read().remove("node", base.steps[1].id);
  const [[key, raw]] = data;
  const { shape, edits: [remove] } = JSON.parse(raw);
  const invalid = [
    [remove, remove], [{ ...remove, id: "missing" }], [{ ...remove, id: "__proto__" }],
    [{ ...remove, target: "constructor" }], [{ ...remove, fields: ["fake"] }],
    [{ type: "node", id: "manual:1", label: "Old", kind: "action" }],
  ];
  for (const value of ["{", "null", ...invalid.map(edits => JSON.stringify({ shape, edits }))]) {
    data.set(key, value);
    const state = open()();
    assert.equal(state.flow, base);
    assert.equal(state.canUndo, false);
    assert.match(state.warning, /invalid/i);
  }
});

test("blocked storage keeps the current view usable and warns", () => {
  const base = example();
  const read = createDiagram(base, "project", () => { throw new Error("blocked"); }).getSnapshot;
  assert.match(read().warning, /unavailable/);
  read().remove("node", base.steps[1].id);
  assert.equal(read().changed, true);
  assert.match(read().warning, /unavailable/);
  read().undo();
  assert.equal(read().flow, base);
  assert.equal(createDiagram(undefined, undefined).getSnapshot().flow, undefined);
  const unopened = createDiagram(base, undefined).getSnapshot();
  assert.throws(() => unopened.remove("node", base.steps[1].id), /Open a project/);
});
