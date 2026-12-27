import assert from "node:assert/strict";
import test from "node:test";
import type { Flow } from "../shared.js";
import { lineChanges } from "../lineDiff.js";
import { compareSnapshot, markChanges, withTraces, type ProjectView } from "../src/changes.js";

function flow(labels: string[], shift = 0, name = "run"): Flow {
  return {
    id: `flow:${shift}`, kind: "logic", name, edges: [],
    steps: labels.map((label, i) => ({
      id: `step:${i + shift}`, kind: "action", label, fields: [`field:${i + shift}`],
      source: { file: "a.ts", line: i + shift, start: i + shift, end: i + shift + 1 },
    })),
  };
}

test("matches shifted IDs and isolates deletions, replacements and insertions", () => {
  const previous = flow(["remove", "keep", "edit", "end"]);
  const next = flow(["keep", "edited", "end", "new"], 10);
  const [result] = markChanges([previous], [next]);
  assert.deepEqual(result.steps.map(s => s.change), [undefined, "modified", undefined, "added"]);
  assert.equal(next.steps[1].change, undefined);
  assert.deepEqual(markChanges([result], [result]), [next]);
});

test("does not reuse a generated ID for another flow", () => {
  const [fresh, shifted] = markChanges([flow(["a"])], [flow(["a"], 0, "other"), flow(["a"], 2)]);
  assert.equal(fresh.steps[0].change, "added");
  assert.equal(shifted.steps[0].change, undefined);
});

test("large repeated labels are matched once each", () => {
  const labels = Array<string>(20000).fill("repeat");
  const [result] = markChanges([flow(labels)], [flow(["new", ...labels])]);
  assert.deepEqual(result.steps.filter(s => s.change).map(s => s.label), ["new"]);
});

test("identifier matching survives the bounded diff fallback on large insertions", () => {
  const extra = Array<string>(600).fill("log();");
  const statuses = lineChanges(["Size a(1);", "Size b(2);"], [
    "int x = 3;", "Size a(x);", "Size b(x);", ...extra,
  ]);
  assert.deepEqual(statuses.slice(0, 3), ["added", "modified", "modified"]);
  assert.ok(statuses.slice(3).every(s => s === "added"));
});

test("external declarations and dependency nodes stay clean while the owner changes", () => {
  const modules = { ...flow(["caller", "library"]), id: "architecture", kind: "architecture" as const };
  modules.steps[0].opens = "component:caller";
  modules.steps[1].opens = "component:library";
  const caller = { ...flow(["main", "helper"]), id: "component:caller", kind: "component" as const, ownedCount: 1 };
  const library = { ...flow(["helper"], 1), id: "component:library", kind: "component" as const };
  const [top, external, owner] = markChanges([], [modules, caller, library], {
    base: "old", files: [["a.ts", [[1, 2, "modified"]]]], sections: [],
  });
  assert.ok([...top.steps, ...external.steps].every(s => !s.change));
  assert.equal(owner.steps[0].change, "modified");
});

test("project, directory and build diagrams never inherit file or section changes", () => {
  const top = { ...flow(["root", "child"]), id: "projects:overview", kind: "architecture" as const };
  top.steps[1].opens = "projects:child";
  const child = { ...flow(["manifest", "section"]), id: "projects:child", kind: "component" as const };
  child.steps[1].section = "edited";
  const flows = [top, child, { ...child, id: "directory:child" }, { ...flow(["target"]), id: "build:file:a.ts" },
    { ...top, id: "build:overview" }, { ...top, id: "cmake-api:target" }];
  const marked = markChanges([], flows, { base: "old", files: [["a.ts", [[0, 2, "modified"]]]],
    sections: ["edited"], manifests: ["a.ts"] });
  assert.deepEqual(marked, flows);
  assert.deepEqual(markChanges([], flows), flows);
});

function snapshot(revision: string, flows: Flow[]): ProjectView {
  return { project: "test", projectId: "test", fileCount: 2, revision, flows, diagnostics: [], fields: [] };
}

test("Git ranges win across skipped revisions and an empty same-revision reset clears markers", () => {
  const before = snapshot("one", [flow(["original", "fixed"])]);
  const next = snapshot("three", [flow(["different", "fixed"])]);
  const marked = compareSnapshot(before, { ...next, sourceChanges: {
    base: "git:HEAD", sections: [], files: [["a.ts", [[1, 2, "modified"]]]],
  } });
  assert.deepEqual(marked.flows[0].steps.map(s => s.change), [undefined, "modified"]);
  const reset = compareSnapshot(marked, { ...marked, sourceChanges: { base: "git:new-head", sections: [], files: [] } });
  assert.deepEqual(reset.flows, next.flows);
  const fallback = compareSnapshot(before, { ...next, sourceChanges: { ...marked.sourceChanges!, base: "two" } });
  assert.deepEqual(fallback.flows[0].steps.map(s => s.change), ["modified", undefined]);
});

test("a shared method marks each call path, not the calling classes, their files or sibling methods", () => {
  const method = flow(["shared", "edit", "End"], 10);
  method.steps[0].kind = "entry";
  method.steps[0].source.end = 13;
  method.steps[2].kind = "result";
  for (const step of method.steps) step.source.file = "shared.ts";
  const declaration = { ...method.steps[0], kind: "action" as const, opens: method.id };
  const owner: Flow = { ...flow(["sibling"], 20), id: "class:Shared", kind: "component" };
  owner.steps[0].source.file = "shared.ts";
  owner.steps.unshift(declaration);
  const namespace: Flow = { ...flow(["Shared", "Other"]), id: "component:tools", kind: "component" };
  for (const step of namespace.steps) {
    step.opens = `class:${step.label}`;
    step.source = { ...declaration.source, start: 0, end: 30 };
  }
  const callers = ["a.ts", "b.ts"].flatMap(file => {
    const caller: Flow = { ...flow(["handler"]), id: `component:${file}`, kind: "component", ownedCount: 1 };
    caller.steps[0].source.file = file;
    caller.steps[0].opens = method.id;
    caller.steps.push(declaration);
    const trace: Flow = { ...caller, id: `journey:${file}`, kind: "journey", ownedCount: undefined,
      edges: [{ id: "call", from: caller.steps[0].id, to: declaration.id }] };
    return [caller, trace];
  });
  const flows = [method, owner, namespace, ...callers];
  const marked = markChanges([], flows, { base: "git:HEAD", files: [["shared.ts", [[11, 12, "modified"]]]], sections: [] });
  const draft = withTraces(snapshot("current", flows), new Map([["field:11", "new"]]));
  for (const result of [marked, draft]) {
    assert.deepEqual(result.map(f => f.steps.filter(s => s.change).map(s => s.label)), [
      ["edit"], ["shared"], ["Shared"], [], ["handler", "shared"], [], ["handler", "shared"],
    ]);
  }
  assert.ok(flows.every(f => f.steps.every(s => !s.change)));
});

test("fresh tabs and section navigation restore linked trace ancestors, but not sibling options", () => {
  const trace: Flow = { ...flow(["choose tool", "configure", "apply", "cancel"]), id: "command:view", kind: "journey" };
  for (const step of trace.steps) step.section = "engine";
  trace.edges = [[0, 1], [1, 2], [0, 3]].map(([a, b]) => ({
    id: `edge:${b}`, from: trace.steps[a].id, to: trace.steps[b].id,
  }));
  trace.steps[2].members = [{ file: "backend.cpp", line: 2, start: 40, end: 44 }];
  const data: ProjectView = {
    project: "test", projectId: "test", fileCount: 2, revision: "new", flows: [], diagnostics: [], fields: [],
    experiences: [{ id: "view", title: "View", action: "View", paths: [], trace }],
    sourceChanges: { base: "old", sections: ["engine"], files: [["backend.cpp", [[70, 76, "added"]]]],
      methods: [["backend.cpp", [[20, 100]]]] },
  };
  const initial = compareSnapshot(undefined, data);
  const reloaded = compareSnapshot(initial, data);
  const section = compareSnapshot(reloaded, { ...data, section: "engine", overviewExperiences: initial.experiences });
  for (const snapshot of [initial, reloaded, section]) {
    const current = (snapshot.overviewExperiences ?? snapshot.experiences)![0].trace!;
    assert.deepEqual(current.steps.map(s => s.change), ["modified", "modified", "modified", undefined]);
  }
  // Both options share a handler. A direct edit to one option must not mark the other.
  trace.steps[3].members = [{ file: "backend.cpp", line: 3, start: 70, end: 76 }];
  const exact = compareSnapshot(undefined, data);
  assert.deepEqual(exact.experiences![0].trace!.steps.map(s => s.change), ["modified", undefined, undefined, "modified"]);
  assert.ok(trace.steps.every(s => !s.change));
});

test("mixed member changes override an added primary span and reach the parent", () => {
  const child = flow(["new site"]);
  child.steps[0].members = [{ file: "other.ts", line: 1, start: 0, end: 4 }];
  const root: Flow = { ...flow(["owner"]), id: "component:a", kind: "component" };
  root.steps[0].opens = child.id;
  const result = markChanges([], [root, child], { base: "old", sections: [],
    files: [["a.ts", [[0, 1, "added"]]], ["other.ts", [[0, 4, "modified"]]]] });
  assert.deepEqual(result.map(f => f.steps[0].change), ["modified", "modified"]);
});
