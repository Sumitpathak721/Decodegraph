import assert from "node:assert/strict";
import test from "node:test";
import type { Files, Flow } from "../shared.js";
import { buildGraph } from "../server/buildGraph.js";
import { directoryFlows, partition, projectFlows } from "../server/sections.js";

const maxBytes = 512 * 1024;

function checkPartition(files: Files) {
  const parts = partition(files);
  const restored: Files = new Map();
  for (const [id, { info, files: local }] of parts) {
    assert.equal(info.id, id);
    assert.match(id, /^[a-zA-Z0-9_-]{1,32}$/);
    assert.ok(info.name);
    assert.equal(info.count, local.size);
    assert.ok(local.size > 0 && local.size <= 60);
    let bytes = 0;
    for (const [file, text] of local) {
      assert.ok(!restored.has(file), file);
      restored.set(file, text);
      bytes += Buffer.byteLength(text);
    }
    assert.ok(bytes <= maxBytes || local.size === 1);
  }
  assert.deepEqual(restored, files);
  return parts;
}

test("nearest project owns its nested sources; unowned files use their folder", () => {
  const files: Files = new Map([
    ["lib/src/a.cpp", ""], ["lib/include/a.h", ""], ["lib/CMakeLists.txt", ""],
    ["lib/tools/app/Run.cs", ""], ["lib/tools/Tool.csproj", ""],
    ["lib/tools/other/Other.fsproj", ""], ["lib/tools/other/main.fs", ""],
    ["site/index.html", ""], ["site/theme.css", ""], ["scripts/watch.py", ""], ["main.ts", ""],
  ]);
  const parts = checkPartition(files);
  const owner = (file: string) => [...parts.values()].find(p => p.files.has(file))!.info;
  assert.equal(parts.size, 6);
  assert.match(owner("lib/CMakeLists.txt").name, /lib/);
  assert.equal(owner("lib/src/a.cpp"), owner("lib/CMakeLists.txt"));
  assert.equal(owner("lib/include/a.h"), owner("lib/src/a.cpp"));
  assert.equal(owner("lib/tools/app/Run.cs"), owner("lib/tools/Tool.csproj"));
  assert.equal(owner("lib/tools/other/main.fs"), owner("lib/tools/other/Other.fsproj"));
  assert.equal(owner("site/theme.css"), owner("site/index.html"));
  assert.deepEqual([...parts], [...partition(new Map([...files].reverse()))]);
  files.set("site/index.html", "<main/>");
  assert.deepEqual([...parts.keys()], [...partition(files).keys()]);
});

test("pair headers and implementations before cutting a busy project into sections", () => {
  const files: Files = new Map();
  for (let i = 0; i < 350; i++) {
    files.set(`include/widget${i}.h`, "void draw();");
    files.set(`src/widget${i}.cpp`, "void draw() {}");
  }
  const cmake = new Map(files).set("CMakeLists.txt", "project(App)");
  for (const parts of [checkPartition(files), checkPartition(cmake)]) {
    assert.equal(parts.size, 12);
    assert.equal(new Set([...parts.values()].map(p => p.info.name)).size, parts.size);
    for (const { files: local } of parts.values()) {
      for (const file of local.keys()) {
        if (file.endsWith(".h")) assert.ok(local.has(file.replace("include/", "src/").replace(".h", ".cpp")));
      }
    }
  }
});

test("measure UTF-8, separate oversized pairs and isolate even one oversized file", () => {
  const half = "🍎".repeat(maxBytes / 8);
  const parts = checkPartition(new Map([
    ["a.ts", half], ["b.ts", half], ["c.ts", "é"], ["d.h", half], ["d.cpp", half + "é"],
    ["e.py", half + half + "!"], ["f.py", ""],
  ]));
  assert.equal(parts.values().next().value!.files.size, 2);
});

test("every section is reachable once through bounded overview pages without a build system", () => {
  assert.deepEqual(directoryFlows(partition(new Map())), []);
  const files: Files = new Map();
  for (let i = 0; i < 2600; i++) {
    files.set(`packages/item${i}/index.ts`, "export {}");
    files.set(`packages/item${i}/test.ts`, "");
  }
  const parts = checkPartition(files);
  assert.equal(parts.size, 2600);
  const flows = directoryFlows(parts);
  assert.equal(flows[0].kind, "architecture");
  const byId = new Map(flows.map(flow => [flow.id, flow]));
  const visited = new Set<string>();
  const sections = new Set<string>();
  function visit(id: string) {
    const flow = byId.get(id);
    assert.ok(flow && !visited.has(id));
    visited.add(id);
    assert.ok(flow.steps.length > 0 && flow.steps.length <= 50);
    const nodes = new Set(flow.steps.map(s => s.id));
    assert.equal(nodes.size, flow.steps.length);
    for (const { from, to } of flow.edges) assert.ok(nodes.has(from) && nodes.has(to));
    for (const step of flow.steps) {
      assert.ok(files.has(step.source.file));
      assert.deepEqual(step.fields, []);
      if (step.opens) visit(step.opens);
      if (step.section) {
        assert.equal(step.opens, undefined);
        const part = parts.get(step.section);
        assert.ok(part && part.files.has(step.source.file));
        assert.ok(step.label.includes(part.info.name) && step.label.includes(`${part.info.count} files`));
        assert.ok(!sections.has(step.section));
        sections.add(step.section);
      }
    }
  }
  visit(flows[0].id);
  assert.equal(visited.size, flows.length);
  assert.deepEqual(sections, new Set(parts.keys()));
});

function dependencies(flow: Flow) {
  const files = new Map(flow.steps.map(s => [s.id, s.source.file]));
  return flow.edges.filter(e => e.label === "depends on").map(e => [files.get(e.from), files.get(e.to)]);
}

test("project maps show direct children, owned target links and every local section", () => {
  const root = "CMakeLists.txt", doc = "FusionDoc/CMakeLists.txt", ac = "AcFusionDoc/CMakeLists.txt";
  const ui = "FusionDoc/UI/Editor/CMakeLists.txt", server = "FusionDoc/Server/CMakeLists.txt";
  const files: Files = new Map([
    [ac, "add_library(Core STATIC a.cpp)"],
    [doc, "# header\nneutron_add_subdirectories(Server UI/Editor)"],
    [server, "set(MY_TARGET_NAME Backend)\nset(MY_DEPENDENCIES Core)"],
    [ui, "set(MY_TARGET_NAME Editor)\nset(MY_DEPENDENCIES Backend Core Missing)\nadd_dependencies(Editor Backend)"],
    [root, "project(Publish)\nneutron_add_subdirectories(AcFusionDoc FusionDoc Animation Missing)\nadd_subdirectory(FusionDoc)"],
    ["Animation/CMakeLists.txt", "add_subdirectory(App)"],
    ["Animation/App/CMakeLists.txt", "add_executable(App main.cpp)\ntarget_link_libraries(App PRIVATE Editor)"],
    ["FusionDoc/Other/CMakeLists.txt", "project(Disconnected)"],
    ["FusionDoc/tools/Test.csproj", "<Project/>"],
  ]);
  // Put the actual manifest in the middle chunk, not the first section for its project.
  for (let i = 0; i < 65; i++) {
    files.set(`FusionDoc/A/${i}.cpp`, "");
    files.set(`FusionDoc/Z/${i}.cpp`, "");
  }
  const parts = checkPartition(files);
  const [build] = buildGraph(files, [], true);
  const original = structuredClone(build);
  const flows = projectFlows(parts, build);
  assert.deepEqual(build, original);
  assert.equal(flows.length, 8);
  const top = flows[0];
  assert.equal(top.id, "projects:overview");
  assert.equal(top.kind, "architecture");
  assert.equal(top.steps[0].source.file, root);
  assert.deepEqual(top.steps.filter(s => s.opens).map(s => s.source.file), [ac, doc, "Animation/CMakeLists.txt"]);
  assert.deepEqual(dependencies(top), [[doc, ac], ["Animation/CMakeLists.txt", doc]]);
  assert.deepEqual(top.edges.find(e => e.label === "depends on")?.source,
    build.edges.find(e => e.label === "declared MY_DEPENDENCIES")?.source);
  const child = top.steps.find(s => s.opens && s.source.file === doc)!;
  assert.equal(child.source.line, 2);
  assert.deepEqual(top.edges.find(e => e.to === child.id && e.label === "contains")?.source,
    build.edges.find(e => e.source?.file === root && e.label === "declared neutron_add_subdirectories")?.source);
  const detail = flows.find(f => f.id === child.opens)!;
  assert.deepEqual(detail.steps.filter(s => s.opens).map(s => s.source.file), [server, ui]);
  assert.deepEqual(dependencies(detail), [[ui, server]]);
  const local = detail.steps.filter(s => s.id.startsWith("part:"));
  assert.equal(local.length, 3);
  assert.equal(detail.steps[0].section, local[1].section);
  assert.ok(flows.some(f => f.steps[0].source.file === "FusionDoc/Other/CMakeLists.txt"));

  const sections = new Set<string>();
  for (const flow of flows) {
    assert.match(flow.id, /^projects:/);
    if (flow !== top) assert.equal(flow.kind, "component");
    assert.match(flow.steps[0].id, /^manifest:/);
    const nodes = new Set(flow.steps.map(s => s.id));
    assert.equal(nodes.size, flow.steps.length);
    for (const e of flow.edges) assert.ok(e.source && nodes.has(e.from) && nodes.has(e.to));
    for (const step of flow.steps) {
      assert.deepEqual(step.fields, []);
      if (step.opens) {
        assert.equal(step.section, undefined);
        assert.equal(flows.find(f => f.id === step.opens)?.steps[0].source.file, step.source.file);
        continue;
      }
      assert.ok(step.section && parts.get(step.section)?.files.has(step.source.file));
      if (step === flow.steps[0]) continue;
      assert.match(step.id, /^part:/);
      assert.ok(!sections.has(step.section));
      sections.add(step.section);
    }
  }
  assert.equal(sections.size, parts.size - 1); // The nested MSBuild project has its own section.
});

test("cyclic declarations terminate; duplicate and ambiguous targets never invent dependencies", () => {
  const files: Files = new Map([
    ["CMakeLists.txt", "add_subdirectory(a)\nadd_subdirectory(b)\nadd_subdirectory(c)\nadd_subdirectory(a)"],
    ["a/CMakeLists.txt", "add_subdirectory(..)\nadd_library(A)\nadd_library(Shared)\nadd_dependencies(A B)"],
    ["b/CMakeLists.txt", "add_library(B)\nadd_library(Shared)\nadd_dependencies(B A)"],
    ["c/CMakeLists.txt", "add_library(C)\nadd_dependencies(C Shared)"],
  ]);
  const flows = projectFlows(partition(files), buildGraph(files, [], true)[0]);
  assert.equal(flows.length, 4);
  assert.equal(flows[0].edges.filter(e => e.label === "contains").length, 3);
  assert.deepEqual(dependencies(flows[0]), [
    ["a/CMakeLists.txt", "b/CMakeLists.txt"], ["b/CMakeLists.txt", "a/CMakeLists.txt"],
  ]);
  assert.ok(flows[1].steps.some(s => s.opens === flows[0].id));
});

test("helpers and MSBuild alone have no CMake project map; unparsed manifests stay discoverable", () => {
  const files: Files = new Map([["helper.cmake", "add_library(A)"], ["App.csproj", "<Project/>"]]);
  assert.deepEqual(projectFlows(partition(files), buildGraph(files, [], true)[0]), []);
  files.set("empty/CMakeLists.txt", "# no commands");
  const [only] = projectFlows(partition(files), undefined);
  assert.equal(only.steps[0].source.file, "empty/CMakeLists.txt");
  assert.equal(only.steps.length, 2);
});
